#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, link, open, readFile, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DynamoDBClient, GetItemCommand, QueryCommand, ScanCommand, TransactGetItemsCommand } from '@aws-sdk/client-dynamodb';
import { z } from 'zod';

const accountId = '301691475109', region = 'ap-southeast-2';
const partitionPattern = /^PLAYER_HISTORY#[a-f0-9]{64}$/;
const collectorPattern = /^GEN#([a-f0-9]{64})#COLLECT#/;
const metadataPattern = /^GEN#([a-f0-9]{64})#META$/;
const collectorTypes = new Set(['playerHistoryCollectionRaw', 'playerHistoryCollectionResolved',
  'playerHistoryCollectionCanonical', 'playerHistoryCollectionReceipt']);
const workerSchema = z.strictObject({ revisionId: z.uuid(), codeSha256: z.string().regex(/^[A-Za-z0-9+/]{43}=$/) });
const manifestSchema = z.strictObject({
  version: z.literal(1), env: z.enum(['qa', 'prod']), profile: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
  tableId: z.uuid(), worker: workerSchema, partition: z.string().regex(partitionPattern).optional(),
});
const id = z.string().min(1).max(512).refine(value => Boolean(value.trim()));
const scopeSchema = z.object({ leagueId: id, playerId: id });
const generationSchema = z.object({ spec: z.object({ generation: z.uuid(), context: scopeSchema }) });
const tableArn = env => `arn:aws:dynamodb:${region}:${accountId}:table/3fc-${env}-app`;
const digest = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(name => [name, stable(value[name])])) : value;
class RetirementDryRunError extends Error {}
const error = message => { throw new RetirementDryRunError(message); };
const empty = () => ({ rebuilds: 0, rows: 0, logicalBytes: 0, counts: { raw: 0, resolved: 0, canonical: 0, receipts: 0, invalid: 0 } });
const add = (sum, tally) => {
  sum.rebuilds += tally.rebuilds;
  sum.rows += tally.rows;
  sum.logicalBytes += tally.logicalBytes;
  for (const type of Object.keys(sum.counts)) sum.counts[type] += tally.counts[type];
};
const rowSize = row => Object.entries(row).reduce((sum, [name, value]) =>
  sum + Buffer.byteLength(name) + Buffer.byteLength(value.S ?? JSON.stringify(value)), 0);

export function retirementDryRunArguments(args) {
  if (args.length !== 4) error('Use --manifest and --report with absolute paths.');
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const [option, path] = args.slice(index, index + 2);
    if (!['--manifest', '--report'].includes(option) || values.has(option) || !isAbsolute(path))
      error('Use --manifest and --report with absolute paths.');
    values.set(option, resolve(path));
  }
  const manifestFile = values.get('--manifest'), reportFile = values.get('--report');
  if (manifestFile === reportFile) error('The manifest and report must use different files.');
  return { manifestFile, reportFile };
}

export function verifyRetirementDryRunBinding(raw, caller, table, worker) {
  const manifest = manifestSchema.parse(raw), name = `3fc-${manifest.env}-app`;
  if (caller?.Account !== accountId || table?.TableArn !== tableArn(manifest.env) || table.TableId !== manifest.tableId ||
      table.TableStatus !== 'ACTIVE' || worker?.FunctionArn !== `arn:aws:lambda:${region}:${accountId}:function:3fc-${manifest.env}-player-history-worker` ||
      worker.TableName !== name || worker.RevisionId !== manifest.worker.revisionId || worker.CodeSha256 !== manifest.worker.codeSha256 ||
      worker.State !== 'Active' || worker.LastUpdateStatus !== 'Successful')
    error('AWS account, table or history worker differs from the reviewed dry-run manifest.');
  return manifest;
}

function capture(rows, metadata, item, stagingRow) {
  const pk = item.pk?.S, sk = item.sk?.S;
  if (typeof pk !== 'string' || !partitionPattern.test(pk) || typeof sk !== 'string')
    error('Inventory returned a row outside the player history partition scope.');
  const genHash = metadataPattern.exec(sk)?.[1];
  if (genHash && item.entityType?.S === 'playerHistoryGeneration') {
    if (typeof item.data?.S === 'string') {
      let value;
      try { value = generationSchema.parse(JSON.parse(item.data.S)); } catch { return; }
      const { leagueId, playerId } = value.spec.context, { generation } = value.spec;
      if (digest([generation]) === genHash && pk === `PLAYER_HISTORY#${digest([leagueId, playerId])}`)
        metadata.set(`${pk}#${genHash}`, { leagueId, playerId, generation });
    }
    return;
  }
  const staging = collectorPattern.exec(sk);
  if (!staging && !sk.includes('#COLLECT#') && !collectorTypes.has(item.entityType?.S)) return;
  const identifier = staging ? `${pk}#${staging[1]}` : null;
  if (!rows.has(identifier)) rows.set(identifier, { ...empty(), rebuilds: staging ? 1 : 0, partition: pk, genHash: staging?.[1] });
  const tally = rows.get(identifier);
  tally.rows++;
  const value = stagingRow(item, pk, `GEN#${staging?.[1]}#COLLECT#`);
  if (value) {
    tally.logicalBytes += value.logicalBytes;
    tally.counts[value.kind]++;
  } else {
    tally.logicalBytes += rowSize(item);
    tally.counts.invalid++;
  }
}

