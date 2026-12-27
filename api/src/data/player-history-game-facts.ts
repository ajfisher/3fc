import { GetItemCommand, type GetItemCommandOutput, type TransactWriteItem } from '@aws-sdk/client-dynamodb';
import { z } from 'zod';
import { matchFactsSchema, type MatchFacts } from '../achievements/facts.js';
import { IdentityReadCache } from './identity-read-cache.js';
import { playerPk } from './keys.js';
import { identityCondition, PlayerIdentityPlanner, validateIdentity } from './player-identity.js';
import { HISTORY_COVERAGE_SK, historyGameRevisionCurrent, readHistoryCoverage } from './player-history-coverage.js';
import { historyBody, historyHash, historyKey, historyRow, PlayerHistoryError,
  type HistoryClient, type HistoryContext, type HistoryItem } from './player-history-model.js';
import { assembleMatchFacts, type HistoryGamePart, type HistorySource } from './player-history-source.js';

const version = 1;
const pageLimit = 64, inputBytes = 256 * 1024, factsBytes = 120 * 1024;
const originalLimit = 40, memberLimit = 200, readBudgetMs = 1800;
const entity = 'playerHistoryGameFacts';
const identifier = z.string().min(1).refine(id => Boolean(id.trim()));
const cacheSchema = z.object({ version: z.literal(version), metadataDigest: z.string().regex(/^[0-9a-f]{64}$/),
  identityEpoch: identifier, readinessRevision: identifier.nullable(), ruleVersion: z.number().int().nullable(),
  facts: matchFactsSchema }).strict();

export function historyGameFactsKey(leagueId: string, gameId: string) {
  return { pk: `LEAGUE#${leagueId}`, sk: `HISTORY_GAME_FACT#${historyHash(gameId)}` };
}

export function historyCreditIds(part: HistoryGamePart, item: HistoryItem): string[] {
  if (part !== 'roster' && part !== 'goals') return [];
  const data = JSON.parse(item.data!.S!) as Record<string, unknown>;
  return part === 'roster' ? [identifier.parse(data.playerId)]
    : [identifier.parse(data.scorerPlayerId), ...z.array(identifier).max(3).parse(data.assistPlayerIds)];
}

/** Complete small games use one replaceable per-game cache and one replay receipt.
 * Every cache publication shares the caller's source and identity fences. */
export class HistoryGameFacts {
  constructor(private readonly client: HistoryClient, private readonly tableName: string, private readonly source: HistorySource) {}

