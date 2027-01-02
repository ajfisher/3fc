import assert from 'node:assert/strict';
import test from 'node:test';
import { GetItemCommand, QueryCommand, TransactGetItemsCommand, TransactWriteItemsCommand,
  type TransactWriteItem } from '@aws-sdk/client-dynamodb';
import { ACHIEVEMENT_RULE_VERSION } from '@3fc/contracts';
import { matchOrderKey, type MatchFacts } from '../achievements/facts.js';
import { createHistoryCoverage, extendHistoryCoverage, HISTORY_COVERAGE_SK, HISTORY_COVERAGE_TYPE } from '../data/player-history-coverage.js';
import { historyHash, historyKey, historyRow, PlayerHistoryError, type HistoryGeneration, type HistoryItem } from '../data/player-history-model.js';
import { historyRetirementKeys, historyStagingPrefix, reviewHistoryRetirement,
  type HistoryRetirementEvidence, type HistoryRetirementReason } from '../data/player-history-retirement-policy.js';
import {
  HistoryRetirementWorker, historyArchiveRetirementPartition, historyAwardRetirementPartition, historyControlRetirementPartition,
  historyResultRetirementPartition,
  historyRetiredOutputRetirementPartition, historyRetirementPartition, requestHistoryAwardRetirement,
  requestHistoryArchivedFactRetirement, requestHistoryArchivedSummaryRetirement, requestHistoryControlRetirement, requestHistoryResultRetirement,
  requestHistoryRetiredOutputRetirement, requestHistoryRetirement
} from '../data/player-history-retirement.js';
import { historyStagingOpen } from '../data/player-history-staging.js';
import { PlayerHistoryStore } from '../data/player-history-store.js';
import { retiredPlayerSk } from '../data/player-identity.js';

const table = 'fixture';
const at = '2026-12-15T00:00:00.000Z';
const target = { leagueId: 'league', playerId: 'player', generation: '00000000-0000-4000-8000-000000000001' };
const newer = '00000000-0000-4000-8000-000000000002';
const keys = historyRetirementKeys(target, newer);
const itemId = (item: HistoryItem): string => JSON.stringify([item.pk!.S, item.sk!.S]);
const fromKey = (key: HistoryItem, type: string, value: unknown) => historyRow(key.pk!.S!, key.sk!.S!, type, value);
const value = (row: HistoryItem) => JSON.parse(row.data!.S!);

class MemoryClient {
  readonly items = new Map<string, HistoryItem>();
  readonly queries: QueryCommand['input'][] = [];
  readonly writes: TransactWriteItem[][] = [];
  beforeNextWrite: (() => void) | undefined;
  loseNextAck = false;

  put(item: HistoryItem) { this.items.set(itemId(item), structuredClone(item)); }
  get(key: HistoryItem) { return structuredClone(this.items.get(itemId(key))); }

  async send(command: unknown): Promise<unknown> {
    if (command instanceof GetItemCommand) {
      assert.equal(command.input.TableName, table);
      assert.equal(command.input.ConsistentRead, true);
      return { Item: this.get(command.input.Key!) };
    }
    if (command instanceof TransactGetItemsCommand) {
      return { Responses: command.input.TransactItems!.map(({ Get: get }) => {
        assert.equal(get!.TableName, table);
        return { Item: this.get(get!.Key!) };
      }) };
    }
    if (command instanceof QueryCommand) {
      const input = command.input;
      this.queries.push(input);
      assert.equal(input.TableName, table);
      assert.equal(input.ConsistentRead, true);
      assert.equal(input.IndexName, undefined);
      assert.equal(input.FilterExpression, undefined);
      const values = input.ExpressionAttributeValues!, pk = values[':pk'].S!;
      const after = input.ExclusiveStartKey?.sk.S, forward = input.ScanIndexForward !== false;
      const rows = [...this.items.values()].filter(item => {
        const sk = item.sk!.S!;
        return item.pk!.S === pk && (!after || (forward ? sk > after : sk < after)) && (values[':prefix']
          ? sk.startsWith(values[':prefix'].S!)
          : sk >= values[':from'].S! && sk <= values[':until'].S!);
      }).sort((a, b) => Buffer.compare(Buffer.from(a.sk!.S!), Buffer.from(b.sk!.S!)) * (forward ? 1 : -1));
      const items = rows.slice(0, input.Limit);
      return { Items: structuredClone(items), Count: items.length, ScannedCount: items.length,
        ...(rows.length > items.length ? { LastEvaluatedKey: historyKey(pk, items.at(-1)!.sk!.S!) } : {}) };
    }
    assert(command instanceof TransactWriteItemsCommand, 'retirement uses only bounded reads and transactions');
    const first = this.beforeNextWrite;
    this.beforeNextWrite = undefined;
    first?.();
    const actions = command.input.TransactItems!;
    this.writes.push(structuredClone(actions));
    const review = actions.map(action => {
      const op = action.Put ?? action.Delete ?? action.ConditionCheck!;
      assert.equal(op.TableName, table);
      const row = action.Put?.Item ?? action.Delete?.Key ?? action.ConditionCheck!.Key!;
      const existing = this.get(row);
      let valid: boolean;
      switch (op.ConditionExpression) {
        case 'attribute_not_exists(pk)':
        case 'attribute_not_exists(pk) AND attribute_not_exists(sk)':
          valid = !existing; break;
        case 'attribute_not_exists(pk) OR #data = :same':
          valid = !existing || existing.data?.S === op.ExpressionAttributeValues![':same'].S; break;
        case '#data = :data AND #type = :type':
          valid = existing?.data?.S === op.ExpressionAttributeValues![':data'].S &&
            existing?.entityType?.S === op.ExpressionAttributeValues![':type'].S; break;
        case '#data = :expected':
          valid = existing?.data?.S === op.ExpressionAttributeValues![':expected'].S; break;
        default: assert.fail(`Unexpected condition ${op.ConditionExpression}`);
      }
      return { row, action, valid };
    });
    assert.equal(new Set(review.map(entry => itemId(entry.row))).size, review.length);
    if (review.some(entry => !entry.valid)) throw Object.assign(new Error('conditional failure'), {
      name: 'TransactionCanceledException', CancellationReasons: review.map(entry => ({
        Code: entry.valid ? 'None' : 'ConditionalCheckFailed'
      }))
    });
    for (const { row, action } of review) {
      if (action.Put) this.put(row);
      if (action.Delete) this.items.delete(itemId(row));
    }
    if (this.loseNextAck) {
      this.loseNextAck = false;
      throw new Error('injected lost acknowledgement');
    }
    return {};
  }
}

const currentSource = (revision = 'new') => fromKey(keys.source, 'playerHistorySource', { version: 1, leagueId: target.leagueId, revision });
const publication = (generation = newer, sourceRevision = 'new') => ({
  leagueId: target.leagueId, playerId: target.playerId, generation, sourceRevision, calculatedAt: at
});
const spec: HistoryGeneration = {
  generation: target.generation, calculatedAt: at,
  context: { leagueId: target.leagueId, playerId: target.playerId, displayName: 'Player', members: [target.playerId],
    sourceRevision: 'old', identityWriteVersion: 'identity-1', identityEpoch: 'epoch-1', checks: [{ ConditionCheck: {
      TableName: table, Key: keys.source, ConditionExpression: '#data = :expected', ExpressionAttributeNames: { '#data': 'data' },
      ExpressionAttributeValues: { ':expected': currentSource('old').data }
    } }] }
};
const generation = (phase = 'collecting') => fromKey(keys.metadata, 'playerHistoryGeneration', {
  spec, phase, previousPublication: null, version: 0, member: 0, sourceCursor: null, collected: 0, evaluated: 0,
  evaluationCursor: null, evaluationDone: false, summaryKeys: {}, latest: null, seasons: []
});
const job = (status: 'pending' | 'failed') => fromKey(keys.job, 'playerHistoryJob', {
  ...target, status, requestedRevision: 'old', spec
});
const pendingOwner = (rebuild: HistoryGeneration) => fromKey(keys.job, 'playerHistoryJob', {
  version: 1, leagueId: rebuild.context.leagueId, playerId: rebuild.context.playerId, status: 'pending',
  requestedRevision: rebuild.context.sourceRevision, spec: rebuild
});
const compare = (result: unknown) => fromKey(keys.comparison, 'playerHistoryComparison', {
  ...target, spec, result
});
function legacyEvidence(overrides: Partial<HistoryRetirementEvidence> = {}): HistoryRetirementEvidence {
  return {
    metadata: generation(),
    publication: fromKey(keys.publication, 'playerHistoryPublication', publication()),
    publicationAudit: fromKey(keys.publicationAudit!, 'playerHistoryPublicationAudit', publication()),
    job: null, comparison: null, generationAudit: null, source: currentSource(), seal: null,
    ...overrides
  };
}
const stagingPrefix = historyStagingPrefix(target.generation);
const staging = (index: number) => historyRow(keys.metadata.pk!.S!,
  `${stagingPrefix}${historyHash('member')}#RECEIPT#${String(index).padStart(16, '0')}`,
  'playerHistoryCollectionReceipt', { index });
