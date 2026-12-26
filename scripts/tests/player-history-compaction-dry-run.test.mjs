import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { compactionArguments, compactionPage, verifyCompactionBinding } from '../player-history-compaction-dry-run.mjs';

const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const league = 'league', player = 'private-player-identity';
const partition = `PLAYER_HISTORY#${hash(league, player)}`;
const generation = '3598e4be-ac57-4615-8413-91a142a82582';
const latest = 'de0581b1-df0c-4d01-903e-d0daa6df480d';
const tableId = 'd1a97982-022e-4858-ba3f-e57884bd1616';
const revisionId = '820fac1b-eeb6-4d95-a3e7-6051d725dc96';
const codeSha256 = 'a'.repeat(43) + '=';
const calculatedAt = '2026-12-26T00:00:00.000Z';
const leaguePartition = `LEAGUE#${league}`;
const root = `GEN#${hash(generation)}#`, prefix = `${root}COLLECT#`;
const canonicalKey = `${prefix}${'a'.repeat(64)}#CANONICAL#${'b'.repeat(64)}`;
const receiptKey = `${prefix}${'a'.repeat(64)}#RECEIPT#${'0'.repeat(16)}`;
const manifest = { version: 1, env: 'qa', profile: '3fc-agent', tableId, worker: { revisionId, codeSha256 },
  target: { partition, generation } };
const spec = { generation, calculatedAt, context: { leagueId: league, playerId: player, sourceRevision: 'old-source' } };
const oldPublication = { leagueId: league, playerId: player, generation, calculatedAt, sourceRevision: 'old-source' };
const currentPublication = { ...oldPublication, generation: latest, sourceRevision: 'new-source' };
const item = (pk, sk, type, payload) => ({ pk: { S: pk }, sk: { S: sk }, entityType: { S: type }, data: { S: JSON.stringify(payload) } });

function fixture() {
  const rows = new Map();
  const put = (pk, sk, type, payload) => rows.set(`${pk}/${sk}`, item(pk, sk, type, payload));
  const remove = (pk, sk) => rows.delete(`${pk}/${sk}`);
  const get = input => structuredClone(rows.get(`${input.pk.S}/${input.sk.S}`) ?? null);
  put(partition, `${root}META`, 'playerHistoryGeneration', { phase: 'published', spec });
  put(partition, `PUBLICATION#${hash(generation)}`, 'playerHistoryPublicationAudit', oldPublication);
  put(partition, `PUBLICATION#${hash(latest)}`, 'playerHistoryPublicationAudit', currentPublication);
  put(partition, 'PUBLISHED', 'playerHistoryPublication', currentPublication);
  put(partition, canonicalKey, 'playerHistoryCollectionCanonical', { sensitive: 'private-source-payload' });
  put(partition, receiptKey, 'playerHistoryCollectionReceipt', { sensitive: 'private-source-payload' });
  let queries = 0;
  const read = { get, transactGet: keys => keys.map(get), async query(pk, requestedPrefix, after, limit) {
    queries++;
    assert.equal(pk, partition);
    assert.equal(requestedPrefix, prefix);
    assert.equal(limit, 25);
    const matches = [...rows.values()].filter(value => value.pk.S === pk && value.sk.S.startsWith(requestedPrefix) &&
      (!after || value.sk.S > after)).sort((left, right) => left.sk.S < right.sk.S ? -1 : 1);
    const Items = structuredClone(matches.slice(0, 1));
    return { Items, Count: Items.length, ScannedCount: Items.length, ...(matches.length > 1 ?
      { LastEvaluatedKey: { pk: Items[0].pk, sk: Items[0].sk } } : {}) };
  } };
  return { read, put, remove, queries: () => queries };
}

