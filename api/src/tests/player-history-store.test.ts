import assert from 'node:assert/strict';
import test from 'node:test';
import { GetItemCommand, QueryCommand, TransactWriteItemsCommand, type TransactWriteItem } from '@aws-sdk/client-dynamodb';
import { PlayerHistoryStore, type HistoryCollector } from '../data/player-history-store.js';
import { historyHash, historyKey, historyPartition, historyRow, type HistoryGeneration, type HistoryItem } from '../data/player-history-model.js';
import { historyStagingSealSk, sealHistoryStaging } from '../data/player-history-staging.js';
import type { MatchFacts } from '../achievements/evaluate.js';

const player = 'canonical/player';
const lookup = (item: HistoryItem): string => JSON.stringify([item.pk!.S, item.sk!.S]);
function fixture() {
  const items = new Map<string, HistoryItem>();
  const source = historyRow('LEAGUE#league', 'HISTORY_SOURCE', 'historySource', { revision: 'source-1' });
  items.set(lookup(source), source);
  let fail: ((actions: TransactWriteItem[]) => boolean) | null = null;
  let loseAck: ((actions: TransactWriteItem[]) => boolean) | null = null;
  let beforeRead: ((key: HistoryItem) => Promise<void>) | null = null;
  const transactions: TransactWriteItem[][] = [];
  const queries: QueryCommand['input'][] = [];
  const client = { async send(command: unknown) {
    if (command instanceof GetItemCommand) {
      assert.equal(command.input.ConsistentRead, true);
      if (beforeRead) await beforeRead(command.input.Key!);
      const item = items.get(lookup(command.input.Key!));
      return item ? { Item: structuredClone(item) } : {};
    }
    if (command instanceof QueryCommand) {
      queries.push(command.input);
      assert.equal(command.input.ConsistentRead, true);
      assert(Number.isInteger(command.input.Limit) && command.input.Limit! <= 20);
      assert.equal(command.input.IndexName, undefined);
      const pk = command.input.ExpressionAttributeValues![':pk'].S!, prefix = command.input.ExpressionAttributeValues![':prefix'].S!;
      const last = command.input.ExclusiveStartKey?.sk.S, ascending = command.input.ScanIndexForward !== false;
      const rows = [...items.values()].filter(row => row.pk.S === pk && row.sk.S!.startsWith(prefix) &&
        (!last || (ascending ? row.sk.S! > last : row.sk.S! < last)))
        .sort((a, b) => (a.sk.S! < b.sk.S! ? -1 : a.sk.S! > b.sk.S! ? 1 : 0) * (ascending ? 1 : -1));
      const page = rows.slice(0, command.input.Limit);
      return { Items: structuredClone(page), ...(rows.length > page.length ? {
        LastEvaluatedKey: historyKey(pk, page[page.length - 1].sk.S!) } : {}) };
    }
    assert(command instanceof TransactWriteItemsCommand, 'store performs only bounded reads and transactions');
    const actions = command.input.TransactItems!;
    transactions.push(structuredClone(actions));
    assert(actions.length <= 100);
    assert(Buffer.byteLength(JSON.stringify(actions)) <= 3_500_000);
    if (fail?.(actions)) throw new Error('injected staging failure');
    const conditions = actions.map(action => {
      const op = action.Put ?? action.ConditionCheck!;
      const key = action.Put?.Item ?? action.ConditionCheck!.Key;
      assert(key);
      const prior = items.get(lookup(key));
      const expression = op.ConditionExpression;
      if (expression === undefined && action.Put?.Item?.entityType.S === 'playerHistorySummary') return true;
      if (expression === 'attribute_not_exists(pk)' || expression === 'attribute_not_exists(pk) AND attribute_not_exists(sk)') return !prior;
      if (expression === 'attribute_not_exists(pk) OR #data = :same') return !prior || prior.data.S === op.ExpressionAttributeValues![':same'].S;
      if (expression === '#data = :expected') return prior?.data.S === op.ExpressionAttributeValues![':expected'].S;
      if (expression === '#data = :data AND #type = :type')
        return prior?.data.S === op.ExpressionAttributeValues![':data'].S && prior?.entityType.S === op.ExpressionAttributeValues![':type'].S;
      assert.fail(`unrecognised condition ${expression}`);
    });
    if (conditions.some(value => !value)) throw Object.assign(new Error('conditional failure'), {
      name: 'TransactionCanceledException', CancellationReasons: conditions.map(value => ({ Code: value ? 'None' : 'ConditionalCheckFailed' })) });
    for (const action of actions) if (action.Put) {
      assert(action.Put.Item);
      items.set(lookup(action.Put.Item), structuredClone(action.Put.Item));
    }
    if (loseAck?.(actions)) throw new Error('injected lost transaction acknowledgement');
    return {};
  } };
  const spec = (generation = 'generation-1'): HistoryGeneration => ({ generation, calculatedAt: '2026-03-01T00:00:00.000Z',
    context: { leagueId: 'league', playerId: player, members: [player], displayName: 'Player', sourceRevision: 'source-1',
      identityWriteVersion: 'identity-1', identityEpoch: 'epoch-1', checks: [{ ConditionCheck: { TableName: 'fixture',
        Key: historyKey('LEAGUE#league', 'HISTORY_SOURCE'), ConditionExpression: '#data = :expected',
        ExpressionAttributeNames: { '#data': 'data' }, ExpressionAttributeValues: { ':expected': source.data } } }] } });
  const ownerFor = (spec: HistoryGeneration): HistoryItem => {
    const { leagueId, playerId } = spec.context;
    const owner = historyRow(`LEAGUE#${leagueId}`, `HISTORY_COMPARE#${spec.generation}`, 'playerHistoryComparison',
      { version: 1, leagueId, playerId, spec, result: null });
    if (!items.has(lookup(owner))) items.set(lookup(owner), owner);
    return owner;
  };
  return { client, store: new PlayerHistoryStore(client, 'fixture'), items, transactions, queries, spec, ownerFor,
    beforeRead: (callback: ((key: HistoryItem) => Promise<void>) | null) => { beforeRead = callback; },
    failWhen: (predicate: ((actions: TransactWriteItem[]) => boolean) | null) => { fail = predicate; },
    loseAckWhen: (predicate: ((actions: TransactWriteItem[]) => boolean) | null) => { loseAck = predicate; },
    changeSource() { items.set(lookup(source), historyRow('LEAGUE#league', 'HISTORY_SOURCE', 'historySource', { revision: 'source-2' })); } };
}
function facts(number: number, seasonId = 'winter', goals = 1): MatchFacts {
  const day = `2026-01-${String(number).padStart(2, '0')}`;
  return { gameId: `game-${number}`, leagueId: 'league', seasonId, sourceRevision: 'source-1',
    kickoffAt: `${day}T10:00:00.000Z`, finishedAt: `${day}T11:10:00.000Z`, thirdLengthMinutes: 20,
    thirdEndsSeconds: [1200, 1200, 1200], roster: [{ playerId: player, teamId: 'red' }],
    goals: Array.from({ length: goals }, (_, index) => ({ eventId: `goal-${index}`, scorerPlayerId: player,
      assistPlayerIds: [], scoringTeamId: 'red', concedingTeamId: 'blue', ownGoal: false,
      third: 1, elapsedSeconds: 300 + index, createdAt: `${day}T10:10:00.000Z`, timing: 'live' })) };
}
function collector(matches: MatchFacts[]): HistoryCollector {
  return async ({ cursor, limit }) => {
    const offset = cursor === null ? 0 : Number(cursor);
    return { matches: matches.slice(offset, offset + limit), cursor: offset + limit < matches.length ? String(offset + limit) : null };
  };
}
async function complete({ store, ownerFor }: ReturnType<typeof fixture>, spec: HistoryGeneration, matches: MatchFacts[]) {
  const owner = ownerFor(spec);
  let status = await store.beginGeneration(spec, owner);
  while (status.phase === 'collecting') status = await store.collectNext(spec, owner, collector(matches));
  // The final empty facts query is the persisted exhaustion proof.
  for (let index = 0; index <= matches.length; index++) await store.evaluateNext(spec, owner);
  await store.markComplete(spec, owner);
}

