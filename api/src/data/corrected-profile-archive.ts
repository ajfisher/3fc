import type { TransactWriteItem } from '@aws-sdk/client-dynamodb';
import { boundedIdentityTransaction, identityCondition } from './player-identity.js';
import { historyPublicationCurrent, readHistoryCoverage } from './player-history-coverage.js';
import { historyBody, historyHash, historyKey, historyPartition, historyRow, historySourceVersion,
  type HistoryItem, type HistoryPublication } from './player-history-model.js';
import { historyRetirementKeys, historyRetirementPhase, historyRetirementSeal, historyStagingSealType,
  reviewHistoryRetirement, type HistoryRetirementTarget } from './player-history-retirement-policy.js';
import { historyArchiveRetirementKeys, historyArchivedSummaryRow, historyMetadataWithRetiredSummaries,
  historyResultRetirementPublication, reviewHistoryArchiveRetirement, reviewHistoryControlRetirement,
  reviewHistoryResultRetirement, reviewHistoryResultRetirementRow, reviewHistoryRetiredOutput,
  type HistoryArchiveRetirementEvidence } from './player-history-result-retirement-policy.js';

type Scope = { leagueId: string; playerId: string };
type Stage = 'archived-output' | 'retired-output' | 'retire-empty-generation' | 'controls' | 'closure' | 'drained';
type Change = { action: 'delete' | 'update' | 'create'; key: HistoryItem; item?: HistoryItem };
type Generation = { target: HistoryRetirementTarget; owned: HistoryItem[]; evidence: HistoryArchiveRetirementEvidence };

const pageSize = 25;
const prefix = (generation: string) => `GEN#${historyHash(generation)}#`;
const id = (key: HistoryItem) => JSON.stringify([key.pk!.S, key.sk!.S]);
const remove = (key: HistoryItem): Change => ({ action: 'delete', key });

export class CorrectedProfileArchiveError extends Error {}

function reject(reason: string): never {
  throw new CorrectedProfileArchiveError(reason);
}

function body<T>(item: HistoryItem, entity: string): T {
  return historyBody<T>(item, item.pk!.S!, item.sk!.S!, entity);
}

function requireItem(item: HistoryItem | null | undefined): HistoryItem {
  if (!item) return reject('Required history evidence is missing.');
  return item;
}

function check(tableName: string, key: HistoryItem, item: HistoryItem | null) {
  const check = identityCondition(tableName, { pk: key.pk!.S!, sk: key.sk!.S!, item, value: null }).ConditionCheck!;
  if (item?.createdAt?.S && item.updatedAt?.S) {
    check.ConditionExpression += ' AND #created = :created AND #updated = :updated';
    Object.assign(check.ExpressionAttributeNames!, { '#created': 'createdAt', '#updated': 'updatedAt' });
    Object.assign(check.ExpressionAttributeValues!, { ':created': item.createdAt, ':updated': item.updatedAt });
  }
  return check;
}