const auditOutsideStaging = historyRow(keys.metadata.pk!.S!, `GEN#${historyHash(target.generation)}#AWARD#award`,
  'playerHistoryAward', { earnedAt: at });

function fixture(evidence = legacyEvidence()) {
  const client = new MemoryClient();
  for (const row of Object.values(evidence)) if (row) client.put(row);
  client.put(auditOutsideStaging);
  let time = new Date(at).getTime();
  const worker = new HistoryRetirementWorker(client, table, { now: () => new Date(time) });
  return { client, worker, run: (elapsed = 0) => { time += elapsed; return worker.run(); },
    async request(reason: HistoryRetirementReason = 'legacy') {
      await client.send(new TransactWriteItemsCommand({ TransactItems: [requestHistoryRetirement(table, target, reason, at)] }));
    },
    remaining: () => [...client.items.values()].filter(row => row.sk!.S!.startsWith(stagingPrefix)).length,
    queued: () => [...client.items.values()].filter(row => row.pk!.S === historyRetirementPartition)
  };
}

test('legacy retirement requires an unpublished older revision with exact ownership and publication proof', () => {
  for (const phase of ['collecting', 'evaluating', 'complete']) {
    assert.deepEqual(reviewHistoryRetirement(target, 'legacy', legacyEvidence({ metadata: generation(phase) })), {
      eligible: true, phase
    });
  }
  const targetPublication = publication(target.generation, 'old');
  const cases: Array<[Partial<HistoryRetirementEvidence>, string]> = [
    [{ source: currentSource('old') }, 'current-source-revision'],
    [{ job: job('pending') }, 'job-reference'],
    [{ job: job('failed') }, 'job-reference'],
    [{ comparison: compare(null) }, 'comparison-reference'],
    [{ comparison: compare({ totalsChanged: true }) }, 'comparison-reference'],
    [{ generationAudit: fromKey(keys.generationAudit, 'playerHistoryPublicationAudit', targetPublication) }, 'published-generation'],
    [{ publication: fromKey(keys.publication, 'playerHistoryPublication', targetPublication),
      publicationAudit: fromKey(keys.generationAudit, 'playerHistoryPublicationAudit', targetPublication) }, 'published-generation'],
    [{ publicationAudit: null }, 'publication-audit-missing'],
    [{ metadata: null }, 'generation-missing'],
    [{ metadata: { ...generation(), data: { S: 'not JSON' } } }, 'invalid-evidence']
  ];
  for (const [override, reason] of cases)
    assert.deepEqual(reviewHistoryRetirement(target, 'legacy', legacyEvidence(override)), { eligible: false, reason });
});

test('retirement waits for the grace period, fences writes and resumes small batches after a lost acknowledgement', async () => {
  const f = fixture(), store = new PlayerHistoryStore(f.client, table);
  const owner = pendingOwner(spec);
  for (let i = 0; i < 56; i++) f.client.put(staging(i));
  f.client.put(owner);
  assert.equal((await store.beginGeneration(spec, owner)).phase, 'collecting');
  f.client.items.delete(itemId(owner));
  await f.request();
  assert.equal((await f.run(3_599_999)).inspected, 0);
  assert.equal(f.client.get(keys.seal), undefined);
  assert.equal((await f.run(1)).sealed, 1);
  assert.equal(value(f.client.get(keys.metadata)!).phase, 'retired');
  assert.equal(f.remaining(), 56, 'closing the generation does not delete its staging');
  await assert.rejects(store.beginGeneration(spec, owner), error => error instanceof PlayerHistoryError && error.code === 'history_changed');
  f.client.loseNextAck = true;
  await assert.rejects(f.run(1000), /lost acknowledgement/);
  assert.equal(f.remaining(), 31, 'the deletion and queue checkpoint committed together');
  assert.equal((await f.run(1000)).deleted, 25);
  assert.equal((await f.run(1000)).deleted, 6);
  assert.equal((await f.run(1000)).completed, 1);
  assert.equal(f.remaining(), 0);
  assert.equal(f.queued().length, 0);
  assert(![...f.client.items.values()].some(row => row.pk!.S === historyRetiredOutputRetirementPartition),
    'a legacy scratch request does not enrol the unpublished output backlog');
  assert(f.client.get(keys.seal));
  assert.equal(value(f.client.get(keys.metadata)!).phase, 'retired');
  assert.deepEqual(f.client.get(keys.publicationAudit!), legacyEvidence().publicationAudit);
  assert.deepEqual(f.client.get(auditOutsideStaging), auditOutsideStaging);
  assert(f.client.queries.some(query => query.TableName === table &&
    query.ExpressionAttributeValues?.[':prefix']?.S === stagingPrefix && query.Limit === 25));
  await assert.rejects(f.client.send(new TransactWriteItemsCommand({ TransactItems: [
    historyStagingOpen(table, keys.metadata.pk!.S!, target.generation),
    { Put: { TableName: table, Item: staging(0), ConditionExpression: 'attribute_not_exists(pk)' } }
  ] })), /conditional failure/);
  assert.equal(f.remaining(), 0, 'a delayed collector cannot restore staging');
});

test('a replaced job that never created metadata cannot begin after retirement', async () => {
  const f = fixture(legacyEvidence({ metadata: null, source: currentSource('old') }));
  await f.request('job-replaced');
  assert.equal((await f.run(3_600_000)).sealed, 1);
  assert.equal(f.client.get(keys.metadata), undefined);
  assert(f.client.get(keys.seal));
  const store = new PlayerHistoryStore(f.client, table);
  await assert.rejects(store.beginGeneration(spec, pendingOwner(spec)), error => error instanceof PlayerHistoryError && error.code === 'history_changed');
  assert.equal((await f.run(1000)).completed, 1);
  assert.equal(f.client.get(keys.metadata), undefined);
});

test('a pending reference added after the retirement read fences the whole close transaction', async () => {
  const f = fixture();
  f.client.put(staging(0));
  await f.request();
  f.client.beforeNextWrite = () => f.client.put(job('pending'));
  assert.equal((await f.run(3_600_000)).conflicted, 1);
  assert.equal(f.client.get(keys.seal), undefined);
  assert.equal(value(f.client.get(keys.metadata)!).phase, 'collecting');
  assert.equal(value(f.queued()[0]).status, 'requested');
  assert.equal((await f.run()).held, 1);
  assert.equal((await f.run()).inspected, 0);
  assert.equal(f.remaining(), 1);
});