test('completion cannot be asserted before persisted collection and evaluation exhaustion', async () => {
  const f = fixture(), spec = f.spec();
  await f.store.beginGeneration(spec, f.ownerFor(spec));
  await assert.rejects(f.store.markComplete(spec, f.ownerFor(spec)), /checkpoints/);
  await assert.rejects(f.store.publish(spec, f.ownerFor(spec)), /coverage/);
  await assert.rejects(f.store.evaluateNext(spec, f.ownerFor(spec)), /Collection coverage/);
  await f.store.collectNext(spec, f.ownerFor(spec), collector([facts(1)]));
  await assert.rejects(f.store.markComplete(spec, f.ownerFor(spec)), /checkpoints/);
  await f.store.evaluateNext(spec, f.ownerFor(spec));
  await assert.rejects(f.store.markComplete(spec, f.ownerFor(spec)), /checkpoints/, 'one evaluated row is not proof there are no more rows');
  await f.store.evaluateNext(spec, f.ownerFor(spec));
  await f.store.markComplete(spec, f.ownerFor(spec));
  assert.equal((await f.store.publish(spec, f.ownerFor(spec))).generation, spec.generation);
});

test('verified empty history publishes explicit zero while absent publication remains unavailable', async () => {
  const f = fixture(), spec = f.spec();
  assert.equal(await f.store.getSummary('league', player, { scope: 'career', seasonId: null }), null);
  await complete(f, spec, []);
  const publication = await f.store.publish(spec, f.ownerFor(spec));
  assert.equal(publication.latest, null); assert.deepEqual(publication.seasons, []);
  assert.equal((await f.store.getSummary('league', player, { scope: 'career', seasonId: null }))?.state.totals.played, 0);
  assert.deepEqual(await f.store.pageMatches({ leagueId: 'league', playerId: player }), { items: [], cursor: null });
});