function activeScope(pk: string, scope: Scope, rows: HistoryItem[], evidenceByKey: ReadonlyMap<string, HistoryItem>) {
  const read = (key: HistoryItem) => evidenceByKey.get(id(key)) ?? null;
  const publication = requireItem(read(historyKey(pk, 'PUBLISHED')));
  const raw = body<HistoryPublication>(publication, 'playerHistoryPublication');
  const active = historyResultRetirementPublication(publication, { ...scope, generation: raw.generation });
  const keys = historyArchiveRetirementKeys({ ...scope, generation: active.generation }, active.generation);
  const audit = requireItem(read(keys.generationAudit));
  const meta = requireItem(read(keys.metadata));
  const source = requireItem(read(keys.source));
  const readinessKey = historyKey('PLAYER_HISTORY', 'CONTROL');
  const readiness = body<{ enabled: boolean; revision: string }>(requireItem(read(readinessKey)), 'playerHistoryReadiness');
  const job = body<{ leagueId: string; playerId: string; status: string; spec: unknown }>(requireItem(read(keys.job)), 'playerHistoryJob');
  const coverage = readHistoryCoverage(read(keys.coverage), scope.leagueId);
  const saved = body<{ leagueId: string; version: number; revision: string }>(source, 'playerHistorySource');
  if (readiness.enabled !== true || typeof readiness.revision !== 'string' || !readiness.revision ||
      saved.leagueId !== scope.leagueId || saved.version !== historySourceVersion || typeof saved.revision !== 'string' || !saved.revision ||
      job.leagueId !== scope.leagueId || job.playerId !== scope.playerId || job.status !== 'done' || job.spec !== null ||
      !historyPublicationCurrent(raw, { ...scope, sourceRevision: saved.revision, readinessRevision: readiness.revision, coverage }) ||
      raw.latest !== null || active.seasons.length !== 0 || active.projectionGeneration !== undefined ||
      audit.entityType?.S !== 'playerHistoryPublicationAudit' || audit.data?.S !== publication.data?.S) {
    return reject('The live empty publication or completed job could not be verified.');
  }

  const target = { ...scope, generation: active.generation };
  if (historyRetirementPhase(meta, target) !== 'published') return reject('The active generation is not published.');
  const activeSeal = read(keys.seal);
  if (activeSeal) historyRetirementSeal(activeSeal, target);
  const activePrefix = prefix(active.generation);
  const owned = rows.filter(row => row.sk!.S!.startsWith(activePrefix));
  const activeMetadata = body<{ evaluationDone: boolean; summaryKeys: Record<string, string> }>(meta, 'playerHistoryGeneration');
  if (activeMetadata.evaluationDone !== true || !activeMetadata.summaryKeys.CAREER || !Object.values(activeMetadata.summaryKeys).every(sk =>
    sk.startsWith(activePrefix) && historyArchivedSummaryRow(requireItem(read(historyKey(pk, sk))), historyKey(pk, sk)))) {
    return reject('The active result has an unresolved summary reference.');
  }
  const allowed = new Set(['playerHistoryGeneration', historyStagingSealType, 'playerHistoryFact', 'playerHistoryFactIdentity', 'playerHistorySummary']);
  for (const row of owned) {
    const entity = row.entityType!.S!;
    if (!allowed.has(entity)) return reject('The active generation has a result that is outside the empty-profile scope.');
    if (entity !== 'playerHistorySummary') continue;
    const { state } = body<{ state: { totals: { played: number; goals: number; assists: number; ownGoals?: number } } }>(row, entity);
    if (state.totals.played !== 0 || state.totals.goals !== 0 || state.totals.assists !== 0 || (state.totals.ownGoals ?? 0) !== 0) {
      return reject('The active publication contains player results.');
    }
  }
  return { generation: active.generation, preserved: new Set([id(publication), id(audit), ...owned.map(id)]),
    common: [readinessKey, keys.seal, ...owned] };
}

function archiveGroups(scope: Scope, rows: HistoryItem[], active: ReturnType<typeof activeScope>,
  evidenceByKey: ReadonlyMap<string, HistoryItem>): Generation[] {
  const read = (key: HistoryItem) => evidenceByKey.get(id(key)) ?? null;
  const remaining = rows.filter(row => !active.preserved.has(id(row)));
  const generations = new Set<string>();
  for (const row of remaining) {
    const entity = row.entityType!.S!;
    let generation: string;
    if (entity === 'playerHistoryGeneration') generation = body<{ spec: { generation: string } }>(row, entity).spec.generation;
    else if (entity === 'playerHistoryPublicationAudit' || entity === historyStagingSealType) {
      generation = body<{ generation: string }>(row, entity).generation;
    } else continue;
    if (typeof generation !== 'string' || generation === active.generation) return reject('An archived generation is out of scope.');
    const target = { ...scope, generation }, keys = historyRetirementKeys(target);
    const expected = entity === 'playerHistoryGeneration' ? keys.metadata : entity === historyStagingSealType ? keys.seal : keys.generationAudit;
    if (id(expected) !== id(row)) return reject('An archived control row has an inconsistent key.');
    generations.add(generation);
  }

  const groups = Array.from(generations, generation => {
    const target = { ...scope, generation }, keys = historyArchiveRetirementKeys(target, active.generation);
    const evidence: HistoryArchiveRetirementEvidence = {
      metadata: read(keys.metadata), publication: read(keys.publication), publicationAudit: read(keys.publicationAudit!),
      generationAudit: read(keys.generationAudit), job: read(keys.job), comparison: read(keys.comparison),
      source: read(keys.source), seal: read(keys.seal), activeMetadata: read(keys.activeMetadata!), coverage: read(keys.coverage),
    };
    if (evidence.comparison) return reject('A comparison still references an archived generation.');
    if (evidence.metadata) {
      const contents = body<{ summaryKeys?: Record<string, string> }>(evidence.metadata, 'playerHistoryGeneration');
      if (!Object.values(contents.summaryKeys ?? {}).every(sk => sk.startsWith(prefix(generation)))) {
        return reject('An archived generation has inherited summary references.');
      }
    }
    return { target, evidence, owned: remaining.filter(row => row.sk!.S!.startsWith(prefix(generation))) };
  });
  const accounted = new Set(groups.flatMap(group => [
    ...group.owned.map(id), ...(group.evidence.generationAudit ? [id(group.evidence.generationAudit)] : []),
  ]));
  if (remaining.some(row => !accounted.has(id(row)))) return reject('An archived history row has no proved generation.');
  return groups.sort((first, second) => first.target.generation.localeCompare(second.target.generation));
}