test('confirmed current publication can lose only its staging while output and audit remain published', async () => {
  const active = publication(target.generation, 'old');
  const audit = fromKey(keys.generationAudit, 'playerHistoryPublicationAudit', active);
  const evidence = legacyEvidence({
    metadata: generation('published'), publication: fromKey(keys.publication, 'playerHistoryPublication', active),
    generationAudit: audit, publicationAudit: audit
  });
  const f = fixture(evidence);
  f.client.put(staging(0));
  await f.request('published');
  assert.equal((await f.run(3_600_000)).sealed, 1);
  assert.equal((await f.run(1000)).deleted, 1);
  assert.equal((await f.run(1000)).completed, 1);
  assert.deepEqual(f.client.get(keys.metadata), evidence.metadata);
  assert.deepEqual(f.client.get(keys.publication), evidence.publication);
  assert.deepEqual(f.client.get(keys.generationAudit), audit);
  assert.deepEqual(f.client.get(auditOutsideStaging), auditOutsideStaging);
});

const organiserTombstone = (overrides: Record<string, unknown> = {}) => historyRow(
  'PLAYER_IDENTITY_TOMBSTONE', retiredPlayerSk(target.playerId), 'playerIdentityTombstone', {
    kind: 'player', ids: [target.playerId], leagueId: target.leagueId, retiredAt: at, fingerprint: 'a'.repeat(64),
    scopeHash: historyHash('organiser-profile-deletion', target.leagueId, target.playerId), historyJobKey: keys.job.sk!.S,
    ...overrides
  });

test('an organiser deletion settles only its pending published staging request at either checkpoint', async () => {
  for (const closeFirst of [false, true]) {
    const published = publication(target.generation, 'old');
    const f = fixture(legacyEvidence({ metadata: generation('published'),
      publication: fromKey(keys.publication, 'playerHistoryPublication', published),
      publicationAudit: null, generationAudit: fromKey(keys.generationAudit, 'playerHistoryPublicationAudit', published) }));
    await f.request('published');
    if (closeFirst) assert.equal((await f.run(3_600_000)).sealed, 1);

    const marker = organiserTombstone();
    f.client.put(marker);
    for (const key of [keys.publication, keys.generationAudit, keys.metadata, keys.seal, keys.job]) f.client.items.delete(itemId(key));
    const [ticket] = f.queued();
    assert(ticket);
    const before = [...f.client.items].filter(([key]) => key !== itemId(ticket));
    const result = await f.run(closeFirst ? 1000 : 3_600_000);
    assert.equal(result.completed, 1);
    assert.equal(result.deleted, 0);
    assert.equal(result.held, 0);
    assert.deepEqual([...f.client.items], before);
    assert.deepEqual(f.client.writes.at(-1)!.filter(action => !action.ConditionCheck).map(action => action.Delete?.Key),
      [historyKey(ticket.pk!.S!, ticket.sk!.S!)]);
    assert.equal((await f.run()).inspected, 0);
  }
});

test('stale published requests need the exact organiser tombstone and no remaining history evidence', async () => {
  const absentHistory = legacyEvidence({ metadata: null, publication: null, publicationAudit: null });
  const blockers = [organiserTombstone({ scopeHash: 'b'.repeat(64) }), organiserTombstone({ leagueId: 'other' }),
    organiserTombstone({ historyJobKey: 'HISTORY_JOB#other' }), job('pending'), generation('published'),
    fromKey(keys.generationAudit, 'playerHistoryPublicationAudit', publication(target.generation, 'old')),
    fromKey(keys.seal, 'playerHistoryStagingSeal', { ...target, version: 1, sealedAt: at })];
  for (const blocker of blockers) {
    const f = fixture(absentHistory);
    f.client.put(organiserTombstone());
    f.client.put(blocker);
    await f.request('published');
    const result = await f.run(3_600_000);
    assert.equal(result.completed, 0);
    assert.equal(result.held, 1);
    assert.deepEqual(f.client.get(blocker), blocker);
    assert.equal(f.queued().length, 1);
  }

  const legacy = fixture(absentHistory);
  legacy.client.put(organiserTombstone());
  await legacy.request();
  assert.equal((await legacy.run(3_600_000)).held, 1);
  assert.equal(legacy.queued().length, 1);

  const racing = fixture(absentHistory);
  const marker = organiserTombstone();
  racing.client.put(marker);
  await racing.request('published');
  const [ticket] = racing.queued();
  racing.client.beforeNextWrite = () => racing.client.put(job('pending'));
  assert.equal((await racing.run(3_600_000)).conflicted, 1);
  assert.deepEqual(racing.queued(), [ticket]);
  assert.deepEqual(racing.client.get(marker), marker);
  assert.deepEqual(racing.client.get(keys.job), job('pending'));
});

test('comparison retirement preserves the saved result and holds unfinished comparisons and malformed staging', async () => {
  const pending = fixture(legacyEvidence({ metadata: generation('complete'), comparison: compare(null) }));
  pending.client.put(staging(0));
  await pending.request('comparison-finished');
  assert.equal((await pending.run(3_600_000)).held, 1);
  assert.equal(pending.client.get(keys.seal), undefined);
  assert.equal(pending.remaining(), 1);

  const invalid = fixture(legacyEvidence({ metadata: generation('complete'),
    comparison: compare({ totalsChanged: false }) }));
  invalid.client.put(staging(0));
  await invalid.request('comparison-finished');
  assert.equal((await invalid.run(3_600_000)).held, 1);
  assert.equal(invalid.client.get(keys.seal), undefined);
  assert.equal(invalid.remaining(), 1);

  const completed = compare({ comparisonScope: 'career-summary', comparisonGeneration: target.generation,
    priorGeneration: null, totalsChanged: false, achievementsChanged: false, after: { totals: { played: 0 } } });
  const f = fixture(legacyEvidence({ metadata: generation('complete'), comparison: completed }));
  f.client.put(staging(0));
  const malformed = { ...staging(1), entityType: { S: 'playerHistoryAward' } };
  f.client.put(malformed);
  await f.request('comparison-finished');
  assert.equal((await f.run(3_600_000)).sealed, 1);
  const held = await f.run(1000);
  assert.equal(held.held, 1);
  assert.equal(held.deleted, 0);
  assert.equal((await f.run()).inspected, 0);
  assert.equal(f.remaining(), 2);
  assert.deepEqual(f.client.get(keys.comparison), completed);
  assert.deepEqual(f.client.get(malformed), malformed);
});

test('a malformed due ticket does not block a valid retirement behind it', async () => {
  const f = fixture();
  const malformed = historyRow(historyRetirementPartition, 'DUE#2026-12-15T00:30:00.000Z#malformed',
    'playerHistoryRetirement', { unexpected: true });
  f.client.put(malformed);
  f.client.put(staging(0));
  await f.request();
  const result = await f.run(3_600_000);
  assert.equal(result.held, 1);
  assert.equal(result.sealed, 1);
  assert.equal(f.client.get(malformed), undefined);
  assert(f.queued().some(row => row.sk!.S!.startsWith('HOLD#') && row.data!.S === malformed.data!.S));
  assert.equal((await f.run(1000)).deleted, 1);
});

const replacement = '00000000-0000-4000-8000-000000000003';
const outputPk = keys.metadata.pk!.S!;
const targetOutputPrefix = `GEN#${historyHash(target.generation)}#`;

function resultSpec(generation: string, revision: string): HistoryGeneration {
  return { ...spec, generation, context: { ...spec.context, sourceRevision: revision, checks: [{ ConditionCheck: {
    ...spec.context.checks[0]!.ConditionCheck!,
    ExpressionAttributeValues: { ':expected': currentSource(revision).data }
  } }] } };
}

function resultFacts(index: number, sourceRevision: string, goals = 0): MatchFacts {
  const day = `2026-11-${String(index).padStart(2, '0')}`;
  return { gameId: `game-${index}`, leagueId: target.leagueId, seasonId: index % 2 ? 'winter' : 'spring',
    sourceRevision, kickoffAt: `${day}T10:00:00.000Z`, finishedAt: `${day}T11:10:00.000Z`,
    thirdLengthMinutes: 20, thirdEndsSeconds: [1200, 1200, 1200],
    roster: [{ playerId: target.playerId, teamId: 'red' }], goals: Array.from({ length: goals }, (_, goal) => ({
      eventId: `goal-${goal}`, scorerPlayerId: target.playerId, assistPlayerIds: [],
      scoringTeamId: 'red', concedingTeamId: 'blue', ownGoal: false, third: 1, elapsedSeconds: 60 + goal,
      createdAt: `${day}T10:01:00.000Z`, timing: 'live'
    })) };
}

