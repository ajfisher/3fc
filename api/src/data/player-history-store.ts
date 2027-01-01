import { randomUUID } from 'node:crypto';
import { GetItemCommand, QueryCommand, TransactWriteItemsCommand,
  type GetItemCommandOutput, type QueryCommandOutput, type TransactWriteItem } from '@aws-sdk/client-dynamodb';
import type { AchievementScopeContext, PlayerAppearance } from '@3fc/contracts';
import { applyAppearance, emptyAccumulator, type AchievementAccumulator, type MatchFacts } from '../achievements/evaluate.js';
import { compareMatchOrder, matchFactsSchema, matchOrderKey } from '../achievements/facts.js';
import { PlayerHistoryError, historyBody, historyHash, historyKey, historyPartition, historyRow,
  type HistoryAward, type HistoryClient, type HistoryContext, type HistoryGeneration, type HistoryItem,
  type HistoryPage, type HistoryPublication, type HistorySummary } from './player-history-model.js';
import { historyStagingOpen } from './player-history-staging.js';
import { requestHistoryArchivedFactRetirement, requestHistoryArchivedSummaryRetirement, requestHistoryAwardRetirement,
  requestHistoryResultRetirement, requestHistoryRetiredOutputRetirement } from './player-history-retirement.js';
import { historyRetirementTargetSchema } from './player-history-retirement-policy.js';
import { historyGenerationOwnerCheck } from './player-history-ownership.js';

/** This callback is constructed by the worker from the authoritative source adapter.
 * It is never an HTTP/queue payload or a caller-provided completion attestation. */
export type HistoryCollector = (input: { context: HistoryContext; owner: HistoryItem; checkpoint: HistoryItem;
  memberId: string; cursor: string | null; limit: number }) =>
  Promise<{ matches: MatchFacts[]; cursor: string | null }>;
export type HistoryPhase = 'collecting' | 'evaluating' | 'complete' | 'published';
interface GenerationRecord {
  spec: HistoryGeneration;
  storageVersion?: 2;
  previousPublication: string | null;
  phase: HistoryPhase;
  version: number;
  member: number;
  sourceCursor: string | null;
  collected: number;
  evaluated: number;
  evaluationCursor: string | null;
  evaluationDone: boolean;
  summaryKeys: Record<string, string>;
  latest: PlayerAppearance | null;
  seasons: Array<{ seasonId: string; lastPlayedAt: string }>;
}
interface Snapshot { pk: string; sk: string; item: HistoryItem; value: GenerationRecord }
interface FactRecord { facts: MatchFacts; collectionVersion: number }
export interface HistoryStep { phase: HistoryPhase; collected: number; evaluated: number; evaluationDone: boolean; done: boolean }
interface Cursor { version: 1; pk: string; generation: string; prefix: string; last: string }
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const unavailable = (message: string): never => { throw new PlayerHistoryError('history_unavailable', message); };
const changed = (): never => { throw new PlayerHistoryError('history_changed', 'History changed; restart from its current checkpoint.'); };
const invalidCursor = (): never => { throw new PlayerHistoryError('invalid_cursor', 'History continuation is invalid or stale.'); };
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => {
  if (item && typeof item === 'object' && !Array.isArray(item)) return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return item;
});
const scopeKey = (scope: AchievementScopeContext): string => scope.scope === 'career' ? 'CAREER' : `SEASON#${historyHash(scope.seasonId)}`;
const generationPrefix = (generation: string): string => `GEN#${historyHash(generation)}#`;
const summaryKey = /^GEN#[a-f0-9]{64}#STATE#[0-9]{16}#(?:CAREER|SEASON#[a-f0-9]{64})$/;
const seasonAppearanceType = 'playerHistorySeasonAppearance';
const stateKey = (prefix: string, ordinal: number, scope: string): string =>
  `${prefix}STATE#${String(ordinal).padStart(16, '0')}#${scope}`;
const step = (record: GenerationRecord): HistoryStep => ({ phase: record.phase, collected: record.collected,
  evaluated: record.evaluated, evaluationDone: record.evaluationDone, done: record.phase === 'complete' || record.phase === 'published' });

/** Internal storage boundary. Routes authenticate league access separately. Staging leaves
 * the published generation intact, and publication retains previous results and award evidence. */
export class PlayerHistoryStore {
  constructor(private readonly client: HistoryClient, private readonly tableName: string, private readonly compactRebuilds = false) {}