test('ordered finish appends once and paginates both old and new appearances without rewriting earlier rows', async () => {
  const f = fixture(), spec = f.spec();
  await complete(f, spec, [facts(1), facts(2, 'spring')]);
  const predecessor = await f.store.publish(spec, f.ownerFor(spec));
  const season = { leagueId: 'league', playerId: player, seasonId: 'winter', limit: 1 };
  const career = { leagueId: 'league', playerId: player, limit: 1 };
  const oldCursor = (await f.store.pageMatches(career))!.cursor!;
  const oldRows = new Map([...f.items].filter(([, row]) => row.sk.S !== 'PUBLISHED' && row.sk.S !== 'HISTORY_SOURCE'));
  const source = historyRow('LEAGUE#league', 'HISTORY_SOURCE', 'historySource', { revision: 'source-2' });
  const context = { ...spec.context, sourceRevision: 'source-2', checks: [{ ConditionCheck: {
    ...spec.context.checks[0].ConditionCheck!, ExpressionAttributeValues: { ':expected': source.data }
  } }] };
  f.changeSource();
  const input = { context, predecessor, calculatedAt: spec.calculatedAt, facts: { ...facts(3), sourceRevision: 'source-2' }, actions: [] };
  assert.equal(await f.store.appendFinishedGame({ ...input, facts: { ...facts(1), sourceRevision: 'source-2' } }), false);
  const publishes = (actions: TransactWriteItem[]) => actions.some(action => action.Put?.Item?.sk.S === 'PUBLISHED');
  f.loseAckWhen(publishes);
  await assert.rejects(f.store.appendFinishedGame(input), /lost transaction acknowledgement/);
  f.loseAckWhen(null);
  await assert.rejects(f.store.appendFinishedGame(input), /History changed/);
  const publication = (await f.store.getPublication('league', player))!;
  assert.equal(publication.previousGeneration, spec.generation);
  assert.equal(publication.projectionGeneration, spec.generation);
  for (const [key, row] of oldRows) assert.deepEqual(f.items.get(key), row);
  assert.equal([...f.items.values()].filter(row => row.entityType.S === 'playerHistorySeasonAppearance').length, 1);
  await assert.rejects(f.store.pageMatches({ ...career, cursor: oldCursor }), /continuation/);
  const page = (await f.store.pageMatches(season))!;
  assert.deepEqual(page.items.map(match => match.gameId), ['game-3']);
  assert.deepEqual((await f.store.pageMatches({ ...season, cursor: page.cursor! }))!.items.map(match => match.gameId), ['game-1']);
  const spring = await f.store.getSummary('league', player, { scope: 'season', seasonId: 'spring' });
  const winter = await f.store.getSummary('league', player, { scope: 'season', seasonId: 'winter' });
  const updated = await f.store.getSummary('league', player, { scope: 'career', seasonId: null });
  assert.equal(spring?.state.totals.played, 1);
  assert.equal(winter?.state.totals.played, 2);
  assert.equal(updated?.state.totals.played, 3);
});

