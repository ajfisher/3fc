import { randomUUID } from 'node:crypto';
import { GetItemCommand, TransactWriteItemsCommand, type GetItemCommandOutput, type TransactWriteItem } from '@aws-sdk/client-dynamodb';
import { z } from 'zod';
import { historyKey, historyRow, historySourceKey, historySourceVersion } from './player-history-model.js';

const identifier = z.string().min(1).refine(value => value.trim().length > 0);
export const historyMutationReasons = ['game-finished', 'goal-changed', 'roster-changed', 'kickoff-changed',
  'game-deleted', 'season-deleted', 'league-deleted', 'identity-consolidated', 'history-rebuild'] as const;
export type HistoryMutationReason = typeof historyMutationReasons[number];
export interface HistoryMutationInput {
  leagueId: string;
  reason: HistoryMutationReason;
  gameId?: string;
  seasonId?: string;
  playerId?: string;
}
const mutationFields = { leagueId: identifier, reason: z.enum(historyMutationReasons),
  gameId: identifier.optional(), seasonId: identifier.optional(), playerId: identifier.optional() };
function validateMutation(value: HistoryMutationInput, context: z.RefinementCtx): void {
    const required = value.reason === 'identity-consolidated' ? 'playerId'
      : value.reason === 'season-deleted' ? 'seasonId' : ['league-deleted', 'history-rebuild'].includes(value.reason) ? null : 'gameId';
    if (required && !value[required]) context.addIssue({ code: 'custom', message: `History mutation requires ${required}` });
}
const mutationSchema = z.object(mutationFields).strict().superRefine(validateMutation);
export const historyWorkSchema = z.object({ ...mutationFields, version: z.literal(1),
  revision: z.string().uuid(), createdAt: z.string().datetime({ offset: true }) }).strict().superRefine(validateMutation);
export interface HistoryWork extends HistoryMutationInput { version: 1; revision: string; createdAt: string }

const gameMutationReasons = ['game-finished', 'goal-changed', 'roster-changed'] as const;
type HistoryGameMutationInput = Omit<HistoryMutationInput, 'reason' | 'gameId'> & {
  reason: typeof gameMutationReasons[number]; gameId: string;
};
export const historyGameScopeSchema = z.object({ version: z.literal(1), leagueId: identifier, gameId: identifier,
  revision: z.string().uuid(), previousRevision: z.string().uuid() }).strict()
  .refine(value => value.revision !== value.previousRevision, 'History scope cannot reference itself');
export const historyGameScopeKey = (leagueId: string, revision: string) =>
  ({ pk: historySourceKey(leagueId).pk, sk: `HISTORY_GAME_SCOPE#${revision}` });
const historyGameScopeType = 'playerHistoryGameScope';
const sourcePredecessorCondition = '#previousData = :previousData AND #previousType = :previousType';
const sourceSnapshotSchema = z.object({ version: z.literal(historySourceVersion), leagueId: identifier,
  revision: z.string().uuid() }).strict();

interface HistoryTransactionClient { send(command: unknown): Promise<unknown> }
interface HistoryTransactionRetryOptions {
  retryTransactionConflicts?: boolean;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
}

function isTransactionConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, CancellationReasons: reasons } = error as { name?: unknown; CancellationReasons?: unknown };
  if (name === 'TransactionConflictException') return true;
  if (name !== 'TransactionCanceledException' || !Array.isArray(reasons) || !reasons.length) return false;
  return reasons.some(reason => reason?.Code === 'TransactionConflict') && reasons.every(reason =>
    reason !== null && typeof reason === 'object' && (reason.Code === 'None' || reason.Code === 'TransactionConflict'));
}

/** A cancelled transaction can retry without scope only when the confirmed
 * conflict is exactly the optional source predecessor guard. Domain checks and
 * the durable v1 obligation are carried into the new transaction unchanged. */
function fallbackFromSourceRace(command: TransactWriteItemsCommand, error: unknown): TransactWriteItemsCommand | null {
  if (!error || typeof error !== 'object') return null;
  const failure = error as { name?: unknown; CancellationReasons?: Array<{ Code?: unknown } | null> };
  const items = command.input.TransactItems ?? [];
  const reasons = failure.CancellationReasons;
  if (failure.name !== 'TransactionCanceledException' || !Array.isArray(reasons) || reasons.length !== items.length) return null;
  const sourceIndex = reasons.findIndex(reason => reason?.Code === 'ConditionalCheckFailed');
  if (sourceIndex < 0 || reasons.some((reason, index) => index !== sourceIndex && reason?.Code !== 'None')) return null;
  const source = items[sourceIndex].Put;
  if (source?.Item?.entityType?.S !== 'playerHistorySource' || source.ConditionExpression !== sourcePredecessorCondition) return null;
  const sidecars = items.filter(item => item.Put?.Item?.entityType?.S === historyGameScopeType);
  if (sidecars.length !== 1 || sidecars[0].Put!.Item!.pk.S !== source.Item.pk.S) return null;
  const { ConditionExpression: _condition, ExpressionAttributeNames: _names, ExpressionAttributeValues: _values, ...unscopedPut } = source;
  return new TransactWriteItemsCommand({ ...command.input, ClientRequestToken: randomUUID(),
    TransactItems: items.map((item, index) => index === sourceIndex ? { Put: unscopedPut } : item)
      .filter(item => item !== sidecars[0]) });
}