  async read(context: HistoryContext, gameId: string, game: HistoryItem): Promise<{ facts: MatchFacts; cacheAction?: TransactWriteItem } | null> {
    const deadline = Date.now() + readBudgetMs;
    const { pk, sk } = historyGameFactsKey(context.leagueId, gameId);
    const previous = (await this.client.send(new GetItemCommand({ TableName: this.tableName,
      Key: historyKey(pk, sk), ConsistentRead: true })) as GetItemCommandOutput).Item;
    const metadataDigest = historyHash(game.data!.S!);
    const scope = { version, metadataDigest, identityEpoch: context.identityEpoch,
      readinessRevision: context.readinessRevision ?? null, ruleVersion: context.ruleVersion ?? null } as const;
    if (previous) {
      const value = historyBody<{ version?: unknown }>(previous, pk, sk, entity);
      // Older workers do not reinterpret or replace a newer cache format.
      if (typeof value?.version === 'number' && Number.isSafeInteger(value.version) && value.version > version) return null;
      const cached = cacheSchema.parse(value);
      if (cached.facts.gameId !== gameId || cached.facts.leagueId !== context.leagueId)
        throw new PlayerHistoryError('history_unavailable', 'Cached history facts cross game scope.');
      if (cached.metadataDigest === scope.metadataDigest && cached.identityEpoch === scope.identityEpoch &&
          cached.readinessRevision === scope.readinessRevision && cached.ruleVersion === scope.ruleVersion) {
        if (cached.facts.sourceRevision === context.sourceRevision) return { facts: this.requireParticipant(cached.facts, context) };
        if (scope.readinessRevision !== null && Date.now() < deadline) {
          const { Item } = await this.client.send(new GetItemCommand({ TableName: this.tableName,
            Key: historyKey(pk, HISTORY_COVERAGE_SK), ConsistentRead: true })) as GetItemCommandOutput;
          const coverage = readHistoryCoverage(Item, context.leagueId);
          if (historyGameRevisionCurrent(cached.facts.sourceRevision, { leagueId: context.leagueId, gameId,
            sourceRevision: context.sourceRevision, readinessRevision: scope.readinessRevision, coverage })) {
            const facts = this.requireParticipant({ ...cached.facts, sourceRevision: context.sourceRevision }, context);
            const cacheAction = identityCondition(this.tableName, { pk, sk: HISTORY_COVERAGE_SK, item: Item ?? null, value: coverage });
            return { facts, cacheAction };
          }
        }
      }
    }
    if (Date.now() >= deadline) return null;

    const settled = await Promise.allSettled([
      this.source.gamePartitionPage(gameId, 'roster', undefined, pageLimit),
      this.source.gamePartitionPage(gameId, 'goals', undefined, pageLimit),
      this.source.gamePartitionPage(gameId, 'audits', undefined, pageLimit),
      this.source.gamePartitionPage(gameId, 'teams', undefined, pageLimit),
    ]);
    const [roster, goals, audits, teams] = settled.map(page => {
      if (page.status === 'rejected') throw page.reason;
      return page.value;
    });
    if (Date.now() >= deadline || [roster, goals, audits, teams].some(page => page.cursor !== null)) return null;
    let bytes = Buffer.byteLength(JSON.stringify(game));
    for (const page of [roster, goals, audits, teams]) for (const row of page.items) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > inputBytes) return null;
    }
    const originals = new Set([...roster.items.flatMap(row => historyCreditIds('roster', row)),
      ...goals.items.flatMap(row => historyCreditIds('goals', row))]);
    if (originals.size > originalLimit) return null;
    const canonicalIds = await this.canonicalIds(originals, deadline);
    if (!canonicalIds || Date.now() >= deadline) return null;
    const facts = assembleMatchFacts({ context, game, roster: roster.items, goals: goals.items,
      audits: audits.items, teams: teams.items, canonicalIds });
    if (!facts) throw new PlayerHistoryError('history_changed', 'Finished game changed during collection.');
    this.requireParticipant(facts, context);
    // The result must also fit inside the collector receipt after JSON escaping.
    if (Buffer.byteLength(JSON.stringify(JSON.stringify(facts))) > factsBytes) return null;
    const check = identityCondition(this.tableName, { pk, sk, item: previous ?? null, value: null }).ConditionCheck!;
    const { Key: _key, ...condition } = check;
    return { facts, cacheAction: { Put: { ...condition, Item: historyRow(pk, sk, entity, { ...scope, facts }) } } };
  }

  private requireParticipant(facts: MatchFacts, context: HistoryContext): MatchFacts {
    if (!facts.roster.some(row => row.playerId === context.playerId))
      throw new PlayerHistoryError('history_changed', 'Roster participation changed during collection.');
    return facts;
  }

  private async canonicalIds(originals: ReadonlySet<string>, deadline: number): Promise<ReadonlyMap<string, string> | null> {
    const outOfTime = new Error('Direct history collection reached its read budget.');
    const cache = new IdentityReadCache(this.client, this.tableName, { deadlineMs: deadline, deadlineError: outOfTime });
    const planner = new PlayerIdentityPlanner(cache, this.tableName);
    const keyFor = (id: string) => ({ pk: playerPk(id), sk: 'IDENTITY' });
    const prefetch = (ids: Iterable<string>) => cache.prefetch(Array.from(ids, keyFor));
    const identity = async (id: string) => {
      const { pk, sk } = keyFor(id);
      const { Item } = await cache.send(new GetItemCommand({ TableName: this.tableName,
        Key: historyKey(pk, sk), ConsistentRead: true })) as GetItemCommandOutput;
      if (!Item) throw new PlayerHistoryError('history_unavailable', 'History identity is missing.');
      return validateIdentity(historyBody(Item, pk, sk, 'playerIdentity'), id);
    };
    try {
      await prefetch(originals);
      const roots = new Set<string>();
      for (const id of originals) roots.add((await identity(id)).rootId);
      await prefetch(roots);
      const members = new Set<string>();
      for (const id of roots) for (const member of (await identity(id)).members) members.add(member);
      if (members.size > memberLimit) return null;
      await prefetch(members);
      const resolved = new Map<string, string>();
      for (const id of originals) resolved.set(id, (await planner.resolve(id)).root.value.playerId);
      return resolved;
    } catch (error) {
      if (error === outOfTime) return null;
      throw error;
    }
  }
}