test('all members must be exhausted and source order is rebuilt chronologically for evaluation', async () => {
  const f = fixture(), spec = f.spec(); spec.context.members.push('alias');
  await f.store.beginGeneration(spec, f.ownerFor(spec));
  const read: HistoryCollector = async ({ memberId }) => ({ matches: [facts(memberId === player ? 2 : 1)], cursor: null });
  assert.equal((await f.store.collectNext(spec, f.ownerFor(spec), read)).phase, 'collecting');
  await assert.rejects(f.store.markComplete(spec, f.ownerFor(spec)));
  assert.equal((await f.store.collectNext(spec, f.ownerFor(spec), read)).phase, 'evaluating');
  for (let index = 0; index < 3; index++) await f.store.evaluateNext(spec, f.ownerFor(spec));
  await f.store.markComplete(spec, f.ownerFor(spec)); await f.store.publish(spec, f.ownerFor(spec));
  const summary = await f.store.getSummary('league', player, { scope: 'career', seasonId: null });
  assert.equal(summary?.state.totals.played, 2);
  assert.equal(summary?.state.highest.goal?.gameId, 'game-1', 'the earlier alias match earned the first milestone');
});

test('collection refuses duplicate canonical matches across pages and cannot replace immutable facts', async () => {
  const f = fixture(), spec = f.spec();
  await f.store.beginGeneration(spec, f.ownerFor(spec));
  await f.store.collectNext(spec, f.ownerFor(spec), async () => ({ matches: [facts(1)], cursor: 'next' }));
  await assert.rejects(f.store.collectNext(spec, f.ownerFor(spec), async () => ({ matches: [facts(1)], cursor: null })), /History changed/);
  await assert.rejects(f.store.markComplete(spec, f.ownerFor(spec)));
  const inconsistent = { ...spec, context: { ...spec.context, sourceRevision: 'replacement' } };
  await assert.rejects(f.store.beginGeneration(inconsistent, f.ownerFor(inconsistent)), /Malformed/);
});

test('collection rejects mismatched source revision and non-progressing source cursors', async () => {
  const f = fixture(), spec = f.spec();
  await f.store.beginGeneration(spec, f.ownerFor(spec));
  await assert.rejects(f.store.collectNext(spec, f.ownerFor(spec), collector([{ ...facts(1), sourceRevision: 'stale-source' }])), /crosses scope/);
  await f.store.collectNext(spec, f.ownerFor(spec), async () => ({ matches: [], cursor: 'page-2' }));
  await assert.rejects(f.store.collectNext(spec, f.ownerFor(spec), async () => ({ matches: [], cursor: 'page-2' })), /Invalid authoritative/);
  await assert.rejects(f.store.markComplete(spec, f.ownerFor(spec)));
});

test('a changed source fence or previous published pointer prevents stale publication atomically', async () => {
  const f = fixture(), one = f.spec('one'), two = f.spec('two');
  await complete(f, one, [facts(1)]); await complete(f, two, [facts(2)]);
  await f.store.publish(one, f.ownerFor(one));
  await assert.rejects(f.store.publish(two, f.ownerFor(two)), /History changed/);
  assert.equal((await f.store.getPublication('league', player))?.generation, 'one');
  const three = f.spec('three'); await complete(f, three, [facts(3)]);
  f.changeSource();
  await assert.rejects(f.store.publish(three, f.ownerFor(three)), /History changed/);
  assert.equal((await f.store.getPublication('league', player))?.generation, 'one');
  const audits = [...f.items.values()].filter(item => item.entityType.S === 'playerHistoryPublicationAudit');
  assert.equal(audits.length, 1, 'failed publications cannot append audit or move pointer');
});

test('a stale owner cannot create, stage, or publish a rebuild without a closure marker', async () => {
  const f = fixture(), spec = f.spec();
  const ownerSk = `HISTORY_JOB#${historyHash(player)}`;
  const job = { version: 1, leagueId: 'league', playerId: player, status: 'pending',
    requestedRevision: spec.context.sourceRevision, spec, updatedAt: spec.calculatedAt };
  const owner = historyRow('LEAGUE#league', ownerSk, 'playerHistoryJob', job), ownerKey = lookup(owner);
  const pk = historyPartition('league', player);
  const meta = lookup(historyKey(pk, `GEN#${historyHash(spec.generation)}#META`));
  const replacement = historyRow('LEAGUE#league', ownerSk, 'playerHistoryJob', { ...job, spec: f.spec('replacement') });
  f.items.set(ownerKey, replacement);
  await assert.rejects(f.store.beginGeneration(spec, owner), { code: 'history_changed' });
  assert(!f.items.has(meta));
  assert(!f.items.has(lookup(historyKey(pk, historyStagingSealSk(spec.generation)))));

  f.items.set(ownerKey, owner);
  await f.store.beginGeneration(spec, owner);
  const checkpoint = f.items.get(meta);
  await assert.rejects(f.store.collectNext(spec, owner, async () => {
    f.items.set(ownerKey, replacement);
    return { matches: [facts(1)], cursor: null };
  }), { code: 'history_changed' });
  assert.deepEqual(f.items.get(meta), checkpoint);
  assert(![...f.items.values()].some(row => row.entityType.S === 'playerHistoryFact'));

  f.items.set(ownerKey, owner);
  await f.store.collectNext(spec, owner, collector([facts(1)]));
  await f.store.evaluateNext(spec, owner);
  await f.store.evaluateNext(spec, owner);
  await f.store.markComplete(spec, owner);
  f.items.set(ownerKey, historyRow('LEAGUE#league', ownerSk, 'playerHistoryJob', { ...job, status: 'done' }));
  await assert.rejects(f.store.publish(spec, owner), { code: 'history_changed' });
  assert.equal(await f.store.getPublication('league', player), null);
});

