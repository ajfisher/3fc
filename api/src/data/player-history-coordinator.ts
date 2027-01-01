import { randomUUID } from 'node:crypto';
import { rosterSk, scopedSeasonSessionSk, scopedSeasonTeamSk } from './keys.js';
import { GetItemCommand, QueryCommand, TransactWriteItemsCommand, type QueryCommandOutput, type TransactWriteItem } from '@aws-sdk/client-dynamodb';
import { z } from 'zod';
import { ACHIEVEMENT_RULE_VERSION, TEAM_IDS } from '@3fc/contracts';
import { publicUnlock, type AchievementAccumulator } from '../achievements/evaluate.js';
import { historyQueueReferenceSchema, type HistoryQueueReference } from '../history-transport.js';
import { PlayerIdentityPlanner, PlayerIdentityError, identityCondition, identityDirectorySk, identityGameSk, identityTombstoneSk,
  validateRetiredPlayer, type IdentitySnapshot } from './player-identity.js';
import { HistorySource } from './player-history-source.js';
import { HistoryGameFacts } from './player-history-game-facts.js';
import { ResumableHistoryCollector } from './player-history-collector.js';
import { PlayerHistoryStore } from './player-history-store.js';
import { requestHistoryRetirement } from './player-history-retirement.js';
import { historyRetirementKeys, type HistoryRetirementReason } from './player-history-retirement-policy.js';
import { historyBody, historyHash, historyKey, historyRow, historyPartition, PlayerHistoryError,
  type HistoryClient, type HistoryContext, type HistoryGeneration, type HistoryItem, type HistoryPublication } from './player-history-model.js';
import { readHistoryReadiness } from './player-history-readiness.js';
import { historyDirectoryWork, historyGameScopeKey, historyGameScopeSchema, historyMutationItems, historyWorkSchema,
  sendHistoryTransaction } from './player-history-work.js';
import { createHistoryCoverage, extendHistoryCoverage, historyPublicationCurrent, readHistoryCoverage,
  HISTORY_COVERAGE_SK, HISTORY_COVERAGE_TYPE } from './player-history-coverage.js';
import { getProfileSeasonDefault, profileSeasonCandidateSchema, profileSeasonCandidateFromItem, latestProfileSeasonCandidate,
  type ProfileSeasonCandidate, type ProfileSeasonDefault } from './player-profile-season.js';

const text = z.string().min(1).refine(value => value.trim().length > 0);
const scopedRosterLimit = 48;
const scopedSweepSk = 'HISTORY_SCOPE_SWEEP';
const appendProofSchema = z.object({
  gameId: text, previousRevision: z.uuid(),
  roster: z.array(z.object({ playerId: text, memberId: text, minimumOrdinal: z.number().int().nonnegative() }).strict())
    .max(scopedRosterLimit)
}).strict();
const scopedSweepSchema = z.object({ version: z.literal(1), sweepId: z.string().uuid(), revision: text,
  players: z.array(text).max(scopedRosterLimit).refine(values => new Set(values).size === values.length),
  reconcileDirectory: z.boolean().optional(), append: appendProofSchema.optional() }).strict()
  .refine(value => !value.append || (value.append.roster.length === value.players.length &&
    value.players.every(player => value.append!.roster.some(entry => entry.playerId === player))),
  'Append proof must match the scoped roster');
const jobSchema = z.object({ version: z.literal(1), leagueId: text, playerId: text, status: z.enum(['pending', 'done', 'failed']),
  requestedRevision: text, spec: z.unknown().nullable(), updatedAt: z.string().datetime({ offset: true }), errorCode: text.optional() }).strict();
interface Job extends Omit<z.infer<typeof jobSchema>, 'spec'> { spec: HistoryGeneration | null }
interface Sweep { version: 1; id: string; leagueId: string; revision: string; readinessRevision: string;
  directoryData: string | null; phase: 'seasons' | 'fanout' | 'verify' | 'complete'; cursor: string | null;
  seasonCatalogueVersion?: 1; seasonCandidate?: ProfileSeasonCandidate | null;
  enqueued: number; checked: number; startedAt: string; completedAt: string | null }
const sweepSchema = z.object({ version: z.literal(1), id: z.string().uuid(), leagueId: text, revision: text,
  readinessRevision: text, directoryData: z.string().nullable(), phase: z.enum(['seasons', 'fanout', 'verify', 'complete']),
  seasonCatalogueVersion: z.literal(1).optional(), seasonCandidate: profileSeasonCandidateSchema.nullable().optional(),
  cursor: text.nullable(), enqueued: z.number().int().nonnegative(), checked: z.number().int().nonnegative(),
  startedAt: z.string().datetime({ offset: true }), completedAt: z.string().datetime({ offset: true }).nullable() }).strict().refine(value =>
    value.seasonCatalogueVersion === undefined || value.seasonCandidate !== undefined, 'Missing season catalogue checkpoint');
const ackSchema = z.discriminatedUnion('disposition', [
  z.object({ version: z.literal(1), leagueId: text, revision: z.string().uuid(), disposition: z.literal('league-deleted'), completedAt: z.string().datetime({ offset: true }) }).strict(),
  z.object({ version: z.literal(1), leagueId: text, revision: z.string().uuid(), disposition: z.literal('reconciled'), satisfiedBy: text, sweepId: z.string().uuid(), completedAt: z.string().datetime({ offset: true }) }).strict()
]);
const directorySchema = z.object({ playerId: text, active: z.boolean() });
const directoryReceiptSchema = (leagueId: string) => z.object({ version: z.literal(1), leagueId: z.literal(leagueId), directoryData: text,
  readinessRevision: text, workKey: z.string().regex(/^HISTORY_WORK#[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i) }).strict();
export const historyJobKey = (playerId: string) => `HISTORY_JOB#${historyHash(playerId)}`;
export const historyComparisonRevisionKey = (playerId: string) => `HISTORY_COMPARE_REVISION#${historyHash(playerId)}`;
const semanticAchievements = (state: AchievementAccumulator | null) => state ? {
  counts: state.counts, uncertain: [...state.uncertain].sort(), runs: state.runs,
  first: state.first === undefined ? null : Object.entries(state.first).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, award]) => [id, publicUnlock(award!)]),
  highest: Object.entries(state.highest).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, award]) => [id, publicUnlock(award!)])
} : null;
const failure = (message: string): never => { throw new PlayerHistoryError('history_unavailable', message); };
const conditional = (error: unknown): boolean => {
  const value = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return value?.name === 'ConditionalCheckFailedException' || (value?.name === 'TransactionCanceledException'
    && Boolean(value.CancellationReasons?.some(reason => reason.Code === 'ConditionalCheckFailed')));
};
const contextSame = (a: HistoryContext, b: HistoryContext): boolean => JSON.stringify(a) === JSON.stringify(b);
export function publicationCurrent(publication: HistoryPublication | null, revision: string, readinessRevision: string): boolean {
  return publication?.sourceRevision === revision && publication.readinessRevision === readinessRevision
    && publication.ruleVersion === ACHIEVEMENT_RULE_VERSION;
}

