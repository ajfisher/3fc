import {
  GetItemCommand, QueryCommand, TransactGetItemsCommand, TransactWriteItemsCommand,
  type GetItemCommandOutput, type QueryCommandOutput, type TransactGetItemsCommandOutput, type TransactWriteItem
} from '@aws-sdk/client-dynamodb';
import { z } from 'zod';
import { boundedIdentityTransaction, identityCondition } from './player-identity.js';
import { historyBody, historyHash, historyKey, historyRow, type HistoryClient, type HistoryItem } from './player-history-model.js';
import {
  historyRetirementKeys, historyRetirementPhase, historyRetirementPublication, historyRetirementReasons, historyRetirementSeal,
  historyRetirementTargetSchema, historyStagingPrefix, historyStagingRow, historyStagingSealType, reviewHistoryRetirement,
  type HistoryRetirementEvidence, type HistoryRetirementReason, type HistoryRetirementTarget
} from './player-history-retirement-policy.js';
import {
  historyArchiveOwnsSummary, historyArchiveRetirementKeys, historyArchivedSummaryKey, historyArchivedSummaryOwner,
  historyArchivedSummaryOwnerKey, historyArchivedSummaryRow, historyMetadataWithRetiredSummaries,
  reviewHistoryArchiveRetirement,
  historyResultRetirementCursor, historyResultRetirementKeys, historyResultRetirementPrefix, historyResultRetirementPublication, historyResultRetirementTwin,
  reviewHistoryResultRetirement, reviewHistoryResultRetirementRow, reviewHistoryRetiredOutput,
  type HistoryArchiveRetirementEvidence, type HistoryResultRetirementFamily
} from './player-history-result-retirement-policy.js';

export const historyRetirementPartition = 'PLAYER_HISTORY#RETIREMENT';
export const historyResultRetirementPartition = 'PLAYER_HISTORY#OUTPUT_RETIREMENT';
export const historyAwardRetirementPartition = 'PLAYER_HISTORY#AWARD_RETIREMENT';
export const historyRetiredOutputRetirementPartition = 'PLAYER_HISTORY#RETIRED_OUTPUT_RETIREMENT';
export const historyArchiveRetirementPartition = 'PLAYER_HISTORY#ARCHIVE_RETIREMENT';
const requestType = 'playerHistoryRetirement';
const resultRequestType = 'playerHistoryResultRetirement';
const awardRequestType = 'playerHistoryAwardRetirement';
const retiredOutputRequestType = 'playerHistoryRetiredOutputRetirement';
const archiveRequestType = 'playerHistoryArchiveRetirement';
const deadline = 'DUE#';
const hour = 60 * 60 * 1000;
const queuePage = 8;
const deletePage = 25;
class CleanupEvidenceError extends Error {}
const timestamp = z.iso.datetime();
const commonRequest = z.object({
  version: z.literal(1), target: historyRetirementTargetSchema, reason: z.enum(historyRetirementReasons),
  requestedAt: timestamp, dueAt: timestamp
});
const requested = commonRequest.extend({ status: z.literal('requested') }).strict();
const ready = commonRequest.extend({
  status: z.literal('ready'), fence: z.enum(['retired', 'published', 'absent']), sealedAt: z.iso.datetime({ offset: true })
}).strict();
const requestSchema = z.discriminatedUnion('status', [requested, ready]);
type Request = z.infer<typeof requestSchema>;
const projectionRequest = z.strictObject({ version: z.literal(1), target: historyRetirementTargetSchema, dueAt: timestamp });
const resultRequestSchema = projectionRequest.extend({
  progress: z.strictObject({ family: z.enum(['summary', 'duplicate-fact']), after: z.string().min(1).max(1024).nullable() })
});
const awardRequestSchema = projectionRequest.extend({
  progress: z.strictObject({ family: z.literal('award'), after: z.string().min(1).max(1024).nullable() })
});
const retiredOutputRequestSchema = projectionRequest.extend({
  progress: z.strictObject({ family: z.enum(['retired-output', 'career-appearance', 'season-appearance']),
    after: z.string().min(1).max(1024).nullable() })
});
const afterKey = z.string().min(1).max(1024).nullable();
const archiveFactRequestSchema = projectionRequest.extend({
  progress: z.strictObject({ family: z.literal('ordered-fact'), after: afterKey })
});
const archiveSummaryRequestSchema = projectionRequest.extend({
  summaryKeys: z.array(z.string().refine(historyArchivedSummaryKey)).min(1).max(257)
    .refine(keys => keys.every((key, i) => i === 0 || keys[i - 1]! < key)),
  progress: z.strictObject({ family: z.literal('final-summary'), after: afterKey })
});
type ProjectionRequest = z.infer<typeof projectionRequest> & {
  progress: { family: HistoryResultRetirementFamily | 'final-summary'; after: string | null };
  summaryKeys?: string[];
};
type Snapshot = { key: HistoryItem; item: HistoryItem | null };
type Clock = { now?: () => Date; remaining?: () => number };
export interface HistoryCleanupResult { inspected: number; sealed: number; deleted: number; completed: number; held: number; conflicted: number }

