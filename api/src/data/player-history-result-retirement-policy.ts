import { ACHIEVEMENT_DEFINITIONS, TEAM_IDS } from '@3fc/contracts';
import { z } from 'zod';
import { stableUnlockId } from '../achievements/evaluate.js';
import { matchFactsSchema, matchOrderKey } from '../achievements/facts.js';
import { HISTORY_COVERAGE_SK, historyPublicationCurrent, readHistoryCoverage } from './player-history-coverage.js';
import { historyBody, historyHash, historyKey, historyPartition, historyRow, historySourceVersion,
  type HistoryItem, type HistoryPublication } from './player-history-model.js';
import {
  historyRetirementKeys, historyRetirementPhase, historyRetirementSeal, reviewHistoryRetirement,
  type HistoryRetirementEvidence, type HistoryRetirementTarget
} from './player-history-retirement-policy.js';

const identifier = z.string().min(1).refine(value => Boolean(value.trim()));
const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative().safe();
const scope = z.object({ leagueId: identifier, playerId: identifier });
const publication = scope.extend({
  generation: z.uuid(), projectionGeneration: z.uuid().optional(), calculatedAt: timestamp, sourceRevision: identifier,
  seasons: z.array(z.object({ seasonId: identifier })).max(256)
});
const generationSpec = z.object({ generation: z.uuid(), calculatedAt: timestamp, context: scope.extend({ sourceRevision: identifier }) });
const metadata = z.object({
  phase: z.literal('published'), evaluationDone: z.literal(true), collected: count, evaluated: count,
  spec: generationSpec,
  summaryKeys: z.record(z.string(), z.string())
});
const retiredMetadata = z.object({ phase: z.literal('retired'), spec: generationSpec });
const source = z.object({ version: z.literal(historySourceVersion), leagueId: identifier, revision: identifier });
const jobStatus = z.object({ status: z.enum(['pending', 'failed', 'done']), spec: generationSpec.nullable() });
const summary = z.object({ state: z.record(z.string(), z.unknown()) }).strict();
const legacyFactGuard = z.strictObject({
  facts: z.object({ gameId: identifier, leagueId: identifier, sourceRevision: identifier, kickoffAt: timestamp }),
  collectionVersion: count
});
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const compactFactGuard = z.strictObject({ version: z.literal(2), gameId: identifier, orderKey: z.string(),
  factDigest: digest, collectionVersion: count });
const factGuard = z.union([legacyFactGuard, compactFactGuard]);
const orderedFact = z.strictObject({ facts: matchFactsSchema, collectionVersion: count });
const appearance = z.strictObject({ gameId: identifier, seasonId: identifier, kickoffAt: timestamp, finishedAt: timestamp,
  teamId: z.enum(TEAM_IDS), outcome: z.enum(['win', 'draw', 'loss']), goals: count, assists: count, ownGoals: count,
  scored: count, conceded: count });