test('observes all pages of typed staging without emitting raw payloads or continuation keys', async () => {
  const { read, put, queries } = fixture();
  put(partition, `${root}COLLECT_SEAL`, 'playerHistoryStagingSeal', { version: 1, leagueId: league, playerId: player, generation, sealedAt: calculatedAt });
  const first = await compactionPage({ read, manifest, now: () => calculatedAt });
  assert.equal(first.report.status, 'partial');
  assert.equal(first.report.sealed, true);
  assert.equal(first.state.after, canonicalKey);
  assert.equal(first.report.logicalBytes > 0, true);
  const second = await compactionPage({ read, manifest, saved: first.state, now: () => calculatedAt });
  assert.equal(second.report.status, 'complete');
  assert.equal(second.report.rows, 2);
  assert.deepEqual(second.report.counts, { raw: 0, resolved: 0, canonical: 1, receipts: 1 });
  assert.doesNotMatch(JSON.stringify(second.report), /private-player-identity|private-source-payload|CANONICAL#|RECEIPT#/);
  const replay = await compactionPage({ read, manifest, saved: second.state, now: () => calculatedAt });
  assert.equal(replay.report.replayed, true);
  assert.equal(replay.report.stagingDigest, second.report.stagingDigest);
  assert.equal(queries(), 2);
});

test('holds current, unaudited, never-published, and durably referenced generations', async () => {
  for (const [change, reason] of [
    [({ put }) => put(partition, 'PUBLISHED', 'playerHistoryPublication', oldPublication), 'current-publication'],
    [({ remove }) => remove(partition, `PUBLICATION#${hash(generation)}`), 'publication-audit-absent'],
    [({ put }) => put(partition, `${root}META`, 'playerHistoryGeneration', { phase: 'collecting', spec }), 'generation-not-published'],
    [({ put }) => put(leaguePartition, `HISTORY_JOB#${hash(player)}`, 'playerHistoryJob', { leagueId: league, playerId: player, status: 'failed', requestedRevision: 'old-source', spec }), 'durable-job-reference'],
    [({ put }) => put(leaguePartition, `HISTORY_COMPARE#${generation}`, 'playerHistoryComparison', { spec, result: null }), 'comparison-reference'],
  ]) {
    const live = fixture();
    change(live);
    const result = await compactionPage({ read: live.read, manifest });
    assert.equal(result.report.status, 'held');
    assert.equal(result.report.reason, reason);
    assert.equal(result.state, null);
    assert.equal(live.queries(), 0);
  }
});

test('rejects a page after publication changes and rejects a continuation after the job changes', async () => {
  const live = fixture();
  const first = await compactionPage({ read: live.read, manifest });
  live.put(leaguePartition, `HISTORY_JOB#${hash(player)}`, 'playerHistoryJob', { leagueId: league, playerId: player, status: 'done', requestedRevision: 'new-source', spec: null });
  await assert.rejects(compactionPage({ read: live.read, manifest, saved: first.state }), /evidence changed/);

  const getPage = live.read.query;
  live.read.query = async (...input) => {
    const response = await getPage(...input);
    live.put(partition, 'PUBLISHED', 'playerHistoryPublication', oldPublication);
    return response;
  };
  await assert.rejects(compactionPage({ read: live.read, manifest }), /changed during the read/);
});

test('rejects a staging type/key mismatch, unsafe continuation and reused table binding', async () => {
  const live = fixture();
  const first = await compactionPage({ read: live.read, manifest });
  await assert.rejects(compactionPage({ read: live.read, manifest: { ...manifest, env: 'prod' }, saved: first.state }), /scope differs/);
  await assert.rejects(compactionPage({ read: live.read, manifest, saved: { ...first.state, after: `${root}META` } }), /outside the staging range/);
  live.put(partition, canonicalKey, 'playerHistoryAward', { value: 1 });
  await assert.rejects(compactionPage({ read: live.read, manifest }), /outside the allowlist/);
});

test('requires both AWS identities to match the manifest and offers only read-only CLI arguments', () => {
  const caller = { Account: '301691475109' };
  const table = { TableArn: 'arn:aws:dynamodb:ap-southeast-2:301691475109:table/3fc-qa-app', TableId: tableId, TableStatus: 'ACTIVE' };
  const worker = { FunctionArn: 'arn:aws:lambda:ap-southeast-2:301691475109:function:3fc-qa-player-history-worker',
    TableName: '3fc-qa-app', CodeSha256: codeSha256, RevisionId: revisionId, State: 'Active', LastUpdateStatus: 'Successful' };
  assert.deepEqual(verifyCompactionBinding(manifest, caller, table, worker), manifest);
  assert.throws(() => verifyCompactionBinding(manifest, { Account: '111111111111' }, table, worker), /differs/);
  assert.throws(() => verifyCompactionBinding(manifest, caller, { ...table, TableId: generation }, worker), /differs/);
  assert.throws(() => verifyCompactionBinding(manifest, caller, table, { ...worker, RevisionId: generation }), /differs/);
  assert.deepEqual(compactionArguments(['--manifest', '/tmp/manifest', '--state', '/tmp/private/state']),
    { manifestFile: '/tmp/manifest', stateFile: '/tmp/private/state' });
  assert.throws(() => compactionArguments(['--manifest', '/tmp/manifest', '--state', '/tmp/private/state', '--apply', 'yes']), /only/);
});