const plus = (time: string, millis: number) => new Date(Date.parse(time) + millis).toISOString();
const requestKey = (request: Request) => historyKey(historyRetirementPartition,
  `${deadline}${request.dueAt}#${historyHash(request.target.leagueId, request.target.playerId, request.target.generation, request.reason)}`);
const itemKey = (item: HistoryItem) => historyKey(item.pk!.S!, item.sk!.S!);
const id = (key: HistoryItem) => JSON.stringify([key.pk?.S, key.sk?.S]);
const body = (item: HistoryItem, key: HistoryItem, type: string) => historyBody(item, key.pk!.S!, key.sk!.S!, type);
const requestItem = (request: Request) => historyRow(historyRetirementPartition, requestKey(request).sk!.S!, requestType, request);
const projectionRequestItem = (request: ProjectionRequest) => {
  const { dueAt, target, progress } = request;
  const key = `${deadline}${dueAt}#${historyHash(target.leagueId, target.playerId, target.generation)}`;
  switch (progress.family) {
    case 'ordered-fact':
    case 'final-summary': {
      const archiveKey = `${deadline}${dueAt}#${historyHash(target.leagueId, target.playerId, target.generation, progress.family)}`;
      return historyRow(historyArchiveRetirementPartition, archiveKey, archiveRequestType, request);
    }
    case 'award': return historyRow(historyAwardRetirementPartition, key, awardRequestType, request);
    case 'summary':
    case 'duplicate-fact': return historyRow(historyResultRetirementPartition, key, resultRequestType, request);
    default: return historyRow(historyRetiredOutputRetirementPartition, key, retiredOutputRequestType, request);
  }
};

function check(tableName: string, snapshot: Snapshot) {
  return identityCondition(tableName, { pk: snapshot.key.pk!.S!, sk: snapshot.key.sk!.S!, item: snapshot.item, value: null }).ConditionCheck!;
}
function replace(tableName: string, snapshot: Snapshot, Item: HistoryItem): TransactWriteItem {
  const { Key: _key, ...condition } = check(tableName, snapshot);
  return { Put: { ...condition, Item } };
}
const assertSnapshot = (tableName: string, snapshot: Snapshot): TransactWriteItem => ({ ConditionCheck: check(tableName, snapshot) });
const remove = (tableName: string, snapshot: Snapshot): TransactWriteItem => ({ Delete: check(tableName, snapshot) });
const absent = (item: HistoryItem): Snapshot => ({ key: itemKey(item), item: null });

/** Add this request to the same transaction that releases the old job or records a comparison result. */
export function requestHistoryRetirement(tableName: string, target: HistoryRetirementTarget, reason: HistoryRetirementReason,
  requestedAt: string): TransactWriteItem {
  const request = requested.parse({ version: 1, status: 'requested', target, reason, requestedAt,
    dueAt: plus(requestedAt, hour) });
  const item = requestItem(request);
  return replace(tableName, absent(item), item);
}

/** Enqueue a displaced projection only when the replacement publication commits. */
export function requestHistoryResultRetirement(tableName: string, target: HistoryRetirementTarget, publishedAt: string): TransactWriteItem {
  const request = resultRequestSchema.parse({ version: 1, target, dueAt: plus(publishedAt, hour),
    progress: { family: 'summary', after: null } });
  const item = projectionRequestItem(request);
  return replace(tableName, absent(item), item);
}