function planOutput(group: Generation, children: HistoryItem[], read: (key: HistoryItem) => HistoryItem | null) {
  const { target, evidence } = group;
  const meta = requireItem(evidence.metadata);
  const phase = historyRetirementPhase(meta, target);
  const selected = children.slice(0, pageSize);
  if (phase === 'retired') {
    const review = reviewHistoryRetiredOutput(target, evidence);
    if (!review.eligible || children.some(row => reviewHistoryResultRetirementRow(row, target, 'retired-output',
      review.protectedSummaries, review.sourceRevision, review.projectionGeneration)?.kind !== 'delete')) {
      return reject('Retired output could not be verified.');
    }
    return { stage: 'retired-output' as const, changes: selected.map(remove), extra: [] };
  }
  if (phase !== 'published') return reject('An unfinished rebuild still has output rows.');
  const archived = reviewHistoryArchiveRetirement(target, evidence, 'ordered-fact');
  const results = reviewHistoryResultRetirement(target, evidence);
  if (!archived.eligible || !results.eligible) return reject('Archived output could not be verified.');
  const guards = new Map<string, HistoryItem>();
  const finalSummaries = new Set<string>();
  for (const row of children) {
    const sk = row.sk!.S!;
    if (row.entityType?.S === 'playerHistoryFact') {
      const verdict = reviewHistoryResultRetirementRow(row, target, 'ordered-fact', archived.liveSummaries, archived.sourceRevision);
      if (verdict?.kind !== 'absent-guard' || read(verdict.key)) return reject('An archived fact still has a reference.');
      guards.set(sk, verdict.key);
    } else if (archived.formerSummaries.has(sk) && !archived.liveSummaries.has(sk) && historyArchivedSummaryRow(row, row)) {
      finalSummaries.add(sk);
    } else if (reviewHistoryResultRetirementRow(row, target, 'summary', results.protectedSummaries)?.kind !== 'delete') {
      return reject('An archived result is unknown or is still referenced.');
    }
  }
  const changes = selected.map(remove);
  const retired = selected.map(row => row.sk!.S!).filter(sk => finalSummaries.has(sk));
  if (retired.length) changes.push({ action: 'update', key: meta, item: historyMetadataWithRetiredSummaries(meta, meta, retired) });
  return { stage: 'archived-output' as const, changes, extra: selected.flatMap(row => {
    const guard = guards.get(row.sk!.S!);
    return guard ? [guard] : [];
  }) };
}