/** Independent matches and roster reconciliation briefly contend on shared fences. Retry only
 * explicit transaction conflicts with the exact command and token. An isolated
 * game scope predecessor failure can use the existing broad invalidation path. */
export async function sendHistoryTransaction(client: HistoryTransactionClient, command: unknown,
  options: HistoryTransactionRetryOptions = {}): Promise<unknown> {
  const isTransaction = command instanceof TransactWriteItemsCommand;
  const hasWork = isTransaction && command.input.TransactItems?.some(item =>
    item.Put?.Item?.entityType?.S === 'playerHistoryWork');
  if (!isTransaction || (!hasWork && !options.retryTransactionConflicts)) return client.send(command);
  const sleep = options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  const random = options.random ?? Math.random;
  let transaction = command, attempt = 0;
  for (;;) {
    try { return await client.send(transaction); }
    catch (error) {
      const fallback = fallbackFromSourceRace(transaction, error);
      if (fallback) { transaction = fallback; continue; }
      if (attempt >= 3 || !isTransactionConflict(error)) throw error;
      // Bounded jitter avoids synchronising independent scorekeepers on the retry.
      await sleep(Math.round(25 * 2 ** attempt++ * (0.75 + random() * 0.5)));
    }
  }
}

function historyWorkMarker(tableName: string, input: HistoryMutationInput, now: string) {
  identifier.parse(tableName);
  const mutation = mutationSchema.parse(input), createdAt = z.string().datetime({ offset: true })
    .transform(value => new Date(value).toISOString()).parse(now);
  const revision = randomUUID(), source = historySourceKey(mutation.leagueId), key = `HISTORY_WORK#${revision}`;
  const work: HistoryWork = { ...mutation, version: 1, revision, createdAt };
  const marker = { Put: { TableName: tableName, Item: historyRow(source.pk, key, 'playerHistoryWork', work),
    ConditionExpression: 'attribute_not_exists(pk)' } };
  const revisionPut = { TableName: tableName, Item: historyRow(source.pk, source.sk, 'playerHistorySource', {
    leagueId: mutation.leagueId, version: historySourceVersion, revision
  }) };
  return { key, marker, revisionPut, revision };
}

/** A constant-size outbox appended to the same transaction as a source change.
 * Fresh UUID tokens avoid a league-wide read/CAS conflict in live scoring.
 * Domain conditions and idempotency still belong to the caller. A marker is a
 * durable obligation and successful queue delivery alone cannot remove it. */
export function historyMutationItems(tableName: string, input: HistoryMutationInput, now: string): TransactWriteItem[] {
  const { marker, revisionPut } = historyWorkMarker(tableName, input, now);
  return [{ Put: revisionPut }, marker];
}

/** Record the exact previous source token beside the unchanged v1 work row.
 * A legacy or missing source uses the original broad invalidation path. */
export async function historyGameMutationItems(client: HistoryTransactionClient, tableName: string,
  input: HistoryGameMutationInput, now: string): Promise<TransactWriteItem[]> {
  z.enum(gameMutationReasons).parse(input.reason);
  const { marker, revisionPut, revision } = historyWorkMarker(tableName, input, now);
  const source = historySourceKey(input.leagueId);
  const { Item } = await client.send(new GetItemCommand({ TableName: tableName, ConsistentRead: true,
    Key: historyKey(source.pk, source.sk) })) as GetItemCommandOutput;
  const unscoped = [{ Put: revisionPut }, marker];
  if (Item?.pk?.S !== source.pk || Item.sk?.S !== source.sk || Item.entityType?.S !== 'playerHistorySource'
      || typeof Item.data?.S !== 'string') return unscoped;
  let oldData: unknown;
  try { oldData = JSON.parse(Item.data.S); } catch { return unscoped; }
  const previous = sourceSnapshotSchema.safeParse(oldData);
  if (!previous.success || previous.data.leagueId !== input.leagueId) return unscoped;
  const target = historyGameScopeKey(input.leagueId, revision);
  const scope = historyGameScopeSchema.parse({ version: 1, leagueId: input.leagueId, gameId: input.gameId,
    revision, previousRevision: previous.data.revision });
  return [{ Put: { ...revisionPut, ConditionExpression: sourcePredecessorCondition,
    ExpressionAttributeNames: { '#previousData': 'data', '#previousType': 'entityType' },
    ExpressionAttributeValues: { ':previousData': Item.data, ':previousType': Item.entityType },
  } }, marker, { Put: { TableName: tableName, Item: historyRow(target.pk, target.sk, historyGameScopeType, scope),
    ConditionExpression: 'attribute_not_exists(pk)' } }];
}

/** Directory coverage may need a new sweep without invalidating published match facts.
 * Keep the existing marker envelope for compatibility with deployed consumers. */
export function historyDirectoryWork(tableName: string, leagueId: string, now: string, initializeSource: boolean) {
  const { key, marker, revisionPut } = historyWorkMarker(tableName, { leagueId, reason: 'history-rebuild' }, now);
  const actions: TransactWriteItem[] = initializeSource
    ? [{ Put: { ...revisionPut, ConditionExpression: 'attribute_not_exists(pk)' } }, marker]
    : [marker];
  return { key, actions };
}