/** Separate award work from result-only requests and from readers on older releases. */
export function requestHistoryAwardRetirement(tableName: string, target: HistoryRetirementTarget, publishedAt: string): TransactWriteItem {
  const request = awardRequestSchema.parse({ version: 1, target, dueAt: plus(publishedAt, hour),
    progress: { family: 'award', after: null } });
  const item = projectionRequestItem(request);
  return replace(tableName, absent(item), item);
}

/** Schedule only the outputs of a closed unpublished rebuild or a displaced appearance range. */
export function requestHistoryRetiredOutputRetirement(tableName: string, target: HistoryRetirementTarget,
  family: 'retired-output' | 'career-appearance', retiredAt: string): TransactWriteItem {
  const request = retiredOutputRequestSchema.parse({ version: 1, target, dueAt: plus(retiredAt, hour), progress: { family, after: null } });
  const item = projectionRequestItem(request);
  return replace(tableName, absent(item), item);
}

/** The replacement publication must detach this projection in the same transaction. */
export function requestHistoryArchivedFactRetirement(tableName: string, target: HistoryRetirementTarget,
  publishedAt: string): TransactWriteItem {
  const request = archiveFactRequestSchema.parse({ version: 1, target, dueAt: plus(publishedAt, hour),
    progress: { family: 'ordered-fact', after: null } });
  const item = projectionRequestItem(request);
  return replace(tableName, absent(item), item);
}

/** Target the publication whose saved map previously referenced these exact displaced keys. */
export function requestHistoryArchivedSummaryRetirement(tableName: string, target: HistoryRetirementTarget,
  summaryKeys: readonly string[], publishedAt: string): TransactWriteItem {
  const request = archiveSummaryRequestSchema.parse({ version: 1, target, dueAt: plus(publishedAt, hour),
    summaryKeys: [...new Set(summaryKeys)].sort(), progress: { family: 'final-summary', after: null } });
  const item = projectionRequestItem(request);
  return replace(tableName, absent(item), item);
}

function parseRequest(item: HistoryItem): Request {
  const value = requestSchema.parse(body(item, itemKey(item), requestType));
  if (item.pk!.S !== historyRetirementPartition || item.sk!.S !== requestKey(value).sk!.S)
    throw new Error('Invalid history cleanup work key.');
  return value;
}
function projectionRequestType(partition: string) {
  if (partition === historyArchiveRetirementPartition) return archiveRequestType;
  if (partition === historyAwardRetirementPartition) return awardRequestType;
  if (partition === historyRetiredOutputRetirementPartition) return retiredOutputRequestType;
  return resultRequestType;
}
function parseProjectionRequest(item: HistoryItem): ProjectionRequest {
  const type = projectionRequestType(item.pk!.S!);
  const schema = type === archiveRequestType ? z.union([archiveFactRequestSchema, archiveSummaryRequestSchema])
    : type === retiredOutputRequestType ? retiredOutputRequestSchema
    : type === awardRequestType ? awardRequestSchema : resultRequestSchema;
  const value = schema.parse(body(item, itemKey(item), type));
  const { family, after } = value.progress;
  const validCursor = !after || (family === 'final-summary'
    ? 'summaryKeys' in value && value.summaryKeys.includes(after) && value.summaryKeys.at(-1) !== after
    : historyResultRetirementCursor(value.target, family, after));
  if (id(item) !== id(projectionRequestItem(value)) || !validCursor)
    throw new Error('Invalid result cleanup work key or continuation.');
  return value;
}
const isConflict = (error: unknown) => {
  const value = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return value?.name === 'ConditionalCheckFailedException' || value?.name === 'TransactionConflictException' ||
    (value?.name === 'TransactionCanceledException' &&
      Boolean(value.CancellationReasons?.some(reason => ['ConditionalCheckFailed', 'TransactionConflict'].includes(reason.Code ?? ''))));
};

export class HistoryRetirementWorker {
  constructor(private readonly client: HistoryClient, private readonly tableName: string, private readonly clock: Clock = {}) {}

  private async get(key: HistoryItem) {
    const read = await this.client.send(new GetItemCommand({ TableName: this.tableName, Key: key, ConsistentRead: true })) as GetItemCommandOutput;
    return read.Item ?? null;
  }

  private async transaction(actions: TransactWriteItem[]) {
    await this.client.send(new TransactWriteItemsCommand({ TransactItems: boundedIdentityTransaction(actions) }));
  }

