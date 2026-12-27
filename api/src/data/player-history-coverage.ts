import { ACHIEVEMENT_RULE_VERSION } from '@3fc/contracts';
import { z } from 'zod';
import { historyBody, historyHash, PlayerHistoryError, type HistoryItem, type HistoryPublication } from './player-history-model.js';

export const HISTORY_COVERAGE_SK = 'HISTORY_COVERAGE';
export const HISTORY_COVERAGE_TYPE = 'playerHistoryCoverage';
export const HISTORY_COVERAGE_MAX_REVISIONS = 64;
export const HISTORY_COVERAGE_MAX_TARGETS = 256;

const identifier = z.string().min(1).refine(value => value.trim().length > 0);
const revision = z.string().min(1).max(128).refine(value => value.trim().length > 0);
const ordinals = z.record(z.string().regex(/^[0-9a-f]{64}$/), z.number().int().positive());
const coverageSchema = z.object({
  version: z.literal(1),
  leagueId: identifier,
  sourceRevision: revision,
  readinessRevision: revision,
  revisions: z.array(revision).min(1).max(HISTORY_COVERAGE_MAX_REVISIONS),
  targets: ordinals,
  games: ordinals
}).strict().refine(value => value.revisions.at(-1) === value.sourceRevision &&
  new Set(value.revisions).size === value.revisions.length &&
  Object.keys(value.targets).length <= HISTORY_COVERAGE_MAX_TARGETS &&
  Object.keys(value.games).length < value.revisions.length &&
  [...Object.values(value.targets), ...Object.values(value.games)].every(ordinal => ordinal < value.revisions.length));

export type HistoryCoverage = z.infer<typeof coverageSchema>;

export function readHistoryCoverage(row: HistoryItem | null | undefined, leagueId: string): HistoryCoverage | null {
  if (!row) return null;
  const parsed = coverageSchema.safeParse(historyBody(row, `LEAGUE#${leagueId}`, HISTORY_COVERAGE_SK, HISTORY_COVERAGE_TYPE));
  if (!parsed.success || parsed.data.leagueId !== leagueId)
    throw new PlayerHistoryError('history_unavailable', 'Malformed history coverage.');
  return parsed.data;
}

export function createHistoryCoverage(leagueId: string, sourceRevision: string, readinessRevision: string): HistoryCoverage {
  return coverageSchema.parse({ version: 1, leagueId, sourceRevision, readinessRevision, revisions: [sourceRevision], targets: {}, games: {} });
}

/** Each ordinal is established by the writer's predecessor link. Source UUIDs
 * identify revisions without imposing any order on them. */
export function extendHistoryCoverage(coverage: HistoryCoverage, sourceRevision: string,
  affectedPlayerIds: readonly string[], gameId: string): HistoryCoverage | null {
  if (coverage.revisions.length === HISTORY_COVERAGE_MAX_REVISIONS || coverage.revisions.includes(sourceRevision)) return null;
  const ordinal = coverage.revisions.length;
  const targets = { ...coverage.targets };
  for (const playerId of affectedPlayerIds) targets[historyHash(playerId)] = ordinal;
  const games = { ...coverage.games, [historyHash(gameId)]: ordinal };
  const parsed = coverageSchema.safeParse({ ...coverage, sourceRevision, revisions: [...coverage.revisions, sourceRevision], targets, games });
  return parsed.success ? parsed.data : null;
}

export function historyPublicationCurrent(publication: HistoryPublication | null, input: {
  leagueId: string; playerId: string; sourceRevision: string; readinessRevision: string; coverage?: HistoryCoverage | null;
}): boolean {
  const { leagueId, playerId, sourceRevision, readinessRevision, coverage } = input;
  if (!publication || publication.leagueId !== leagueId || publication.playerId !== playerId ||
      publication.readinessRevision !== readinessRevision || publication.ruleVersion !== ACHIEVEMENT_RULE_VERSION) return false;
  if (publication.sourceRevision === sourceRevision) return true;
  if (coverage?.leagueId !== leagueId || coverage.sourceRevision !== sourceRevision || coverage.readinessRevision !== readinessRevision)
    return false;
  return coverage.revisions.indexOf(publication.sourceRevision) >= (coverage.targets[historyHash(playerId)] ?? 0);
}

export function historyGameRevisionCurrent(cachedRevision: string, input: {
  leagueId: string; gameId: string; sourceRevision: string; readinessRevision: string; coverage?: HistoryCoverage | null;
}): boolean {
  const { leagueId, gameId, sourceRevision, readinessRevision, coverage } = input;
  if (cachedRevision === sourceRevision) return true;
  if (coverage?.leagueId !== leagueId || coverage.sourceRevision !== sourceRevision || coverage.readinessRevision !== readinessRevision)
    return false;
  return coverage.revisions.indexOf(cachedRevision) >= (coverage.games[historyHash(gameId)] ?? 0);
}