test('a reader retries when displaced metadata disappears after reading the old publication', async () => {
  const f = fixture(), old = f.spec('old'), next = f.spec('next');
  await complete(f, old, [facts(1)]);
  await f.store.publish(old, f.ownerFor(old));
  await complete(f, next, [facts(2)]);
  const scope = { scope: 'career', seasonId: null } as const;
  const pk = historyPartition('league', player);
  const oldMetadata = lookup(historyKey(pk, `GEN#${historyHash(old.generation)}#META`));
  f.beforeRead(async key => {
    if (lookup(key) !== oldMetadata) return;
    f.beforeRead(null);
    await f.store.publish(next, f.ownerFor(next));
    f.items.delete(oldMetadata);
  });
  await assert.rejects(f.store.getSummary('league', player, scope), { code: 'history_changed' });
  assert.equal((await f.store.getSummary('league', player, scope))?.state.totals.played, 1);
  const matches = await f.store.pageMatches({ leagueId: 'league', playerId: player });
  assert.deepEqual(matches?.items.map(match => match.gameId), ['game-2']);
  f.items.delete(lookup(historyKey(pk, `GEN#${historyHash(next.generation)}#META`)));
  await assert.rejects(f.store.getSummary('league', player, scope), { code: 'history_unavailable' });
});

test('revocation and reinstatement preserve the live award identity and earned game', async () => {
  const f = fixture(), one = f.spec('one');
  await complete(f, one, [facts(1)]); await f.store.publish(one, f.ownerFor(one));
  const first = await f.store.pageAwards({ leagueId: 'league', playerId: player, scope: { scope: 'career', seasonId: null } });
  const award = first!.items.find(value => value.achievementId === 'goal')!;
  const two = f.spec('two'); await complete(f, two, [facts(1, 'winter', 0)]); await f.store.publish(two, f.ownerFor(two));
  assert.equal((await f.store.pageAwards({ leagueId: 'league', playerId: player, scope: { scope: 'career', seasonId: null } }))!.items.some(value => value.achievementId === 'goal'), false);
  const three = f.spec('three'); await complete(f, three, [facts(1)]); await f.store.publish(three, f.ownerFor(three));
  const restored = (await f.store.pageAwards({ leagueId: 'league', playerId: player, scope: { scope: 'career', seasonId: null } }))!.items.find(value => value.achievementId === 'goal')!;
  assert.equal(restored.id, award.id);
  assert.equal(restored.earnedAt, award.earnedAt);
  assert.equal(restored.gameId, award.gameId);
  assert.equal((await f.store.getPublication('league', player))?.previousGeneration, 'two');
  assert.equal([...f.items.values()].filter(item => item.entityType.S === 'playerHistoryPublicationAudit').length, 3);
  assert.equal([...f.items.values()].some(item => 'ttlEpoch' in item), false);
});

