import { ACHIEVEMENT_DEFINITIONS } from "./achievements.js";

export type TeamId = "red" | "blue" | "yellow";
export type ThirdNumber = 1 | 2 | 3;
export type ThirdLengthMinutes = 20 | 25 | 30;
export type ThirdTimerStatus = "not_started" | "running" | "finished";
export type GameTimerStatus = "not_started" | "running" | "between_thirds" | "complete";

export const TEAM_IDS = ["red", "blue", "yellow"] as const satisfies readonly TeamId[];
export const THIRD_NUMBERS = [1, 2, 3] as const satisfies readonly ThirdNumber[];
export const THIRD_LENGTH_MINUTES = [20, 25, 30] as const satisfies readonly ThirdLengthMinutes[];
export const DEFAULT_THIRD_LENGTH_MINUTES = 20 satisfies ThirdLengthMinutes;

export const APP_RETURN_TARGET_PATTERN_SOURCES = [
  "^/$",
  "^/setup/?$",
  "^/player/?$",
  "^/player-settings/?$",
  "^/achievements/?$",
  "^/leagues/[^/]+(?:/seasons/[^/]+)?/?$",
  "^/seasons/[^/]+/?$",
  "^/games/[^/]+/?$",
  "^/join(?:/[^/]+)?/?$",
  // Authentication may retain only a nonsecret proof identifier, never a link fragment.
  "^/link-player/?\\?proofId=[A-Za-z0-9_-]{20,64}$",
  "^/combine-players/?\\?proposalId=[A-Za-z0-9_-]{20,64}$",
  "^/invites(?:/[^/]+)?/?$",
] as const;

const APP_RETURN_TARGET_PATHS = APP_RETURN_TARGET_PATTERN_SOURCES.map(
  (source) => new RegExp(source, "u"),
);

/**
 * Normalizes a post-authentication destination to a known application route.
 * Authentication, API, and asset routes are intentionally excluded.
 */
export function normalizeAppReturnTarget(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return null;
  }

  if (!value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u001f\u007f]/u.test(value)) {
    return null;
  }

  let decoded = value;
  for (let index = 0; index < 2; index += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) {
        break;
      }
      decoded = next;
    } catch {
      if (index === 0) {
        return null;
      }
      break;
    }
  }

  if (/[\\\u0000-\u001f\u007f]/u.test(decoded)) {
    return null;
  }

  try {
    const base = "https://return-target.invalid";
    const target = new URL(value, base);
    if (/^\/player(?:-settings)?\/?$/.test(target.pathname)) {
      const allowed = target.pathname.startsWith("/player-settings")
        ? ["playerId", "leagueId", "seasonId", "viewerPlayerId"] : ["leagueId", "playerId", "seasonId", "viewerPlayerId"];
      const discovery = /^\/player\/?$/.test(target.pathname) && !target.search;
      if (target.hash || !discovery && (!target.searchParams.get("playerId")?.trim() ||
        !target.searchParams.get("leagueId")?.trim())) return null;
      for (const [key, item] of target.searchParams) {
        if (!allowed.includes(key) || target.searchParams.getAll(key).length !== 1 || !item.trim() || /[\\\u0000-\u001f\u007f]/u.test(item)) return null;
      }
    }
    if (/^\/achievements\/?$/.test(target.pathname)) {
      const allowed = ["leagueId", "playerId", "seasonId", "viewerPlayerId", "scope", "achievementId"];
      for (const [key, item] of target.searchParams) {
        if (!allowed.includes(key) || target.searchParams.getAll(key).length !== 1 || !item.trim() || /[\\\u0000-\u001f\u007f]/u.test(item)) return null;
      }
      const paired = target.searchParams.has("leagueId") && target.searchParams.has("playerId");
      const scope = target.searchParams.get("scope");
      const achievementId = target.searchParams.get("achievementId");
      if (target.hash || target.searchParams.has("leagueId") !== target.searchParams.has("playerId") ||
        (!paired && ["scope", "seasonId", "viewerPlayerId"].some(key => target.searchParams.has(key))) ||
        (scope !== null && scope !== "season" && scope !== "career") ||
        (scope === "career" && target.searchParams.has("seasonId"))) return null;
      if (achievementId !== null && !(ACHIEVEMENT_DEFINITIONS.some(item => item.id === achievementId))) return null;
    }
    const candidate = /^\/(?:link-player|combine-players)\/?$/.test(target.pathname)
      ? `${target.pathname}${target.search}${target.hash}` : target.pathname;
    if (target.origin !== base || !APP_RETURN_TARGET_PATHS.some((pattern) => pattern.test(candidate))) {
      return null;
    }

    const pathname = target.pathname.length > 1 && target.pathname.endsWith("/")
      ? target.pathname.slice(0, -1)
      : target.pathname;
    return `${pathname}${target.search}${target.hash}`;
  } catch {
    return null;
  }
}

export interface DefaultTeamDefinition {
  teamId: TeamId;
  name: string;
  color: string;
}