  private async snapshots(keys: HistoryItem[]): Promise<Map<string, Snapshot>> {
    const distinct = Array.from(new Map(keys.map(key => [id(key), key])).values());
    const snapshots = new Map<string, Snapshot>();
    // Ten rows fit the DynamoDB transaction limit even at the item size limit.
    // The write transaction checks every snapshot used to authorize deletion.
    for (let offset = 0; offset < distinct.length; offset += 10) {
      const batch = distinct.slice(offset, offset + 10);
      const result = await this.client.send(new TransactGetItemsCommand({ TransactItems: batch.map(Key => ({
        Get: { TableName: this.tableName, Key }
      })) })) as TransactGetItemsCommandOutput;
      if (result.Responses?.length !== batch.length) throw new Error('Incomplete history cleanup evidence.');
      for (const [index, key] of batch.entries()) snapshots.set(id(key), { key, item: result.Responses[index]!.Item ?? null });
    }
    return snapshots;
  }

  private move(snapshot: Snapshot, request: Request, dueAt: string): TransactWriteItem[] {
    const next = requestItem({ ...request, dueAt });
    return [remove(this.tableName, snapshot), replace(this.tableName, absent(next), next)];
  }

  private async close(request: z.infer<typeof requested>, saved: Snapshot, now: string): Promise<'sealed' | 'held'> {
    const target = request.target;
    const lookup = historyRetirementKeys(target);
    const pointer = await this.get(lookup.publication);
    let active: string | undefined;
    try {
      active = pointer ? historyRetirementPublication(pointer, target).generation : undefined;
    } catch {
      await this.transaction(this.move(saved, request, plus(now, 24 * hour)));
      return 'held';
    }
    const keys = historyRetirementKeys(target, active);
    const snapshots = await this.snapshots(Object.values(keys));
    const evidence = Object.fromEntries(Object.entries(keys).map(([name, key]) =>
      [name, snapshots.get(id(key))!.item])) as HistoryRetirementEvidence;
    if (evidence.publication?.data.S !== pointer?.data.S) return this.conflict();
    const review = reviewHistoryRetirement(target, request.reason, evidence);
    if (!review.eligible) {
      await this.transaction(this.move(saved, request, plus(now, 24 * hour)));
      return 'held';
    }
    const existing = evidence.seal ? historyRetirementSeal(evidence.seal, target) : null;
    const sealedAt = existing?.sealedAt ?? now;
    const seal = historyRow(keys.seal.pk!.S!, keys.seal.sk!.S!, historyStagingSealType, { ...target, version: 1, sealedAt });
    const fence = review.phase === 'published' ? 'published' : review.phase === 'absent' ? 'absent' : 'retired';
    const metadataId = id(keys.metadata), sealId = id(keys.seal);
    const evidenceChecks = Array.from(snapshots.values()).flatMap(snapshot => {
      if (id(snapshot.key) === sealId && !existing) return [replace(this.tableName, snapshot, seal)];
      if (id(snapshot.key) === metadataId && snapshot.item && fence === 'retired' && review.phase !== 'retired') {
        const value = body(snapshot.item, snapshot.key, 'playerHistoryGeneration') as object;
        return [replace(this.tableName, snapshot, historyRow(keys.metadata.pk!.S!, keys.metadata.sk!.S!,
          'playerHistoryGeneration', { ...value, phase: 'retired', retiredAt: now }))];
      }
      return [assertSnapshot(this.tableName, snapshot)];
    });
    await this.transaction([...evidenceChecks, ...this.move(saved, { ...request, status: 'ready', fence, sealedAt }, plus(now, 1000))]);
    return 'sealed';
  }

  private conflict(): never {
    throw Object.assign(new Error('History cleanup evidence changed.'), { name: 'ConditionalCheckFailedException' });
  }

