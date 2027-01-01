import { isDeepStrictEqual } from 'node:util';
import { identityCondition } from './player-identity.js';
import { historyBody, historyHash, PlayerHistoryError, type HistoryGeneration, type HistoryItem } from './player-history-model.js';

interface Owner {
  version: 1;
  leagueId: string;
  playerId: string;
  spec: HistoryGeneration;
  status?: string;
  requestedRevision?: string;
  result?: unknown;
}

/** A freshly read worker job or operator comparison must still own the exact rebuild at commit. */
export function historyGenerationOwnerCheck(tableName: string, spec: HistoryGeneration, item: HistoryItem) {
  const { leagueId, playerId, sourceRevision } = spec.context;
  const pk = `LEAGUE#${leagueId}`;
  if (!item) throw new PlayerHistoryError('history_changed', 'History rebuild ownership is missing.');
  const job = item.entityType?.S === 'playerHistoryJob';
  const type = job ? 'playerHistoryJob' : 'playerHistoryComparison';
  const sk = job ? `HISTORY_JOB#${historyHash(playerId)}` : `HISTORY_COMPARE#${spec.generation}`;
  const owner = historyBody<Owner>(item, pk, sk, type);
  if (owner?.version !== 1 || owner.leagueId !== leagueId || owner.playerId !== playerId ||
    !isDeepStrictEqual(owner.spec, spec) ||
    (job ? owner.status !== 'pending' || owner.requestedRevision !== sourceRevision : owner.result !== null))
    throw new PlayerHistoryError('history_changed', 'History rebuild ownership changed.');
  return identityCondition(tableName, { pk, sk, item, value: owner });
}
