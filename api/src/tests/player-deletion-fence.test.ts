import assert from 'node:assert/strict';
import test from 'node:test';
import { GetItemCommand } from '@aws-sdk/client-dynamodb';
import { HistoryCoordinator, historyJobKey } from '../data/player-history-coordinator.js';
import { historyKey, type HistoryItem } from '../data/player-history-model.js';
import { identityItem, PlayerIdentityPlanner, retiredPlayerSk, type RetiredPlayer } from '../data/player-identity.js';
import { ThreeFcRepository } from '../data/repository.js';
import type { HistoryQueueReference } from '../history-transport.js';

const table = 'table';
const at = '2026-11-15T00:00:00.000Z';
const playerId = 'accidental-player';
const markerPk = 'PLAYER_IDENTITY_TOMBSTONE';
const markerSk = retiredPlayerSk(playerId);
const ref = { version: 1, kind: 'player', leagueId: 'league', key: historyJobKey(playerId) } satisfies HistoryQueueReference;
const marker: RetiredPlayer = { kind: 'player', ids: [playerId], leagueId: ref.leagueId, retiredAt: at,
  scopeHash: 'a'.repeat(64), fingerprint: 'b'.repeat(64), historyJobKey: ref.key };
const markerItem = (body: RetiredPlayer = marker) => identityItem(markerPk, markerSk, 'playerIdentityTombstone', body, at);
const key = (item: HistoryItem) => JSON.stringify([item.pk?.S, item.sk?.S]);

function fixture(...rows: HistoryItem[]) {
  const records = new Map(rows.map(row => [key(row), row]));
  const client = {
    async send(command: unknown) {
      assert(command instanceof GetItemCommand, 'Only strongly consistent reads are expected');
      assert.equal(command.input.TableName, table);
      assert.equal(command.input.ConsistentRead, true);
      assert(command.input.Key);
      return { Item: structuredClone(records.get(key(command.input.Key))) };
    }
  };
  return { planner: new PlayerIdentityPlanner(client, table),
    repository: new ThreeFcRepository(client, table, { now: () => at }, 'disabled'),
    coordinator: new HistoryCoordinator(client, table, () => at) };
}

test('legacy identity fallback fences root creation against a concurrent retirement', async () => {
  const nickname = 'Legacy player';
  const { planner } = fixture();
  const identity = await planner.resolve(playerId, nickname);
  assert.equal(identity.root.value.displayName, nickname);
  assert.equal(identity.root.item, null);

  const plan = planner.planRevision(identity, at);
  assert.deepEqual(plan.flatMap(action => action.ConditionCheck ? [action.ConditionCheck] : []), [{
    TableName: table, Key: historyKey(markerPk, markerSk),
    ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)'
  }]);
  assert.equal(plan.find(action => action.Put)?.Put?.Item?.entityType?.S, 'playerIdentity');

  const existing = fixture(identityItem(identity.root.pk, identity.root.sk, 'playerIdentity', identity.root.value, at));
  const revision = existing.planner.planRevision(await existing.planner.resolve(playerId), at);
  assert.equal(revision.length, 1);
  assert.equal(revision[0]?.Put?.Item?.entityType?.S, 'playerIdentity');
});

test('a retired player cannot resolve through legacy fallback or be recreated', async () => {
  const { planner, repository } = fixture(markerItem());
  const gone = { code: 'player_deleted', status: 410 };
  await assert.rejects(planner.resolve(playerId), gone);
  await assert.rejects(planner.resolve(playerId, 'Legacy player'), gone);
  await assert.rejects(repository.createPlayer({ playerId, nickname: 'Recreated player' }), gone);
});

test('malformed retirement markers fail closed for identity resolution and queued jobs', async () => {
  for (const invalidMarker of [
    { ...marker, ids: ['different-player'] as [string] },
    { ...marker, historyJobKey: historyJobKey('different-player') },
    { ...marker, fingerprint: 'incomplete' }
  ]) {
    const { planner, coordinator } = fixture(markerItem(invalidMarker));
    const unavailable = { code: 'player_identity_unavailable', status: 503 };
    await assert.rejects(planner.resolve(playerId, 'Legacy player'), unavailable);
    await assert.rejects(coordinator.process(ref), unavailable);
  }
});

test('only a matching committed retirement marker acknowledges a delayed missing player job', async () => {
  const { coordinator } = fixture(markerItem());
  assert.deepEqual(await coordinator.process(ref), { done: true });
  await assert.rejects(coordinator.process({ ...ref, leagueId: 'different-league' }), /Durable player job is missing/);
  await assert.rejects(coordinator.process({ ...ref, key: historyJobKey('different-player') }), /Durable player job is missing/);
  await assert.rejects(fixture().coordinator.process(ref), /Durable player job is missing/);
});
