import { ACHIEVEMENT_DEFINITIONS } from '@3fc/contracts';
import { z } from 'zod';
import { stableUnlockId } from '../achievements/evaluate.js';
import { matchOrderKey } from '../achievements/facts.js';
import { historyBody, historyHash, historyKey, historyPartition, historySourceVersion, type HistoryItem } from './player-history-model.js';
import {
  historyRetirementKeys, reviewHistoryRetirement, type HistoryRetirementEvidence, type HistoryRetirementTarget
} from './player-history-retirement-policy.js';

const identifier = z.string().min(1).refine(value => Boolean(value.trim()));
const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative().safe();
const scope = z.object({ leagueId: identifier, playerId: identifier });
const publication = scope.extend({
  generation: z.uuid(), projectionGeneration: z.uuid().optional(), calculatedAt: timestamp, sourceRevision: identifier,
  seasons: z.array(z.object({ seasonId: identifier })).max(256)
});
const metadata = z.object({
  phase: z.literal('published'), evaluationDone: z.literal(true), collected: count, evaluated: count,
  spec: z.object({ generation: z.uuid(), calculatedAt: timestamp, context: scope.extend({ sourceRevision: identifier }) }),
  summaryKeys: z.record(z.string(), z.string())
});
const source = z.object({ version: z.literal(historySourceVersion), leagueId: identifier, revision: identifier });
const summary = z.object({ state: z.record(z.string(), z.unknown()) }).strict();
const factGuard = z.object({
  facts: z.object({ gameId: identifier, leagueId: identifier, sourceRevision: identifier, kickoffAt: timestamp }),
  collectionVersion: count
});
const earnedAt = z.iso.datetime({ precision: 3 });
const awardFields = {
  id: z.string().regex(/^[a-f0-9]{64}$/),
  achievementId: z.enum(ACHIEVEMENT_DEFINITIONS.map(definition => definition.id)),
  ordinal: count.min(1), threshold: count.min(1), earnedAt, gameId: identifier,
  calculatedAt: timestamp, ruleVersion: count.min(1), sourceRevision: identifier
};
const award = z.discriminatedUnion('scope', [
  z.strictObject({ ...awardFields, scope: z.literal('career'), seasonId: z.null() }),
  z.strictObject({ ...awardFields, scope: z.literal('season'), seasonId: identifier })
]);
const summaryKey = /^GEN#[a-f0-9]{64}#STATE#([0-9]{16})#(CAREER|SEASON#[a-f0-9]{64})$/;
const awardSuffix = /^(?:CAREER|SEASON#[a-f0-9]{64})#([^#]+)#[a-f0-9]{64}$/;
const generationPrefix = (generation: string) => 'GEN#' + historyHash(generation) + '#';
const sameScope = (first: z.infer<typeof scope>, second: z.infer<typeof scope>) =>
  first.leagueId === second.leagueId && first.playerId === second.playerId;

export type HistoryResultRetirementEvidence = HistoryRetirementEvidence & { activeMetadata?: HistoryItem | null };
export type HistoryResultRetirementFamily = 'summary' | 'duplicate-fact' | 'award';
const familyPrefixes: Record<HistoryResultRetirementFamily, string> = {
  summary: 'STATE#', 'duplicate-fact': 'GAME#', award: 'AWARD#'
};
type ResultRetirementReview = { eligible: true; protectedSummaries: ReadonlySet<string>; sourceRevision: string } |
  { eligible: false; reason: string };
type RowReview = { kind: 'keep' } | { kind: 'delete' } | { kind: 'twin'; key: HistoryItem };

export function historyResultRetirementKeys(target: HistoryRetirementTarget, activeGeneration?: string) {
  const keys = historyRetirementKeys(target, activeGeneration);
  return { ...keys, ...(activeGeneration ? {
    activeMetadata: historyKey(keys.metadata.pk!.S!, generationPrefix(activeGeneration) + 'META')
  } : {}) };
}

export function historyResultRetirementPublication(item: HistoryItem, target: HistoryRetirementTarget) {
  const value = read(item, historyRetirementKeys(target).publication, 'playerHistoryPublication', publication);
  if (!sameScope(value, target)) throw new Error('History result publication is out of scope.');
  return value;
}

function read<T>(item: HistoryItem, key: HistoryItem, type: string, schema: z.ZodType<T>): T {
  return schema.parse(historyBody(item, key.pk!.S!, key.sk!.S!, type));
}

function savedSummaries(item: HistoryItem, key: HistoryItem, reference: z.infer<typeof publication>): string[] {
  const value = read(item, key, 'playerHistoryGeneration', metadata);
  const { spec, summaryKeys, collected, evaluated } = value;
  const prefix = generationPrefix(reference.generation);
  if (spec.generation !== reference.generation || !sameScope(spec.context, reference) ||
      spec.context.sourceRevision !== reference.sourceRevision || spec.calculatedAt !== reference.calculatedAt ||
      collected !== evaluated || !summaryKeys.CAREER ||
      reference.seasons.some(season => !summaryKeys['SEASON#' + historyHash(season.seasonId)]))
    throw new Error('History result metadata does not match its publication.');
  const entries = Object.entries(summaryKeys);
  if (entries.length > 257 || entries.some(([scopeKey, key]) => {
    const match = summaryKey.exec(key);
    return !match || match[2] !== scopeKey || Number(match[1]) > evaluated ||
      (scopeKey === 'CAREER' && (!key.startsWith(prefix) || Number(match[1]) !== evaluated)) ||
      (!reference.projectionGeneration && !key.startsWith(prefix));
  })) throw new Error('History result summary references are malformed.');
  return Object.values(summaryKeys);
}

export function reviewHistoryResultRetirement(target: HistoryRetirementTarget,
  evidence: HistoryResultRetirementEvidence): ResultRetirementReview {
  const review = reviewHistoryRetirement(target, 'published', evidence);
  if (!review.eligible) return review;
  if (!evidence.publication || !evidence.publicationAudit || !evidence.generationAudit || !evidence.metadata ||
      !evidence.activeMetadata || !evidence.source)
    return { eligible: false, reason: 'result-evidence-missing' };
  try {
    const active = historyResultRetirementPublication(evidence.publication, target);
    if (active.generation === target.generation) return { eligible: false, reason: 'current-publication' };
    if (active.projectionGeneration === target.generation) return { eligible: false, reason: 'current-projection' };

    const keys = historyResultRetirementKeys(target, active.generation);
    const archived = read(evidence.generationAudit, keys.generationAudit, 'playerHistoryPublicationAudit', publication);
    if (read(evidence.source, keys.source, 'playerHistorySource', source).leagueId !== target.leagueId)
      return { eligible: false, reason: 'source-scope-mismatch' };

    // Appends inherit final summary keys from the preceding publication. Intermediate states
    // never become part of that map, and the active map is protected even across generations.
    const protectedSummaries = new Set([
      ...savedSummaries(evidence.metadata, keys.metadata, archived),
      ...savedSummaries(evidence.activeMetadata, keys.activeMetadata!, active)
    ]);
    return { eligible: true, protectedSummaries, sourceRevision: archived.sourceRevision };
  } catch {
    return { eligible: false, reason: 'invalid-result-evidence' };
  }
}

export function historyResultRetirementPrefix(target: HistoryRetirementTarget, family: HistoryResultRetirementFamily): string {
  return generationPrefix(target.generation) + familyPrefixes[family];
}

export function historyResultRetirementCursor(target: HistoryRetirementTarget, family: HistoryResultRetirementFamily, cursor: string): boolean {
  const prefix = historyResultRetirementPrefix(target, family);
  if (!cursor.startsWith(prefix)) return false;
  if (family === 'summary') return summaryKey.test(cursor);
  const suffix = cursor.slice(prefix.length);
  if (family === 'duplicate-fact') return /^[a-f0-9]{64}$/.test(suffix);
  const match = awardSuffix.exec(suffix);
  return !!match && match[0] === suffix && earnedAt.safeParse(match[1]).success;
}

function hasEnvelope(item: HistoryItem, pk: string, sk: string, type: string): boolean {
  return item.pk?.S === pk && item.sk?.S === sk && item.entityType?.S === type && typeof item.data?.S === 'string' &&
    Object.keys(item).length === 4 && Object.values(item).every(value => Object.keys(value).length === 1);
}

export function reviewHistoryResultRetirementRow(row: HistoryItem, target: HistoryRetirementTarget,
  family: HistoryResultRetirementFamily, protectedSummaries: ReadonlySet<string>, sourceRevision?: string): RowReview | null {
  const pk = historyPartition(target.leagueId, target.playerId);
  const prefix = historyResultRetirementPrefix(target, family), sk = row.sk?.S;
  if (!sk?.startsWith(prefix)) return null;
  try {
    if (family === 'summary') {
      if (!summaryKey.test(sk) || !hasEnvelope(row, pk, sk, 'playerHistorySummary')) return null;
      read(row, historyKey(pk, sk), 'playerHistorySummary', summary);
      return { kind: protectedSummaries.has(sk) ? 'keep' : 'delete' };
    }
    if (family === 'award') {
      if (!hasEnvelope(row, pk, sk, 'playerHistoryAward')) return null;
      const value = read(row, historyKey(pk, sk), 'playerHistoryAward', award);
      const scopeKey = value.scope === 'career' ? 'CAREER' : 'SEASON#' + historyHash(value.seasonId);
      const stableId = stableUnlockId(target.playerId, target.leagueId, value, value.achievementId, value.ordinal);
      // An append may have written this milestone into the root at a later source revision.
      return value.id === stableId && sk === prefix + scopeKey + '#' + value.earnedAt + '#' + stableId ? { kind: 'delete' } : null;
    }
    if (!hasEnvelope(row, pk, sk, 'playerHistoryFactIdentity')) return null;
    const { facts } = read(row, historyKey(pk, sk), 'playerHistoryFactIdentity', factGuard);
    if (sk !== prefix + historyHash(facts.gameId) || facts.leagueId !== target.leagueId ||
        (sourceRevision !== undefined && facts.sourceRevision !== sourceRevision)) return null;
    return { kind: 'twin', key: historyKey(pk, generationPrefix(target.generation) + 'FACT#' + matchOrderKey(facts)) };
  } catch {
    return null;
  }
}

export function historyResultRetirementTwin(row: HistoryItem, twin: HistoryItem | null, key: HistoryItem): boolean {
  return !!twin && hasEnvelope(twin, key.pk!.S!, key.sk!.S!, 'playerHistoryFact') && twin.data!.S === row.data?.S;
}
