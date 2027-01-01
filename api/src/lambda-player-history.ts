import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { HistoryCoordinator } from './data/player-history-coordinator.js';
import { HistoryRetirementWorker } from './data/player-history-retirement.js';
import { PlayerPortraitWorker } from './data/player-portrait-worker.js';
import { createPortraitStore } from './media/portrait-store.js';
import { ProfileNameWorker } from './data/player-profile-name-worker.js';
import { createHistoryDispatcher, createHistoryWorker, workQueueReferenceSchema, processHistorySteps,
  type WorkQueueReference } from './history-transport.js';

const dynamodb = new DynamoDBClient({}), sqs = new SQSClient({});
const enabled = () => process.env.HISTORY_PROCESSING_ENABLED === 'true';
function required(name: string): string {
  const value = process.env[name];
  if (!value || !value.trim()) throw new Error('history_configuration_unavailable');
  return value;
}
async function send(reference: WorkQueueReference, delaySeconds = 0): Promise<void> {
  await sqs.send(new SendMessageCommand({ QueueUrl: required('HISTORY_QUEUE_URL'),
    MessageBody: JSON.stringify(workQueueReferenceSchema.parse(reference)), DelaySeconds: delaySeconds }));
}
export const dispatchHandler = createHistoryDispatcher({ enabled, send });
export const workHandler = (event: unknown, context?: { getRemainingTimeInMillis(): number }) =>
  createHistoryWorker({ enabled, send, process: async reference => {
    // Both configuration values are required before advancing a checkpoint.
    required('HISTORY_QUEUE_URL');
    const tableName = required('DYNAMODB_TABLE');
    const coordinator = new HistoryCoordinator(dynamodb, tableName, undefined,
      process.env.HISTORY_INCREMENTAL_FINISH_ENABLED === 'true', process.env.HISTORY_COMPACT_REBUILDS_ENABLED === 'true');
    const profiles = new ProfileNameWorker(dynamodb, tableName);
    return processHistorySteps(reference, ref => ref.kind === 'profile'
      ? (ref.key.startsWith('NAME#') ? profiles.process(ref) : new PlayerPortraitWorker(dynamodb, tableName, createPortraitStore()).process(ref))
      : coordinator.process(ref), {
      ...(context ? { remaining: () => context.getRemainingTimeInMillis() } : {})
    });
  } })(event);

export async function cleanupHandler(_event: unknown, context?: { getRemainingTimeInMillis(): number }) {
  if (process.env.HISTORY_CLEANUP_ENABLED !== 'true') return { enabled: false };
  try {
    const mode = process.env.HISTORY_CONTROL_RETIREMENT_MODE ?? 'off';
    const result = await new HistoryRetirementWorker(dynamodb, required('DYNAMODB_TABLE'),
      context ? { remaining: () => context.getRemainingTimeInMillis() } : {}, {
        controlRetirement: mode === 'metadata' || mode === 'all', closureRetirement: mode === 'all'
      }).run();
    console.info('history_cleanup', result);
    return { enabled: true, ...result };
  } catch {
    throw new Error('history_cleanup_failed');
  }
}
