#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

const accountId = '301691475109', region = 'ap-southeast-2', pageLimit = 25;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.uuid();
const partitionSchema = z.string().regex(/^PLAYER_HISTORY#[a-f0-9]{64}$/);
const time = z.iso.datetime({ offset: true });
const id = z.string().min(1).max(2048).refine(value => Boolean(value.trim()));
const manifestSchema = z.strictObject({
  version: z.literal(1), env: z.enum(['qa', 'prod']), profile: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
  tableId: uuid, worker: z.strictObject({ revisionId: uuid, codeSha256: z.string().regex(/^[A-Za-z0-9+/]{43}=$/) }),
  target: z.strictObject({ partition: partitionSchema, generation: uuid }),
});
const emptyCounts = { raw: 0, resolved: 0, canonical: 0, receipts: 0 };
const count = z.number().int().nonnegative();
const stateSchema = z.strictObject({ version: z.literal(1), scope: hash, evidence: hash, digest: hash,
  after: z.string().max(1024).nullable(), pages: count, counts: z.strictObject({ raw: count, resolved: count, canonical: count, receipts: count }),
  logicalBytes: count, complete: z.boolean(), startedAt: time, checkedAt: time,
}).refine(value => value.complete === (value.after === null) && value.pages > 0);
const key = (pk, sk) => ({ pk: { S: pk }, sk: { S: sk } });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const tableName = env => `3fc-${env}-app`;
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(name => [name, stable(value[name])])) : value;
const fail = message => { throw new Error(message); };
const generationSpec = z.object({ generation: uuid, calculatedAt: time,
  context: z.object({ leagueId: id, playerId: id, sourceRevision: id }) });
const publicationSchema = z.object({ leagueId: id, playerId: id, generation: uuid, calculatedAt: time, sourceRevision: id });

export function compactionArguments(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index];
    if (!['--manifest', '--state'].includes(option) || Object.hasOwn(values, option) || !args[index + 1])
      fail('Provide --manifest and --state only.');
    values[option] = args[index + 1];
  }
  if (!isAbsolute(values['--manifest'] ?? '') || !isAbsolute(values['--state'] ?? ''))
    fail('Use absolute --manifest and --state paths.');
  const manifestFile = resolve(values['--manifest']), stateFile = resolve(values['--state']);
  if (manifestFile === stateFile) fail('Manifest and continuation must use different files.');
  return { manifestFile, stateFile };
}

export function verifyCompactionBinding(rawManifest, caller, table, worker) {
  const manifest = manifestSchema.parse(rawManifest), scope = `${region}:${accountId}`;
  if (caller?.Account !== accountId || table?.TableArn !== `arn:aws:dynamodb:${scope}:table/${tableName(manifest.env)}` ||
      table.TableId !== manifest.tableId || table.TableStatus !== 'ACTIVE' ||
      worker?.FunctionArn !== `arn:aws:lambda:${scope}:function:3fc-${manifest.env}-player-history-worker` ||
      worker.TableName !== tableName(manifest.env) || worker.CodeSha256 !== manifest.worker.codeSha256 ||
      worker.RevisionId !== manifest.worker.revisionId || worker.State !== 'Active' || worker.LastUpdateStatus !== 'Successful')
    fail('AWS account, table identity or worker fingerprint differs from the manifest.');
  return manifest;
}

function body(item, pk, sk, entity) {
  if (item?.pk?.S !== pk || item?.sk?.S !== sk || item?.entityType?.S !== entity || typeof item?.data?.S !== 'string')
    fail('Unexpected history row in compaction review.');
  return JSON.parse(item.data.S);
}