function planControls(group: Generation, now: string) {
  const { target, evidence } = group;
  const meta = evidence.metadata;
  if (meta && historyRetirementPhase(meta, target) === 'collecting') {
    const contents = body<{ collected: number; evaluated: number }>(meta, 'playerHistoryGeneration');
    if (!reviewHistoryRetirement(target, 'legacy', evidence).eligible || contents.collected !== 0 || contents.evaluated !== 0 ||
        evidence.seal || evidence.generationAudit || group.owned.length !== 1 ||
        !Number.isFinite(Date.parse(now)) || new Date(now).toISOString() !== now) return reject('The empty legacy rebuild could not be retired.');
    const keys = historyRetirementKeys(target);
    return { stage: 'retire-empty-generation' as const, changes: [
      { action: 'update' as const, key: meta, item: historyRow(meta.pk!.S!, meta.sk!.S!, 'playerHistoryGeneration',
        { ...body<object>(meta, 'playerHistoryGeneration'), phase: 'retired', retiredAt: now }) },
      { action: 'create' as const, key: keys.seal, item: historyRow(keys.seal.pk!.S!, keys.seal.sk!.S!, historyStagingSealType,
        { ...target, version: 1, sealedAt: now }) },
    ], extra: [] };
  }

  const stage = meta || evidence.generationAudit ? 'controls' : 'closure';
  const verdict = reviewHistoryControlRetirement(target, evidence, stage);
  if (!verdict.eligible) return reject('Archived control rows could not be verified.');
  if (evidence.seal) historyRetirementSeal(evidence.seal, target);
  const changes = [
    ...(verdict.metadata ? [remove(requireItem(meta))] : []),
    ...(verdict.audit ? [remove(requireItem(evidence.generationAudit))] : []),
    ...(verdict.closure ? [remove(requireItem(evidence.seal))] : []),
  ];
  if (!changes.length) return reject('No archived control row could be retired.');
  return { stage, changes, extra: [] } as const;
}

export function planCorrectedProfileArchive(tableName: string, scope: Scope, rows: HistoryItem[],
  evidenceByKey: ReadonlyMap<string, HistoryItem>, now: string): {
  stage: Stage; actions: TransactWriteItem[]; affected: { pk: string; sk: string; action: Change['action'] }[];
} {
  try {
    const pk = historyPartition(scope.leagueId, scope.playerId);
    const rowKeys = new Set(rows.map(id));
    if (!rows.length || rowKeys.size !== rows.length || rows.some(row => row.pk?.S !== pk || !row.sk?.S ||
        !row.entityType?.S || !row.data?.S || JSON.stringify(row) !== JSON.stringify(evidenceByKey.get(id(row)))) ||
        Array.from(evidenceByKey.values()).some(row => row.pk?.S === pk && !rowKeys.has(id(row)))) {
      return reject('The targeted history partition is incomplete or inconsistent.');
    }
    const active = activeScope(pk, scope, rows, evidenceByKey);
    const groups = archiveGroups(scope, rows, active, evidenceByKey);
    const children = (group: Generation) => group.owned.filter(row =>
      row.sk!.S !== group.evidence.metadata?.sk?.S && row.sk!.S !== group.evidence.seal?.sk?.S);
    const output = groups.find(group => children(group).length > 0);
    const chosen = output ?? groups.find(group => group.evidence.metadata || group.evidence.generationAudit) ?? groups[0];
    if (!chosen) return { stage: 'drained', actions: [], affected: [] };
    const read = (key: HistoryItem) => evidenceByKey.get(id(key)) ?? null;
    const plan = output ? planOutput(chosen, children(chosen), read) : planControls(chosen, now);
    const keys = historyArchiveRetirementKeys(chosen.target, active.generation);
    const changes = new Map(plan.changes.map(change => [id(change.key), change]));
    const checks = new Map([...Object.values(keys), ...active.common, ...plan.extra].map(key => [id(key), key]));
    for (const change of changes.values()) {
      if (active.preserved.has(id(change.key))) return reject('An archived batch would change live history.');
      checks.set(id(change.key), change.key);
    }
    if (changes.size !== plan.changes.length) return reject('The archived batch has duplicate changes.');
    const actions = [...checks.values()].map((key): TransactWriteItem => {
      const change = changes.get(id(key));
      const current = read(key), condition = check(tableName, key, current);
      if (!change) return { ConditionCheck: condition };
      if (change.action === 'delete' && current) return { Delete: condition };
      if (change.item && ((change.action === 'create' && !current) || (change.action === 'update' && current))) {
        const { Key: _key, ...put } = condition;
        return { Put: { ...put, Item: change.item } };
      }
      return reject('An archived change does not match its preview.');
    });
    return { stage: plan.stage, actions: boundedIdentityTransaction(actions), affected: plan.changes.map(({ key, action }) =>
      ({ pk: key.pk!.S!, sk: key.sk!.S!, action })) };
  } catch (error) {
    if (error instanceof CorrectedProfileArchiveError) throw error;
    return reject('Archived history evidence could not be verified.');
  }
}