/** A read-only census followed by strongly consistent exact-generation eligibility reads.
 * Discovery has DynamoDB's paginated inventory semantics rather than a global snapshot.
 * It reports an observation, and never constructs an executable deletion instruction. */
export async function retirementDryRun({ client, manifest: raw, inspect, stagingRow, onProgress = () => {}, now = () => new Date().toISOString() }) {
  const manifest = manifestSchema.parse(raw), TableName = tableArn(manifest.env), startedAt = now();
  const rows = new Map(), metadata = new Map(), candidates = [], held = {};
  const observed = empty(), eligible = empty(), excluded = empty();
  let cursor, scanned = 0, pages = 0;
  do {
    if (++pages > 10_000) error('The dry-run inventory exceeded its page limit.');
    const expressions = {
      ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk', '#type': 'entityType' },
      ExpressionAttributeValues: {
        ':scope': { S: manifest.partition ?? 'PLAYER_HISTORY#' }, ':stage': { S: '#COLLECT#' },
        ':raw': { S: 'playerHistoryCollectionRaw' }, ':resolved': { S: 'playerHistoryCollectionResolved' },
        ':canonical': { S: 'playerHistoryCollectionCanonical' }, ':receipt': { S: 'playerHistoryCollectionReceipt' },
        ':metadata': { S: 'playerHistoryGeneration' },
      },
      FilterExpression: '(contains(#sk, :stage) OR #type IN (:raw, :resolved, :canonical, :receipt, :metadata))',
    };
    const input = { TableName, Limit: 1_000, ReturnConsumedCapacity: 'TOTAL',
      ...(cursor ? { ExclusiveStartKey: cursor } : {}) };
    const result = await client.send(manifest.partition
      ? new QueryCommand({ ...input, ConsistentRead: true, KeyConditionExpression: '#pk = :scope',
        ExpressionAttributeNames: { '#pk': 'pk' }, ExpressionAttributeValues: { ':scope': { S: manifest.partition } } })
      : new ScanCommand({ ...input, ...expressions, ConsistentRead: false,
        FilterExpression: `begins_with(#pk, :scope) AND ${expressions.FilterExpression}` }));
    const items = result.Items ?? [];
    if (!Array.isArray(items) || !Number.isSafeInteger(result.ScannedCount) || result.Count !== items.length ||
        result.ScannedCount < items.length || result.ScannedCount > input.Limit || (scanned += result.ScannedCount) > 5_000_000)
      error('The dry-run inventory returned inconsistent counts.');
    for (const item of items) {
      const pk = item.pk?.S;
      if (manifest.partition && pk !== manifest.partition) error('The exact player query changed scope.');
      // The retirement queue shares the PLAYER_HISTORY prefix. Its rows are never targets.
      if (partitionPattern.test(pk ?? '')) capture(rows, metadata, item, stagingRow);
      else if (collectorTypes.has(item.entityType?.S) || collectorPattern.test(item.sk?.S ?? ''))
        error('Collector staging had an invalid player partition.');
    }
    const next = result.LastEvaluatedKey && Object.keys(result.LastEvaluatedKey).length ? result.LastEvaluatedKey : null;
    if (next && (typeof next.pk?.S !== 'string' || typeof next.sk?.S !== 'string' ||
        (manifest.partition && next.pk.S !== manifest.partition) ||
        digest(stable(next)) === digest(stable(cursor)))) error('The dry-run inventory continuation did not advance.');
    cursor = next;
    if (pages % 100 === 0) onProgress({ phase: 'inventory', pages, scanned });
  } while (cursor);

  let inspected = 0;
  const record = (tally, verdict, target) => {
    if (typeof verdict.held === 'string' && /^[a-z-]{1,80}$/.test(verdict.held)) {
      if (!Object.hasOwn(held, verdict.held)) held[verdict.held] = empty();
      add(held[verdict.held], tally);
      add(excluded, tally);
    } else {
      if (!/^[a-f0-9]{64}$/.test(verdict.evidence ?? '')) error('Retirement proof did not include a bounded evidence fingerprint.');
      add(eligible, tally);
      candidates.push({
        targetDigest: digest([tally.partition, target.generation]), evidence: verdict.evidence,
        rows: tally.rows, logicalBytes: tally.logicalBytes, counts: tally.counts,
      });
    }
    if (++inspected % 500 === 0) onProgress({ phase: 'authority', inspected, observedRebuilds: rows.size, eligibleRows: eligible.rows });
  };
  const ready = new Map();
  for (const [identifier, tally] of rows) {
    add(observed, tally);
    const target = metadata.get(identifier);
    if (!identifier || tally.counts.invalid) record(tally, { held: 'invalid-staging' });
    else if (!target) record(tally, { held: 'metadata-absent-or-invalid' });
    else {
      if (!ready.has(tally.partition)) ready.set(tally.partition, []);
      ready.get(tally.partition).push({ tally, target });
    }
  }
  for (const player of ready.values()) {
    for (let offset = 0; offset < player.length; offset += 18) {
      const batch = player.slice(offset, offset + 18);
      const verdicts = await inspect({ client, tableName: TableName, targets: batch.map(value => value.target) });
      if (!Array.isArray(verdicts) || verdicts.length !== batch.length) error('Retirement review returned incomplete evidence.');
      for (const [index, { tally, target }] of batch.entries()) record(tally, verdicts[index], target);
    }
  }
  candidates.sort((a, b) => a.targetDigest.localeCompare(b.targetDigest));
  return { version: 1, mode: 'read-only-legacy-retirement', env: manifest.env, tableId: manifest.tableId, worker: manifest.worker,
    startedAt, checkedAt: now(), census: { tableRowsScanned: scanned, pages, playerScoped: Boolean(manifest.partition) },
    observed, eligible, excluded, held, candidateDigest: digest(candidates), candidates };
}