/** A durable league sweep coalesces all marker revisions to the CURRENT source token.
 * No scan or request-time league history traversal. Each delivery advances one bounded
 * directory page or one persisted player generation checkpoint. Verification can advance
 * a stranded player job too, so recovery never depends solely on stream retention. */
export class HistoryCoordinator {
  private readonly source: HistorySource;
  private readonly gameFacts: HistoryGameFacts;
  private readonly store: PlayerHistoryStore;
  private readonly identities: PlayerIdentityPlanner;
  constructor(private readonly client: HistoryClient, private readonly tableName: string,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly incrementalFinishEnabled = false, compactRebuildsEnabled = false) {
    this.source = new HistorySource(client, tableName); this.store = new PlayerHistoryStore(client, tableName, compactRebuildsEnabled);
    this.gameFacts = new HistoryGameFacts(client, tableName, this.source);
    this.identities = new PlayerIdentityPlanner(client, tableName);
  }
  private async get(pk: string, sk: string): Promise<HistoryItem | null> {
    historyRow(pk, sk, 'keyBudget', null);
    return (await this.client.send(new GetItemCommand({ TableName: this.tableName,
      Key: historyKey(pk, sk), ConsistentRead: true })) as { Item?: HistoryItem }).Item ?? null;
  }
  private snap(item: HistoryItem | null, pk: string, sk: string): IdentitySnapshot<null> { return { pk, sk, item, value: null }; }
  private check(item: HistoryItem | null, pk: string, sk: string): TransactWriteItem {
    return identityCondition(this.tableName, this.snap(item, pk, sk));
  }
  private put(item: HistoryItem | null, pk: string, sk: string, type: string, value: unknown): TransactWriteItem {
    const { Key: _key, ...condition } = this.check(item, pk, sk).ConditionCheck!;
    return { Put: { ...condition, Item: historyRow(pk, sk, type, value) } };
  }
  private async transact(actions: TransactWriteItem[]): Promise<void> {
    if (actions.length > 100 || Buffer.byteLength(JSON.stringify(actions)) > 3_500_000) failure('History work exceeds transaction budget.');
    await sendHistoryTransaction(this.client, new TransactWriteItemsCommand({ TransactItems: actions }));
  }
  private async page(pk: string, prefix: string, after: string | null, limit = 10): Promise<{ items: HistoryItem[]; cursor: string | null }> {
    const response = await this.client.send(new QueryCommand({ TableName: this.tableName, ConsistentRead: true, Limit: limit,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': { S: pk }, ':prefix': { S: prefix } },
      ...(after ? { ExclusiveStartKey: historyKey(pk, after) } : {}) })) as QueryCommandOutput;
    const items = response.Items ?? []; let previous = after;
    if (items.length > limit) failure('Oversized history work page.');
    for (const item of items) {
      const sk = item.sk?.S;
      if (item.pk?.S !== pk || !sk?.startsWith(prefix) || (previous && Buffer.compare(Buffer.from(sk), Buffer.from(previous)) <= 0)) failure('Malformed history work page.');
      previous = sk!;
    }
    const key = response.LastEvaluatedKey;
    if (!key || !Object.keys(key).length) return { items, cursor: null };
    const cursor = key.sk?.S;
    if (key.pk?.S !== pk || !cursor?.startsWith(prefix) || (after && Buffer.compare(Buffer.from(cursor), Buffer.from(after)) <= 0) || (previous && Buffer.compare(Buffer.from(cursor), Buffer.from(previous)) < 0))
      failure('Nonadvancing history work cursor.');
    return { items, cursor: cursor! };
  }
  private async leagueSnapshot(leagueId: string) {
    const pk = `LEAGUE#${leagueId}`, readiness = await readHistoryReadiness(this.client, this.tableName);
    const control = await this.identities.readControl(); this.identities.requireDirectory(control);
    const league = await this.get(pk, 'METADATA');
    if (!league || historyBody<{ leagueId: string }>(league, pk, 'METADATA', 'league').leagueId !== leagueId) failure('League is unavailable.');
    const live = await this.identities.liveScope('league', [leagueId]);
    const source = await this.get(pk, 'HISTORY_SOURCE');
    if (!source) failure('League history source is not initialized.');
    const data = z.object({ version: z.literal(1), leagueId: z.literal(leagueId), revision: text })
      .parse(historyBody(source!, pk, 'HISTORY_SOURCE', 'playerHistorySource'));
    const directory = await this.get(pk, 'PLAYER_DIRECTORY');
    if (directory) z.object({ revision: text }).parse(historyBody(directory, pk, 'PLAYER_DIRECTORY', 'playerDirectoryRevision'));
    const coverage = await this.coverage(leagueId);
    return { pk, revision: data.revision, readinessRevision: readiness.value.revision, directory, coverage,
      checks: [identityCondition(this.tableName, readiness), identityCondition(this.tableName, control),
        this.check(league, pk, 'METADATA'), live, this.check(source, pk, 'HISTORY_SOURCE'), this.check(directory, pk, 'PLAYER_DIRECTORY')] };
  }
  private async coverage(leagueId: string) {
    const pk = `LEAGUE#${leagueId}`, row = await this.get(pk, HISTORY_COVERAGE_SK);
    return { row, value: readHistoryCoverage(row, leagueId), check: this.check(row, pk, HISTORY_COVERAGE_SK) };
  }
  private retire(spec: HistoryGeneration | null | undefined, reason: HistoryRetirementReason): TransactWriteItem[] {
    if (!spec) return [];
    const { leagueId, playerId } = spec.context;
    return [requestHistoryRetirement(this.tableName, { leagueId, playerId, generation: spec.generation }, reason, this.now())];
  }
  /** Internal route/worker primitive. Caller supplies only identifiers after authorisation;
   * source, identity and conditions are always reconstructed from authoritative records. */
  async ensurePlayer(leagueId: string, playerId: string, recoverFailed = false): Promise<HistoryQueueReference> {
    const context = await this.source.captureContext(leagueId, playerId), pk = `LEAGUE#${leagueId}`, key = historyJobKey(context.playerId);
    const directory = await this.get(pk, identityDirectorySk(context.playerId));
    if (!directory || !directorySchema.parse(historyBody(directory, pk, identityDirectorySk(context.playerId), 'leaguePlayer')).active)
      failure('Player has no active league directory association.');
    const existing = await this.get(pk, key), job = existing ? this.job(existing, leagueId, key) : null;
    const [publication, coverage] = await Promise.all([
      this.store.getPublication(leagueId, context.playerId), this.coverage(leagueId)
    ]);
    const current = historyPublicationCurrent(publication, { leagueId, playerId: context.playerId,
      sourceRevision: context.sourceRevision, readinessRevision: context.readinessRevision!, coverage: coverage.value });
    if ((current && job?.status === 'done') || (!current && job?.status === 'pending' && job.spec && contextSame(job.spec.context, context))
      || (!recoverFailed && job?.status === 'failed' && job.spec && contextSame(job.spec.context, context)))
      return { version: 1, kind: 'player', leagueId, key };
    const next: Job = { version: 1, leagueId, playerId: context.playerId, status: current ? 'done' : 'pending',
      requestedRevision: context.sourceRevision, spec: current ? null : { generation: randomUUID(), context, calculatedAt: this.now() }, updatedAt: this.now() };
    await this.transact([...context.checks, coverage.check, this.check(directory, pk, identityDirectorySk(context.playerId)),
      this.put(existing, pk, key, 'playerHistoryJob', next),
      ...this.retire(job?.spec, publication && job?.spec?.generation === publication.generation ? 'published' : 'job-replaced')]);
    return { version: 1, kind: 'player', leagueId, key };
  }
  private job(item: HistoryItem, leagueId: string, key: string): Job {
    const job = jobSchema.parse(historyBody(item, `LEAGUE#${leagueId}`, key, 'playerHistoryJob')) as Job;
    if (job.leagueId !== leagueId || historyJobKey(job.playerId) !== key || (job.spec &&
      (job.spec.context?.leagueId !== leagueId || job.spec.context.playerId !== job.playerId || job.spec.context.sourceRevision !== job.requestedRevision)))
      failure('History job scope mismatch.');
    return job;
  }
  async process(input: HistoryQueueReference): Promise<{ done: boolean }> {
    const ref = historyQueueReferenceSchema.parse(input);
    try { return ref.kind === 'directory' ? await this.processDirectory(ref)
      : ref.kind === 'work' ? await this.processWork(ref) : await this.processPlayer(ref); }
    catch (error) {
      // Contending duplicate delivery never starts a speculative second checkpoint.
      // The next delivery rereads the durable state. Other failures retain SQS retry/DLQ.
      if (conditional(error) || (error instanceof PlayerHistoryError && error.code === 'history_changed')) return { done: false };
      if (error instanceof PlayerIdentityError && error.code === 'player_deleted') {
        if (ref.kind !== 'player') return { done: false }; // Reread the directory and restart a stale sweep.
        if (await this.retiredPlayerJob(ref.leagueId, ref.key)) return { done: true };
      }
      throw error;
    }
  }
  private async deletedLeague(leagueId: string): Promise<HistoryItem | null> {
    const sk = identityTombstoneSk('league', [leagueId]), item = await this.get('PLAYER_IDENTITY_TOMBSTONE', sk);
    if (item) z.object({ kind: z.literal('league'), ids: z.tuple([z.literal(leagueId)]) })
      .parse(historyBody(item, 'PLAYER_IDENTITY_TOMBSTONE', sk, 'playerIdentityTombstone'));
    return item;
  }
  private async retiredPlayerJob(leagueId: string, jobKey: string): Promise<boolean> {
    const playerHash = jobKey.slice('HISTORY_JOB#'.length);
    const pk = 'PLAYER_IDENTITY_TOMBSTONE', sk = `PLAYER#${playerHash}`, item = await this.get(pk, sk);
    if (!item) return false;
    const marker = validateRetiredPlayer(historyBody(item, pk, sk, 'playerIdentityTombstone'), playerHash);
    return marker.leagueId === leagueId && marker.historyJobKey === jobKey;
  }
  private async processPlayer(ref: HistoryQueueReference): Promise<{ done: boolean }> {
    const pk = `LEAGUE#${ref.leagueId}`, item = await this.get(pk, ref.key);
    if (!item) {
      if (await this.retiredPlayerJob(ref.leagueId, ref.key)) return { done: true };
      return failure('Durable player job is missing.');
    }
    const job = this.job(item!, ref.leagueId, ref.key);
    const deleted = await this.deletedLeague(ref.leagueId);
    if (deleted) {
      await this.transact([this.check(deleted, deleted.pk!.S!, deleted.sk!.S!),
        this.put(item, pk, ref.key, 'playerHistoryJob', { ...job, status: 'done', spec: null, updatedAt: this.now() }),
        ...this.retire(job.spec, 'job-replaced')]);
      return { done: true };
    }
    const context = await this.source.captureContext(ref.leagueId, job.playerId);
    if (context.playerId !== job.playerId) {
      await this.ensurePlayer(ref.leagueId, context.playerId);
      await this.transact([...context.checks, this.put(item, pk, ref.key, 'playerHistoryJob', { ...job, status: 'done', spec: null, updatedAt: this.now() }),
        ...this.retire(job.spec, 'job-replaced')]);
      return { done: true };
    }
    const [publication, coverage] = await Promise.all([
      this.store.getPublication(ref.leagueId, job.playerId), this.coverage(ref.leagueId)
    ]);
    if (historyPublicationCurrent(publication, { leagueId: ref.leagueId, playerId: job.playerId,
      sourceRevision: context.sourceRevision, readinessRevision: context.readinessRevision!, coverage: coverage.value })) {
      if (job.status !== 'done') await this.transact([...context.checks, coverage.check,
        this.put(item, pk, ref.key, 'playerHistoryJob', { ...job, status: 'done', spec: null, updatedAt: this.now() }),
        ...this.retire(job.spec, publication && job.spec?.generation === publication.generation ? 'published' : 'job-replaced')]);
      return { done: true };
    }
    if (!job.spec || job.status === 'done' || !contextSame(job.spec.context, context)) {
      await this.ensurePlayer(ref.leagueId, job.playerId); return { done: false };
    }
    if (job.status === 'failed') failure('History job needs source repair or explicit recovery.');
    try {
      if (this.incrementalFinishEnabled && job.status === 'pending' && publication &&
          await this.appendFinishedGame(job.spec, job, item!, ref.key, publication, coverage)) return { done: true };
      const step = await this.store.beginGeneration(job.spec, item!);
      if (step.phase === 'collecting') await this.store.collectNext(job.spec, item!,
        new ResumableHistoryCollector(this.client, this.tableName, job.spec.generation).readPage);
      else if (step.phase === 'evaluating') {
        if (step.evaluationDone) await this.store.markComplete(job.spec, item!); else await this.store.evaluateNext(job.spec, item!);
      } else await this.store.publish(job.spec, item!, this.now());
      return { done: false }; // A following delivery confirms the published pointer before marking this job done.
    } catch (error) {
      if ((error instanceof PlayerHistoryError && error.code === 'history_unavailable') || error instanceof z.ZodError
        || (error instanceof PlayerIdentityError && error.code === 'player_identity_unavailable')) {
        await this.transact([this.put(item, pk, ref.key, 'playerHistoryJob', { ...job, status: 'failed', errorCode: 'history_unavailable', updatedAt: this.now() })]);
      }
      throw error;
    }
  }
  /** A completed predecessor sweep makes an unchanged roster member's earlier
   * publication sufficient. The checkpoint records that member's last invalidation
   * before the new match overwrites it in coverage. */
  private async appendFinishedGame(spec: HistoryGeneration, job: Job, jobItem: HistoryItem, jobKey: string,
    predecessor: HistoryPublication, coverage: Awaited<ReturnType<HistoryCoordinator['coverage']>>): Promise<boolean> {
    const { context } = spec, { leagueId, playerId, sourceRevision } = context, pk = `LEAGUE#${leagueId}`;
    const prior = coverage.value;
    if (!prior || prior.sourceRevision !== sourceRevision || prior.readinessRevision !== context.readinessRevision ||
        predecessor.readinessRevision !== context.readinessRevision || predecessor.ruleVersion !== context.ruleVersion ||
        predecessor.identityEpoch !== context.identityEpoch) return false;
    const checkpointRow = await this.get(pk, scopedSweepSk);
    if (!checkpointRow) return false;
    const checkpoint = scopedSweepSchema.parse(historyBody(checkpointRow, pk, scopedSweepSk, 'playerHistoryScopedSweep'));
    const proof = checkpoint.append, predecessorOrdinal = prior.revisions.length - 2;
    if (checkpoint.revision !== sourceRevision || !proof || prior.revisions[predecessorOrdinal] !== proof.previousRevision ||
        prior.games[historyHash(proof.gameId)] !== predecessorOrdinal + 1) return false;
    const target = proof.roster.find(entry => entry.playerId === playerId);
    const publishedOrdinal = prior.revisions.indexOf(predecessor.sourceRevision);
    if (!target || !context.members.includes(target.memberId) ||
        prior.targets[historyHash(playerId)] !== predecessorOrdinal + 1 ||
        publishedOrdinal < target.minimumOrdinal || publishedOrdinal > predecessorOrdinal) return false;

    const metadata = historyRetirementKeys({ leagueId, playerId, generation: spec.generation }).metadata;
    const directorySk = identityDirectorySk(playerId), memberPk = `PLAYER#${target.memberId}`, memberSk = identityGameSk(proof.gameId);
    const [generation, directoryRow, membership] = await Promise.all([
      this.get(metadata.pk!.S!, metadata.sk!.S!), this.get(pk, directorySk), this.get(memberPk, memberSk)
    ]);
    if (generation || !directoryRow || !membership) return false;
    const directory = directorySchema.parse(historyBody(directoryRow, pk, directorySk, 'leaguePlayer'));
    if (directory.playerId !== playerId || !directory.active) return false;
    const reference = z.object({ gameId: z.literal(proof.gameId), leagueId: z.literal(leagueId),
      playerId: z.literal(target.memberId), seasonId: text, gameStartTs: z.string().datetime({ offset: true }) })
      .parse(historyBody(membership, memberPk, memberSk, 'playerGameMembership'));
    const disposition = await this.source.disposition(reference);
    if (disposition.kind !== 'finished') return false;
    const { game } = disposition;
    const match = await this.gameFacts.read(context, proof.gameId, game);
    if (!match) return false;
    // Cache reuse may check the same coverage key. It must have read the exact
    // same snapshot as this attempt before using the existing condition.
    if (match.cacheAction?.ConditionCheck && JSON.stringify(match.cacheAction) !== JSON.stringify(coverage.check)) return false;
    return this.store.appendFinishedGame({ context, predecessor, facts: match.facts, calculatedAt: spec.calculatedAt,
      actions: [
        coverage.check, this.check(checkpointRow, pk, scopedSweepSk), this.check(directoryRow, pk, directorySk),
        this.check(membership, memberPk, memberSk), this.check(game, game.pk!.S!, game.sk!.S!),
        this.check(null, metadata.pk!.S!, metadata.sk!.S!),
        this.put(jobItem, pk, jobKey, 'playerHistoryJob', { ...job, status: 'done', spec: null, updatedAt: this.now() }),
        ...(match.cacheAction?.Put ? [match.cacheAction] : [])
      ] });
  }
  /** Directory revisions trigger coverage reconciliation, including zero-appearance players.
   * Coalesce duplicate/old stream delivery against the CURRENT authoritative revision.
   * The receipt and ordinary work marker commit together; retries never invent another
   * sweep after a lost acknowledgement. Existing match history stays current. */
  private async processDirectory(ref: HistoryQueueReference): Promise<{ done: boolean }> {
    const deleted = await this.deletedLeague(ref.leagueId);
    if (deleted) {
      await this.transact([this.check(deleted, deleted.pk!.S!, deleted.sk!.S!)]);
      return { done: true };
    }
    const readiness = await readHistoryReadiness(this.client, this.tableName);
    const control = await this.identities.readControl(); this.identities.requireDirectory(control);
    const pk = `LEAGUE#${ref.leagueId}`, league = await this.get(pk, 'METADATA');
    if (!league || historyBody<{ leagueId: string }>(league, pk, 'METADATA', 'league').leagueId !== ref.leagueId)
      failure('League is unavailable.');
    const directory = await this.get(pk, 'PLAYER_DIRECTORY');
    if (!directory) failure('Directory revision is unavailable.');
    z.object({ revision: text }).strict().parse(historyBody(directory!, pk, 'PLAYER_DIRECTORY', 'playerDirectoryRevision'));
    const key = 'HISTORY_DIRECTORY', prior = await this.get(pk, key);
    const receipt = prior ? directoryReceiptSchema(ref.leagueId).parse(historyBody(prior, pk, key, 'playerHistoryDirectoryReceipt')) : null;
    if (receipt && receipt.directoryData === directory!.data!.S && receipt.readinessRevision === readiness.value.revision)
      return this.processWork({ version: 1, kind: 'work', leagueId: ref.leagueId, key: receipt.workKey });
    const source = await this.get(pk, 'HISTORY_SOURCE');
    const work = historyDirectoryWork(this.tableName, ref.leagueId, this.now(), source === null);
    await this.transact([identityCondition(this.tableName, readiness), identityCondition(this.tableName, control),
      this.check(league, pk, 'METADATA'), await this.identities.liveScope('league', [ref.leagueId]),
      this.check(directory, pk, 'PLAYER_DIRECTORY'), this.put(prior, pk, key, 'playerHistoryDirectoryReceipt', {
        version: 1, leagueId: ref.leagueId, directoryData: directory!.data!.S!, readinessRevision: readiness.value.revision,
        workKey: work.key
      }), ...work.actions]);
    return { done: false };
  }
  /** A single proved successor of a completed sweep may invalidate its roster.
   * Any skipped revision, catalogue drift or unbounded roster uses the full sweep. */
  private async scopedSweep(leagueId: string, scope: Awaited<ReturnType<HistoryCoordinator['leagueSnapshot']>>, prior: Sweep | null) {
    const coverage = scope.coverage.value;
    if (!coverage || !prior || prior.phase !== 'complete' || prior.revision !== coverage.sourceRevision ||
        coverage.sourceRevision === scope.revision || coverage.readinessRevision !== scope.readinessRevision ||
        prior.readinessRevision !== scope.readinessRevision) return null;
    const scopedKey = historyGameScopeKey(leagueId, scope.revision);
    const proofRow = await this.get(scopedKey.pk, scopedKey.sk);
    if (!proofRow) return null;
    const proof = historyGameScopeSchema.parse(historyBody(proofRow, scopedKey.pk, scopedKey.sk, 'playerHistoryGameScope'));
    if (proof.leagueId !== leagueId || proof.revision !== scope.revision || proof.previousRevision !== coverage.sourceRevision) return null;
    const workKey = `HISTORY_WORK#${scope.revision}`, workRow = await this.get(scope.pk, workKey);
    if (!workRow) return null;
    const work = historyWorkSchema.parse(historyBody(workRow, scope.pk, workKey, 'playerHistoryWork'));
    if (work.revision !== proof.revision || work.leagueId !== leagueId || work.gameId !== proof.gameId ||
        !['game-finished', 'goal-changed', 'roster-changed'].includes(work.reason)) return null;
    const gamePk = `GAME#${proof.gameId}`, gameRow = await this.get(gamePk, 'METADATA');
    if (!gameRow) return null;
    const game = z.object({ leagueId: z.literal(leagueId), gameId: z.literal(proof.gameId), status: z.literal('finished') })
      .parse(historyBody(gameRow, gamePk, 'METADATA', 'game'));
    const roster = await this.page(gamePk, 'ROSTER#', null, scopedRosterLimit);
    if (roster.cursor !== null) return null;
    const appendFinished = this.incrementalFinishEnabled && work.reason === 'game-finished';
    const players: string[] = [], appendRoster: z.infer<typeof appendProofSchema>['roster'] = [];
    for (const item of roster.items) {
      const entry = z.object({ gameId: z.literal(game.gameId), teamId: z.enum(TEAM_IDS), playerId: text })
        .parse(historyBody(item, gamePk, item.sk!.S!, 'roster'));
      if (item.sk!.S !== rosterSk(entry.teamId, entry.playerId)) failure('Malformed scoped roster.');
      const { root } = await this.identities.resolve(entry.playerId);
      const playerId = root.value.playerId;
      if (players.includes(playerId)) return null;
      const directorySk = identityDirectorySk(playerId), directoryRow = await this.get(scope.pk, directorySk);
      if (!directoryRow) return null;
      const directory = directorySchema.parse(historyBody(directoryRow, scope.pk, directorySk, 'leaguePlayer'));
      if (!directory.active || directory.playerId !== playerId) return null;
      players.push(playerId);
      if (appendFinished) appendRoster.push({ playerId, memberId: entry.playerId,
        minimumOrdinal: coverage.targets[historyHash(playerId)] ?? 0 });
    }
    if (work.playerId && !players.includes((await this.identities.resolve(work.playerId)).root.value.playerId)) return null;
    players.sort((left, right) => identityDirectorySk(left).localeCompare(identityDirectorySk(right)));
    const next = extendHistoryCoverage(coverage, scope.revision, players, game.gameId);
    if (!next) return null;
    const fallback = await getProfileSeasonDefault(this.client, this.tableName, leagueId);
    if (!fallback.value || fallback.value.sourceRevision !== coverage.sourceRevision ||
        fallback.value.readinessRevision !== scope.readinessRevision) return null;
    const now = this.now();
    // A roster writer can also change the directory. Keep the match coverage
    // proof, then reconcile the whole directory to discover any new profiles.
    const reconcileDirectory = prior.directoryData !== (scope.directory?.data?.S ?? null);
    const append = appendFinished ? {
      gameId: game.gameId, previousRevision: proof.previousRevision, roster: appendRoster
    } : undefined;
    return { players, reconcileDirectory, append, season: fallback.value.season, actions: [
      this.check(proofRow, scopedKey.pk, scopedKey.sk), this.check(workRow, scope.pk, workKey),
      this.check(gameRow, gamePk, 'METADATA'),
      this.put(scope.coverage.row, scope.pk, HISTORY_COVERAGE_SK, HISTORY_COVERAGE_TYPE, next),
      this.put(fallback.item, fallback.pk, fallback.sk, 'playerProfileSeasonDefault',
        { ...fallback.value, sourceRevision: scope.revision, computedAt: now })
    ] };
  }
  private async processWork(ref: HistoryQueueReference): Promise<{ done: boolean }> {
    const pk = `LEAGUE#${ref.leagueId}`, marker = await this.get(pk, ref.key);
    if (!marker) failure('Durable history marker is missing.');
    const work = historyWorkSchema.parse(historyBody(marker!, pk, ref.key, 'playerHistoryWork'));
    if (work.leagueId !== ref.leagueId || ref.key !== `HISTORY_WORK#${work.revision}`) failure('History marker scope mismatch.');
    const ackKey = `HISTORY_ACK#${work.revision}`, ack = await this.get(pk, ackKey);
    if (ack) { this.acknowledgement(ack, ref.leagueId, work.revision); return { done: true }; }
    const deleted = await this.deletedLeague(ref.leagueId);
    if (deleted) {
      await this.transact([this.check(deleted, deleted.pk!.S!, deleted.sk!.S!), this.put(null, pk, ackKey, 'playerHistoryAcknowledgement',
        { version: 1, leagueId: ref.leagueId, revision: work.revision, disposition: 'league-deleted', completedAt: this.now() })]);
      return { done: true };
    }
    const scope = await this.leagueSnapshot(ref.leagueId);
    const [sweepItem, scopedSweepRow] = await Promise.all([this.get(pk, 'HISTORY_SWEEP'), this.get(pk, scopedSweepSk)]);
    let sweep = sweepItem ? sweepSchema.parse(historyBody(sweepItem, pk, 'HISTORY_SWEEP', 'playerHistorySweep')) : null;
    const scopedCheckpoint = scopedSweepRow
      ? scopedSweepSchema.parse(historyBody(scopedSweepRow, pk, scopedSweepSk, 'playerHistoryScopedSweep')) : null;
    const affectedPlayers = scopedCheckpoint && !scopedCheckpoint.reconcileDirectory && sweep &&
      scopedCheckpoint.sweepId === sweep.id && scopedCheckpoint.revision === sweep.revision
      ? scopedCheckpoint.players : undefined;
    const scopedSweepCheck = this.check(scopedSweepRow, pk, scopedSweepSk);
    const currentCoverage = scope.coverage.value?.sourceRevision === scope.revision &&
      scope.coverage.value.readinessRevision === scope.readinessRevision;
    if (!sweep || sweep.seasonCatalogueVersion !== 1 || sweep.revision !== scope.revision || sweep.readinessRevision !== scope.readinessRevision ||
        sweep.directoryData !== (scope.directory?.data?.S ?? null) || (affectedPlayers !== undefined && !currentCoverage)) {
      const scoped = await this.scopedSweep(ref.leagueId, scope, sweep);
      sweep = { version: 1, id: randomUUID(), leagueId: ref.leagueId, revision: scope.revision, readinessRevision: scope.readinessRevision,
        directoryData: scope.directory?.data?.S ?? null, phase: scoped ? 'fanout' : 'seasons', seasonCatalogueVersion: 1,
        seasonCandidate: scoped?.season ?? null,
        cursor: null, enqueued: 0, checked: 0, startedAt: this.now(), completedAt: null };
      const checkpoint = scoped && (!scoped.reconcileDirectory || scoped.append)
        ? this.put(scopedSweepRow, pk, scopedSweepSk, 'playerHistoryScopedSweep',
          { version: 1, sweepId: sweep.id, revision: scope.revision, players: scoped.players,
            reconcileDirectory: scoped.reconcileDirectory || undefined, append: scoped.append })
        : scopedSweepCheck;
      await this.transact([...scope.checks, ...(scoped?.actions ?? [scope.coverage.check]), checkpoint,
        this.put(sweepItem, pk, 'HISTORY_SWEEP', 'playerHistorySweep', sweep)]);
      return { done: false };
    }
    if (sweep.leagueId !== ref.leagueId) failure('History sweep scope mismatch.');
    if (sweep.phase === 'seasons') {
      const page = await this.page(pk, 'SEASON#', sweep.cursor, 20);
      let candidate = sweep.seasonCandidate ?? null;
      for (const row of page.items) {
        // Scoped team/template rows share this prefix. Identify metadata by type,
        // never by splitting an opaque season ID containing '#'.
        if (row.entityType?.S !== 'season') {
          const type = row.entityType?.S;
          if (type !== 'team' && type !== 'session') failure('Unrecognised scoped season record.');
          const nested = z.object({ leagueId: z.literal(ref.leagueId), seasonId: text,
            teamId: text.optional(), sessionId: text.optional() }).parse(historyBody(row, pk, row.sk!.S!, type!));
          const expected = type === 'team' ? scopedSeasonTeamSk(nested.seasonId, text.parse(nested.teamId))
            : scopedSeasonSessionSk(nested.seasonId, text.parse(nested.sessionId));
          if (row.sk?.S !== expected) failure('Nested season record scope mismatch.');
          continue;
        }
        candidate = latestProfileSeasonCandidate(candidate, profileSeasonCandidateFromItem(row, ref.leagueId));
      }
      const next: Sweep = { ...sweep, cursor: page.cursor, seasonCandidate: candidate };
      const actions: TransactWriteItem[] = [...scope.checks];
      if (page.cursor === null) {
        const prior = await this.get(pk, 'PROFILE_SEASON_DEFAULT');
        const value: ProfileSeasonDefault = { version: 1, leagueId: ref.leagueId, sourceRevision: scope.revision,
          readinessRevision: scope.readinessRevision, computedAt: this.now(), season: candidate };
        actions.push(this.put(prior, pk, 'PROFILE_SEASON_DEFAULT', 'playerProfileSeasonDefault', value));
        next.phase = 'fanout';
      }
      actions.push(this.put(sweepItem, pk, 'HISTORY_SWEEP', 'playerHistorySweep', next));
      await this.transact(actions);
      return { done: false };
    }
    if (sweep.phase === 'complete') {
      const baseline = currentCoverage ? scope.coverage.check : this.put(scope.coverage.row, pk, HISTORY_COVERAGE_SK, HISTORY_COVERAGE_TYPE,
        createHistoryCoverage(ref.leagueId, scope.revision, scope.readinessRevision));
      await this.transact([...scope.checks, baseline, scopedSweepCheck, this.check(sweepItem, pk, 'HISTORY_SWEEP'), this.put(null, pk, ackKey, 'playerHistoryAcknowledgement',
        { version: 1, leagueId: ref.leagueId, revision: work.revision, disposition: 'reconciled', satisfiedBy: sweep.revision, sweepId: sweep.id, completedAt: this.now() })]);
      return { done: true };
    }
    const { players, cursor } = await this.sweepPlayers(pk, sweep, affectedPlayers);
    let count = 0;
    for (const playerId of players) {
      const identity = await this.identities.resolve(playerId);
      if (identity.root.value.playerId !== playerId) failure('Alias remains active in league directory.');
      const jobRef = await this.ensurePlayer(ref.leagueId, playerId);
      if (sweep.phase === 'verify' && !historyPublicationCurrent(await this.store.getPublication(ref.leagueId, playerId),
        { leagueId: ref.leagueId, playerId, sourceRevision: scope.revision, readinessRevision: scope.readinessRevision,
          coverage: scope.coverage.value })) {
        await this.processPlayer(jobRef); return { done: false };
      }
      count++;
    }
    const next: Sweep = { ...sweep, cursor,
      enqueued: sweep.enqueued + (sweep.phase === 'fanout' ? count : 0), checked: sweep.checked + (sweep.phase === 'verify' ? count : 0) };
    if (cursor === null) {
      next.phase = sweep.phase === 'fanout' ? 'verify' : 'complete';
      if (next.phase === 'complete') next.completedAt = this.now();
    }
    await this.transact([...scope.checks, scope.coverage.check, scopedSweepCheck, this.put(sweepItem, pk, 'HISTORY_SWEEP', 'playerHistorySweep', next)]);
    return { done: false };
  }
  private async sweepPlayers(pk: string, sweep: Sweep, affectedPlayers?: string[]): Promise<{ players: string[]; cursor: string | null }> {
    if (affectedPlayers) {
      const previous = sweep.cursor === null ? -1 : affectedPlayers.findIndex(playerId => identityDirectorySk(playerId) === sweep.cursor);
      if (sweep.cursor !== null && previous < 0) failure('Invalid scoped history continuation.');
      const offset = previous + 1, players = affectedPlayers.slice(offset, offset + 10);
      return { players, cursor: offset + players.length < affectedPlayers.length ? identityDirectorySk(players.at(-1)!) : null };
    }
    const page = await this.page(pk, 'PLAYER#', sweep.cursor);
    const players: string[] = [];
    for (const row of page.items) {
      const entry = directorySchema.parse(historyBody(row, pk, row.sk!.S!, 'leaguePlayer'));
      if (row.sk?.S !== identityDirectorySk(entry.playerId)) failure('Malformed directory identity.');
      if (entry.active) players.push(entry.playerId);
    }
    return { players, cursor: page.cursor };
  }
  /** Explicit bounded backfill start. Global activation is separate and cannot be inferred
   * from this writer token. Import/migration operators call this after verified activation. */
  async requestRebuild(leagueId: string): Promise<HistoryQueueReference> {
    text.parse(leagueId); const readiness = await readHistoryReadiness(this.client, this.tableName);
    const control = await this.identities.readControl(); this.identities.requireDirectory(control);
    const pk = `LEAGUE#${leagueId}`, league = await this.get(pk, 'METADATA');
    if (!league || historyBody<{ leagueId: string }>(league, pk, 'METADATA', 'league').leagueId !== leagueId) failure('League is unavailable.');
    const actions = historyMutationItems(this.tableName, { leagueId, reason: 'history-rebuild' }, this.now());
    const key = actions[1].Put!.Item!.sk!.S!;
    await this.transact([identityCondition(this.tableName, readiness), identityCondition(this.tableName, control),
      this.check(league, pk, 'METADATA'), await this.identities.liveScope('league', [leagueId]), ...actions]);
    return { version: 1, kind: 'work', leagueId, key };
  }
  /** Dry-run means deriving a separate immutable generation without publishing it.
   * Its stored comparison is resumable and contains no private account data. */
  async startComparison(leagueId: string, playerId: string): Promise<string> {
    const context = await this.source.captureContext(leagueId, playerId), comparisonId = randomUUID();
    const spec: HistoryGeneration = { generation: comparisonId, context, calculatedAt: this.now() };
    const pk = `LEAGUE#${leagueId}`, revisionKey = historyComparisonRevisionKey(context.playerId);
    const previous = await this.get(pk, revisionKey);
    if (previous) {
      z.object({ leagueId: z.literal(leagueId), playerId: z.literal(context.playerId), revision: z.uuid() }).strict()
        .parse(historyBody(previous, pk, revisionKey, 'playerHistoryComparisonRevision'));
    }
    await this.transact([
      ...context.checks,
      this.put(previous, pk, revisionKey, 'playerHistoryComparisonRevision', { leagueId, playerId: context.playerId, revision: comparisonId }),
      this.put(null, pk, `HISTORY_COMPARE#${comparisonId}`, 'playerHistoryComparison',
        { version: 1, leagueId, playerId: context.playerId, spec, result: null }),
    ]);
    return comparisonId;
  }
  async stepComparison(leagueId: string, comparisonId: string): Promise<{ done: boolean; result: unknown }> {
    z.string().uuid().parse(comparisonId);
    const pk = `LEAGUE#${leagueId}`, key = `HISTORY_COMPARE#${comparisonId}`, row = await this.get(pk, key);
    if (!row) failure('History comparison does not exist.');
    const value = z.object({ version: z.literal(1), leagueId: z.literal(leagueId), playerId: text, spec: z.unknown(), result: z.unknown().nullable() })
      .strict().parse(historyBody(row!, pk, key, 'playerHistoryComparison'));
    const spec = value.spec as HistoryGeneration;
    if (spec.generation !== comparisonId || spec.context.leagueId !== leagueId || spec.context.playerId !== value.playerId)
      failure('History comparison scope mismatch.');
    if (value.result !== null) return { done: true, result: value.result };
    const context = await this.source.captureContext(leagueId, value.playerId);
    if (!contextSame(context, spec.context)) throw new PlayerHistoryError('history_changed', 'Source changed; start a new comparison.');
    const step = await this.store.beginGeneration(spec, row!);
    if (step.phase === 'collecting') await this.store.collectNext(spec, row!, new ResumableHistoryCollector(this.client, this.tableName, comparisonId).readPage);
    else if (step.phase === 'evaluating') {
      if (step.evaluationDone) await this.store.markComplete(spec, row!); else await this.store.evaluateNext(spec, row!);
    } else if (step.phase === 'complete') {
      const publicationPk = historyPartition(leagueId, value.playerId);
      const publicationRow = await this.get(publicationPk, 'PUBLISHED');
      const publication = await this.store.getPublication(leagueId, value.playerId);
      if ((publicationRow ? historyBody<HistoryPublication>(publicationRow, publicationPk, 'PUBLISHED', 'playerHistoryPublication').generation : undefined)
        !== publication?.generation) throw new PlayerHistoryError('history_changed', 'Published comparison source changed.');
      const before = await this.store.getSummary(leagueId, value.playerId, { scope: 'career', seasonId: null });
      const after = await this.store.previewCareer(spec);
      const current = await this.store.getPublication(leagueId, value.playerId);
      if (current?.generation !== publication?.generation) throw new PlayerHistoryError('history_changed', 'Published comparison source changed.');
      const result = { comparisonScope: 'career-summary', comparisonIncludes: ['totals', 'progress', 'assessability', 'streaks', 'first-unlocks', 'highest-milestones'], priorGeneration: publication?.generation ?? null, comparisonGeneration: comparisonId,
        totalsChanged: JSON.stringify(before?.state.totals ?? null) !== JSON.stringify(after.state.totals),
        achievementsChanged: JSON.stringify(semanticAchievements(before?.state ?? null)) !== JSON.stringify(semanticAchievements(after.state)),
        before: before?.state ?? null, after: after.state };
      await this.transact([...context.checks, this.check(publicationRow, publicationPk, 'PUBLISHED'),
        this.put(row, pk, key, 'playerHistoryComparison', { ...value, result }), ...this.retire(spec, 'comparison-finished')]);
      return { done: true, result };
    } else failure('Comparison generation was unexpectedly published.');
    return { done: false, result: null };
  }
  private acknowledgement(row: HistoryItem, leagueId: string, revision: string) {
    const value = ackSchema.parse(historyBody(row, `LEAGUE#${leagueId}`, `HISTORY_ACK#${revision}`, 'playerHistoryAcknowledgement'));
    if (value.leagueId !== leagueId || value.revision !== revision) failure('History acknowledgement scope mismatch.');
    return value;
  }
  /** Recovery discovers durable markers/jobs by league key, never a table scan.
   * A page is not completion; callers retain its continuation and drain each returned ref. */
  async pendingPage(leagueId: string, kind: 'work' | 'player', cursor: string | null = null) {
    text.parse(leagueId); const prefix = kind === 'work' ? 'HISTORY_WORK#' : 'HISTORY_JOB#';
    if (cursor !== null && (!cursor.startsWith(prefix) || Buffer.byteLength(cursor) > 1024)) failure('Invalid recovery continuation.');
    const refs: HistoryQueueReference[] = [];
    // The directory revision itself is the durable obligation. Recover it even if
    // its stream record aged out before the bridge could create HISTORY_WORK.
    if (kind === 'work' && cursor === null && !await this.deletedLeague(leagueId)) {
      const pk = `LEAGUE#${leagueId}`, directory = await this.get(pk, 'PLAYER_DIRECTORY');
      if (directory) {
        z.object({ revision: text }).strict().parse(historyBody(directory, pk, 'PLAYER_DIRECTORY', 'playerDirectoryRevision'));
        // Inspection must work before activation and during rollback. Actual
        // processing still requires enabled readiness in processDirectory/work.
        const readiness = await readHistoryReadiness(this.client, this.tableName).catch(error => {
          if (error instanceof PlayerHistoryError && error.code === 'history_unavailable') return null;
          throw error;
        }), receipt = await this.get(pk, 'HISTORY_DIRECTORY');
        const value = receipt ? directoryReceiptSchema(leagueId).parse(historyBody(receipt, pk,
          'HISTORY_DIRECTORY', 'playerHistoryDirectoryReceipt')) : null;
        if (!readiness || value?.directoryData !== directory.data!.S || value?.readinessRevision !== readiness.value.revision)
          refs.push({ version: 1, kind: 'directory', leagueId, key: 'PLAYER_DIRECTORY' });
      }
    }
    const page = await this.page(`LEAGUE#${leagueId}`, prefix, cursor, 20 - refs.length);
    for (const row of page.items) {
      const key = row.sk!.S!;
      if (kind === 'work') {
        const work = historyWorkSchema.parse(historyBody(row, `LEAGUE#${leagueId}`, key, 'playerHistoryWork'));
        const ack = await this.get(`LEAGUE#${leagueId}`, `HISTORY_ACK#${work.revision}`);
        if (ack) this.acknowledgement(ack, leagueId, work.revision); else refs.push({ version: 1, kind, leagueId, key });
      } else if (this.job(row, leagueId, key).status !== 'done') refs.push({ version: 1, kind, leagueId, key });
    }
    return { refs, cursor: page.cursor };
  }
  async recoverPlayer(leagueId: string, playerId: string): Promise<HistoryQueueReference> { return this.ensurePlayer(leagueId, playerId, true); }
  async status(leagueId: string): Promise<Sweep | null> {
    const pk = `LEAGUE#${text.parse(leagueId)}`, row = await this.get(pk, 'HISTORY_SWEEP');
    return row ? sweepSchema.parse(historyBody(row, pk, 'HISTORY_SWEEP', 'playerHistorySweep')) : null;
  }
}