test('only superseded published staging can be sealed and sealed generations cannot be recreated', async () => {
  const f = fixture(), before = f.spec('before'), after = f.spec('after');
  const target = { leagueId: 'league', playerId: player, generation: before.generation };
  const at = '2026-04-01T00:00:00.000Z', pk = historyPartition('league', player);
  const sealKey = lookup(historyKey(pk, historyStagingSealSk(before.generation)));
  const seals = (actions: TransactWriteItem[]) => actions.some(action => action.Put?.Item?.entityType.S === 'playerHistoryStagingSeal');
  await complete(f, before, [facts(1)]);
  await assert.rejects(sealHistoryStaging(f.client, 'fixture', target, at), /eligibility evidence/);
  await f.store.publish(before, f.ownerFor(before));
  await assert.rejects(sealHistoryStaging(f.client, 'fixture', target, at), /superseded/);
  await complete(f, after, [facts(2)]); await f.store.publish(after, f.ownerFor(after));
  f.items.delete(lookup(f.ownerFor(before)));

  const activeAuditKey = lookup(historyKey(pk, `PUBLICATION#${historyHash(after.generation)}`));
  const activeAudit = f.items.get(activeAuditKey)!;
  f.items.delete(activeAuditKey);
  await assert.rejects(sealHistoryStaging(f.client, 'fixture', target, at), /eligibility evidence/);
  f.items.set(activeAuditKey, activeAudit);

  const job = historyRow('LEAGUE#league', `HISTORY_JOB#${historyHash(player)}`, 'playerHistoryJob',
    { leagueId: 'league', playerId: player, status: 'failed', requestedRevision: before.context.sourceRevision, spec: before });
  f.items.set(lookup(job), job);
  await assert.rejects(sealHistoryStaging(f.client, 'fixture', target, at), /recovery reference/);
  f.items.delete(lookup(job));
  const comparison = historyRow('LEAGUE#league', 'HISTORY_COMPARE#before', 'playerHistoryComparison', { result: null });
  f.items.set(lookup(comparison), comparison);
  await assert.rejects(sealHistoryStaging(f.client, 'fixture', target, at), /comparison reference/);
  f.items.delete(lookup(comparison));
  assert.equal(f.items.has(sealKey), false);

  f.loseAckWhen(seals);
  const saved = await sealHistoryStaging(f.client, 'fixture', target, at);
  assert.deepEqual(saved, { ...target, version: 1, sealedAt: at });
  assert.deepEqual(await sealHistoryStaging(f.client, 'fixture', target, '2026-04-02T00:00:00.000Z'), saved);
  assert.equal(f.transactions.filter(seals).length, 1);
  assert.equal((await f.store.getPublication('league', player))?.generation, after.generation);
  assert(f.items.has(lookup(historyKey(pk, `PUBLICATION#${historyHash(before.generation)}`))));
  assert(f.items.delete(lookup(historyKey(pk, `GEN#${historyHash(before.generation)}#META`))));
  await assert.rejects(f.store.beginGeneration(before, f.ownerFor(before)), /History changed/);
});

test('the seal transaction rechecks recovery references that change after its reads', async () => {
  const f = fixture(), before = f.spec('before'), after = f.spec('after');
  await complete(f, before, []); await f.store.publish(before, f.ownerFor(before));
  await complete(f, after, []); await f.store.publish(after, f.ownerFor(after));
  f.items.delete(lookup(f.ownerFor(before)));
  const pk = historyPartition('league', player);
  f.failWhen(actions => {
    if (actions.some(action => action.Put?.Item?.entityType.S === 'playerHistoryStagingSeal')) {
      const job = historyRow('LEAGUE#league', `HISTORY_JOB#${historyHash(player)}`, 'playerHistoryJob',
        { leagueId: 'league', playerId: player, status: 'pending', requestedRevision: before.context.sourceRevision, spec: before });
      f.items.set(lookup(job), job);
    }
    return false;
  });
  await assert.rejects(sealHistoryStaging(f.client, 'fixture',
    { leagueId: 'league', playerId: player, generation: before.generation }, '2026-04-01T00:00:00.000Z'), /conditional failure/);
  assert.equal(f.items.has(lookup(historyKey(pk, historyStagingSealSk(before.generation)))), false);
});

test('public history is bounded newest-first, season-indexed and rejects cross-scope or stale continuations', async () => {
  const f = fixture(), spec = f.spec();
  await complete(f, spec, Array.from({ length: 23 }, (_, index) => facts(index + 1, index % 2 ? 'summer' : 'winter')));
  await f.store.publish(spec, f.ownerFor(spec));
  const first = await f.store.pageMatches({ leagueId: 'league', playerId: player });
  assert.equal(first!.items.length, 20); assert.equal(first!.items[0].gameId, 'game-23'); assert(first!.cursor);
  const second = await f.store.pageMatches({ leagueId: 'league', playerId: player, cursor: first!.cursor! });
  assert.deepEqual(second!.items.map(value => value.gameId), ['game-3', 'game-2', 'game-1']);
  assert.equal(second!.cursor, null);
  const season = await f.store.pageMatches({ leagueId: 'league', playerId: player, seasonId: 'summer' });
  assert.equal(season!.items.length, 11); assert(season!.items.every(value => value.seasonId === 'summer'));
  await assert.rejects(f.store.pageMatches({ leagueId: 'league', playerId: player, seasonId: 'summer', cursor: first!.cursor! }), /continuation/);
  await assert.rejects(f.store.pageAwards({ leagueId: 'league', playerId: player, scope: { scope: 'career', seasonId: null }, cursor: first!.cursor! }), /continuation/);
  await assert.rejects(f.store.pageMatches({ leagueId: 'other', playerId: player, cursor: first!.cursor! }), /continuation/);
  await assert.rejects(f.store.pageMatches({ leagueId: 'league', playerId: player, cursor: 'not-json' }), /continuation/);
  const next = f.spec('next'); await complete(f, next, [facts(1)]); await f.store.publish(next, f.ownerFor(next));
  await assert.rejects(f.store.pageMatches({ leagueId: 'league', playerId: player, cursor: first!.cursor! }), /continuation/);
  assert(f.queries.some(query => query.ScanIndexForward === false && query.ExpressionAttributeValues![':prefix'].S!.includes('SEASON#')));
});

