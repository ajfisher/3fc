import assert from 'node:assert/strict';
import test from 'node:test';
import { GetItemCommand, QueryCommand, TransactGetItemsCommand, TransactWriteItemsCommand,
  type TransactWriteItem } from '@aws-sdk/client-dynamodb';
import { historyHash, historyKey, historyRow, PlayerHistoryError, type HistoryGeneration, type HistoryItem } from '../data/player-history-model.js';
import { historyRetirementKeys, historyStagingPrefix, reviewHistoryRetirement,
  type HistoryRetirementEvidence, type HistoryRetirementReason } from '../data/player-history-retirement-policy.js';
import { HistoryRetirementWorker, historyRetirementPartition, requestHistoryRetirement } from '../data/player-history-retirement.js';
import { historyStagingOpen } from '../data/player-history-staging.js';
import { PlayerHistoryStore } from '../data/player-history-store.js';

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
      const rows = [...this.items.values()].filter(item => {
        const sk = item.sk!.S!;
        return item.pk!.S === pk && (values[':prefix']
          ? sk.startsWith(values[':prefix'].S!)
          : sk >= values[':from'].S! && sk <= values[':until'].S!);
      }).sort((a, b) => Buffer.compare(Buffer.from(a.sk!.S!), Buffer.from(b.sk!.S!)));
      const items = rows.slice(0, input.Limit);
      return { Items: structuredClone(items), Count: items.length, ScannedCount: items.length,
        ...(rows.length > items.length ? { LastEvaluatedKey: historyKey(pk, items.at(-1)!.sk!.S!) } : {}) };
    }
    assert(command instanceof TransactWriteItemsCommand, 'retirement uses only bounded reads and transactions');
    const first = this.beforeNextWrite;
    this.beforeNextWrite = undefined;
    first?.();
    const actions = command.input.TransactItems!;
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

const currentSource = (revision = 'new') => fromKey(keys.source, 'playerHistorySource', { leagueId: target.leagueId, revision });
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
  for (let i = 0; i < 56; i++) f.client.put(staging(i));
  assert.equal((await store.beginGeneration(spec)).phase, 'collecting');
  await f.request();
  assert.equal((await f.run(3_599_999)).inspected, 0);
  assert.equal(f.client.get(keys.seal), undefined);
  assert.equal((await f.run(1)).sealed, 1);
  assert.equal(value(f.client.get(keys.metadata)!).phase, 'retired');
  assert.equal(f.remaining(), 56, 'closing the generation does not delete its staging');
  await assert.rejects(store.beginGeneration(spec), error => error instanceof PlayerHistoryError && error.code === 'history_changed');
  f.client.loseNextAck = true;
  await assert.rejects(f.run(1000), /lost acknowledgement/);
  assert.equal(f.remaining(), 31, 'the deletion and queue checkpoint committed together');
  assert.equal((await f.run(1000)).deleted, 25);
  assert.equal((await f.run(1000)).deleted, 6);
  assert.equal((await f.run(1000)).completed, 1);
  assert.equal(f.remaining(), 0);
  assert.equal(f.queued().length, 0);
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
  await assert.rejects(store.beginGeneration(spec), error => error instanceof PlayerHistoryError && error.code === 'history_changed');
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