function resultFixture(options: ConstructorParameters<typeof HistoryRetirementWorker>[3] = {}) {
  const client = new MemoryClient(), store = new PlayerHistoryStore(client, table);
  let time = new Date(at);
  const worker = new HistoryRetirementWorker(client, table, { now: () => time }, options);
  const queued = () => [...client.items.values()].filter(row => row.pk!.S === historyResultRetirementPartition);
  const queuedAwards = () => [...client.items.values()].filter(row => row.pk!.S === historyAwardRetirementPartition);
  const queuedRetiredOutputs = () => [...client.items.values()].filter(row => row.pk!.S === historyRetiredOutputRetirementPartition);
  const queuedArchive = () => [...client.items.values()].filter(row => row.pk!.S === historyArchiveRetirementPartition);
  const queuedControls = () => [...client.items.values()].filter(row => row.pk!.S === historyControlRetirementPartition);
  const partition = () => [...client.items.values()].filter(row => row.pk!.S === outputPk)
    .sort((a,b) => Buffer.compare(Buffer.from(a.sk!.S!), Buffer.from(b.sk!.S!)));
  async function prepare(rebuild: HistoryGeneration, matches: MatchFacts[]) {
    client.put(currentSource(rebuild.context.sourceRevision));
    const owner = pendingOwner(rebuild);
    client.put(owner);
    let step = await store.beginGeneration(rebuild, owner);
    while (step.phase === 'collecting') step = await store.collectNext(rebuild, owner, async ({ cursor, limit }) => {
      const offset = cursor ? Number(cursor) : 0;
      return { matches: matches.slice(offset, offset + limit),
        cursor: offset + limit < matches.length ? String(offset + limit) : null };
    });
    for (let index = 0; index <= matches.length; index++) await store.evaluateNext(rebuild, owner);
    await store.markComplete(rebuild, owner);
    client.items.delete(itemId(owner));
  }
  async function runQueueDue(tickets: HistoryItem[]) {
    assert.equal(tickets.length, 1);
    time = new Date(value(tickets[0]!).dueAt);
    return worker.run();
  }
  return {
    client, store, partition, queued, queuedAwards, queuedRetiredOutputs, queuedArchive, queuedControls, prepare,
    clearOutputQueues() {
      for (const ticket of [...queued(), ...queuedAwards(), ...queuedRetiredOutputs(), ...queuedArchive()]) client.items.delete(itemId(ticket));
    },
    resultWorkOnly() {
      for (const ticket of [...queuedAwards(), ...queuedRetiredOutputs(), ...queuedArchive()]) client.items.delete(itemId(ticket));
    },
    awardWorkOnly() {
      for (const ticket of [...queued(), ...queuedRetiredOutputs(), ...queuedArchive()]) client.items.delete(itemId(ticket));
    },
    retiredOutputWorkOnly() {
      for (const ticket of [...queued(), ...queuedAwards(), ...queuedArchive()]) client.items.delete(itemId(ticket));
    },
    async publish(rebuild: HistoryGeneration, matches: MatchFacts[]) {
      await prepare(rebuild, matches);
      const owner = pendingOwner(rebuild);
      client.put(owner);
      try { return await store.publish(rebuild, owner, at); }
      finally { client.items.delete(itemId(owner)); }
    },
    run: (date: string) => { time = new Date(date); return worker.run(); },
    runDue: () => runQueueDue(queued()),
    async enqueue() {
      await client.send(new TransactWriteItemsCommand({ TransactItems: [requestHistoryResultRetirement(table, target, at)] }));
    },
    async enqueueAward() {
      await client.send(new TransactWriteItemsCommand({ TransactItems: [requestHistoryAwardRetirement(table, target, at)] }));
    },
    runAwardDue: () => runQueueDue(queuedAwards()),
    async enqueueRetiredOutput(family: 'retired-output' | 'career-appearance') {
      await client.send(new TransactWriteItemsCommand({
        TransactItems: [requestHistoryRetiredOutputRetirement(table, target, family, at)]
      }));
    },
    runRetiredOutputDue: () => runQueueDue(queuedRetiredOutputs()),
    runArchiveDue: () => runQueueDue(queuedArchive()),
    runControlDue: () => runQueueDue(queuedControls()),
    async enqueueControls(scope = target) {
      await client.send(new TransactWriteItemsCommand({ TransactItems: [requestHistoryControlRetirement(table, scope, at)] }));
    },
    async enqueueArchivedFacts() {
      await client.send(new TransactWriteItemsCommand({ TransactItems: [requestHistoryArchivedFactRetirement(table, target, at)] }));
    },
    async enqueueArchivedSummaries(publishedGeneration: string, summaryKeys: readonly string[]) {
      await client.send(new TransactWriteItemsCommand({ TransactItems: [requestHistoryArchivedSummaryRetirement(table,
        { ...target, generation: publishedGeneration }, summaryKeys, at)] }));
    }
  };
}

async function liveResult(store: PlayerHistoryStore) {
  const identity = { leagueId: target.leagueId, playerId: target.playerId };
  const cursorInput = { ...identity, seasonId: 'winter', limit: 1 };
  const matches = await store.pageMatches(cursorInput);
  return {
    publication: await store.getPublication(identity.leagueId, identity.playerId),
    career: await store.getSummary(identity.leagueId, identity.playerId, { scope: 'career', seasonId: null }),
    winter: await store.getSummary(identity.leagueId, identity.playerId, { scope: 'season', seasonId: 'winter' }),
    spring: await store.getSummary(identity.leagueId, identity.playerId, { scope: 'season', seasonId: 'spring' }),
    awards: await store.pageAwards({ ...identity, scope: { scope: 'career', seasonId: null } }),
    matches,
    nextMatches: matches?.cursor ? await store.pageMatches({ ...cursorInput, cursor: matches.cursor }) : null
  };
}

test('replacing a shared projection schedules bounded result cleanup and preserves live and historical results across retry', async () => {
  const f = resultFixture();
  const olderMatches = Array.from({ length: 14 }, (_, index) => resultFacts(index + 1, 'old'));
  const initial = await f.publish(spec, olderMatches);
  f.client.put(currentSource('append'));
  assert(await f.store.appendFinishedGame({ context: resultSpec(newer, 'append').context, predecessor: initial,
    calculatedAt: at, facts: resultFacts(16, 'append'), actions: [] }));
  const appended = await f.store.getPublication(target.leagueId, target.playerId);
  assert.equal(appended!.projectionGeneration, target.generation);
  assert.equal(f.queued().length, 0, 'an incremental finish keeps the projection live');
  f.client.put(staging(0));
  f.client.put(auditOutsideStaging);

  const corrected = resultSpec(replacement, 'new');
  await f.publish(corrected, [...olderMatches.map(match => ({ ...match, sourceRevision: 'new' })), resultFacts(16, 'new')]);
  await f.store.publish(corrected, pendingOwner(corrected));
  assert.equal(f.queued().length, 1, 'a retry does not create a second cleanup request');
  assert.deepEqual(value(f.queued()[0]!).target, target, 'the old projection root is the cleanup target');
  f.resultWorkOnly();

  const before = f.partition();
  const current = await liveResult(f.store);
  assert.equal(current.career!.state.totals.played, 15);
  assert.equal(current.nextMatches!.items.length, 1);
  const finalStates = new Set<string>(Object.values(value(f.client.get(keys.metadata)!).summaryKeys));
  const removable = before.filter(row => {
    const sk = row.sk!.S!;
    return sk.startsWith(`${targetOutputPrefix}GAME#`) ||
      (sk.startsWith(`${targetOutputPrefix}STATE#`) && !finalStates.has(sk));
  });
  assert.equal(removable.length, 40);
  const removedKeys = new Set(removable.map(itemId));
  const dueAt = value(f.queued()[0]!).dueAt;
  assert.equal((await f.run(new Date(Date.parse(dueAt) - 1).toISOString())).inspected, 0);

  f.client.loseNextAck = true;
  await assert.rejects(f.runDue(), /lost acknowledgement/);
  assert.equal(f.partition().length, before.length - 25, 'the first small batch committed before acknowledgement');
  assert.equal((await f.run(dueAt)).inspected, 0);
  for (let call = 0; call < 8 && f.queued().length; call++) {
    const result = await f.runDue();
    assert(result.deleted <= 25);
    assert.equal(result.held, 0);
  }
  assert.equal(f.queued().length, 0);
  assert.deepEqual(f.partition(), before.filter(row => !removedKeys.has(itemId(row))));
  assert.deepEqual(await liveResult(f.store), current);
  const deletionBatches = f.client.writes.map(actions => actions.filter(action => action.Delete?.Key?.pk.S === outputPk))
    .filter(actions => actions.length > 0);
  assert.equal(deletionBatches.reduce((count, batch) => count + batch.length, 0), removable.length);
  assert(deletionBatches.every(batch => batch.length <= 25));
});