const seasonAppearance = z.strictObject({ seasonId: identifier });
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
const appearanceSuffix = /^(?:SEASON#([a-f0-9]{64})#)?MATCH#(.+)$/;
const generationPrefix = (generation: string) => 'GEN#' + historyHash(generation) + '#';
const sameScope = (first: z.infer<typeof scope>, second: z.infer<typeof scope>) =>
  first.leagueId === second.leagueId && first.playerId === second.playerId;

export type HistoryResultRetirementEvidence = HistoryRetirementEvidence & { activeMetadata?: HistoryItem | null };
export type HistoryArchiveRetirementEvidence = HistoryResultRetirementEvidence & { coverage?: HistoryItem | null };
export type HistoryResultRetirementFamily =
  'summary' | 'duplicate-fact' | 'award' | 'retired-output' | 'career-appearance' | 'season-appearance' | 'ordered-fact';
const familyPrefixes: Record<HistoryResultRetirementFamily, string> = {
  summary: 'STATE#', 'duplicate-fact': 'GAME#', award: 'AWARD#', 'retired-output': '', 'ordered-fact': 'FACT#',
  'career-appearance': 'MATCH#', 'season-appearance': 'SEASON#'
};
type ResultRetirementReview = { eligible: true; protectedSummaries: ReadonlySet<string>; sourceRevision: string; projectionGeneration: string } |
  { eligible: false; reason: string };
type ArchiveRetirementReview = { eligible: true; sourceRevision: string; formerSummaries: ReadonlySet<string>;
  liveSummaries: ReadonlySet<string> } | { eligible: false; reason: string };
export type HistoryControlRetirementStage = 'controls' | 'closure';
type ControlRetirementReview = { eligible: true; metadata: boolean; audit: boolean; closure: boolean } |
  { eligible: false; reason: string };
type RowReview = { kind: 'keep' } | { kind: 'delete' } | { kind: 'twin'; key: HistoryItem } | { kind: 'absent-guard'; key: HistoryItem };
export const historyArchivedSummaryKey = (key: string) => summaryKey.exec(key)?.[0] === key;

export function historyResultRetirementKeys(target: HistoryRetirementTarget, activeGeneration?: string) {
  const keys = historyRetirementKeys(target, activeGeneration);
  return { ...keys, ...(activeGeneration ? {
    activeMetadata: historyKey(keys.metadata.pk!.S!, generationPrefix(activeGeneration) + 'META')
  } : {}) };
}

export function historyArchiveRetirementKeys(target: HistoryRetirementTarget, activeGeneration: string) {
  const keys = historyResultRetirementKeys(target, activeGeneration);
  return { ...keys, coverage: historyKey(keys.source.pk!.S!, HISTORY_COVERAGE_SK) };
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

function hasCurrentPublication(target: HistoryRetirementTarget, evidence: HistoryArchiveRetirementEvidence,
  active: z.infer<typeof publication>): boolean {
  const keys = historyArchiveRetirementKeys(target, active.generation);
  if (!evidence.source || !evidence.publication) return false;
  const current = read(evidence.source, keys.source, 'playerHistorySource', source);
  if (current.leagueId !== target.leagueId) return false;
  if (current.revision === active.sourceRevision) return true;
  const publication = historyBody<HistoryPublication>(evidence.publication, keys.publication.pk!.S!,
    keys.publication.sk!.S!, 'playerHistoryPublication');
  const coverage = readHistoryCoverage(evidence.coverage, target.leagueId);
  return !!coverage && historyPublicationCurrent(publication, { ...target, sourceRevision: current.revision,
    readinessRevision: coverage.readinessRevision, coverage });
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
    return { eligible: true, protectedSummaries, sourceRevision: archived.sourceRevision,
      projectionGeneration: active.projectionGeneration ?? active.generation };
  } catch {
    return { eligible: false, reason: 'invalid-result-evidence' };
  }
}

export function reviewHistoryArchiveRetirement(target: HistoryRetirementTarget, evidence: HistoryArchiveRetirementEvidence,
  family: 'ordered-fact' | 'final-summary'): ArchiveRetirementReview {
  const review = reviewHistoryRetirement(target, 'published', evidence);
  if (!review.eligible) return review;
  if (!evidence.publication || !evidence.publicationAudit || !evidence.generationAudit || !evidence.metadata ||
      !evidence.activeMetadata || !evidence.source)
    return { eligible: false, reason: 'archive-evidence-missing' };
  try {
    const active = historyResultRetirementPublication(evidence.publication, target);
    if (active.generation === target.generation) return { eligible: false, reason: 'current-publication' };
    if (family === 'ordered-fact' && active.projectionGeneration === target.generation)
      return { eligible: false, reason: 'current-projection' };

    const keys = historyResultRetirementKeys(target, active.generation);
    if (evidence.job && read(evidence.job, keys.job, 'playerHistoryJob', jobStatus).status === 'pending')
      return { eligible: false, reason: 'pending-job' };
    if (!hasCurrentPublication(target, evidence, active)) return { eligible: false, reason: 'current-source-unpublished' };
    const archived = read(evidence.generationAudit, keys.generationAudit, 'playerHistoryPublicationAudit', publication);
    return { eligible: true, sourceRevision: archived.sourceRevision,
      formerSummaries: new Set(savedSummaries(evidence.metadata, keys.metadata, archived)),
      liveSummaries: new Set(savedSummaries(evidence.activeMetadata, keys.activeMetadata!, active)) };
  } catch {
    return { eligible: false, reason: 'invalid-archive-evidence' };
  }
}

/** The caller also proves that all generation outputs and work tickets have drained. */
export function reviewHistoryControlRetirement(target: HistoryRetirementTarget, evidence: HistoryArchiveRetirementEvidence,
  stage: HistoryControlRetirementStage): ControlRetirementReview {
  if (!evidence.publication || !evidence.publicationAudit || !evidence.activeMetadata || !evidence.source)
    return { eligible: false, reason: 'control-evidence-missing' };
  try {
    const active = historyResultRetirementPublication(evidence.publication, target);
    const keys = historyArchiveRetirementKeys(target, active.generation);
    if (active.generation === target.generation || active.projectionGeneration === target.generation)
      return { eligible: false, reason: 'current-projection' };
    const live = savedSummaries(evidence.activeMetadata, keys.activeMetadata!, active);
    if (live.some(key => key.startsWith(generationPrefix(target.generation))))
      return { eligible: false, reason: 'current-summary-reference' };
    if (!hasCurrentPublication(target, evidence, active))
      return { eligible: false, reason: 'current-source-unpublished' };
    if (evidence.job && read(evidence.job, keys.job, 'playerHistoryJob', jobStatus).status !== 'done')
      return { eligible: false, reason: 'open-job' };

    if (stage === 'closure' || (!evidence.metadata && !evidence.generationAudit)) {
      if (evidence.metadata || evidence.generationAudit) return { eligible: false, reason: 'archive-controls-remain' };
      // The unpublished/no-META policy validates the live audit and job, comparison and marker scope.
      const reviewed = reviewHistoryRetirement(target, 'job-replaced', evidence);
      return reviewed.eligible ? { eligible: true, metadata: false, audit: false,
        closure: stage === 'closure' && !!evidence.seal } : reviewed;
    }
    const reviewed = evidence.generationAudit
      ? reviewHistoryArchiveRetirement(target, evidence, 'ordered-fact') : reviewHistoryRetiredOutput(target, evidence);
    if (!reviewed.eligible) return reviewed;
    if (!evidence.seal) {
      if (!evidence.generationAudit) return { eligible: false, reason: 'closure-marker-missing' };
      const archive = read(evidence.generationAudit, keys.generationAudit, 'playerHistoryPublicationAudit', publication);
      // An incremental append creates its own UUID and never collects or evaluates a rebuild for it.
      if (!archive.projectionGeneration || archive.projectionGeneration === archive.generation)
        return { eligible: false, reason: 'closure-marker-missing' };
    }
    return { eligible: true, metadata: true, audit: !!evidence.generationAudit, closure: false };
  } catch {
    return { eligible: false, reason: 'invalid-control-evidence' };
  }
}

export function historyArchivedSummaryRow(item: HistoryItem, key: HistoryItem): boolean {
  const pk = key.pk!.S!, sk = key.sk!.S!;
  if (!historyArchivedSummaryKey(sk) || !hasEnvelope(item, pk, sk, 'playerHistorySummary')) return false;
  try {
    read(item, key, 'playerHistorySummary', summary);
    return true;
  } catch {
    return false;
  }
}

export function historyArchivedSummaryOwnerKey(key: HistoryItem): HistoryItem {
  const sk = key.sk!.S!;
  if (!historyArchivedSummaryKey(sk)) throw new Error('Invalid archived summary key.');
  return historyKey(key.pk!.S!, sk.slice(0, sk.indexOf('#STATE#')) + '#META');
}

export function historyArchivedSummaryOwner(target: HistoryRetirementTarget, item: HistoryItem, key: HistoryItem,
  job: HistoryItem | null): HistoryRetirementTarget {
  const owner = read(item, key, 'playerHistoryGeneration', metadata).spec;
  if (!sameScope(owner.context, target) || key.sk!.S !== generationPrefix(owner.generation) + 'META')
    throw new Error('Archived summary owner does not match its key.');
  if (job && read(job, historyRetirementKeys(target).job, 'playerHistoryJob', jobStatus).spec?.generation === owner.generation)
    throw new Error('A job still references the summary owner.');
  return { ...target, generation: owner.generation };
}

export function historyArchiveOwnsSummary(owner: HistoryRetirementTarget, item: HistoryItem, audit: HistoryItem, sk: string): boolean {
  const keys = historyRetirementKeys(owner);
  const archived = read(audit, keys.generationAudit, 'playerHistoryPublicationAudit', publication);
  return archived.generation === owner.generation && sameScope(archived, owner) &&
    savedSummaries(item, keys.metadata, archived).includes(sk);
}

/** Keep the original map for older cleaners and record exactly which outputs were released. */
export function historyMetadataWithRetiredSummaries(item: HistoryItem, key: HistoryItem, retired: string[]): HistoryItem {
  const pk = key.pk!.S!, sk = key.sk!.S!;
  const contents = historyBody<Record<string, unknown>>(item, pk, sk, 'playerHistoryGeneration');
  const { summaryKeys } = metadata.parse(contents);
  const previous = z.array(z.string()).max(257).parse(contents.retiredSummaryKeys ?? []);
  const retiredSummaryKeys = [...new Set([...previous, ...retired])].sort();
  const former = new Set(Object.values(summaryKeys));
  if (retiredSummaryKeys.some(summary => !former.has(summary) || !historyArchivedSummaryKey(summary)))
    throw new Error('Retired summary keys are out of scope.');
  return historyRow(pk, sk, 'playerHistoryGeneration', { ...contents, retiredSummaryKeys });
}

export function reviewHistoryRetiredOutput(target: HistoryRetirementTarget,
  evidence: HistoryResultRetirementEvidence): ResultRetirementReview {
  const review = reviewHistoryRetirement(target, 'job-replaced', evidence);
  if (!review.eligible) return review;
  if (review.phase !== 'retired' || !evidence.metadata || !evidence.seal || evidence.generationAudit ||
    !evidence.publication || !evidence.publicationAudit || !evidence.activeMetadata || !evidence.source)
    return { eligible: false, reason: 'retired-output-evidence-missing' };
  try {
    const active = historyResultRetirementPublication(evidence.publication, target);
    const projectionGeneration = active.projectionGeneration ?? active.generation;
    if (target.generation === active.generation || target.generation === projectionGeneration)
      return { eligible: false, reason: 'current-projection' };
    const keys = historyResultRetirementKeys(target, active.generation);
    const protectedSummaries = new Set(savedSummaries(evidence.activeMetadata, keys.activeMetadata!, active));
    if ([...protectedSummaries].some(key => key.startsWith(generationPrefix(target.generation))))
      return { eligible: false, reason: 'current-summary-reference' };
    if (read(evidence.source, keys.source, 'playerHistorySource', source).leagueId !== target.leagueId)
      return { eligible: false, reason: 'source-scope-mismatch' };
    const archived = read(evidence.metadata, keys.metadata, 'playerHistoryGeneration', retiredMetadata);
    return { eligible: true, protectedSummaries, sourceRevision: archived.spec.context.sourceRevision, projectionGeneration };
  } catch {
    return { eligible: false, reason: 'invalid-retired-output-evidence' };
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
  if (family === 'ordered-fact') return validMatchOrder(suffix);
  const generationSuffix = cursor.slice(generationPrefix(target.generation).length);
  if (family === 'career-appearance' || family === 'season-appearance') return !!matchAppearanceKey(generationSuffix);
  if (family === 'retired-output') {
    if (generationSuffix === 'META' || generationSuffix === 'COLLECT_SEAL') return true;
    if (generationSuffix.startsWith('FACT#')) return validMatchOrder(generationSuffix.slice('FACT#'.length));
    if (generationSuffix.startsWith('GAME#')) return /^[a-f0-9]{64}$/.test(generationSuffix.slice('GAME#'.length));
    if (generationSuffix.startsWith('STATE#')) return summaryKey.test(cursor);
    if (generationSuffix.startsWith('AWARD#')) return validAwardSuffix(generationSuffix.slice('AWARD#'.length));
    return !!matchAppearanceKey(generationSuffix);
  }
  return validAwardSuffix(suffix);
}

function validAwardSuffix(suffix: string): boolean {
  const match = awardSuffix.exec(suffix);
  return !!match && match[0] === suffix && earnedAt.safeParse(match[1]).success;
}

function validMatchOrder(order: string): boolean {
  const [kickoff, hash, extra] = order.split('#');
  return extra === undefined && hash?.length === 64 && /^[a-f0-9]{64}$/.test(hash) && earnedAt.safeParse(kickoff).success;
}

function matchAppearanceKey(suffix: string) {
  const match = appearanceSuffix.exec(suffix);
  return match && match[0] === suffix && validMatchOrder(match[2]!) ? match : null;
}

function hasEnvelope(item: HistoryItem, pk: string, sk: string, type: string): boolean {
  return item.pk?.S === pk && item.sk?.S === sk && item.entityType?.S === type && typeof item.data?.S === 'string' &&
    Object.keys(item).length === 4 && Object.values(item).every(value => Object.keys(value).length === 1);
}

function appearanceRow(row: HistoryItem, pk: string, generation: string): 'appearance' | 'link' | null {
  const sk = row.sk!.S!, prefix = generationPrefix(generation);
  const parts = matchAppearanceKey(sk.slice(prefix.length));
  if (!parts) return null;
  const [, seasonHash, order] = parts;
  const key = historyKey(pk, sk);
  if (hasEnvelope(row, pk, sk, 'playerHistoryAppearance')) {
    const value = read(row, key, 'playerHistoryAppearance', appearance);
    if (matchOrderKey(value) !== order || (seasonHash && historyHash(value.seasonId) !== seasonHash)) return null;
    return 'appearance';
  }
  if (seasonHash && hasEnvelope(row, pk, sk, 'playerHistorySeasonAppearance')) {
    const value = read(row, key, 'playerHistorySeasonAppearance', seasonAppearance);
    if (historyHash(value.seasonId) === seasonHash) return 'link';
  }
  return null;
}

export function reviewHistoryResultRetirementRow(row: HistoryItem, target: HistoryRetirementTarget,
  family: HistoryResultRetirementFamily, protectedSummaries: ReadonlySet<string>, sourceRevision?: string,
  projectionGeneration?: string): RowReview | null {
  const pk = historyPartition(target.leagueId, target.playerId);
  const prefix = historyResultRetirementPrefix(target, family), sk = row.sk?.S;
  if (!sk?.startsWith(prefix)) return null;
  try {
    if (family === 'ordered-fact') {
      if (!hasEnvelope(row, pk, sk, 'playerHistoryFact')) return null;
      const { facts } = read(row, historyKey(pk, sk), 'playerHistoryFact', orderedFact);
      if (sk !== prefix + matchOrderKey(facts) || facts.leagueId !== target.leagueId || facts.sourceRevision !== sourceRevision) return null;
      return { kind: 'absent-guard', key: historyKey(pk, generationPrefix(target.generation) + 'GAME#' + historyHash(facts.gameId)) };
    }
    if (family === 'career-appearance' || family === 'season-appearance') {
      const result = appearanceRow(row, pk, target.generation);
      if (!result) return null;
      // A season link contains no match payload. Its bytes alone do not prove
      // that the linked appearance from another projection is the same.
      if (result === 'link') return { kind: 'keep' };
      if (!z.uuid().safeParse(projectionGeneration).success || projectionGeneration === target.generation) return null;
      return { kind: 'twin', key: historyKey(pk, generationPrefix(projectionGeneration!) + sk.slice(generationPrefix(target.generation).length)) };
    }
    if (family === 'retired-output') {
      const suffix = sk.slice(prefix.length);
      if (suffix === 'META') return historyRetirementPhase(row, target) === 'retired' ? { kind: 'keep' } : null;
      if (suffix === 'COLLECT_SEAL') {
        historyRetirementSeal(row, target);
        return { kind: 'keep' };
      }
      if (suffix.startsWith('FACT#')) {
        if (!hasEnvelope(row, pk, sk, 'playerHistoryFact')) return null;
        const { facts } = read(row, historyKey(pk, sk), 'playerHistoryFact', orderedFact);
        return suffix === 'FACT#' + matchOrderKey(facts) && facts.leagueId === target.leagueId &&
          (sourceRevision === undefined || facts.sourceRevision === sourceRevision) ? { kind: 'delete' } : null;
      }
      if (matchAppearanceKey(suffix))
        return appearanceRow(row, pk, target.generation) ? { kind: 'delete' } : null;
      const outputFamily = suffix.startsWith('STATE#') ? 'summary'
        : suffix.startsWith('GAME#') ? 'duplicate-fact' : suffix.startsWith('AWARD#') ? 'award' : null;
      if (!outputFamily) return null;
      const output = reviewHistoryResultRetirementRow(row, target, outputFamily, protectedSummaries, sourceRevision);
      return output?.kind === 'twin' ? { kind: 'delete' } : output;
    }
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
    const guard = read(row, historyKey(pk, sk), 'playerHistoryFactIdentity', factGuard);
    if ('version' in guard) {
      const kickoffAt = guard.orderKey.split('#')[0]!;
      if (sk !== prefix + historyHash(guard.gameId) || !validMatchOrder(guard.orderKey) || matchOrderKey({ kickoffAt,
        gameId: guard.gameId }) !== guard.orderKey) return null;
      return { kind: 'twin', key: historyKey(pk, generationPrefix(target.generation) + 'FACT#' + guard.orderKey) };
    }
    const { facts } = guard;
    if (sk !== prefix + historyHash(facts.gameId) || facts.leagueId !== target.leagueId ||
        (sourceRevision !== undefined && facts.sourceRevision !== sourceRevision)) return null;
    return { kind: 'twin', key: historyKey(pk, generationPrefix(target.generation) + 'FACT#' + matchOrderKey(facts)) };
  } catch {
    return null;
  }
}

export function historyResultRetirementTwin(row: HistoryItem, twin: HistoryItem | null, key: HistoryItem,
  target?: HistoryRetirementTarget, sourceRevision?: string): boolean {
  const type = row.entityType?.S === 'playerHistoryAppearance' ? 'playerHistoryAppearance' : 'playerHistoryFact';
  if (!twin || !hasEnvelope(twin, key.pk!.S!, key.sk!.S!, type)) return false;
  if (type === 'playerHistoryAppearance') return twin.data!.S === row.data?.S;
  try {
    const guard = read(row, historyKey(row.pk!.S!, row.sk!.S!), 'playerHistoryFactIdentity', factGuard);
    if (!('version' in guard)) return twin.data!.S === row.data?.S;
    if (!target || !sourceRevision) return false;
    const pk = historyPartition(target.leagueId, target.playerId), prefix = generationPrefix(target.generation);
    const order = read(twin, key, 'playerHistoryFact', orderedFact);
    return row.pk!.S === pk && row.sk!.S === prefix + 'GAME#' + historyHash(guard.gameId) && key.pk!.S === pk &&
      key.sk!.S === prefix + 'FACT#' + guard.orderKey && guard.orderKey === matchOrderKey(order.facts) &&
      guard.gameId === order.facts.gameId && guard.collectionVersion === order.collectionVersion &&
      order.facts.leagueId === target.leagueId && order.facts.sourceRevision === sourceRevision &&
      guard.factDigest === historyHash(twin.data!.S!);
  } catch {
    return false;
  }
}