test('partial award staging does not advance evaluation and retries preserve all milestones', async () => {
  const f = fixture(), spec = f.spec();
  const game = facts(1, 'winter', 60);
  game.goals = game.goals.map(goal => ({ ...goal, ownGoal: true, scoringTeamId: null, concedingTeamId: 'red' }));
  await f.store.beginGeneration(spec, f.ownerFor(spec)); await f.store.collectNext(spec, f.ownerFor(spec), collector([game]));
  let awardChunks = 0;
  f.failWhen(actions => actions.some(action => action.Put?.Item?.entityType.S === 'playerHistoryAward') && ++awardChunks === 2);
  await assert.rejects(f.store.evaluateNext(spec, f.ownerFor(spec)), /injected staging failure/);
  await assert.rejects(f.store.markComplete(spec, f.ownerFor(spec)));
  f.failWhen(null);
  await f.store.evaluateNext(spec, f.ownerFor(spec)); await f.store.evaluateNext(spec, f.ownerFor(spec)); await f.store.markComplete(spec, f.ownerFor(spec)); await f.store.publish(spec, f.ownerFor(spec));
  const awards: string[] = []; let cursor: string | undefined;
  do {
    const page = await f.store.pageAwards({ leagueId: 'league', playerId: player, scope: { scope: 'career', seasonId: null }, cursor });
    awards.push(...page!.items.filter(value => value.achievementId === 'own-goal').map(value => value.id));
    cursor = page!.cursor ?? undefined;
  } while (cursor);
  assert.equal(awards.length, 60); assert.equal(new Set(awards).size, 60);
  assert.equal((await f.store.getSummary('league', player, { scope: 'career', seasonId: null }))?.state.totals.played, 1);
  assert(f.transactions.every(actions => actions.length <= 100));
});

test('unassigned registrations advance evaluation without adding an appearance or breaking runs', async () => {
  const f = fixture(), spec = f.spec();
  const missed = { ...facts(2), roster: [], goals: [] };
  await complete(f, spec, [facts(1), missed, facts(3)]); await f.store.publish(spec, f.ownerFor(spec));
  const summary = await f.store.getSummary('league', player, { scope: 'career', seasonId: null });
  assert.equal(summary!.state.totals.played, 2); assert.equal(summary!.state.runs['on-fire'], 2);
  assert.deepEqual((await f.store.pageMatches({ leagueId: 'league', playerId: player }))!.items.map(value => value.gameId), ['game-3', 'game-1']);
  assert.equal(historyPartition('league', player).startsWith('PLAYER_HISTORY#'), true);
});

