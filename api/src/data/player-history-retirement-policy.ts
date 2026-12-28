import { z } from 'zod';
import { historyBody, historyHash, historyKey, historyPartition, historySourceKey, type HistoryItem } from './player-history-model.js';
import { historyStagingSealSk } from './player-history-staging.js';

const identifier = z.string().min(1).max(512).refine(value => Boolean(value.trim()));
const scope = z.object({ leagueId: identifier, playerId: identifier });
const timestamp = z.iso.datetime({ offset: true });
export const historyRetirementTargetSchema = scope.extend({ generation: z.uuid() }).strict();
export const historyRetirementReasons = ['legacy', 'job-replaced', 'published', 'comparison-finished'] as const;
export type HistoryRetirementReason = typeof historyRetirementReasons[number];
export type HistoryRetirementTarget = z.infer<typeof historyRetirementTargetSchema>;
const spec = z.object({ generation: z.uuid(), calculatedAt: timestamp, context: scope.extend({ sourceRevision: identifier }) });
const phases = ['collecting', 'evaluating', 'complete', 'published', 'retired'] as const;
const metadata = z.object({ phase: z.enum(phases), spec });
const publication = scope.extend({ generation: z.uuid(), sourceRevision: identifier, calculatedAt: timestamp });
const job = scope.extend({ status: z.enum(['pending', 'failed', 'done']), requestedRevision: identifier, spec: spec.nullable() });
const comparison = scope.extend({ spec, result: z.unknown() });
const completedComparison = z.object({ comparisonScope: z.literal('career-summary'), comparisonGeneration: z.uuid(),
  priorGeneration: z.uuid().nullable(), totalsChanged: z.boolean(), achievementsChanged: z.boolean(),
  after: z.object({ totals: z.object({ played: z.number().int().nonnegative() }) }) });
const source = z.object({ leagueId: identifier, revision: identifier });
export const historyStagingSealType = 'playerHistoryStagingSeal';
const seal = historyRetirementTargetSchema.extend({ version: z.literal(1), sealedAt: timestamp });
export type HistoryStagingSealRecord = z.infer<typeof seal>;
export type HistoryRetirementEvidence = {
  [K in 'metadata' | 'publication' | 'generationAudit' | 'job' | 'comparison' | 'source' | 'seal']: HistoryItem | null
} & { publicationAudit?: HistoryItem | null };
type RetirementPhase = typeof phases[number] | 'absent';
type RetirementReview = { eligible: true; phase: RetirementPhase } | { eligible: false; reason: string };

export function historyRetirementKeys(target: HistoryRetirementTarget, activeGeneration?: string) {
  const pk = historyPartition(target.leagueId, target.playerId), league = historySourceKey(target.leagueId);
  return {
    metadata: historyKey(pk, `GEN#${historyHash(target.generation)}#META`),
    publication: historyKey(pk, 'PUBLISHED'),
    generationAudit: historyKey(pk, `PUBLICATION#${historyHash(target.generation)}`),
    ...(activeGeneration ? { publicationAudit: historyKey(pk, `PUBLICATION#${historyHash(activeGeneration)}`) } : {}),
    job: historyKey(league.pk, `HISTORY_JOB#${historyHash(target.playerId)}`),
    comparison: historyKey(league.pk, `HISTORY_COMPARE#${target.generation}`),
    source: historyKey(league.pk, league.sk),
    seal: historyKey(pk, historyStagingSealSk(target.generation))
  };
}

function read<T>(item: HistoryItem, key: HistoryItem, kind: string, schema: z.ZodType<T>): T {
  return schema.parse(historyBody(item, key.pk!.S!, key.sk!.S!, kind));
}
const sameScope = (left: z.infer<typeof scope>, right: z.infer<typeof scope>) =>
  left.leagueId === right.leagueId && left.playerId === right.playerId;
export const historyRetirementPublication = (item: HistoryItem, target: HistoryRetirementTarget) =>
  read(item, historyRetirementKeys(target).publication, 'playerHistoryPublication', publication);
export function historyRetirementPhase(item: HistoryItem, target: HistoryRetirementTarget): typeof phases[number] {
  const value = read(item, historyRetirementKeys(target).metadata, 'playerHistoryGeneration', metadata);
  if (!sameScope(value.spec.context, target) || value.spec.generation !== target.generation)
    throw new Error('Invalid history cleanup generation scope.');
  return value.phase;
}
export function historyRetirementSeal(item: HistoryItem, target: HistoryRetirementTarget): HistoryStagingSealRecord {
  const value = read(item, historyRetirementKeys(target).seal, historyStagingSealType, seal);
  if (!sameScope(value, target) || value.generation !== target.generation) throw new Error('Invalid history cleanup marker scope.');
  return value;
}