  private row(pk: string, sk: string, type: string, data: unknown): HistoryItem {
    const row = historyRow(pk, sk, type, data);
    row.data = { S: canonical(data) };
    return row;
  }
  private async read(pk: string, sk: string): Promise<HistoryItem | null> {
    return ((await this.client.send(new GetItemCommand({ TableName: this.tableName,
      Key: historyKey(pk, sk), ConsistentRead: true }))) as GetItemCommandOutput).Item ?? null;
  }
  private equals(item: HistoryItem): Pick<NonNullable<TransactWriteItem['ConditionCheck']>, 'ConditionExpression' | 'ExpressionAttributeNames' | 'ExpressionAttributeValues'> {
    return { ConditionExpression: '#data = :expected', ExpressionAttributeNames: { '#data': 'data' },
      ExpressionAttributeValues: { ':expected': item.data! } };
  }
  private guard(snapshot: Snapshot): TransactWriteItem {
    return { ConditionCheck: { TableName: this.tableName, Key: historyKey(snapshot.pk, snapshot.sk), ...this.equals(snapshot.item) } };
  }
  private async transact(actions: TransactWriteItem[]): Promise<void> {
    if (actions.length > 100 || Buffer.byteLength(JSON.stringify(actions)) > 3_500_000) unavailable('History transaction exceeds its bounded budget.');
    const keys = actions.map(action => { const op = action.Put ?? action.Update ?? action.Delete ?? action.ConditionCheck;
      if (!op || op.TableName !== this.tableName) return unavailable('Invalid history transaction.');
      const key = action.Put?.Item ?? ('Key' in op ? op.Key : undefined);
      return canonical([key?.pk, key?.sk]); });
    if (new Set(keys).size !== keys.length) unavailable('Conflicting history transaction actions.');
    try { await this.client.send(new TransactWriteItemsCommand({ TransactItems: actions })); }
    catch (error) {
      const failure = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
      if (failure.name === 'ConditionalCheckFailedException' || (failure.name === 'TransactionCanceledException' &&
        failure.CancellationReasons?.some(reason => reason.Code === 'ConditionalCheckFailed'))) changed();
      throw error;
    }
  }
  private validateSpec(spec: HistoryGeneration): void {
    const context = spec.context;
    if (!text(spec.generation) || !text(spec.calculatedAt) || !Number.isFinite(Date.parse(spec.calculatedAt)) ||
      !context || ![context.playerId, context.leagueId, context.sourceRevision, context.identityWriteVersion, context.identityEpoch].every(text) ||
      !Array.isArray(context.members) || context.members.length < 1 || context.members.length > 20 ||
      !context.members.every(text) || !context.members.includes(context.playerId) || new Set(context.members).size !== context.members.length ||
      !Array.isArray(context.checks) || context.checks.length < 1 || context.checks.length > 40 ||
      context.checks.some(check => !check.ConditionCheck || check.ConditionCheck.TableName !== this.tableName || check.Put || check.Update || check.Delete))
      unavailable('Invalid trusted history generation context.');
  }
  private async snapshot(spec: HistoryGeneration): Promise<Snapshot> {
    this.validateSpec(spec);
    const pk = historyPartition(spec.context.leagueId, spec.context.playerId), sk = `${generationPrefix(spec.generation)}META`;
    const item = await this.read(pk, sk);
    if (!item) unavailable('History generation does not exist.');
    const value = historyBody<GenerationRecord | { phase: 'retired' }>(item!, pk, sk, 'playerHistoryGeneration');
    if (value?.phase === 'retired') return changed();
    if (!value || canonical(value.spec) !== canonical(spec) ||
      (value.storageVersion !== undefined && value.storageVersion !== 2) ||
      ![value.version, value.member, value.collected, value.evaluated].every(number => Number.isSafeInteger(number) && number >= 0 && number < Number.MAX_SAFE_INTEGER) ||
      !Array.isArray(value.seasons) || value.seasons.length > 256 || !value.summaryKeys || Object.keys(value.summaryKeys).length > 257 ||
      !['collecting', 'evaluating', 'complete', 'published'].includes(value.phase)) unavailable('Malformed history generation.');
    return { pk, sk, item: item!, value };
  }
  private async advance(snapshot: Snapshot, ownership: TransactWriteItem, value: GenerationRecord, other: TransactWriteItem[] = []): Promise<void> {
    await this.transact([ownership, ...other, { Put: { TableName: this.tableName,
      Item: this.row(snapshot.pk, snapshot.sk, 'playerHistoryGeneration', { ...value, version: snapshot.value.version + 1 }),
      ...this.equals(snapshot.item) } }]);
  }
  /** Immutable writes tolerate exact retry only; even an unpublished row cannot be replaced. */
  private async stage(snapshot: Snapshot, ownership: TransactWriteItem, rows: HistoryItem[]): Promise<void> {
    for (let offset = 0; offset < rows.length; offset += 5) {
      const chunk = rows.slice(offset, offset + 5);
      await this.transact([ownership, this.guard(snapshot), ...chunk.map(Item => ({ Put: { TableName: this.tableName, Item,
        ConditionExpression: 'attribute_not_exists(pk) OR #data = :same', ExpressionAttributeNames: { '#data': 'data' },
        ExpressionAttributeValues: { ':same': Item.data! } } }))]);
    }
  }
  async beginGeneration(spec: HistoryGeneration, owner: HistoryItem): Promise<HistoryStep> {
    this.validateSpec(spec);
    const ownership = historyGenerationOwnerCheck(this.tableName, spec, owner);
    const pk = historyPartition(spec.context.leagueId, spec.context.playerId), sk = `${generationPrefix(spec.generation)}META`;
    const existing = await this.read(pk, sk);
    if (existing) return step((await this.snapshot(spec)).value);
    const prior = await this.read(pk, 'PUBLISHED');
    const value: GenerationRecord = { spec, ...(this.compactRebuilds ? { storageVersion: 2 } as const : {}),
      previousPublication: prior?.data?.S ?? null, phase: 'collecting', version: 0,
      member: 0, sourceCursor: null, collected: 0, evaluated: 0, evaluationCursor: null, evaluationDone: false,
      summaryKeys: {}, latest: null, seasons: [] };
    await this.transact([...spec.context.checks, ownership, historyStagingOpen(this.tableName, pk, spec.generation), { Put: { TableName: this.tableName,
      Item: this.row(pk, sk, 'playerHistoryGeneration', value), ConditionExpression: 'attribute_not_exists(pk)' } }]);
    return step(value);
  }
  private async stageMatch(snapshot: Snapshot, ownership: TransactWriteItem, facts: MatchFacts): Promise<void> {
    // A repeated game from a different member/page is contradictory canonical history.
    // The collection version makes that fail closed while allowing the same step's retry.
    const prefix = generationPrefix(snapshot.value.spec.generation), record: FactRecord = { facts, collectionVersion: snapshot.value.version };
    const orderKey = matchOrderKey(facts);
    const ordered = this.row(snapshot.pk, `${prefix}FACT#${orderKey}`, 'playerHistoryFact', record);
    const guard = snapshot.value.storageVersion === 2 ? { version: 2, gameId: facts.gameId, orderKey,
      collectionVersion: record.collectionVersion, factDigest: historyHash(ordered.data!.S!) } : record;
    await this.stage(snapshot, ownership, [ordered,
      this.row(snapshot.pk, `${prefix}GAME#${historyHash(facts.gameId)}`, 'playerHistoryFactIdentity', guard)]);
  }
  /** One authoritative member page per call; only this path advances collection coverage. */
  async collectNext(spec: HistoryGeneration, owner: HistoryItem, readPage: HistoryCollector): Promise<HistoryStep> {
    const snapshot = await this.snapshot(spec), current = snapshot.value;
    if (current.phase !== 'collecting') return step(current);
    const ownership = historyGenerationOwnerCheck(this.tableName, spec, owner);
    const memberId = spec.context.members[current.member];
    if (!memberId) unavailable('Invalid member collection checkpoint.');
    const page = await readPage({ context: structuredClone(spec.context), owner: structuredClone(owner),
      checkpoint: structuredClone(snapshot.item), memberId, cursor: current.sourceCursor, limit: 5 });
    if (!page || !Array.isArray(page.matches) || page.matches.length > 5 ||
      (page.cursor !== null && (!text(page.cursor) || page.cursor.length > 8192 || page.cursor === current.sourceCursor)))
      unavailable('Invalid authoritative history page.');
    const facts = page.matches.map(value => matchFactsSchema.parse(value));
    if (facts.some(value => value.leagueId !== spec.context.leagueId || value.sourceRevision !== spec.context.sourceRevision) || new Set(facts.map(value => value.gameId)).size !== facts.length)
      unavailable('History source page crosses scope or repeats a game.');
    for (const value of facts) await this.stageMatch(snapshot, ownership, value);
    const member = page.cursor === null ? current.member + 1 : current.member;
    const next: GenerationRecord = { ...current, member, sourceCursor: page.cursor, collected: current.collected + facts.length,
      phase: member === spec.context.members.length ? 'evaluating' : 'collecting' };
    if (next.phase === 'evaluating') {
      const key = stateKey(generationPrefix(spec.generation), current.storageVersion === 2 ? next.collected : 0, 'CAREER');
      next.summaryKeys = { CAREER: key };
      if (current.storageVersion === 2) {
        await this.advance(snapshot, ownership, next, [this.stateWrite(snapshot, key, emptyAccumulator())]);
        return step(next);
      }
      await this.stageSummary(snapshot, ownership, key, emptyAccumulator());
    }
    await this.advance(snapshot, ownership, next);
    return step(next);
  }
  private async query(pk: string, prefix: string, last: string | null, limit: number, forward: boolean): Promise<{ rows: HistoryItem[]; last: string | null }> {
    const response = await this.client.send(new QueryCommand({ TableName: this.tableName, ConsistentRead: true,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': { S: pk }, ':prefix': { S: prefix } }, Limit: limit,
      ScanIndexForward: forward, ...(last ? { ExclusiveStartKey: historyKey(pk, last) } : {}) })) as QueryCommandOutput;
    const rows = response.Items ?? [];
    if (!Array.isArray(rows) || rows.length > limit) unavailable('Malformed history page.');
    let prior = last;
    for (const row of rows) {
      const key = row.sk?.S;
      if (row.pk?.S !== pk || !key?.startsWith(prefix) || (prior && (forward ? key <= prior : key >= prior))) unavailable('Non-progressing history page.');
      prior = key!;
    }
    const next = response.LastEvaluatedKey && Object.keys(response.LastEvaluatedKey).length ? response.LastEvaluatedKey : null;
    if (next && (next.pk?.S !== pk || !next.sk?.S?.startsWith(prefix) || !rows.length || next.sk.S !== prior)) unavailable('Malformed history continuation.');
    return { rows, last: next?.sk?.S ?? null };
  }
  private async state(snapshot: Snapshot, key: string): Promise<AchievementAccumulator> {
    if (!key.startsWith(`${generationPrefix(snapshot.value.spec.generation)}STATE#`)) unavailable('Invalid summary reference.');
    return this.readState(snapshot, key);
  }
  private async readState(snapshot: Snapshot, key: string): Promise<AchievementAccumulator> {
    const item = await this.read(snapshot.pk, key);
    if (!item) unavailable('History summary is missing.');
    const value = historyBody<HistorySummary>(item!, snapshot.pk, key, 'playerHistorySummary');
    if (!value?.state || !value.state.totals || !value.state.counts) unavailable('Malformed history summary.');
    return value.state;
  }
  private async stageSummary(snapshot: Snapshot, ownership: TransactWriteItem, key: string, state: AchievementAccumulator): Promise<void> {
    await this.stage(snapshot, ownership, [this.row(snapshot.pk, key, 'playerHistorySummary', { state })]);
  }
  private stateWrite(snapshot: Snapshot, key: string, state: AchievementAccumulator): TransactWriteItem {
    return { Put: { TableName: this.tableName, Item: this.row(snapshot.pk, key, 'playerHistorySummary', { state }) } };
  }
  private async stageAwards(snapshot: Snapshot, ownership: TransactWriteItem, awards: HistoryAward[]): Promise<void> {
    const prefix = generationPrefix(snapshot.value.spec.generation);
    await this.stage(snapshot, ownership, awards.map(award => this.row(snapshot.pk,
      `${prefix}AWARD#${scopeKey(award)}#${award.earnedAt}#${award.id}`, 'playerHistoryAward', award)));
  }
  /** Awards and appearances stage immutably. Compact states advance with the checkpoint in the same transaction. */
  async evaluateNext(spec: HistoryGeneration, owner: HistoryItem): Promise<HistoryStep> {
    const snapshot = await this.snapshot(spec), current = snapshot.value;
    if (current.phase !== 'evaluating') {
      if (current.phase === 'collecting') unavailable('Collection coverage is not complete.');
      return step(current);
    }
    if (current.evaluationDone) return step(current);
    const ownership = historyGenerationOwnerCheck(this.tableName, spec, owner);
    const prefix = generationPrefix(spec.generation);
    const page = await this.query(snapshot.pk, `${prefix}FACT#`, current.evaluationCursor, 1, true);
    if (!page.rows.length) {
      if (current.collected !== current.evaluated) unavailable('History evaluation coverage mismatch.');
      const next = { ...current, evaluationDone: true };
      await this.advance(snapshot, ownership, next);
      return step(next);
    }
    const row = page.rows[0], fact = historyBody<FactRecord>(row, snapshot.pk, row.sk!.S!, 'playerHistoryFact');
    const facts = matchFactsSchema.parse(fact.facts);
    if (row.sk!.S !== `${prefix}FACT#${matchOrderKey(facts)}` || facts.leagueId !== spec.context.leagueId ||
      facts.sourceRevision !== spec.context.sourceRevision) unavailable('Malformed staged fact.');
    const career = await this.state(snapshot, current.summaryKeys.CAREER);
    const seasonScope: AchievementScopeContext = { scope: 'season', seasonId: facts.seasonId }, season = scopeKey(seasonScope);
    const priorSeason = current.summaryKeys[season] ? await this.state(snapshot, current.summaryKeys[season]) : emptyAccumulator();
    const compact = current.storageVersion === 2;
    // A competing worker may have advanced the fixed state keys while we were reading them.
    if (compact && (await this.read(snapshot.pk, snapshot.sk))?.data?.S !== snapshot.item.data?.S) changed();
    const careerResult = applyAppearance(career, facts, spec.context.playerId, 'career');
    const seasonResult = applyAppearance(priorSeason, facts, spec.context.playerId, 'season');
    // Collection fixes the final ordinal. Only this generation can read its
    // working states, and transitioning to complete freezes them.
    const ordinal = compact ? current.collected : current.evaluated + 1;
    const careerKey = stateKey(prefix, ordinal, 'CAREER'), seasonKey = stateKey(prefix, ordinal, season);
    await this.stageAwards(snapshot, ownership,
      [...careerResult.unlocks, ...seasonResult.unlocks].map(award => ({ ...award, calculatedAt: spec.calculatedAt })));
    if (!compact) {
      await this.stageSummary(snapshot, ownership, careerKey, careerResult.state);
      await this.stageSummary(snapshot, ownership, seasonKey, seasonResult.state);
    }
    const appearance = careerResult.appearance;
    if (appearance) await this.stage(snapshot, ownership, [
      this.row(snapshot.pk, `${prefix}MATCH#${matchOrderKey(facts)}`, 'playerHistoryAppearance', appearance),
      this.row(snapshot.pk, `${prefix}${season}#MATCH#${matchOrderKey(facts)}`, 'playerHistoryAppearance', appearance)
    ]);
    const seasons = [...current.seasons];
    if (appearance) {
      const index = seasons.findIndex(value => value.seasonId === facts.seasonId);
      const value = { seasonId: facts.seasonId, lastPlayedAt: facts.kickoffAt };
      if (index < 0) seasons.push(value); else seasons[index] = value;
    }
    if (seasons.length > 256 || Object.keys(current.summaryKeys).length + (current.summaryKeys[season] ? 0 : 1) > 257)
      unavailable('History has too many seasons for this bounded generation.');
    const next: GenerationRecord = { ...current, evaluated: current.evaluated + 1, evaluationCursor: row.sk!.S!,
      summaryKeys: { ...current.summaryKeys, CAREER: careerKey, [season]: seasonKey },
      latest: appearance ?? current.latest, seasons };
    await this.advance(snapshot, ownership, next, compact ? [
      this.stateWrite(snapshot, careerKey, careerResult.state), this.stateWrite(snapshot, seasonKey, seasonResult.state)
    ] : []);
    return step(next);
  }
  async markComplete(spec: HistoryGeneration, owner: HistoryItem): Promise<HistoryStep> {
    const snapshot = await this.snapshot(spec), current = snapshot.value;
    if (current.phase === 'complete' || current.phase === 'published') return step(current);
    if (current.phase !== 'evaluating' || !current.evaluationDone || current.member !== spec.context.members.length ||
      current.sourceCursor !== null || current.collected !== current.evaluated || !current.summaryKeys.CAREER)
      unavailable('Trusted collection and evaluation checkpoints are not exhausted.');
    for (const key of Object.values(current.summaryKeys)) await this.state(snapshot, key);
    const next: GenerationRecord = { ...current, phase: 'complete' };
    await this.advance(snapshot, historyGenerationOwnerCheck(this.tableName, spec, owner), next);
    return step(next);
  }
  private async retirePreviousSummaries(pk: string, prior: HistoryPublication, publishedAt: string): Promise<TransactWriteItem[]> {
    const target = historyRetirementTargetSchema.safeParse({ leagueId: prior.leagueId, playerId: prior.playerId,
      generation: prior.generation });
    if (!target.success) return [];
    const sk = `${generationPrefix(prior.generation)}META`, item = await this.read(pk, sk);
    if (!item) return [];
    let metadata: GenerationRecord | null;
    try {
      metadata = historyBody<GenerationRecord>(item, pk, sk, 'playerHistoryGeneration');
    } catch (error) {
      if (error instanceof PlayerHistoryError) return [];
      throw error;
    }
    if (!metadata || metadata.phase !== 'published' || !metadata.summaryKeys ||
      metadata.spec?.generation !== prior.generation || metadata.spec.context?.leagueId !== prior.leagueId ||
      metadata.spec.context?.playerId !== prior.playerId) return [];
    const scopes = Object.entries(metadata.summaryKeys);
    if (!scopes.length || scopes.length > 257 || scopes.some(([scope, key]) =>
      typeof key !== 'string' || !summaryKey.test(key) || !key.endsWith(`#${scope}`))) return [];
    return [{ ConditionCheck: { TableName: this.tableName, Key: historyKey(pk, sk), ...this.equals(item) } },
      requestHistoryArchivedSummaryRetirement(this.tableName, target.data, scopes.map(([, key]) => key), publishedAt)];
  }