  private async collect(request: z.infer<typeof ready>, saved: Snapshot, now: string): Promise<{ deleted: number; completed: boolean }> {
    const target = request.target, keys = historyRetirementKeys(target);
    const snapshots = await this.snapshots([keys.seal, keys.metadata]);
    const marker = snapshots.get(id(keys.seal))!, metadata = snapshots.get(id(keys.metadata))!;
    try {
      if (!marker.item || historyRetirementSeal(marker.item, target).sealedAt !== request.sealedAt ||
        (request.fence === 'absent' ? metadata.item !== null :
          (!metadata.item || historyRetirementPhase(metadata.item, target) !== request.fence)))
        throw new Error('History cleanup fence changed.');
    } catch {
      throw new CleanupEvidenceError('History cleanup fence changed.');
    }
    const prefix = historyStagingPrefix(target.generation), pk = keys.metadata.pk!.S!;
    const page = await this.client.send(new QueryCommand({ TableName: this.tableName, ConsistentRead: true, Limit: deletePage,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)', ExpressionAttributeValues: { ':pk': { S: pk }, ':prefix': { S: prefix } }
    })) as QueryCommandOutput;
    const rows = page.Items ?? [];
    if (rows.length > deletePage || page.Count !== rows.length || page.ScannedCount !== rows.length ||
      (page.LastEvaluatedKey && (!rows.length || id(page.LastEvaluatedKey) !== id(itemKey(rows.at(-1)!)))) ||
      (request.fence === 'absent' && rows.length) ||
      !rows.every(row => historyStagingRow(row, target)))
      throw new CleanupEvidenceError('Unexpected row in the history cleanup range.');
    const controls = [assertSnapshot(this.tableName, marker), assertSnapshot(this.tableName, metadata)];
    if (!rows.length) {
      const retiredOutputs = request.fence === 'retired' && request.reason === 'job-replaced'
        ? [requestHistoryRetiredOutputRetirement(this.tableName, target, 'retired-output', now)] : [];
      await this.transaction([...controls, remove(this.tableName, saved), ...retiredOutputs]);
      return { deleted: 0, completed: true };
    }
    await this.transaction([
      ...controls, ...rows.map(item => remove(this.tableName, { key: itemKey(item), item })),
      ...this.move(saved, request, plus(now, 1000))
    ]);
    return { deleted: rows.length, completed: false };
  }

  private moveProjection(saved: Snapshot, request: ProjectionRequest, dueAt: string): TransactWriteItem[] {
    const next = projectionRequestItem({ ...request, dueAt });
    return [remove(this.tableName, saved), replace(this.tableName, absent(next), next)];
  }

  private async inheritedSummaryControls(target: HistoryRetirementTarget, keys: HistoryItem[], metadataKey: HistoryItem,
    job: HistoryItem | null): Promise<Map<string, Snapshot[]>> {
    const inherited = keys.map(summary => ({ summary, owner: historyArchivedSummaryOwnerKey(summary) }))
      .filter(({ owner }) => id(owner) !== id(metadataKey));
    if (!inherited.length) return new Map();
    try {
      const owners = await this.snapshots(inherited.map(({ owner }) => owner));
      const proofKeys = new Map([...owners].map(([key, owner]) => {
        if (!owner.item) throw new Error('Archived summary owner metadata is missing.');
        const targetOwner = historyArchivedSummaryOwner(target, owner.item, owner.key, job);
        return [key, { targetOwner, ...historyRetirementKeys(targetOwner) }];
      }));
      const proofs = await this.snapshots([...proofKeys.values()].flatMap(keys => [keys.generationAudit, keys.comparison]));
      return new Map(inherited.map(({ summary, owner }) => {
        const ownership = owners.get(id(owner))!, keys = proofKeys.get(id(owner))!;
        const audit = proofs.get(id(keys.generationAudit))!, comparison = proofs.get(id(keys.comparison))!;
        if (comparison.item || !audit.item || !historyArchiveOwnsSummary(keys.targetOwner, ownership.item!, audit.item, summary.sk!.S!))
          throw new Error('Archived summary owner proof is missing or held.');
        return [summary.sk!.S!, [ownership, audit, comparison]];
      }));
    } catch (error) {
      if (isConflict(error)) throw error;
      if (error instanceof Error && (error.name === 'Error' || error.name === 'ZodError' || error.name === 'SyntaxError'))
        throw new CleanupEvidenceError('Invalid or referenced archived summary owner.');
      throw error;
    }
  }

  private async compactArchivedSummaries(request: ProjectionRequest, saved: Snapshot, now: string,
    snapshots: Map<string, Snapshot>, metadataKey: HistoryItem, former: ReadonlySet<string>, live: ReadonlySet<string>) {
    const { target, summaryKeys, progress } = request;
    if (!summaryKeys || summaryKeys.some(key => !former.has(key)))
      throw new CleanupEvidenceError('Archived summary request contains an unproven key.');
    const start = progress.after ? summaryKeys.indexOf(progress.after) + 1 : 0;
    const page = summaryKeys.slice(start, start + deletePage);
    const job = snapshots.get(id(historyRetirementKeys(target).job))!.item;
    const inherited = await this.inheritedSummaryControls(target,
      page.filter(sk => !live.has(sk)).map(sk => historyKey(metadataKey.pk!.S!, sk)), metadataKey, job);
    const entries = await Promise.all(page.map(async sk => {
      if (live.has(sk)) return { sk };
      const key = historyKey(metadataKey.pk!.S!, sk), item = await this.get(key);
      if (item && !historyArchivedSummaryRow(item, key)) throw new CleanupEvidenceError('Invalid archived summary row.');
      return { sk, snapshot: { key, item } };
    }));
    const metadata = snapshots.get(id(metadataKey))!;
    for (let size = entries.length; size > 0; size--) {
      const selected = entries.slice(0, size), retired = selected.flatMap(entry => entry.snapshot ? [entry.snapshot] : []);
      const hasMore = start + size < summaryKeys.length;
      const next = hasMore ? this.moveProjection(saved, { ...request,
        progress: { family: 'final-summary', after: selected.at(-1)!.sk } }, plus(now, 1000)) : [remove(this.tableName, saved)];
      let replacement: HistoryItem | null;
      try {
        replacement = retired.length ? historyMetadataWithRetiredSummaries(metadata.item!, metadataKey,
          retired.map(snapshot => snapshot.key.sk!.S!)) : null;
      } catch {
        throw new CleanupEvidenceError('Invalid archived summary retirement metadata.');
      }
      const controls = new Map([...snapshots].map(([key, snapshot]) => [key, snapshot === metadata && replacement
        ? replace(this.tableName, snapshot, replacement) : assertSnapshot(this.tableName, snapshot)]));
      for (const entry of selected) for (const dependency of inherited.get(entry.sk) ?? [])
        if (!controls.has(id(dependency.key))) controls.set(id(dependency.key), assertSnapshot(this.tableName, dependency));
      const actions = [...controls.values(), ...retired.map(snapshot => snapshot.item
        ? remove(this.tableName, snapshot) : assertSnapshot(this.tableName, snapshot)), ...next];
      if (actions.length > 100 || Buffer.byteLength(JSON.stringify(actions)) > 3_500_000) continue;
      await this.transaction(actions);
      return { deleted: retired.filter(snapshot => snapshot.item).length, completed: !hasMore };
    }
    throw new CleanupEvidenceError('Archived summary cleanup exceeds the transaction size limit.');
  }

  private async compact(request: ProjectionRequest, saved: Snapshot, now: string): Promise<{ deleted: number; completed: boolean }> {
    const { target, progress } = request;
    const pointer = await this.get(historyResultRetirementKeys(target).publication);
    let active: string;
    try {
      if (!pointer) throw new Error('Missing current publication.');
      active = historyResultRetirementPublication(pointer, target).generation;
    } catch {
      throw new CleanupEvidenceError('Invalid current publication for result cleanup.');
    }
    const archives = progress.family === 'ordered-fact' || progress.family === 'final-summary';
    const keys = archives ? historyArchiveRetirementKeys(target, active) : historyResultRetirementKeys(target, active);
    const snapshots = await this.snapshots(Object.values(keys));
    const evidence = Object.fromEntries(Object.entries(keys).map(([name, key]) =>
      [name, snapshots.get(id(key))!.item])) as HistoryArchiveRetirementEvidence;
    if (pointer.data?.S !== evidence.publication?.data?.S) return this.conflict();

    const archive = progress.family === 'ordered-fact' || progress.family === 'final-summary'
      ? reviewHistoryArchiveRetirement(target, evidence, progress.family) : null;
    if (archive && !archive.eligible) throw new CleanupEvidenceError(archive.reason);
    if (progress.family === 'final-summary' && archive?.eligible)
      return this.compactArchivedSummaries(request, saved, now, snapshots, keys.metadata, archive.formerSummaries, archive.liveSummaries);
    if (progress.family === 'final-summary') throw new CleanupEvidenceError('Missing archived summary evidence.');

    const family = progress.family;
    const retired = family === 'retired-output';
    const review = archive?.eligible ? { eligible: true as const, protectedSummaries: archive.liveSummaries,
      sourceRevision: archive.sourceRevision, projectionGeneration: undefined }
      : retired ? reviewHistoryRetiredOutput(target, evidence) : reviewHistoryResultRetirement(target, evidence);
    if (!review.eligible) throw new CleanupEvidenceError(review.reason);

    const prefix = historyResultRetirementPrefix(target, family), pk = keys.metadata.pk!.S!;
    if (retired) {
      const scratch = await this.client.send(new QueryCommand({ TableName: this.tableName, ConsistentRead: true, Limit: 1,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': { S: pk }, ':prefix': { S: historyStagingPrefix(target.generation) } }
      })) as QueryCommandOutput;
      if (scratch.Count !== 0 || scratch.ScannedCount !== 0 || scratch.Items?.length ||
          (scratch.LastEvaluatedKey && Object.keys(scratch.LastEvaluatedKey).length > 0))
        throw new CleanupEvidenceError('Retired collector scratch is not empty.');
    }
    const page = await this.client.send(new QueryCommand({ TableName: this.tableName, ConsistentRead: true, Limit: deletePage,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)', ExpressionAttributeValues: { ':pk': { S: pk }, ':prefix': { S: prefix } },
      ...(progress.after ? { ExclusiveStartKey: historyKey(pk, progress.after) } : {})
    })) as QueryCommandOutput;
    const rows = page.Items ?? [];
    const continuation = page.LastEvaluatedKey && Object.keys(page.LastEvaluatedKey).length > 0;
    if (rows.length > deletePage || page.Count !== rows.length || page.ScannedCount !== rows.length ||
      (continuation && (!rows.length || id(page.LastEvaluatedKey!) !== id(itemKey(rows.at(-1)!)))))
      throw new CleanupEvidenceError('Unexpected result cleanup page.');
    let last = progress.after ?? prefix;
    const selected = rows.map(item => {
      if (!item.sk?.S || item.sk.S <= last) throw new CleanupEvidenceError('Result cleanup made no progress.');
      last = item.sk.S;
      const row = reviewHistoryResultRetirementRow(item, target, family, review.protectedSummaries,
        review.sourceRevision, review.projectionGeneration);
      if (!row) throw new CleanupEvidenceError('Unexpected row in the result cleanup range.');
      return { item, row };
    });
    const relatedKeys = selected.flatMap(({ row }) => row.kind === 'twin' || row.kind === 'absent-guard' ? [row.key] : []);
    const related = relatedKeys.length ? await this.snapshots(relatedKeys) : null;
    const entries = selected.map(({ item, row }) => {
      const actions: TransactWriteItem[] = [];
      if (row.kind === 'twin') {
        const twin = related!.get(id(row.key))!;
        if (!twin.item || !historyResultRetirementTwin(item, twin.item, row.key, target, review.sourceRevision)) {
          if (family === 'career-appearance' || family === 'season-appearance')
            return { after: item.sk!.S!, actions, deleted: 0 };
          throw new CleanupEvidenceError('Duplicate game fact differs from its retained match fact.');
        }
        actions.push(assertSnapshot(this.tableName, twin));
      }
      if (row.kind === 'absent-guard') {
        const guard = related!.get(id(row.key))!;
        if (guard.item) throw new CleanupEvidenceError('Ordered match fact still has a duplicate game guard.');
        actions.push(assertSnapshot(this.tableName, guard));
      }
      if (row.kind !== 'keep') actions.push(remove(this.tableName, { key: itemKey(item), item }));
      return { after: item.sk!.S!, actions, deleted: Number(row.kind !== 'keep') };
    });
    const controls = Array.from(snapshots.values(), snapshot => assertSnapshot(this.tableName, snapshot));
    const nextFamily = family === 'summary' ? { family: 'duplicate-fact', after: null } as const
      : family === 'career-appearance' ? { family: 'season-appearance', after: null } as const : null;
    for (let size = entries.length; size >= 0; size--) {
      const selectedEntries = entries.slice(0, size);
      const moreInFamily = continuation || size < entries.length;
      if (moreInFamily && !size) break;
      const nextProgress = moreInFamily ? { ...progress, after: selectedEntries.at(-1)!.after } : nextFamily;
      const checkpoint = nextProgress
        ? this.moveProjection(saved, { ...request, progress: nextProgress }, plus(now, 1000))
        : [remove(this.tableName, saved)];
      const actions = [...controls, ...selectedEntries.flatMap(entry => entry.actions), ...checkpoint];
      if (Buffer.byteLength(JSON.stringify(actions)) > 3_500_000) continue;
      await this.transaction(actions);
      return { deleted: selectedEntries.reduce((sum, entry) => sum + entry.deleted, 0), completed: !nextProgress };
    }
    throw new CleanupEvidenceError('Result cleanup exceeds the transaction size limit.');
  }

  private async due(partition: string, now: string): Promise<HistoryItem[]> {
    const page = await this.client.send(new QueryCommand({ TableName: this.tableName, ConsistentRead: true, Limit: queuePage,
      KeyConditionExpression: 'pk = :pk AND sk BETWEEN :from AND :until', ExpressionAttributeValues: {
        ':pk': { S: partition }, ':from': { S: deadline }, ':until': { S: `${deadline}${now}#~` }
      }
    })) as QueryCommandOutput;
    const rows = page.Items ?? [];
    if (rows.length > queuePage || page.Count !== rows.length || page.ScannedCount !== rows.length ||
      rows.some(item => item.pk?.S !== partition || !item.sk?.S?.startsWith(deadline)))
      throw new Error('Invalid history cleanup work page.');
    return rows;
  }

  private async quarantine(saved: Snapshot, type: string) {
    const item = saved.item!;
    if (item.entityType?.S !== type || !item.data?.S) return;
    const held = { ...item, sk: { S: `HOLD#${historyHash(item.sk!.S!, item.data.S)}` } };
    await this.transaction([remove(this.tableName, saved), replace(this.tableName, absent(held), held)]);
  }

  private async processProjection(saved: Snapshot, now: string, result: HistoryCleanupResult) {
    let request: ProjectionRequest;
    try {
      request = parseProjectionRequest(saved.item!);
      if (request.dueAt > now) throw new Error('Result cleanup work is not due.');
    } catch {
      await this.quarantine(saved, projectionRequestType(saved.key.pk!.S!));
      result.held++;
      return;
    }
    try {
      const collected = await this.compact(request, saved, now);
      result.deleted += collected.deleted;
      if (collected.completed) result.completed++;
    } catch (error) {
      if (!(error instanceof CleanupEvidenceError)) throw error;
      await this.transaction(this.moveProjection(saved, request, plus(now, 24 * hour)));
      result.held++;
    }
  }

  async run(): Promise<HistoryCleanupResult> {
    const now = (this.clock.now?.() ?? new Date()).toISOString();
    const result = { inspected: 0, sealed: 0, deleted: 0, completed: 0, held: 0, conflicted: 0 };
    const partitions = [historyRetirementPartition, historyResultRetirementPartition, historyAwardRetirementPartition,
      historyRetiredOutputRetirementPartition, historyArchiveRetirementPartition];
    const pages = await Promise.all(partitions.map(partition => this.due(partition, now)));
    const rows = pages.flat().sort((left, right) => left.sk!.S! < right.sk!.S! ? -1 : left.sk!.S! > right.sk!.S! ? 1 : 0)
      .slice(0, queuePage);
    for (const item of rows) {
      if (this.clock.remaining && this.clock.remaining() < 8000) break;
      const saved = { key: itemKey(item), item };
      result.inspected++;
      try {
        if (item.pk!.S !== historyRetirementPartition) {
          await this.processProjection(saved, now, result);
          continue;
        }
        let request: Request;
        try {
          request = parseRequest(item);
          if (request.dueAt > now) throw new Error('History cleanup work is not due.');
        } catch {
          await this.quarantine(saved, requestType);
          result.held++;
          continue;
        }
        try {
          if (request.status === 'requested') result[await this.close(request, saved, now)]++;
          else {
            const collected = await this.collect(request, saved, now);
            result.deleted += collected.deleted;
            if (collected.completed) result.completed++;
          }
        } catch (error) {
          if (!(error instanceof CleanupEvidenceError)) throw error;
          await this.transaction(this.move(saved, request, plus(now, 24 * hour)));
          result.held++;
        }
      } catch (error) {
        if (!isConflict(error)) throw error;
        result.conflicted++;
      }
    }
    return result;
  }
}