async function eligibility(read, manifest) {
  const { partition, generation } = manifest.target;
  const prefix = `GEN#${digest([generation])}#`, metadataSk = `${prefix}META`, auditSk = `PUBLICATION#${digest([generation])}`;
  const item = await read.get(key(partition, metadataSk));
  if (!item) return { held: 'generation-absent' };
  const metadata = body(item, partition, metadataSk, 'playerHistoryGeneration');
  if (metadata.phase !== 'published') return { held: 'generation-not-published' };
  const { calculatedAt, context } = generationSpec.parse(metadata.spec);
  const { leagueId, playerId, sourceRevision } = context;
  if (metadata.spec.generation !== generation || partition !== `PLAYER_HISTORY#${digest([leagueId, playerId])}`)
    fail('Generation identity differs from its partition.');

  const activeItem = await read.get(key(partition, 'PUBLISHED'));
  if (!activeItem) return { held: 'current-publication-absent' };
  const active = publicationSchema.parse(body(activeItem, partition, 'PUBLISHED', 'playerHistoryPublication'));
  if (active.leagueId !== leagueId || active.playerId !== playerId) fail('Current publication scope differs.');
  if (active.generation === generation) return { held: 'current-publication' };

  const league = `LEAGUE#${leagueId}`, jobSk = `HISTORY_JOB#${digest([playerId])}`;
  const comparisonSk = `HISTORY_COMPARE#${generation}`, activeAuditSk = `PUBLICATION#${digest([active.generation])}`;
  const sealSk = `${prefix}COLLECT_SEAL`;
  const rows = await read.transactGet([key(partition, metadataSk), key(partition, auditSk), key(partition, 'PUBLISHED'),
    key(partition, activeAuditSk), key(league, jobSk), key(league, comparisonSk), key(partition, sealSk)]);
  if (!Array.isArray(rows) || rows.length !== 7) fail('Incomplete compaction evidence read.');
  const [currentMetadata, audit, currentPublication, activeAudit, job, comparison, seal] = rows;
  if (digest(stable(item)) !== digest(stable(currentMetadata)) || digest(stable(activeItem)) !== digest(stable(currentPublication)))
    fail('Publication evidence changed. Restart the dry run with a new state file.');
  if (!audit || !activeAudit) return { held: 'publication-audit-absent' };
  const auditData = publicationSchema.parse(body(audit, partition, auditSk, 'playerHistoryPublicationAudit'));
  body(activeAudit, partition, activeAuditSk, 'playerHistoryPublicationAudit');
  if (auditData.generation !== generation || auditData.leagueId !== leagueId || auditData.playerId !== playerId ||
      auditData.calculatedAt !== calculatedAt || auditData.sourceRevision !== sourceRevision || activeAudit.data.S !== activeItem.data.S)
    fail('Publication audit evidence is inconsistent.');
  if (job) {
    const record = z.object({ leagueId: id, playerId: id, status: z.enum(['pending', 'done', 'failed']), requestedRevision: id,
      spec: generationSpec.nullable() }).refine(value => value.status === 'done' || value.spec !== null)
      .parse(body(job, league, jobSk, 'playerHistoryJob'));
    if (record.leagueId !== leagueId || record.playerId !== playerId || (record.spec &&
      (record.spec.context.leagueId !== leagueId || record.spec.context.playerId !== playerId ||
        record.spec.context.sourceRevision !== record.requestedRevision))) fail('Job scope differs.');
    if (record.spec?.generation === generation) return { held: 'durable-job-reference' };
  }
  if (comparison) {
    body(comparison, league, comparisonSk, 'playerHistoryComparison');
    return { held: 'comparison-reference' };
  }
  if (seal) {
    z.strictObject({ version: z.literal(1), leagueId: z.literal(leagueId), playerId: z.literal(playerId), generation: z.literal(generation), sealedAt: time })
      .parse(body(seal, partition, sealSk, 'playerHistoryStagingSeal'));
  }
  return { digest: digest(stable(rows)), prefix: `${prefix}COLLECT#`, sealed: Boolean(seal) };
}