  async publish(spec: HistoryGeneration, owner: HistoryItem, publishedAt = new Date().toISOString()): Promise<HistoryPublication> {
    const snapshot = await this.snapshot(spec), current = snapshot.value;
    if (current.phase === 'published') {
      const active = await this.getPublication(spec.context.leagueId, spec.context.playerId);
      if (active?.generation !== spec.generation) changed();
      return active!;
    }
    if (current.phase !== 'complete') unavailable('History generation coverage is not complete.');
    const previous = current.previousPublication ? JSON.parse(current.previousPublication) as HistoryPublication : null;
    const publication: HistoryPublication = { generation: spec.generation, leagueId: spec.context.leagueId, playerId: spec.context.playerId,
      sourceRevision: spec.context.sourceRevision, readinessRevision: spec.context.readinessRevision, ruleVersion: spec.context.ruleVersion, identityWriteVersion: spec.context.identityWriteVersion, identityEpoch: spec.context.identityEpoch,
      calculatedAt: spec.calculatedAt, latest: current.latest, seasons: current.seasons,
      previousGeneration: previous?.generation ?? null };
    const Item = this.row(snapshot.pk, 'PUBLISHED', 'playerHistoryPublication', publication);
    const displaced = historyRetirementTargetSchema.safeParse({ leagueId: publication.leagueId, playerId: publication.playerId,
      generation: previous?.projectionGeneration ?? previous?.generation });
    const retirement: TransactWriteItem[] = [];
    if (displaced.success && previous?.leagueId === publication.leagueId && previous.playerId === publication.playerId) {
      retirement.push(requestHistoryResultRetirement(this.tableName, displaced.data, publishedAt),
        requestHistoryArchivedFactRetirement(this.tableName, displaced.data, publishedAt));
      if (previous.latest) retirement.push(requestHistoryAwardRetirement(this.tableName, displaced.data, publishedAt),
        requestHistoryRetiredOutputRetirement(this.tableName, displaced.data, 'career-appearance', publishedAt));
      if (previous.generation !== spec.generation) {
        retirement.push(...await this.retirePreviousSummaries(snapshot.pk, previous, publishedAt));
      }
    }
    await this.advance(snapshot, historyGenerationOwnerCheck(this.tableName, spec, owner), { ...current, phase: 'published' }, [...spec.context.checks,
      { Put: { TableName: this.tableName, Item,
        ...(current.previousPublication === null ? { ConditionExpression: 'attribute_not_exists(pk)' } : {
          ConditionExpression: '#data = :expected', ExpressionAttributeNames: { '#data': 'data' },
          ExpressionAttributeValues: { ':expected': { S: current.previousPublication } } }) } },
      { Put: { TableName: this.tableName, Item: this.row(snapshot.pk, `PUBLICATION#${historyHash(spec.generation)}`, 'playerHistoryPublicationAudit', publication),
        ConditionExpression: 'attribute_not_exists(pk)' } },
      ...retirement
    ]);
    return publication;
  }
  /** Keep the existing read ranges and commit an ordered match as one publication. */
  async appendFinishedGame(input: { context: HistoryContext; predecessor: HistoryPublication; facts: MatchFacts;
    calculatedAt: string; actions: TransactWriteItem[] }): Promise<boolean> {
    const { context, predecessor, calculatedAt, actions } = input;
    const facts = matchFactsSchema.parse(input.facts);
    const { leagueId, playerId } = context;
    if (facts.leagueId !== leagueId || facts.sourceRevision !== context.sourceRevision ||
        !facts.roster.some(member => member.playerId === playerId)) return false;
    const view = await this.publishedSnapshot(leagueId, playerId);
    if (!view || canonical(view.publication) !== canonical(predecessor)) return changed();
    const { publication, snapshot, pointer } = view;
    const baseline = snapshot.value;
    const prior = baseline.spec.context;
    if (publication.sourceRevision === context.sourceRevision || publication.identityEpoch !== context.identityEpoch ||
        publication.readinessRevision !== context.readinessRevision || publication.ruleVersion !== context.ruleVersion ||
        canonical([...prior.members].sort()) !== canonical([...context.members].sort()) ||
        Object.entries(baseline.summaryKeys).some(([scope, key]) => !summaryKey.test(key) || !key.endsWith(`#${scope}`))) return false;
    const auditSk = `PUBLICATION#${historyHash(publication.generation)}`;
    const audit = await this.read(snapshot.pk, auditSk);
    if (audit?.entityType?.S !== 'playerHistoryPublicationAudit' || audit.data?.S !== pointer.data?.S) return false;

    const season = scopeKey({ scope: 'season', seasonId: facts.seasonId });
    const career = await this.publishedState(view, 'CAREER');
    const previousSeason = await this.publishedState(view, season, facts.seasonId);
    if (career.first === undefined || previousSeason.first === undefined) return false;
    for (const saved of [career, previousSeason]) {
      if (saved.cursor && (saved.cursor.gameId === facts.gameId || compareMatchOrder(facts, saved.cursor) <= 0)) return false;
    }
    const careerResult = applyAppearance(career, facts, playerId, 'career');
    const seasonResult = applyAppearance(previousSeason, facts, playerId, 'season');
    const appearance = careerResult.appearance;
    if (!appearance) return false;
    const updatedSeason = { seasonId: facts.seasonId, lastPlayedAt: facts.kickoffAt };
    const seasons = publication.seasons.map(value => value.seasonId === facts.seasonId ? updatedSeason : value);
    if (!publication.seasons.some(value => value.seasonId === facts.seasonId)) seasons.push(updatedSeason);
    if (seasons.length > 256) return false;

    const generation = randomUUID();
    const spec = { generation, context, calculatedAt };
    this.validateSpec(spec);
    const prefix = generationPrefix(generation);
    const projectionGeneration = publication.projectionGeneration ?? publication.generation;
    const projection = generationPrefix(projectionGeneration);
    const order = matchOrderKey(facts);
    const ordinal = String(baseline.evaluated + 1).padStart(16, '0');
    const careerKey = `${prefix}STATE#${ordinal}#CAREER`, seasonKey = `${prefix}STATE#${ordinal}#${season}`;
    const next: HistoryPublication = { ...publication, generation, projectionGeneration, sourceRevision: context.sourceRevision,
      identityWriteVersion: context.identityWriteVersion, calculatedAt, latest: appearance, seasons, previousGeneration: publication.generation };
    const meta: GenerationRecord = { ...baseline, spec, previousPublication: pointer.data!.S!, version: 0,
      collected: baseline.collected + 1, evaluated: baseline.evaluated + 1, evaluationCursor: null, latest: appearance, seasons,
      summaryKeys: { ...baseline.summaryKeys, CAREER: careerKey, [season]: seasonKey } };
    const insert = (sk: string, type: string, value: unknown): TransactWriteItem => ({ Put: { TableName: this.tableName,
      Item: this.row(snapshot.pk, sk, type, value), ConditionExpression: 'attribute_not_exists(pk)' } });
    const awards = [...careerResult.unlocks, ...seasonResult.unlocks];
    const target = historyRetirementTargetSchema.safeParse({ leagueId, playerId, generation: publication.generation });
    const displacedKeys = [baseline.summaryKeys.CAREER, baseline.summaryKeys[season]].filter((key): key is string => !!key);
    const retirement = target.success && displacedKeys.length
      ? [requestHistoryArchivedSummaryRetirement(this.tableName, target.data, displacedKeys, calculatedAt)] : [];
    const transaction = [...context.checks, ...actions, this.guard(snapshot), ...retirement,
      { ConditionCheck: { TableName: this.tableName, Key: historyKey(snapshot.pk, auditSk), ...this.equals(audit) } },
      insert(careerKey, 'playerHistorySummary', { state: careerResult.state }),
      insert(seasonKey, 'playerHistorySummary', { state: seasonResult.state }),
      insert(`${projection}MATCH#${order}`, 'playerHistoryAppearance', appearance),
      insert(`${projection}${season}#MATCH#${order}`, seasonAppearanceType, { seasonId: facts.seasonId }),
      ...awards.map(award => insert(`${projection}AWARD#${scopeKey(award)}#${award.earnedAt}#${award.id}`,
        'playerHistoryAward', { ...award, calculatedAt })),
      insert(`${prefix}META`, 'playerHistoryGeneration', meta),
      insert(`PUBLICATION#${historyHash(generation)}`, 'playerHistoryPublicationAudit', next),
      { Put: { TableName: this.tableName, Item: this.row(snapshot.pk, 'PUBLISHED', 'playerHistoryPublication', next), ...this.equals(pointer) } }];
    if (transaction.length > 100 || Buffer.byteLength(JSON.stringify(transaction)) > 3_500_000) return false;
    await this.transact(transaction);
    return true;
  }
  /** Operator comparison only: never exposed as a live profile before publish. */
  async previewCareer(spec: HistoryGeneration): Promise<HistorySummary> {
    const snapshot = await this.snapshot(spec);
    if (!['complete', 'published'].includes(snapshot.value.phase)) unavailable('Comparison history is incomplete.');
    return { state: await this.state(snapshot, snapshot.value.summaryKeys.CAREER) };
  }
  async getPublication(leagueId: string, playerId: string): Promise<HistoryPublication | null> {
    const pk = historyPartition(leagueId, playerId), item = await this.read(pk, 'PUBLISHED');
    if (!item) return null;
    return this.readPublication(item, pk, leagueId, playerId);
  }
  private readPublication(item: HistoryItem, pk: string, leagueId: string, playerId: string): HistoryPublication {
    const result = historyBody<HistoryPublication>(item, pk, 'PUBLISHED', 'playerHistoryPublication');
    if (!result || result.leagueId !== leagueId || result.playerId !== playerId || !text(result.generation) || !text(result.sourceRevision) ||
        (result.projectionGeneration !== undefined && !text(result.projectionGeneration))) return unavailable('Malformed history publication.');
    return result;
  }
  private async publishedSnapshot(leagueId: string, playerId: string) {
    const pk = historyPartition(leagueId, playerId), pointer = await this.read(pk, 'PUBLISHED');
    if (!pointer) return null;
    const publication = this.readPublication(pointer, pk, leagueId, playerId);
    const sk = `${generationPrefix(publication.generation)}META`, item = await this.read(pk, sk);
    if (!item) {
      await this.unchanged(publication);
      unavailable('Published history generation is missing.');
    }
    const value = historyBody<GenerationRecord>(item!, pk, sk, 'playerHistoryGeneration');
    if (!value || value.phase !== 'published' || value.spec?.generation !== publication.generation ||
      value.spec.context.leagueId !== leagueId || value.spec.context.playerId !== playerId) unavailable('Malformed published history generation.');
    return { publication, pointer, snapshot: { pk, sk, item: item!, value } };
  }
  private async unchanged(publication: HistoryPublication): Promise<void> {
    const current = await this.getPublication(publication.leagueId, publication.playerId);
    if (current?.generation !== publication.generation) changed();
  }
  async getSummary(leagueId: string, playerId: string, scope: AchievementScopeContext): Promise<HistorySummary | null> {
    const view = await this.publishedSnapshot(leagueId, playerId);
    if (!view) return null;
    const state = await this.publishedState(view, scopeKey(scope), scope.seasonId ?? undefined);
    await this.unchanged(view.publication);
    return { state };
  }
  private async publishedState(view: { publication: HistoryPublication; snapshot: Snapshot }, scope: string,
    seasonId?: string): Promise<AchievementAccumulator> {
    const key = view.snapshot.value.summaryKeys[scope];
    // Every published generation has a career accumulator, including verified
    // zero-appearance history. A missing played-season pointer is corruption too;
    // only a season absent from complete appearance coverage is confirmed empty.
    if (!key && (scope === 'CAREER' || view.publication.seasons.some(value => value.seasonId === seasonId)))
      unavailable('Published history summary coverage is incomplete.');
    if (!key) return emptyAccumulator();
    try {
      if (!view.publication.projectionGeneration) return await this.state(view.snapshot, key);
      if (!summaryKey.test(key) || !key.endsWith(`#${scope}`)) unavailable('Invalid published summary reference.');
      return await this.readState(view.snapshot, key);
    } catch (error) {
      // A stale reader can outlive the retention delay. Let its existing retry
      // path distinguish pointer movement from a missing state under a live map.
      if (error instanceof PlayerHistoryError && error.code === 'history_unavailable') await this.unchanged(view.publication);
      throw error;
    }
  }
  private decodeCursor(cursor: string | undefined, pk: string, generation: string, prefix: string): string | null {
    if (!cursor) return null;
    try {
      if (cursor.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return invalidCursor();
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Cursor;
      if (canonical(Object.keys(parsed).sort()) !== canonical(['generation', 'last', 'pk', 'prefix', 'version']) ||
        parsed.version !== 1 || parsed.pk !== pk || parsed.generation !== generation || parsed.prefix !== prefix ||
        !text(parsed.last) || !parsed.last.startsWith(prefix) || Buffer.byteLength(parsed.last) > 1024) return invalidCursor();
      return parsed.last;
    } catch { return invalidCursor(); }
  }
  private async publicPage<T>(input: { leagueId: string; playerId: string; cursor?: string; limit?: number },
    suffix: string, entityType: string, seasonId?: string): Promise<HistoryPage<T> | null> {
    const limit = input.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) unavailable('History pages contain between one and twenty entries.');
    const view = await this.publishedSnapshot(input.leagueId, input.playerId);
    if (!view) { if (input.cursor) invalidCursor(); return null; }
    const pk = view.snapshot.pk, generation = view.publication.generation;
    const projection = generationPrefix(view.publication.projectionGeneration ?? generation), prefix = `${projection}${suffix}`;
    const last = this.decodeCursor(input.cursor, pk, generation, prefix);
    if (last) {
      const row = await this.read(pk, last);
      if (!row || (row.entityType?.S !== entityType && !(seasonId && row.entityType?.S === seasonAppearanceType))) invalidCursor();
    }
    const page = await this.query(pk, prefix, last, limit, false);
    const items = await Promise.all(page.rows.map(async row => {
      if (!seasonId || row.entityType?.S !== seasonAppearanceType) return historyBody<T>(row, pk, row.sk!.S!, entityType);
      const reference = historyBody<{ seasonId: string }>(row, pk, row.sk!.S!, seasonAppearanceType);
      if (reference?.seasonId !== seasonId) return unavailable('Season appearance reference is out of scope.');
      const key = `${projection}MATCH#${row.sk!.S!.slice(prefix.length)}`;
      const target = await this.read(pk, key);
      if (!target) return unavailable('Season appearance is missing.');
      const appearance = historyBody<T & PlayerAppearance>(target, pk, key, 'playerHistoryAppearance');
      if (appearance.seasonId !== seasonId || key !== `${projection}MATCH#${matchOrderKey(appearance)}`)
        return unavailable('Season appearance does not match its reference.');
      return appearance;
    }));
    await this.unchanged(view.publication);
    const cursor = page.last ? Buffer.from(canonical({ version: 1, pk, generation, prefix, last: page.last })).toString('base64url') : null;
    return { items, cursor };
  }
  pageMatches(input: { leagueId: string; playerId: string; seasonId?: string; cursor?: string; limit?: number }): Promise<HistoryPage<PlayerAppearance> | null> {
    return this.publicPage(input, input.seasonId === undefined ? 'MATCH#' : `SEASON#${historyHash(input.seasonId)}#MATCH#`,
      'playerHistoryAppearance', input.seasonId);
  }
  pageAwards(input: { leagueId: string; playerId: string; scope: AchievementScopeContext; cursor?: string; limit?: number }): Promise<HistoryPage<HistoryAward> | null> {
    return this.publicPage(input, `AWARD#${scopeKey(input.scope)}#`, 'playerHistoryAward');
  }
}