function keyId(value) {
  if (typeof value?.pk?.S !== 'string' || typeof value?.sk?.S !== 'string') error('Unexpected retirement proof key.');
  return JSON.stringify([value.pk.S, value.sk.S]);
}

export function legacyRetirementInspector({ historyRetirementKeys, reviewHistoryRetirement }) {
  return async ({ client, tableName: TableName, targets }) => {
    const publication = historyRetirementKeys(targets[0]).publication, activeKey = keyId(publication);
    const bootstrap = (await client.send(new GetItemCommand({
      TableName, Key: publication, ConsistentRead: true,
    }))).Item ?? null;
    let activeGeneration;
    if (typeof bootstrap?.data?.S === 'string') {
      try {
        const generation = z.uuid().safeParse(JSON.parse(bootstrap.data.S)?.generation);
        if (generation.success) activeGeneration = generation.data;
      } catch {
        // Invalid publication evidence is held by the shared policy.
      }
    }
    const grouped = targets.map(target => historyRetirementKeys(target, activeGeneration));
    if (grouped.some(values => keyId(values.publication) !== activeKey)) error('Retirement proof crossed player scopes.');
    const keys = new Map(grouped.flatMap(values => Object.values(values).map(key => [keyId(key), key])));
    const requested = Array.from(keys.values());
    if (requested.length > 100) error('Retirement proof exceeds the transactional read limit.');
    const response = await client.send(new TransactGetItemsCommand({
      TransactItems: requested.map(Key => ({ Get: { TableName, Key } })),
    }));
    if (!Array.isArray(response.Responses) || response.Responses.length !== requested.length)
      error('Incomplete transactional retirement proof.');
    const rows = new Map(requested.map((key, index) => {
      const item = response.Responses[index].Item ?? null;
      if (item && keyId(item) !== keyId(key)) error('Transactional retirement proof returned an unexpected key.');
      return [keyId(key), item];
    }));
    if (digest(stable(bootstrap)) !== digest(stable(rows.get(activeKey))))
      return targets.map(() => ({ held: 'publication-changed' }));
    return grouped.map((values, index) => {
      const evidence = Object.fromEntries(Object.entries(values).map(([name, key]) => [name, rows.get(keyId(key))]));
      const result = reviewHistoryRetirement(targets[index], 'legacy', evidence);
      return result.eligible ? { evidence: digest(stable(evidence)) } : { held: result.reason };
    });
  };
}