for (const compact of [false, true]) {
  test(`concurrent evaluation of a ${compact ? 'compact' : 'legacy'} checkpoint advances once`, async () => {
    const f = fixture(), spec = f.spec(), store = new PlayerHistoryStore(f.client, 'fixture', compact);
    await store.beginGeneration(spec, f.ownerFor(spec)); await store.collectNext(spec, f.ownerFor(spec), collector([facts(1)]));
    const results = await Promise.allSettled([store.evaluateNext(spec, f.ownerFor(spec)), store.evaluateNext(spec, f.ownerFor(spec))]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = results.find(result => result.status === 'rejected');
    assert(rejected?.status === 'rejected'); assert.equal(rejected.reason.code, 'history_changed');
    await store.evaluateNext(spec, f.ownerFor(spec)); await store.markComplete(spec, f.ownerFor(spec)); await store.publish(spec, f.ownerFor(spec));
    const summary = await store.getSummary('league', player, { scope: 'career', seasonId: null });
    assert.equal(summary!.state.totals.played, 1); assert.equal(summary!.state.totals.goals, 1);
    const awards = (await store.pageAwards({ leagueId: 'league', playerId: player, scope: { scope: 'career', seasonId: null } }))!.items;
    assert.equal(awards.filter(value => value.achievementId === 'goal').length, 1);
  });
}

test('lost acknowledgements resume from committed collection and evaluation checkpoints', async () => {
  const f = fixture(), spec = f.spec();
  await f.store.beginGeneration(spec, f.ownerFor(spec));
  const losesPhase = (phase: string, evaluated: number) => (actions: TransactWriteItem[]) => actions.some(action => {
    const item = action.Put?.Item;
    if (item?.entityType.S !== 'playerHistoryGeneration') return false;
    const record = JSON.parse(item.data.S!);
    return record.phase === phase && record.evaluated === evaluated;
  });
  f.loseAckWhen(losesPhase('evaluating', 0));
  await assert.rejects(f.store.collectNext(spec, f.ownerFor(spec), collector([facts(1), facts(2)])), /lost transaction acknowledgement/);
  f.loseAckWhen(null);
  assert.equal((await f.store.collectNext(spec, f.ownerFor(spec), async () => assert.fail('committed page must not be collected again'))).phase, 'evaluating');
  f.loseAckWhen(losesPhase('evaluating', 1));
  await assert.rejects(f.store.evaluateNext(spec, f.ownerFor(spec)), /lost transaction acknowledgement/);
  f.loseAckWhen(null);
  await f.store.evaluateNext(spec, f.ownerFor(spec)); await f.store.evaluateNext(spec, f.ownerFor(spec)); await f.store.markComplete(spec, f.ownerFor(spec)); await f.store.publish(spec, f.ownerFor(spec));
  assert.equal((await f.store.getSummary('league', player, { scope: 'career', seasonId: null }))!.state.totals.played, 2);
  assert.deepEqual((await f.store.pageMatches({ leagueId: 'league', playerId: player }))!.items.map(value => value.gameId), ['game-2', 'game-1']);
});

test('compact rebuild resumes after a lost checkpoint response and keeps exactly one state per scope', async () => {
  const f = fixture(), spec = f.spec(), writer = new PlayerHistoryStore(f.client, 'fixture', true);
  const matches = [facts(1, 'winter', 8), facts(2, 'spring'), facts(3)];
  await writer.beginGeneration(spec, f.ownerFor(spec));
  // Turning off new compact writes must leave started generations resumable.
  const store = f.store;
  await store.collectNext(spec, f.ownerFor(spec), collector(matches));
  const rows = (entityType: string) => [...f.items.values()].filter(item => item.entityType.S === entityType);
  for (const row of rows('playerHistoryFact')) {
    const { facts, collectionVersion } = JSON.parse(row.data.S!);
    const guard = rows('playerHistoryFactIdentity').find(item => item.sk.S!.endsWith(`#GAME#${historyHash(facts.gameId)}`))!;
    assert.deepEqual(JSON.parse(guard.data.S!), { version: 2, gameId: facts.gameId,
      orderKey: row.sk.S!.split('#FACT#')[1], collectionVersion, factDigest: historyHash(row.data.S!) });
  }
  const stateKeys = () => rows('playerHistorySummary').map(row => row.sk.S).sort();
  const [career] = stateKeys();
  f.loseAckWhen(actions => actions.filter(action => action.Put?.Item?.entityType.S === 'playerHistorySummary').length === 2);
  await assert.rejects(store.evaluateNext(spec, f.ownerFor(spec)), /lost transaction acknowledgement/);
  assert.equal(stateKeys().length, 2);
  f.loseAckWhen(null);
  await store.evaluateNext(spec, f.ownerFor(spec));
  const finalKeys = stateKeys();
  assert.equal(finalKeys.length, 3);
  assert(finalKeys.includes(career));
  await store.evaluateNext(spec, f.ownerFor(spec)); await store.evaluateNext(spec, f.ownerFor(spec));
  await store.markComplete(spec, f.ownerFor(spec)); await store.publish(spec, f.ownerFor(spec));
  assert.deepEqual(stateKeys(), finalKeys);
  assert.equal((await store.getSummary('league', player, { scope: 'career', seasonId: null }))!.state.totals.goals, 10);
  assert.equal((await store.getSummary('league', player, { scope: 'season', seasonId: 'winter' }))!.state.totals.played, 2);
});