test('a superseded identifier stays held while its projection and untouched-season summary serve an append', async () => {
  const f = resultFixture();
  const prior = await f.publish(spec, [resultFacts(1, 'old'), resultFacts(2, 'old')]);
  f.client.put(currentSource('append'));
  assert(await f.store.appendFinishedGame({ context: resultSpec(newer, 'append').context, predecessor: prior,
    calculatedAt: at, facts: resultFacts(4, 'append'), actions: [] }));
  const active = (await f.store.getPublication(target.leagueId, target.playerId))!;
  const activeMetadata = historyRetirementKeys({ ...target, generation: active.generation }).metadata;
  assert.equal(active.projectionGeneration, target.generation);
  const winter = value(f.client.get(activeMetadata)!).summaryKeys[`SEASON#${historyHash('winter')}`];
  assert(winter.startsWith(targetOutputPrefix));
  const before = f.partition(), published = await liveResult(f.store);

  f.clearOutputQueues();
  await f.enqueue();
  assert.equal((await f.runDue()).held, 1);
  assert.deepEqual(f.partition(), before);
  assert.deepEqual(await liveResult(f.store), published);
  assert.equal(f.queued().length, 1);
});

test('result cleanup checks for a new durable job in the deletion transaction', async () => {
  const f = resultFixture();
  await f.publish(spec, [resultFacts(1, 'old')]);
  await f.publish(resultSpec(newer, 'new'), [resultFacts(1, 'new')]);
  f.resultWorkOnly();
  const before = f.partition();
  const pending = job('pending');
  f.client.beforeNextWrite = () => f.client.put(pending);

  assert.equal((await f.runDue()).conflicted, 1);
  assert.deepEqual(f.partition(), before);
  assert.equal((await f.runDue()).held, 1);
  assert.deepEqual(f.partition(), before);
  assert.deepEqual(f.client.get(keys.job), pending);
});

test('the ordered fact is verified atomically and a differing copy holds the duplicate game fact', async () => {
  const f = resultFixture();
  const match = resultFacts(1, 'old');
  await f.publish(spec, [match]);
  await f.publish(resultSpec(newer, 'new'), [resultFacts(1, 'new')]);
  f.resultWorkOnly();
  const guard = historyKey(outputPk, `${targetOutputPrefix}GAME#${historyHash(match.gameId)}`);
  const fact = historyKey(outputPk, `${targetOutputPrefix}FACT#${matchOrderKey(match)}`);
  const original = f.client.get(guard)!;
  assert.equal(original.data.S, f.client.get(fact)!.data.S);
  for (let call = 0; call < 4 && value(f.queued()[0]!).progress.family === 'summary'; call++) await f.runDue();
  assert.equal(value(f.queued()[0]!).progress.family, 'duplicate-fact');

  const mismatched = fromKey(fact, 'playerHistoryFact', { ...value(f.client.get(fact)!), collectionVersion: 99 });
  f.client.beforeNextWrite = () => f.client.put(mismatched);
  assert.equal((await f.runDue()).conflicted, 1);
  assert.deepEqual(f.client.get(guard), original);
  assert.equal((await f.runDue()).held, 1);
  assert.deepEqual(f.client.get(guard), original);
  assert.deepEqual(f.client.get(fact), mismatched);
});

test('a malformed result cleanup continuation is held without skipping the range', async () => {
  const f = resultFixture();
  await f.publish(spec, [resultFacts(1, 'old')]);
  await f.publish(resultSpec(newer, 'new'), [resultFacts(1, 'new')]);
  f.resultWorkOnly();
  const request = f.queued()[0]!;
  const payload = value(request);
  f.client.put(historyRow(historyResultRetirementPartition, request.sk!.S!, 'playerHistoryResultRetirement', {
    ...payload, progress: { family: 'summary', after: `${targetOutputPrefix}STATE#z` }
  }));
  const before = f.partition();
  assert.equal((await f.runDue()).held, 1);
  assert.deepEqual(f.partition(), before);
  assert(f.queued()[0]!.sk!.S!.startsWith('HOLD#'));
});

test('award retirement follows the detached full projection and preserves every live award page across retries', async () => {
  const f = resultFixture();
  const previousMatches = Array.from({ length: 14 }, (_, index) => resultFacts(index + 1, 'old', 3));
  const prior = await f.publish(spec, previousMatches);
  f.client.put(currentSource('append'));
  assert(await f.store.appendFinishedGame({ context: resultSpec(newer, 'append').context, predecessor: prior,
    calculatedAt: at, facts: resultFacts(16, 'append', 16), actions: [] }));
  assert.deepEqual(f.queuedAwards(), []);
  const corrected = resultSpec(replacement, 'new');
  await f.publish(corrected, [...previousMatches.map(match => ({ ...match, sourceRevision: 'new' })), resultFacts(16, 'new', 16)]);
  await f.store.publish(corrected, pendingOwner(corrected));
  assert.equal(f.queued().length, 1);
  assert.equal(f.queuedAwards().length, 1);
  assert.deepEqual(value(f.queuedAwards()[0]!).target, target);
  f.awardWorkOnly();

  const before = f.partition(), published = await liveResult(f.store);
  const archived = before.filter(row => row.sk!.S!.startsWith(`${targetOutputPrefix}AWARD#`));
  assert(archived.length > 25);
  assert(archived.some(row => value(row).sourceRevision === 'append'));
  const archiveKeys = new Set(archived.map(itemId));
  const scope = { scope: 'career', seasonId: null } as const;
  const firstAwardPage = await f.store.pageAwards({ ...target, scope, limit: 1 });
  assert(firstAwardPage?.cursor);
  const secondAwardPage = () => f.store.pageAwards({ ...target, scope, limit: 1, cursor: firstAwardPage.cursor! });
  const nextPage = await secondAwardPage();

  f.client.loseNextAck = true;
  await assert.rejects(f.runAwardDue(), /lost acknowledgement/);
  assert.equal(f.partition().length, before.length - 25);
  for (let call = 0; call < 8 && f.queuedAwards().length; call++) {
    const result = await f.runAwardDue();
    assert(result.deleted <= 25);
    assert.equal(result.held, 0);
  }
  assert.deepEqual(f.queuedAwards(), []);
  assert.deepEqual(f.partition(), before.filter(row => !archiveKeys.has(itemId(row))));
  assert.deepEqual(await liveResult(f.store), published);
  assert.deepEqual(await secondAwardPage(), nextPage);
});