function cli(manifest, service, operation, ...args) {
  const env = { ...process.env, AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off', AWS_MAX_ATTEMPTS: '1',
    AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true', AWS_EC2_METADATA_DISABLED: 'true' };
  for (const name of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN',
    'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN']) delete env[name];
  return JSON.parse(execFileSync('aws', [service, operation, ...args, '--profile', manifest.profile, '--region', region, '--output', 'json'],
    { env, timeout: 15_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

function verify(manifest) {
  const name = `3fc-${manifest.env}-app`;
  return verifyRetirementDryRunBinding(manifest, cli(manifest, 'sts', 'get-caller-identity'),
    cli(manifest, 'dynamodb', 'describe-table', '--table-name', name).Table,
    cli(manifest, 'lambda', 'get-function-configuration', '--function-name', `3fc-${manifest.env}-player-history-worker`, '--query',
      '{FunctionArn:FunctionArn,TableName:Environment.Variables.DYNAMODB_TABLE,CodeSha256:CodeSha256,RevisionId:RevisionId,State:State,LastUpdateStatus:LastUpdateStatus}'));
}

function readOnlyClient(manifest) {
  let units = 0, credentials, next = 0;
  const client = new DynamoDBClient({ region, endpoint: `https://dynamodb.${region}.amazonaws.com`, maxAttempts: 2,
    credentials: async () => {
      if (credentials && credentials.expiration.getTime() > Date.now() + 30_000) return credentials;
      const result = cli(manifest, 'configure', 'export-credentials', '--format', 'process');
      const expiration = new Date(result.Expiration);
      if (result.Version !== 1 || !result.AccessKeyId || !result.SecretAccessKey || !result.SessionToken || !(expiration > new Date()))
        error('Use an authenticated AWS session for the reviewed profile.');
      credentials = { accessKeyId: result.AccessKeyId, secretAccessKey: result.SecretAccessKey, sessionToken: result.SessionToken, expiration };
      return credentials;
    } });
  const TableName = tableArn(manifest.env);
  return {
    async send(command) {
      const transaction = command instanceof TransactGetItemsCommand;
      if (transaction ? !command.input.TransactItems?.length || !command.input.TransactItems.every(item => item.Get?.TableName === TableName) :
        !(command instanceof GetItemCommand || command instanceof ScanCommand || command instanceof QueryCommand) || command.input.TableName !== TableName)
        error('The production dry-run adapter permits only reads on its reviewed table.');
      await delay(Math.max(0, next - Date.now()));
      command.input.ReturnConsumedCapacity = 'TOTAL';
      const result = await client.send(command, { abortSignal: AbortSignal.timeout(12_000) });
      const value = result.ConsumedCapacity;
      const consumed = Array.isArray(value) ? value.reduce((sum, item) => sum + (item.CapacityUnits ?? NaN), 0) : value?.CapacityUnits;
      if (!Number.isFinite(consumed) || consumed < 0 || (units += consumed) > 300_000) error('Read capacity exceeded the dry-run budget.');
      next = Date.now() + Math.ceil(consumed * 1.25);
      return result;
    },
    stats: () => ({ readUnits: units }),
    close: () => client.destroy(),
  };
}

async function assertPrivateOutput(path) {
  const owner = await lstat(dirname(path));
  if (!owner.isDirectory() || (owner.mode & 0o077) !== 0 || owner.uid !== process.getuid())
    error('Use an owned private report directory.');
  const exists = await lstat(path).then(() => true, failure => {
    if (failure.code === 'ENOENT') return false;
    throw failure;
  });
  if (exists) error('Use a new report file.');
}

async function saveReport(path, report) {
  const temporary = `${path}.${randomUUID()}.tmp`, file = await open(temporary, 'wx', 0o600);
  try {
    try { await file.writeFile(JSON.stringify(report, null, 2) + '\n'); await file.sync(); }
    finally { await file.close(); }
    await link(temporary, path);
  } finally { await unlink(temporary); }
}

async function main(args) {
  const { manifestFile, reportFile } = retirementDryRunArguments(args);
  await assertPrivateOutput(reportFile);
  const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestFile, 'utf8')));
  verify(manifest);
  const policy = await import('../api/dist/data/player-history-retirement-policy.js');
  const inspect = legacyRetirementInspector(policy);
  const client = readOnlyClient(manifest);
  try {
    const report = await retirementDryRun({ client, manifest, inspect, stagingRow: policy.historyStagingPrefixRow,
      onProgress: value => process.stderr.write(`${JSON.stringify(value)}\n`) });
    verify(manifest);
    const complete = { ...report, ...client.stats() };
    await saveReport(reportFile, complete);
    const { candidates: privateCandidates, ...summary } = complete;
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } finally { client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2)).catch(failure => {
  const name = /^[A-Za-z0-9_]{1,80}$/.test(failure?.name ?? '') ? failure.name : 'Error';
  const message = failure instanceof RetirementDryRunError ? failure.message : `Retirement dry-run input or AWS read failed (${name}).`;
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