export const DEFAULT_TEAMS = [
  {
    teamId: "red",
    name: "Red",
    color: "#d83b36",
  },
  {
    teamId: "blue",
    name: "Blue",
    color: "#2364d2",
  },
  {
    teamId: "yellow",
    name: "Yellow",
    color: "#e0a612",
  },
] as const satisfies readonly DefaultTeamDefinition[];

export interface GoalEventInput {
  scoringTeamId: TeamId | null;
  concedingTeamId: TeamId;
  scorerPlayerId: string;
  assistPlayerIds?: string[];
  ownGoal: boolean;
}

export interface GoalEvent {
  gameId: string;
  eventId: string;
  third: ThirdNumber;
  thirdMinute: number;
  gameMinute: number;
  elapsedSeconds: number;
  stoppageMinute: number | null;
  displayTime: string;
  scoringTeamId: TeamId | null;
  concedingTeamId: TeamId;
  scorerPlayerId: string;
  assistPlayerIds: string[];
  ownGoal: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GameScoreboardTeam {
  gameId: string;
  teamId: TeamId;
  name: string;
  color: string | null;
  scored: number;
  conceded: number;
  createdAt: string;
  updatedAt: string;
}

export interface GameScoreboard {
  teams: GameScoreboardTeam[];
}

export type GameResultOutcome = "win" | "draw";
export type GameResultTeamOutcome = "win" | "draw" | "loss";

export interface GameResultTeam {
  teamId: TeamId;
  name: string;
  color: string | null;
  scored: number;
  conceded: number;
  rank: number;
  outcome: GameResultTeamOutcome;
}

export interface GameResult {
  winnerTeamId: TeamId | null;
  outcome: GameResultOutcome;
  comparator: "fewest_conceded_then_most_scored";
  computedAt: string;
  teams: GameResultTeam[];
}

export interface CreateGoalResponse {
  goal: GoalEvent;
  scoreboard: GameScoreboard;
  timeline: GoalEvent[];
}

export interface GameGoalsResponse {
  scoreboard: GameScoreboard;
  timeline: GoalEvent[];
}

export interface UpdateGoalRequest {
  scoringTeamId?: TeamId | null;
  concedingTeamId?: TeamId;
  scorerPlayerId?: string;
  assistPlayerIds?: string[];
  ownGoal?: boolean;
}

export interface UndoLastGoalRequest {
  expectedEventId: string;
}

export type GoalAuditAction =
  | "goal_created"
  | "goal_updated"
  | "goal_deleted"
  | "goal_undo_last";

export interface GoalAuditSnapshot {
  eventId: string;
  third: ThirdNumber;
  thirdMinute: number;
  gameMinute: number;
  elapsedSeconds: number;
  stoppageMinute: number | null;
  displayTime: string;
  scoringTeamId: TeamId | null;
  concedingTeamId: TeamId;
  scorerPlayerId: string;
  assistPlayerIds: string[];
  ownGoal: boolean;
}

export interface GoalAuditEntry {
  auditId: string;
  gameId: string;
  eventId: string;
  actorUserId: string;
  action: GoalAuditAction;
  before: GoalAuditSnapshot | null;
  after: GoalAuditSnapshot | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateGoalResponse {
  goal: GoalEvent;
  previousGoal: GoalEvent;
  scoreboard: GameScoreboard;
  timeline: GoalEvent[];
  audit: GoalAuditEntry;
}

export interface DeleteGoalResponse {
  deletedGoal: GoalEvent;
  scoreboard: GameScoreboard;
  timeline: GoalEvent[];
  audit: GoalAuditEntry;
}

export type UndoLastGoalResponse = DeleteGoalResponse;

export interface ClockHold {
  pausedAt: string;
  resumedAt: string | null;
}

export const MAX_CLOCK_HOLDS = 100;

export interface ThirdTimerSegment {
  holds?: ClockHold[];
  third: ThirdNumber;
  startedAt: string | null;
  finishedAt: string | null;
}

export function clockVersion(segment: ThirdTimerSegment): number {
  const holds = segment.holds ?? [];
  return 2 * holds.length - Number(holds.at(-1)?.resumedAt === null);
}

export function validClockHolds(segment: ThirdTimerSegment): boolean {
  if (segment.holds === undefined) return true;
  if (!Array.isArray(segment.holds) || segment.holds.length > MAX_CLOCK_HOLDS) return false;
  let previous = Date.parse(segment.startedAt ?? "");
  const end = segment.finishedAt ? Date.parse(segment.finishedAt) : Infinity;
  const instant = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
  return segment.holds.every((hold, index, holds) => {
    if (!instant(hold?.pausedAt) || !(Date.parse(hold.pausedAt) >= previous)) return false;
    if (hold.resumedAt === null) return segment.finishedAt === null && index === holds.length - 1;
    if (!instant(hold.resumedAt)) return false;
    previous = Date.parse(hold.resumedAt);
    return previous >= Date.parse(hold.pausedAt) && previous <= end;
  });
}

// Clamp each interval to the observation instant. Later holds cannot change a
// goal that was recorded earlier. Round once, after subtracting all breaks.
export function activeSeconds(segment: ThirdTimerSegment, at: string): number {
  const stop = Date.parse(at);
  let elapsed = stop - Date.parse(segment.startedAt ?? "");
  for (const hold of segment.holds ?? []) {
    elapsed -= Math.max(0, Math.min(stop, Date.parse(hold.resumedAt ?? at)) - Date.parse(hold.pausedAt));
  }
  return Number.isFinite(elapsed) ? Math.max(0, Math.floor(elapsed / 1000)) : 0;
}

export interface ThirdTimerState extends ThirdTimerSegment {
  status: ThirdTimerStatus;
}

export interface GameTimerState {
  thirdLengthMinutes: ThirdLengthMinutes;
  activeThird: ThirdNumber | null;
  status: GameTimerStatus;
  thirds: ThirdTimerState[];
}

export interface ThirdDisplayTime {
  displayTime: string;
  phase: "regulation" | "stoppage";
  elapsedSeconds: number;
  stoppageSeconds: number;
  stoppageMinute: number | null;
}

export interface GameHealth {
  status: "ok";
  service: "api";
  version: string;
  timestamp: string;
}

export const MAX_ASSISTS = 3;

export function isThirdNumber(value: number): value is ThirdNumber {
  return THIRD_NUMBERS.includes(value as ThirdNumber);
}

export function isThirdLengthMinutes(value: number): value is ThirdLengthMinutes {
  return THIRD_LENGTH_MINUTES.includes(value as ThirdLengthMinutes);
}

export function createDefaultThirdTimerSegments(): ThirdTimerSegment[] {
  return THIRD_NUMBERS.map((third) => ({
    third,
    startedAt: null,
    finishedAt: null,
  }));
}

export function buildGameTimerState(input: {
  thirdLengthMinutes: ThirdLengthMinutes;
  thirds: readonly ThirdTimerSegment[];
}): GameTimerState {
  const thirdsByNumber = new Map(input.thirds.map((third) => [third.third, third]));
  const thirds = THIRD_NUMBERS.map((third) => {
    const segment = thirdsByNumber.get(third) ?? {
      third,
      startedAt: null,
      finishedAt: null,
    };
    const status: ThirdTimerStatus = segment.finishedAt
      ? "finished"
      : segment.startedAt
        ? "running"
        : "not_started";

    return {
      third,
      startedAt: segment.startedAt,
      finishedAt: segment.finishedAt,
      ...(segment.holds ? { holds: segment.holds } : {}),
      status,
    };
  });
  const activeThird = thirds.find((third) => third.status === "running")?.third ?? null;
  const anyStarted = thirds.some((third) => third.startedAt !== null);
  const allFinished = thirds.every((third) => third.status === "finished");
  const status: GameTimerStatus = activeThird
    ? "running"
    : allFinished
      ? "complete"
      : anyStarted
        ? "between_thirds"
        : "not_started";

  return {
    thirdLengthMinutes: input.thirdLengthMinutes,
    activeThird,
    status,
    thirds,
  };
}

function padTwoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatThirdDisplayTime(
  elapsedSeconds: number,
  thirdLengthMinutes: ThirdLengthMinutes,
): ThirdDisplayTime {
  const safeElapsedSeconds = Math.max(0, Math.floor(elapsedSeconds));
  const nominalSeconds = thirdLengthMinutes * 60;

  if (safeElapsedSeconds <= nominalSeconds) {
    const minutes = Math.floor(safeElapsedSeconds / 60);
    const seconds = safeElapsedSeconds % 60;
    return {
      displayTime: `${padTwoDigits(minutes)}:${padTwoDigits(seconds)}`,
      phase: "regulation",
      elapsedSeconds: safeElapsedSeconds,
      stoppageSeconds: 0,
      stoppageMinute: null,
    };
  }

  const stoppageSeconds = safeElapsedSeconds - nominalSeconds;
  const stoppageMinute = Math.floor(stoppageSeconds / 60) + 1;
  return {
    displayTime: `${thirdLengthMinutes}+${padTwoDigits(stoppageMinute)}`,
    phase: "stoppage",
    elapsedSeconds: safeElapsedSeconds,
    stoppageSeconds,
    stoppageMinute,
  };
}

export function validateAssistPlayerIds(
  scorerPlayerId: string,
  assistPlayerIds: string[],
): void {
  const uniqueAssistIds = new Set(assistPlayerIds);

  if (assistPlayerIds.length > MAX_ASSISTS) {
    throw new Error(`No more than ${MAX_ASSISTS} assists are allowed.`);
  }

  if (uniqueAssistIds.size !== assistPlayerIds.length) {
    throw new Error("Assist player IDs must be unique.");
  }

  if (uniqueAssistIds.has(scorerPlayerId)) {
    throw new Error("Scorer cannot be listed as an assister.");
  }
}

export * from "./achievements.js";
export * from "./player-profile.js";