test('a live shared award projection stays held and an award can be reinstated after its old copy is deleted', async () => {
  const f = resultFixture();
  const match = resultFacts(1, 'old', 1);
  const identity = { leagueId: target.leagueId, playerId: target.playerId };
  const goalAward = async () => (await f.store.pageAwards({
    ...identity, scope: { scope: 'career', seasonId: null }
  }))!.items.find(row => row.achievementId === 'goal');
  const old = await f.publish(spec, [match]);
  const original = await goalAward();
  assert(original);
  f.client.put(currentSource('append'));
  assert(await f.store.appendFinishedGame({ context: resultSpec(newer, 'append').context, predecessor: old,
    calculatedAt: at, facts: resultFacts(2, 'append'), actions: [] }));
  const shared = f.partition();
  f.clearOutputQueues();
  await f.enqueueAward();
  assert.equal((await f.runAwardDue()).held, 1);
  assert.deepEqual(f.partition(), shared);
  assert.deepEqual(await goalAward(), original);
  f.client.items.delete(itemId(f.queuedAwards()[0]!)); // The held fixture request would normally wait for its next turn.

  await f.publish(resultSpec(newer, 'corrected'), [resultFacts(1, 'corrected'), resultFacts(2, 'corrected')]);
  f.awardWorkOnly();
  assert.equal(await goalAward(), undefined);
  assert(await f.runAwardDue().then(result => result.deleted > 0));
  assert(!f.partition().some(row => row.sk!.S!.startsWith(`${targetOutputPrefix}AWARD#`)));
  assert.equal(await goalAward(), undefined);
  await f.publish(resultSpec(replacement, 'restored'), [resultFacts(1, 'restored', 1), resultFacts(2, 'restored')]);
  const restored = await goalAward();
  assert(restored);
  assert.equal(restored.id, original.id);
  assert.equal(restored.earnedAt, original.earnedAt);
  assert.equal(restored.gameId, original.gameId);
  assert.equal(f.partition().filter(row => row.entityType!.S === 'playerHistoryAward' && value(row).id === original.id).length, 1);
  assert.equal(f.partition().filter(row => row.entityType!.S === 'playerHistoryPublicationAudit').length, 4);
});

test('award retirement holds a whole page when a stored milestone disagrees with its key', async () => {
  const f = resultFixture();
  await f.publish(spec, [resultFacts(1, 'old', 1)]);
  await f.publish(resultSpec(newer, 'new'), [resultFacts(1, 'new', 1)]);
  f.awardWorkOnly();
  const award = f.partition().find(row => row.sk!.S!.startsWith(`${targetOutputPrefix}AWARD#`))!;
  const data = value(award);
  f.client.put(fromKey(award, 'playerHistoryAward', { ...data, ordinal: data.ordinal + 1 }));
  const before = f.partition();
  assert.equal((await f.runAwardDue()).held, 1);
  assert.deepEqual(f.partition(), before);
  assert.equal(f.queuedAwards().length, 1);
});

test('appearance cleanup retires exact detached copies in small batches and checks the live twin on commit', async () => {
  const f = resultFixture();
  const earlier = Array.from({ length: 30 }, (_, index) => resultFacts(index + 1, 'old'));
  await f.publish(spec, earlier);
  await f.publish(resultSpec(newer, 'new'), Array.from({ length: 29 }, (_, index) =>
    resultFacts(index + 1, 'new', index === 28 ? 1 : 0)));
  assert.equal(f.queuedRetiredOutputs().length, 1);
  assert.deepEqual(value(f.queuedRetiredOutputs()[0]!).target, target);
  assert.deepEqual(value(f.queuedRetiredOutputs()[0]!).progress, { family: 'career-appearance', after: null });
  f.retiredOutputWorkOnly();

  const before = f.partition(), published = await liveResult(f.store);
  const duplicateGames = new Set(earlier.slice(0, 28).map(match => match.gameId));
  const expected = before.filter(row => row.sk!.S!.startsWith(targetOutputPrefix) &&
    row.entityType!.S === 'playerHistoryAppearance' && duplicateGames.has(value(row).gameId));
  assert.equal(expected.length, 56);
  const removedKeys = new Set(expected.map(itemId));
  const liveKey = historyKey(outputPk, `GEN#${historyHash(newer)}#MATCH#${matchOrderKey(earlier[0]!)}`);
  const preservedTwin = f.client.get(liveKey)!;
  const changedTwin = fromKey(liveKey, 'playerHistoryAppearance', { ...value(preservedTwin), goals: 8 });

  f.client.beforeNextWrite = () => f.client.put(changedTwin);
  const racing = await f.runRetiredOutputDue();
  assert.equal(racing.conflicted, 1);
  assert.equal(racing.deleted, 0);
  assert.deepEqual(f.partition(), before.map(row => itemId(row) === itemId(liveKey) ? changedTwin : row));
  f.client.put(preservedTwin);

  f.client.loseNextAck = true;
  await assert.rejects(f.runRetiredOutputDue(), /lost acknowledgement/);
  assert.equal(f.partition().length, before.length - 25);
  for (let call = 0; call < 8 && f.queuedRetiredOutputs().length; call++) {
    const result = await f.runRetiredOutputDue();
    assert(result.deleted <= 25);
    assert.equal(result.held, 0);
  }
  assert.deepEqual(f.queuedRetiredOutputs(), []);
  assert.deepEqual(f.partition(), before.filter(row => !removedKeys.has(itemId(row))),
    'changed and missing twins, ordered facts, final summaries and publication proofs survive');
  assert.deepEqual(await liveResult(f.store), published);
});

test('appearance cleanup holds a still-shared live projection after an incremental finish', async () => {
  const f = resultFixture();
  const prior = await f.publish(spec, [resultFacts(1, 'old')]);
  f.client.put(currentSource('append'));
  assert(await f.store.appendFinishedGame({ context: resultSpec(newer, 'append').context, predecessor: prior,
    calculatedAt: at, facts: resultFacts(2, 'append'), actions: [] }));
  assert.deepEqual(f.queuedRetiredOutputs(), []);

  f.clearOutputQueues();
  await f.enqueueRetiredOutput('career-appearance');
  const before = f.partition(), published = await liveResult(f.store);
  const result = await f.runRetiredOutputDue();
  assert.equal(result.held, 1);
  assert.equal(result.deleted, 0);
  assert.deepEqual(f.partition(), before);
  assert.deepEqual(await liveResult(f.store), published);
});

test('a displaced unpublished rebuild queues output cleanup after scratch completion and keeps its fence', async () => {
  const f = resultFixture();
  await f.publish(resultSpec(newer, 'new'), [resultFacts(1, 'new', 1)]);
  await f.prepare(spec, Array.from({ length: 10 }, (_, index) => resultFacts(index + 1, 'old', 3)));
  f.client.put(currentSource());
  f.client.put(staging(0));
  await f.client.send(new TransactWriteItemsCommand({ TransactItems: [requestHistoryRetirement(table, target, 'job-replaced', at)] }));
  const published = await liveResult(f.store);
  const first = await f.run('2026-12-15T01:00:00.000Z');
  assert.equal(first.sealed, 1);
  assert.deepEqual(f.queuedRetiredOutputs(), []);
  assert.equal((await f.run('2026-12-15T01:00:01.000Z')).deleted, 1);
  assert.deepEqual(f.queuedRetiredOutputs(), []);
  assert.equal((await f.run('2026-12-15T01:00:02.000Z')).completed, 1);
  assert.equal(f.queuedRetiredOutputs().length, 1);
  assert.deepEqual(value(f.queuedRetiredOutputs()[0]!).target, target);
  assert.deepEqual(value(f.queuedRetiredOutputs()[0]!).progress, { family: 'retired-output', after: null });

  const before = f.partition();
  const removable = before.filter(row => row.sk!.S!.startsWith(targetOutputPrefix) &&
    itemId(row) !== itemId(keys.metadata) && itemId(row) !== itemId(keys.seal));
  assert(removable.length > 25);
  assert.deepEqual(new Set(removable.map(row => row.entityType!.S)), new Set([
    'playerHistoryFact', 'playerHistoryFactIdentity', 'playerHistorySummary', 'playerHistoryAward', 'playerHistoryAppearance'
  ]));
  const removedKeys = new Set(removable.map(itemId));
  for (let call = 0; call < 10 && f.queuedRetiredOutputs().length; call++) {
    const result = await f.runRetiredOutputDue();
    assert(result.deleted <= 25);
    assert.equal(result.held, 0);
  }
  assert.deepEqual(f.queuedRetiredOutputs(), []);
  assert.deepEqual(f.partition(), before.filter(row => !removedKeys.has(itemId(row))));
  assert.equal(value(f.client.get(keys.metadata)!).phase, 'retired');
  assert(f.client.get(keys.seal));
  assert.equal(f.client.get(keys.generationAudit), undefined);
  assert.deepEqual(await liveResult(f.store), published);
  await assert.rejects(f.store.beginGeneration(spec, pendingOwner(spec)), error => error instanceof PlayerHistoryError && error.code === 'history_changed');
});