const stagingKinds = [
  { type: 'playerHistoryCollectionRaw', name: 'raw', key: /^[a-f0-9]{64}#GAME#[0-9]{16}#RAW#[0-9]{16}$/ },
  { type: 'playerHistoryCollectionResolved', name: 'resolved', key: /^[a-f0-9]{64}#GAME#[0-9]{16}#RESOLVED#[0-9]{16}$/ },
  { type: 'playerHistoryCollectionCanonical', name: 'canonical', key: /^[a-f0-9]{64}#CANONICAL#[a-f0-9]{64}$/ },
  { type: 'playerHistoryCollectionReceipt', name: 'receipts', key: /^[a-f0-9]{64}#RECEIPT#[0-9]{16}$/ },
];

function stagingRow(item, partition, prefix) {
  const sk = item?.sk?.S;
  if (item?.pk?.S !== partition || typeof sk !== 'string' || !sk.startsWith(prefix) || Object.keys(item).length !== 4 ||
      !['pk', 'sk', 'entityType', 'data'].every(attribute => typeof item[attribute]?.S === 'string'))
    fail('Unexpected item in the collector staging range.');
  const kind = stagingKinds.find(value => value.type === item.entityType.S);
  if (!kind?.key.test(sk.slice(prefix.length))) fail('Staging key and entity type are outside the allowlist.');
  return { sk, name: kind.name, logicalBytes: Object.entries(item).reduce((sum, [name, value]) => sum + Buffer.byteLength(name) + Buffer.byteLength(value.S), 0) };
}

export async function compactionPage({ read, manifest: rawManifest, saved = null, now = () => new Date().toISOString() }) {
  const manifest = manifestSchema.parse(rawManifest), scope = digest(manifest);
  if (saved) {
    stateSchema.parse(saved);
    if (saved.scope !== scope) fail('Continuation scope differs from the manifest.');
  }
  const evidence = await eligibility(read, manifest);
  if (saved && saved.evidence !== evidence.digest) fail('Compaction evidence changed. Restart with a new state file.');
  const target = { table: tableName(manifest.env), ...manifest.target };
  if (evidence.held) return { report: { ...target, status: 'held', reason: evidence.held }, state: null };
  const report = state => ({ ...target, status: state.complete ? 'complete' : 'partial', sealed: evidence.sealed,
    pages: state.pages, rows: Object.values(state.counts).reduce((sum, value) => sum + value, 0), counts: state.counts,
    logicalBytes: state.logicalBytes, evidence: state.evidence, stagingDigest: state.digest, startedAt: state.startedAt, checkedAt: state.checkedAt });
  if (saved?.complete) return { report: { ...report(saved), replayed: true }, state: saved };

  const partition = manifest.target.partition, { prefix } = evidence;
  if (saved && (!saved.after.startsWith(prefix) || !stagingKinds.some(kind => kind.key.test(saved.after.slice(prefix.length)))))
    fail('Continuation is outside the staging range.');
  const response = await read.query(partition, prefix, saved?.after ?? null, pageLimit);
  const items = response.Items ?? [];
  if (!Array.isArray(items) || items.length > pageLimit || response.Count !== items.length || response.ScannedCount !== items.length)
    fail('Incomplete or oversized staging page.');
  const counts = { ...(saved?.counts ?? emptyCounts) };
  let logicalBytes = saved?.logicalBytes ?? 0, last = saved?.after ?? '', stagingDigest = saved?.digest ?? digest([]);
  for (const item of items) {
    const row = stagingRow(item, partition, prefix);
    if (row.sk <= last) fail('Staging page did not advance.');
    last = row.sk;
    counts[row.name]++;
    logicalBytes += row.logicalBytes;
    stagingDigest = digest([stagingDigest, row.sk, item.entityType.S, digest(item.data.S)]);
  }
  const continuation = response.LastEvaluatedKey;
  const after = continuation && Object.keys(continuation).length ? continuation.sk?.S : null;
  if (after !== null && (!items.length || continuation.pk?.S !== partition || after !== last)) fail('Unexpected staging continuation.');
  if ((await eligibility(read, manifest)).digest !== evidence.digest) fail('Compaction evidence changed during the read.');
  const checkedAt = now(), state = stateSchema.parse({ version: 1, scope, evidence: evidence.digest, digest: stagingDigest,
    after, pages: (saved?.pages ?? 0) + 1, counts, logicalBytes, complete: after === null, startedAt: saved?.startedAt ?? checkedAt, checkedAt });
  return { report: report(state), state };
}

async function ownedState(path) {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid() || stat.size > 8192)
      fail('Continuation must be an owned 0600 regular file.');
    return stateSchema.parse(JSON.parse(await file.readFile('utf8')));
  } finally { await file.close(); }
}

async function withState(path, run) {
  const parent = await lstat(dirname(path));
  if (!parent.isDirectory() || (parent.mode & 0o077) !== 0 || parent.uid !== process.getuid())
    fail('Place the state file in an owned private directory.');
  const lockPath = `${path}.lock`, lock = await open(lockPath, 'wx', 0o600);
  try {
    const saved = await ownedState(path), result = await run(saved);
    if (result.state && result.state !== saved) {
      const temporary = `${path}.${randomUUID()}.tmp`, file = await open(temporary, 'wx', 0o600);
      try {
        try { await file.writeFile(JSON.stringify(result.state)); await file.sync(); } finally { await file.close(); }
        await rename(temporary, path);
      } catch (error) { await unlink(temporary); throw error; }
    }
    return result.report;
  } finally { await lock.close(); await unlink(lockPath); }
}

function awsReader(manifest) {
  const env = { ...process.env, AWS_PAGER: '', AWS_MAX_ATTEMPTS: '1', AWS_EC2_METADATA_DISABLED: 'true' };
  for (const name of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN']) delete env[name];
  const aws = (service, operation, ...args) => JSON.parse(execFileSync('aws', [service, operation, ...args, '--profile', manifest.profile,
    '--region', region, '--endpoint-url', `https://${service}.${region}.amazonaws.com`, '--output', 'json'],
  { env, timeout: 15_000, maxBuffer: 8_388_608, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const TableName = tableName(manifest.env);
  const dynamo = (operation, input, ...args) => aws('dynamodb', operation, '--cli-input-json', JSON.stringify(input), ...args);
  return { verify: () => verifyCompactionBinding(manifest, aws('sts', 'get-caller-identity'),
    aws('dynamodb', 'describe-table', '--table-name', TableName).Table,
    aws('lambda', 'get-function-configuration', '--function-name', `3fc-${manifest.env}-player-history-worker`, '--query',
      '{FunctionArn:FunctionArn,TableName:Environment.Variables.DYNAMODB_TABLE,CodeSha256:CodeSha256,RevisionId:RevisionId,State:State,LastUpdateStatus:LastUpdateStatus}')),
  get: Key => dynamo('get-item', { TableName, Key, ConsistentRead: true }).Item ?? null,
  transactGet: keys => dynamo('transact-get-items', { TransactItems: keys.map(Key => ({ Get: { TableName, Key } })) }).Responses?.map(row => row.Item ?? null),
  query: (partition, prefix, after, Limit) => dynamo('query', { TableName, Limit, ConsistentRead: true,
    KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)', ExpressionAttributeValues: { ':pk': { S: partition }, ':prefix': { S: prefix } },
    ...(after ? { ExclusiveStartKey: key(partition, after) } : {}) }, '--no-paginate') };
}

async function main(args) {
  const { manifestFile, stateFile } = compactionArguments(args);
  const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestFile, 'utf8'))), read = awsReader(manifest);
  const report = await withState(stateFile, async saved => {
    read.verify();
    const result = await compactionPage({ read, manifest, saved });
    read.verify();
    return result;
  });
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2)).catch(error => {
  const message = error instanceof Error && !Object.hasOwn(error, 'stderr') && !['ZodError', 'SyntaxError'].includes(error.name)
    ? error.message : 'Compaction review input or AWS read failed.';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
