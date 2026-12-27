import { GetItemCommand, TransactWriteItemsCommand, type GetItemCommandOutput, type TransactWriteItem } from '@aws-sdk/client-dynamodb';
import { z } from 'zod';
import { boundedIdentityTransaction, identityCondition, type IdentitySnapshot } from './player-identity.js';
import { historyBody, historyHash, historyKey, historyPartition, historyRow, PlayerHistoryError,
  type HistoryClient, type HistoryItem } from './player-history-model.js';

const text = z.string().min(1).refine(value => value.trim().length > 0);
const timestamp = z.string().datetime({ offset: true });
const scopeSchema = z.object({ leagueId: text, playerId: text });
const targetSchema = scopeSchema.extend({ generation: text });
const publicationSchema = targetSchema.extend({ sourceRevision: text, calculatedAt: timestamp });
const generationSchema = z.object({
  phase: z.enum(['collecting', 'evaluating', 'complete', 'published']),
  spec: z.object({ generation: text, calculatedAt: timestamp, context: scopeSchema.extend({ sourceRevision: text }) })
});
const jobSchema = scopeSchema.extend({
  status: z.enum(['pending', 'failed', 'done']),
  requestedRevision: text,
  spec: z.object({ generation: text, context: scopeSchema.extend({ sourceRevision: text }) }).nullable()
});
const sealSchema = targetSchema.extend({ version: z.literal(1), sealedAt: timestamp }).strict();
type HistoryStagingTarget = z.infer<typeof targetSchema>;
type HistoryStagingSeal = z.infer<typeof sealSchema>;
const sealType = 'playerHistoryStagingSeal';

export const historyStagingSealSk = (generation: string): string => `GEN#${historyHash(generation)}#COLLECT_SEAL`;

/** Every transaction that can write collector staging checks the same durable key. */
export function historyStagingOpen(tableName: string, pk: string, generation: string): TransactWriteItem {
  return { ConditionCheck: { TableName: tableName, Key: historyKey(pk, historyStagingSealSk(generation)),
    ConditionExpression: 'attribute_not_exists(pk)' } };
}

const sameScope = (value: z.infer<typeof scopeSchema>, target: HistoryStagingTarget): boolean =>
  value.leagueId === target.leagueId && value.playerId === target.playerId;
const unavailable = (message: string): never => { throw new PlayerHistoryError('history_unavailable', message); };

/** Operator primitive for a first compaction pass. Only superseded published staging can
 * be sealed. A seal survives staging cleanup and is checked by the collector's transaction.
 * Publication, audit and recovery records are evidence only and are never modified here. */
export async function sealHistoryStaging(client: HistoryClient, tableName: string,
  input: HistoryStagingTarget, sealedAt: string): Promise<HistoryStagingSeal> {
  const target = targetSchema.strict().parse(input);
  timestamp.parse(sealedAt);
  const { leagueId, playerId, generation } = target;
  const pk = historyPartition(leagueId, playerId), leaguePk = `LEAGUE#${leagueId}`;
  const hash = historyHash(generation), sealSk = historyStagingSealSk(generation);
  const snapshot = async (pk: string, sk: string): Promise<IdentitySnapshot<null>> => {
    historyRow(pk, sk, 'keyBudget', null);
    const response = await client.send(new GetItemCommand({ TableName: tableName, Key: historyKey(pk, sk),
      ConsistentRead: true })) as GetItemCommandOutput;
    return { pk, sk, item: response.Item ?? null, value: null };
  };
  const read = <T>(record: IdentitySnapshot<null>, entityType: string, schema: z.ZodType<T>): T => {
    if (!record.item) return unavailable('History staging eligibility evidence is missing.');
    return schema.parse(historyBody(record.item, record.pk, record.sk, entityType));
  };
  const readSeal = (item: HistoryItem): HistoryStagingSeal => {
    const seal = sealSchema.parse(historyBody(item, pk, sealSk, sealType));
    if (!sameScope(seal, target) || seal.generation !== generation) unavailable('History staging seal is out of scope.');
    return seal;
  };
  const [meta, active, audit, job, comparison, priorSeal] = await Promise.all([
    snapshot(pk, `GEN#${hash}#META`),
    snapshot(pk, 'PUBLISHED'),
    snapshot(pk, `PUBLICATION#${hash}`),
    snapshot(leaguePk, `HISTORY_JOB#${historyHash(playerId)}`),
    snapshot(leaguePk, `HISTORY_COMPARE#${generation}`),
    snapshot(pk, sealSk)
  ]);
  const generationState = read(meta, 'playerHistoryGeneration', generationSchema);
  const current = read(active, 'playerHistoryPublication', publicationSchema);
  const published = read(audit, 'playerHistoryPublicationAudit', publicationSchema);
  if (generationState.phase !== 'published' || !sameScope(generationState.spec.context, target) ||
      generationState.spec.generation !== generation || !sameScope(current, target) || current.generation === generation ||
      !sameScope(published, target) || published.generation !== generation ||
      published.sourceRevision !== generationState.spec.context.sourceRevision ||
      published.calculatedAt !== generationState.spec.calculatedAt)
    unavailable('History generation is not a verified superseded publication.');
  if (job.item) {
    const recovery = read(job, 'playerHistoryJob', jobSchema);
    if (!sameScope(recovery, target) || (recovery.spec && (!sameScope(recovery.spec.context, target) ||
        recovery.spec.context.sourceRevision !== recovery.requestedRevision ||
        recovery.spec.generation === generation)) || (recovery.status !== 'done' && !recovery.spec))
      unavailable('History generation has a conflicting job or recovery reference.');
  }
  if (comparison.item) unavailable('History generation has a comparison reference.');
  const activeAudit = await snapshot(pk, `PUBLICATION#${historyHash(current.generation)}`);
  read(activeAudit, 'playerHistoryPublicationAudit', publicationSchema);
  if (activeAudit.item?.data.S !== active.item?.data.S)
    unavailable('Current history publication does not match its audit.');
  if (priorSeal.item) return readSeal(priorSeal.item);

  const seal: HistoryStagingSeal = { ...target, version: 1, sealedAt };
  const actions = boundedIdentityTransaction([
    ...[meta, active, activeAudit, audit, job, comparison].map(record => identityCondition(tableName, record)),
    { Put: { TableName: tableName, Item: historyRow(pk, sealSk, sealType, seal),
      ConditionExpression: 'attribute_not_exists(pk)' } }
  ]);
  try {
    await client.send(new TransactWriteItemsCommand({ TransactItems: actions }));
  } catch (error) {
    const saved = await snapshot(pk, sealSk);
    if (saved.item) return readSeal(saved.item);
    throw error;
  }
  return seal;
}