export function reviewHistoryRetirement(target: HistoryRetirementTarget, reason: HistoryRetirementReason,
  evidence: HistoryRetirementEvidence): RetirementReview {
  const hold = (why: string): RetirementReview => ({ eligible: false, reason: why });
  try {
    historyRetirementTargetSchema.parse(target);
    const active = evidence.publication ? historyRetirementPublication(evidence.publication, target) : null;
    const keys = historyRetirementKeys(target, active?.generation);
    if (active) {
      if (!sameScope(active, target) || !evidence.publicationAudit || !keys.publicationAudit) return hold('publication-audit-missing');
      read(evidence.publicationAudit, keys.publicationAudit, 'playerHistoryPublicationAudit', publication);
      if (evidence.publicationAudit.data.S !== evidence.publication?.data.S) return hold('publication-audit-mismatch');
    } else if (reason === 'legacy' || reason === 'published') return hold('current-publication-missing');

    const meta = evidence.metadata ? read(evidence.metadata, keys.metadata, 'playerHistoryGeneration', metadata) : null;
    if (meta && (meta.spec.generation !== target.generation || !sameScope(meta.spec.context, target)))
      return hold('generation-scope-mismatch');

    if (evidence.job) {
      const saved = read(evidence.job, keys.job, 'playerHistoryJob', job);
      if (!sameScope(saved, target) || (saved.spec && (!sameScope(saved.spec.context, target) ||
        saved.spec.context.sourceRevision !== saved.requestedRevision)) || (!saved.spec && saved.status !== 'done'))
        return hold('job-scope-mismatch');
      if (saved.spec?.generation === target.generation) return hold('job-reference');
    }

    if (evidence.comparison) {
      const saved = read(evidence.comparison, keys.comparison, 'playerHistoryComparison', comparison);
      if (!sameScope(saved, target) || !sameScope(saved.spec.context, target) || saved.spec.generation !== target.generation)
        return hold('comparison-scope-mismatch');
      if (reason !== 'comparison-finished' || saved.result === null) return hold('comparison-reference');
      const result = completedComparison.safeParse(saved.result);
      if (!result.success || result.data.comparisonGeneration !== target.generation)
        return hold('comparison-result-invalid');
    } else if (reason === 'comparison-finished') return hold('comparison-result-missing');

    if (evidence.seal) {
      historyRetirementSeal(evidence.seal, target);
      if (reason === 'legacy') return hold('already-sealed');
    }

    if (reason === 'published' || (reason === 'job-replaced' && meta?.phase === 'published')) {
      if (meta?.phase !== 'published' || !evidence.generationAudit) return hold('generation-publication-unproven');
      const audit = read(evidence.generationAudit, keys.generationAudit, 'playerHistoryPublicationAudit', publication);
      if (!sameScope(audit, target) || audit.generation !== target.generation || audit.sourceRevision !== meta.spec.context.sourceRevision ||
          audit.calculatedAt !== meta.spec.calculatedAt) return hold('generation-audit-mismatch');
      return { eligible: true, phase: 'published' };
    }

    if (active?.generation === target.generation || meta?.phase === 'published' || evidence.generationAudit)
      return hold('published-generation');
    if (!meta && reason !== 'job-replaced') return hold('generation-missing');
    if (meta?.phase === 'retired' && (!evidence.seal || reason === 'legacy')) return hold('generation-already-retired');
    if (reason === 'comparison-finished' && meta?.phase !== 'complete' && meta?.phase !== 'retired')
      return hold('comparison-generation-incomplete');

    if (reason === 'legacy') {
      if (!evidence.source || !meta) return hold('source-evidence-missing');
      const current = read(evidence.source, keys.source, 'playerHistorySource', source);
      if (current.leagueId !== target.leagueId) return hold('source-scope-mismatch');
      if (current.revision === meta.spec.context.sourceRevision) return hold('current-source-revision');
    }
    return { eligible: true, phase: meta?.phase ?? 'absent' };
  } catch {
    return hold('invalid-evidence');
  }
}

export const historyStagingPrefix = (generation: string) => `GEN#${historyHash(generation)}#COLLECT#`;
const stageKinds = [
  { entity: 'playerHistoryCollectionRaw', kind: 'raw', suffix: /^[a-f0-9]{64}#GAME#[0-9]{16}#RAW#[0-9]{16}$/ },
  { entity: 'playerHistoryCollectionResolved', kind: 'resolved', suffix: /^[a-f0-9]{64}#GAME#[0-9]{16}#RESOLVED#[0-9]{16}$/ },
  { entity: 'playerHistoryCollectionCanonical', kind: 'canonical', suffix: /^[a-f0-9]{64}#CANONICAL#[a-f0-9]{64}$/ },
  { entity: 'playerHistoryCollectionReceipt', kind: 'receipts', suffix: /^[a-f0-9]{64}#RECEIPT#[0-9]{16}$/ }
] as const;

export function historyStagingPrefixRow(item: HistoryItem, partition: string, prefix: string) {
  const sk = item.sk?.S;
  if (!/^PLAYER_HISTORY#[a-f0-9]{64}$/.test(partition) || !/^GEN#[a-f0-9]{64}#COLLECT#$/.test(prefix) ||
    item.pk?.S !== partition || !sk?.startsWith(prefix) ||
    Object.keys(item).length !== 4 || !['pk', 'sk', 'entityType', 'data'].every(attribute => typeof item[attribute]?.S === 'string'))
    return null;
  const type = stageKinds.find(value => value.entity === item.entityType.S);
  if (!type?.suffix.test(sk.slice(prefix.length))) return null;
  try {
    const payload: unknown = JSON.parse(item.data.S!);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  } catch {
    return null;
  }
  return { kind: type.kind, logicalBytes: Object.entries(item).reduce((sum, [key, value]) =>
    sum + Buffer.byteLength(key) + Buffer.byteLength(value.S!), 0) };
}

export const historyStagingRow = (item: HistoryItem, target: HistoryRetirementTarget) =>
  historyStagingPrefixRow(item, historyPartition(target.leagueId, target.playerId), historyStagingPrefix(target.generation));
