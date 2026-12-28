import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  legacyRetirementInspector, retirementDryRun, retirementDryRunArguments, verifyRetirementDryRunBinding,
} from '../player-history-retirement-dry-run.mjs';

const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const target = { leagueId: 'private-league-id', playerId: 'private-player-id', generation: '3598e4be-ac57-4615-8413-91a142a82582' };
const latest = 'de0581b1-df0c-4d01-903e-d0daa6df480d';
const other = '820fac1b-eeb6-4d95-a3e7-6051d725dc96';
const partition = `PLAYER_HISTORY#${digest([target.leagueId, target.playerId])}`;
const table = 'arn:aws:dynamodb:ap-southeast-2:301691475109:table/3fc-qa-app';
const manifest = { version: 1, env: 'qa', profile: '3fc-agent', tableId: 'd1a97982-022e-4858-ba3f-e57884bd1616',
  worker: { revisionId: latest, codeSha256: 'a'.repeat(43) + '=' } };
const key = (pk, sk) => ({ pk: { S: pk }, sk: { S: sk } });
const row = (sk, type, value) => ({ ...key(partition, sk), entityType: { S: type }, data: { S: JSON.stringify(value) } });
const root = generation => `GEN#${digest([generation])}#`;
const metadata = generation => row(root(generation) + 'META', 'playerHistoryGeneration', { spec: {
  generation, context: { leagueId: target.leagueId, playerId: target.playerId },
} });
const receipt = generation => row(root(generation) + `COLLECT#${'a'.repeat(64)}#RECEIPT#${'0'.repeat(16)}`,
  'playerHistoryCollectionReceipt', { confidential: 'private-source-payload' });
const raw = generation => row(root(generation) + `COLLECT#${'a'.repeat(64)}#GAME#${'0'.repeat(16)}#RAW#${'1'.repeat(16)}`,
  'playerHistoryCollectionRaw', { confidential: 'private-source-payload' });

test('collects a whole scoped inventory and excludes invalid and referenced generations without emitting raw keys', async () => {
  const staged = [receipt(target.generation), raw(target.generation), receipt(other), receipt(latest)];
  const malformed = { ...staged[3], entityType: { S: 'playerHistoryAward' } };
  const items = [staged[0], staged[1], metadata(target.generation), metadata(other), staged[2], metadata(latest), malformed];
  let pages = 0;
  const client = { async send(command) {
    assert.equal(command.constructor.name, 'QueryCommand');
    assert.equal(command.input.TableName, table);
    assert.equal(command.input.ConsistentRead, true);
    assert.equal(command.input.ExpressionAttributeValues[':scope'].S, partition);
    const slice = ++pages === 1 ? items.slice(0, 3) : items.slice(3);
    return { Items: slice, Count: slice.length, ScannedCount: slice.length, ...(pages === 1 ?
      { LastEvaluatedKey: key(partition, slice.at(-1).sk.S) } : {}) };
  } };
  const stagingRow = (item, pk, prefix) => {
    assert.equal(item.pk.S, pk);
    assert(item.sk.S.startsWith(prefix));
    if (item.entityType.S === 'playerHistoryCollectionReceipt') return { kind: 'receipts', logicalBytes: 1 };
    if (item.entityType.S === 'playerHistoryCollectionRaw') return { kind: 'raw', logicalBytes: 1 };
    return null;
  };
  const result = await retirementDryRun({ client, manifest: { ...manifest, partition }, stagingRow, inspect: async ({ targets }) => {
    assert.deepEqual(targets.map(value => value.generation), [target.generation, other]);
    return [{ evidence: 'b'.repeat(64) }, { held: 'job-reference' }];
  } });
  assert.equal(pages, 2);
  assert.equal(result.observed.rows, 4);
  assert.deepEqual(result.eligible.counts, { raw: 1, resolved: 0, canonical: 0, receipts: 1, invalid: 0 });
  assert.equal(result.eligible.rebuilds, 1);
  assert.equal(result.held['job-reference'].rows, 1);
  assert.equal(result.held['invalid-staging'].rows, 1);
  assert.equal(result.candidates.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /private-|COLLECT#|PLAYER_HISTORY#/);
});

test('binds legacy eligibility to one transaction and holds a publication change', async () => {
  const published = row('PUBLISHED', 'playerHistoryPublication', { generation: latest });
  const stableMeta = metadata(target.generation);
  const keys = (_target, activeGeneration) => ({
    metadata: key(partition, stableMeta.sk.S), publication: key(partition, 'PUBLISHED'),
    ...(activeGeneration ? { publicationAudit: key(partition, 'PUBLICATION#' + activeGeneration) } : {}),
  });
  const inspect = legacyRetirementInspector({
    historyRetirementKeys: keys,
    reviewHistoryRetirement(candidate, mode, proof) {
      assert.deepEqual(candidate, target);
      assert.equal(mode, 'legacy');
      assert.deepEqual(proof, { metadata: stableMeta, publication: published, publicationAudit: null });
      return { eligible: true };
    },
  });
  let changed = false;
  const client = { async send(command) {
    if (command.constructor.name === 'GetItemCommand') {
      assert.equal(command.input.ConsistentRead, true);
      return { Item: published };
    }
    assert.equal(command.constructor.name, 'TransactGetItemsCommand');
    assert.deepEqual(command.input.TransactItems.map(item => item.Get.Key), Object.values(keys(target, latest)));
    return { Responses: [{ Item: stableMeta },
      { Item: changed ? row('PUBLISHED', 'playerHistoryPublication', { generation: other }) : published }, {}] };
  } };
  const matched = await inspect({ client, tableName: table, targets: [target] });
  assert.match(matched[0].evidence, /^[a-f0-9]{64}$/);
  changed = true;
  assert.deepEqual(await inspect({ client, tableName: table, targets: [target] }), [{ held: 'publication-changed' }]);
});

test('requires an exact deployment binding and accepts no write options', () => {
  const caller = { Account: '301691475109' };
  const description = { TableArn: table, TableId: manifest.tableId, TableStatus: 'ACTIVE' };
  const worker = { FunctionArn: 'arn:aws:lambda:ap-southeast-2:301691475109:function:3fc-qa-player-history-worker',
    TableName: '3fc-qa-app', CodeSha256: manifest.worker.codeSha256, RevisionId: latest, State: 'Active', LastUpdateStatus: 'Successful' };
  assert.deepEqual(verifyRetirementDryRunBinding(manifest, caller, description, worker), manifest);
  assert.throws(() => verifyRetirementDryRunBinding(manifest, caller, description, { ...worker, RevisionId: other }), /reviewed/);
  assert.deepEqual(retirementDryRunArguments(['--manifest', '/tmp/manifest', '--report', '/tmp/private/report']),
    { manifestFile: '/tmp/manifest', reportFile: '/tmp/private/report' });
  assert.throws(() => retirementDryRunArguments(['--manifest', '/tmp/manifest', '--apply', 'yes']), /manifest and --report/);
});