test('retired output cleanup holds the whole page for references, remaining scratch or malformed output', async () => {
  const scenarios = [
    { item: job('pending'), reason: 'pending job' },
    { item: compare(null), reason: 'pending comparison' },
    { item: staging(0), reason: 'collector scratch' },
    { item: auditOutsideStaging, reason: 'malformed award' }
  ];
  for (const { item, reason } of scenarios) {
    const f = resultFixture();
    await f.publish(resultSpec(newer, 'new'), [resultFacts(1, 'new', 1)]);
    await f.prepare(spec, [resultFacts(1, 'old', 1)]);
    f.client.put(currentSource());
    const metadata = f.client.get(keys.metadata)!;
    f.client.put(fromKey(keys.metadata, 'playerHistoryGeneration', { ...value(metadata), phase: 'retired', retiredAt: at }));
    f.client.put(fromKey(keys.seal, 'playerHistoryStagingSeal', { ...target, version: 1, sealedAt: at }));
    f.client.put(item);
    const before = f.partition();
    await f.enqueueRetiredOutput('retired-output');
    const result = await f.runRetiredOutputDue();
    assert.equal(result.held, 1, reason);
    assert.equal(result.deleted, 0, reason);
    assert.deepEqual(f.partition(), before, reason);
    assert.deepEqual(f.client.get(item), item, reason);
  }
});

test('archived ordered facts wait for verified duplicate guard retirement and compare guard absence at deletion', async () => {
  const f = resultFixture();
  const match = resultFacts(1, 'old');
  await f.publish(spec, [match]);
  await f.publish(resultSpec(newer, 'new'), [resultFacts(1, 'new')]);
  f.clearOutputQueues();
  const fact = f.client.get(historyKey(outputPk, `${targetOutputPrefix}FACT#${matchOrderKey(match)}`))!;
  const guardKey = historyKey(outputPk, `${targetOutputPrefix}GAME#${historyHash(match.gameId)}`);
  const identity = { version: 2, gameId: match.gameId, orderKey: matchOrderKey(match),
    factDigest: historyHash(fact.data!.S!), collectionVersion: value(fact).collectionVersion };
  const guard = fromKey(guardKey, 'playerHistoryFactIdentity', identity);
  f.client.put(guard);
  const published = await liveResult(f.store);
  await f.enqueueArchivedFacts();
  const held = await f.runArchiveDue();
  assert.equal(held.held, 1);
  assert.deepEqual(f.client.get(fact), fact);

  await f.enqueue();
  await f.runDue();
  f.client.put(fromKey(guardKey, 'playerHistoryFactIdentity', { ...identity, factDigest: 'f'.repeat(64) }));
  assert.equal((await f.runDue()).held, 1, 'a compact guard without an exact digest match is kept');
  assert(f.client.get(guard));
  f.client.put(guard);
  assert.equal((await f.runDue()).deleted, 1, 'the older result cleanup accepts a verified versioned guard');
  assert.equal(f.client.get(guard), undefined);
  assert.deepEqual(f.client.get(fact), fact);

  f.client.beforeNextWrite = () => f.client.put(guard);
  assert.equal((await f.runArchiveDue()).conflicted, 1);
  assert.deepEqual(f.client.get(fact), fact);
  f.client.items.delete(itemId(guard));
  f.client.loseNextAck = true;
  await assert.rejects(f.runArchiveDue(), /lost acknowledgement/);
  assert.equal(f.client.get(fact), undefined);
  assert.deepEqual(f.queuedArchive(), []);
  assert(f.client.get(keys.metadata));
  assert(f.client.get(keys.generationAudit));
  assert.deepEqual(await liveResult(f.store), published);
});

test('archived summary cleanup only deletes displaced keys even while the former generation serves the live projection', async () => {
  const f = resultFixture();
  const prior = await f.publish(spec, [resultFacts(1, 'old'), resultFacts(2, 'old')]);
  f.client.put(currentSource('append'));
  assert(await f.store.appendFinishedGame({ context: resultSpec(newer, 'append').context, predecessor: prior,
    calculatedAt: at, facts: resultFacts(4, 'append'), actions: [] }));
  f.clearOutputQueues();
  const formerMeta = value(f.client.get(keys.metadata)!);
  const former = formerMeta.summaryKeys as Record<string, string>;
  const winter = former[`SEASON#${historyHash('winter')}`]!, spring = former[`SEASON#${historyHash('spring')}`]!;
  const stale = [former.CAREER!, spring].sort();
  const published = await liveResult(f.store);

  await f.enqueueArchivedFacts();
  assert.equal((await f.runArchiveDue()).held, 1, 'ordered input stays live while its projection is shared');
  f.clearOutputQueues();
  await f.enqueueArchivedSummaries(target.generation, Object.values(former));
  assert.equal((await f.runArchiveDue()).deleted, 2);
  assert.deepEqual(f.queuedArchive(), []);
  for (const sk of stale) assert.equal(f.client.get(historyKey(outputPk, sk)), undefined);
  assert(f.client.get(historyKey(outputPk, winter)));
  assert.deepEqual(value(f.client.get(keys.metadata)!), { ...formerMeta, retiredSummaryKeys: stale });
  assert(f.client.get(keys.generationAudit));
  assert.deepEqual(await liveResult(f.store), published);
});

test('archived summary retirement pins the metadata and references of the physical owner of an inherited state', async () => {
  const f = resultFixture({ controlRetirement: true });
  const prior = await f.publish(spec, [resultFacts(1, 'old'), resultFacts(2, 'old')]);
  f.client.put(currentSource('append'));
  assert(await f.store.appendFinishedGame({ context: resultSpec(newer, 'append').context, predecessor: prior,
    calculatedAt: at, facts: resultFacts(4, 'append'), actions: [] }));
  const previous = (await f.store.getPublication(target.leagueId, target.playerId))!;
  const previousMetaKey = historyRetirementKeys({ ...target, generation: previous.generation }).metadata;
  const inherited = value(f.client.get(previousMetaKey)!).summaryKeys[`SEASON#${historyHash('winter')}`];
  assert(inherited.startsWith(targetOutputPrefix));
  await f.publish(resultSpec(replacement, 'new'), [resultFacts(1, 'new'), resultFacts(2, 'new'), resultFacts(4, 'new')]);
  f.clearOutputQueues();
  const summary = f.client.get(historyKey(outputPk, inherited))!;
  const published = await liveResult(f.store);
  await f.enqueueArchivedSummaries(previous.generation, [inherited]);

  f.client.beforeNextWrite = () => f.client.put(compare(null));
  assert.equal((await f.runArchiveDue()).conflicted, 1);
  assert.deepEqual(f.client.get(summary), summary);
  assert.equal((await f.runArchiveDue()).held, 1);
  assert.deepEqual(f.client.get(summary), summary);
  f.client.items.delete(itemId(keys.comparison));
  assert.equal((await f.runArchiveDue()).deleted, 1);
  assert.equal(f.client.get(summary), undefined);
  assert.deepEqual(value(f.client.get(previousMetaKey)!).retiredSummaryKeys, [inherited]);
  assert(f.client.get(keys.metadata));
  assert(f.client.get(keys.generationAudit));
  assert.deepEqual(new Set(f.queuedControls().map(ticket => value(ticket).target.generation)),
    new Set([previous.generation, target.generation]), 'completion also revisits the earlier physical owner');
  assert.deepEqual(await liveResult(f.store), published);
});

test('archive cleanup requires current coverage when the published source revision is older', async () => {
  const f = resultFixture();
  await f.publish(spec, [resultFacts(1, 'old')]);
  const current = resultSpec(newer, 'new');
  const readinessRevision = 'readiness';
  await f.publish({ ...current, context: { ...current.context, readinessRevision, ruleVersion: ACHIEVEMENT_RULE_VERSION } },
    [resultFacts(1, 'new')]);
  f.clearOutputQueues();
  const careerKey = value(f.client.get(keys.metadata)!).summaryKeys.CAREER;
  const career = f.client.get(historyKey(outputPk, careerKey))!;
  f.client.put(currentSource('later'));
  await f.enqueueArchivedSummaries(target.generation, [careerKey]);
  assert.equal((await f.runArchiveDue()).held, 1);
  assert.deepEqual(f.client.get(career), career);

  const coverageKey = historyKey(keys.source.pk!.S!, HISTORY_COVERAGE_SK);
  const base = createHistoryCoverage(target.leagueId, 'new', readinessRevision);
  const unaffected = fromKey(coverageKey, HISTORY_COVERAGE_TYPE, extendHistoryCoverage(base, 'later', ['other'], 'another-game'));
  const affected = fromKey(coverageKey, HISTORY_COVERAGE_TYPE, extendHistoryCoverage(base, 'later', [target.playerId], 'another-game'));
  f.client.put(unaffected);
  f.client.beforeNextWrite = () => f.client.put(affected);
  assert.equal((await f.runArchiveDue()).conflicted, 1);
  assert.equal((await f.runArchiveDue()).held, 1);
  assert.deepEqual(f.client.get(career), career);
  f.client.put(unaffected);
  assert.equal((await f.runArchiveDue()).deleted, 1);
  assert.equal(f.client.get(career), undefined);
});

test('drained archive output schedules control retirement and gates closure deletion separately', async () => {
  const f = resultFixture({ controlRetirement: true });
  await f.publish(spec, []);
  await f.publish(resultSpec(newer, 'new'), []);
  f.clearOutputQueues();
  const career = value(f.client.get(keys.metadata)!).summaryKeys.CAREER;
  const marker = fromKey(keys.seal, 'playerHistoryStagingSeal', { ...target, version: 1, sealedAt: at });
  f.client.put(marker);
  const current = await liveResult(f.store);
  await f.enqueueArchivedSummaries(target.generation, [career]);
  assert.equal((await f.runArchiveDue()).deleted, 1);
  assert.equal(f.queuedControls().length, 1);
  assert.equal(value(f.queuedControls()[0]!).stage, 'controls');

  f.client.loseNextAck = true;
  await assert.rejects(f.runControlDue(), /lost acknowledgement/);
  assert.equal(f.client.get(keys.metadata), undefined);
  assert.equal(f.client.get(keys.generationAudit), undefined);
  assert.deepEqual(f.client.get(keys.seal), marker);
  assert.equal(f.queuedControls().length, 1);
  assert.equal(value(f.queuedControls()[0]!).stage, 'closure');
  assert.equal((await f.run('2026-12-16T02:00:00.000Z')).inspected, 0, 'closure work stays parked');

  const worker = new HistoryRetirementWorker(f.client, table, { now: () => new Date('2026-12-16T02:00:00.000Z') },
    { controlRetirement: true, closureRetirement: true });
  assert.equal((await worker.run()).deleted, 1);
  assert.equal(f.client.get(keys.seal), undefined);
  assert.equal(f.queuedControls().length, 0);
  assert.deepEqual(await liveResult(f.store), current);
});

test('final retirement holds outputs, inherited work tickets and a racing job', async () => {
  const f = resultFixture({ controlRetirement: true, closureRetirement: true });
  await f.publish(spec, []);
  await f.publish(resultSpec(newer, 'new'), []);
  f.clearOutputQueues();
  const career = value(f.client.get(keys.metadata)!).summaryKeys.CAREER;
  const marker = fromKey(keys.seal, 'playerHistoryStagingSeal', { ...target, version: 1, sealedAt: at });
  f.client.put(marker);
  await f.enqueueControls();
  assert.equal((await f.runControlDue()).held, 1, 'generation output remains');
  assert(f.client.get(keys.metadata));
  f.client.items.delete(itemId(historyKey(outputPk, career)));

  const future = requestHistoryArchivedSummaryRetirement(table, { ...target, generation: replacement }, [career],
    '2026-12-30T00:00:00.000Z').Put!.Item!;
  f.client.put(future);
  assert.equal((await f.runControlDue()).held, 1, 'a later ticket refers to a summary physically owned here');
  assert(f.client.get(keys.generationAudit));
  f.client.items.delete(itemId(future));

  f.client.beforeNextWrite = () => f.client.put(pendingOwner(spec));
  assert.equal((await f.runControlDue()).conflicted, 1, 'ownership change is checked in the delete transaction');
  assert(f.client.get(keys.metadata));
  assert(f.client.get(keys.generationAudit));
  assert.deepEqual(f.client.get(keys.seal), marker);
  f.client.items.delete(itemId(keys.job));
  assert.equal((await f.runControlDue()).deleted, 2);
  assert.equal((await f.runControlDue()).deleted, 1);
});

test('final retirement resumes bounded sibling reads and restarts when its authority changes', async () => {
  const f = resultFixture({ controlRetirement: true });
  await f.publish(spec, []);
  await f.publish(resultSpec(newer, 'new'), []);
  f.clearOutputQueues();
  f.client.items.delete(itemId(historyKey(outputPk, value(f.client.get(keys.metadata)!).summaryKeys.CAREER)));
  f.client.put(fromKey(keys.seal, 'playerHistoryStagingSeal', { ...target, version: 1, sealedAt: at }));
  const future = '2026-12-22T00:00:00.000Z';
  for (let offset = 1; offset <= 320; offset++) {
    const generation = `10000000-0000-4000-8000-${offset.toString(16).padStart(12, '0')}`;
    f.client.put(requestHistoryResultRetirement(table, { ...target, generation }, future).Put!.Item!);
  }
  await f.enqueueControls();
  const first = await f.runControlDue();
  assert.equal(first.deleted, 0);
  assert.equal(first.held, 0);
  assert.equal(first.completed, 0);
  const saved = value(f.queuedControls()[0]!);
  assert.equal(saved.review.queue, 1);
  assert(saved.review.after.startsWith('DUE#'));

  const current = { ...value(f.client.get(keys.publication)!), evidenceVersion: 'new' };
  f.client.put(fromKey(keys.publication, 'playerHistoryPublication', current));
  f.client.put(fromKey(keys.publicationAudit!, 'playerHistoryPublicationAudit', current));
  const newStaging = requestHistoryRetirement(table, target, 'published', future).Put!.Item!;
  f.client.put(newStaging);
  assert.equal((await f.runControlDue()).held, 1, 'changed authority must recheck the earlier staging queue');
  assert.equal(value(f.queuedControls()[0]!).review, undefined);
  assert(f.client.get(keys.metadata));
  assert(f.client.get(keys.generationAudit));
  f.client.items.delete(itemId(newStaging));

  assert.equal((await f.runControlDue()).deleted, 0);
  assert.equal((await f.runControlDue()).deleted, 2, 'more than 100 unrelated tickets do not block retirement');
  assert.equal(f.queued().length, 320);
  assert(f.client.get(keys.seal));
});
