import { handleHomeLeaguePage } from "./home-league-routes.js";
import { instrumentDynamoDb, withRequestPerformance } from "./request-performance.js";
import { handlePlayerPortraitRoute, isPlayerPortraitRoute, PORTRAIT_JSON_BODY_LIMIT, PORTRAIT_DELETE_BODY_LIMIT, PORTRAIT_HEADERS, type PlayerPortraitRepository } from "./player-portrait-routes.js";
import { handleOwnerPlayerProfileRoute, isOwnerPlayerProfileRoute, OWNER_PROFILE_BODY_LIMIT, type OwnerPlayerProfileRepository } from "./owner-player-profile-routes.js";
import { handlePlayerProfileRoute, isPlayerProfileRoute, type PlayerProfileRepository } from "./player-profile-routes.js";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { URL, pathToFileURL } from "node:url";

import { handlePlayerProofRoute, isPlayerProofRoute, type PlayerProofRepository } from "./player-proof-routes.js";
import { CLAIM_AUTH_HEADERS, claimMailError, directedInvitation, playerClaimStartOptions, publicAuthSession, readClaimCookie, resendPlayerClaim,
  DIRECTED_INVITATION_OPERATION, RESEND_PLAYER_CLAIM, validateCompletedClaim, type EmailInvitationRepository } from "./player-claim-auth.js";
import { handlePlayerDirectoryRoute, isPlayerDirectoryRoute, type PlayerDirectoryRepository } from "./player-directory-routes.js";
import { handlePlayerConsolidationRoute, isPlayerConsolidationRoute, type PlayerConsolidationRepository } from "./player-consolidation-routes.js";
import { handleOwnedPlayerJoinRoute, isOwnedPlayerJoinRoute, type OwnedPlayerJoinRepository } from "./owned-player-join-routes.js";
import { PlayerProofError } from "./auth/player-proof.js";
import { PlayerIdentityError } from "./data/player-identity.js";
import {
  CreateTableCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
} from "@aws-sdk/client-dynamodb";
import {
  buildGameTimerState,
  DEFAULT_TEAMS,
  isThirdLengthMinutes,
  isThirdNumber,
  TEAM_IDS,
  type GameResult,
  type TeamId,
  type ThirdLengthMinutes,
  type ThirdNumber,
  type ThirdTimerSegment,
} from "@3fc/contracts";

import {
  isMagicLinkEmailLike,
  MagicLinkAuthError,
  MagicLinkService,
  normalizeMagicLinkEmail,
  normalizeMagicLinkTimeZone,
  type AuthSessionRecord,
  type MagicLinkEmailSender,
} from "./auth/magic-link.js";
import {
  authorizeProtectedMutation,
} from "./auth/acl.js";
import {
  buildCorsHeaders,
  getCookieValue,
  isOriginAllowed,
  isMagicLinkStartOriginPermitted,
  isStateChangeOriginPermitted,
  parseAllowedOrigins,
} from "./auth/http-security.js";
import {
  AuthRateLimiter,
  readMagicLinkRateLimitConfig,
} from "./auth/rate-limit.js";
import { resolveSessionFromCookie } from "./auth/session-guard.js";
import {
  buildSessionCookie,
  buildExpiredSessionCookie,
  DEFAULT_SESSION_TTL_SECONDS,
  isAuthenticatedApiRoute,
  resolveSessionCookieSecureFlag,
} from "./auth/session.js";
import {
  claimPlayerRequestSchema,
  acceptLeagueOrganiserInviteRequestSchema,
  createGameRequestSchema,
  createGoalRequestSchema,
  expectedClockVersion,
  createLeagueOrganiserInviteRequestSchema,
  createLeagueRequestSchema,
  createSeasonRequestSchema,
  createSessionRequestSchema,
  assignRosterPlayerRequestSchema,
  formatSchemaValidationError,
  grantLeagueAccessRequestSchema,
  idempotencyKeyHeaderSchema,
  isJoinCodePathParamValid,
  joinGameRequestSchema,
  normalizeJoinCodePathParam,
  quickCreateGamePlayerRequestSchema,
  undoLastGoalRequestSchema,
  updateGoalRequestSchema,
  upsertTeamRequestSchema,
} from "./contracts/core-write.js";
import {
  GameAlreadyExistsError,
  GameJoinCodeCollisionError,
  GameJoinRegistrationError,
  GameMutationStateError,
  GameTimerTransitionError,
  GoalCorrectionError,
  GoalCreationError,
  checkGoalClock,
  LeagueInviteCodeCollisionError,
  LeagueInviteError,
  PlayerClaimError,
  ThreeFcRepository,
} from "./data/repository.js";
import type { LeagueInviteRecord, GameRecord } from "./data/types.js";
import { idempotencyPk } from "./data/keys.js";
import { buildHealthResponse } from "./index.js";
import { readJoinPlayerContext, readRosterPlayerData, unavailableJoinPlayerContext, type PlayerReadRepository } from "./player-reads.js";
import { logAuthRateLimit, logMagicLinkEvent, logRequest, logRequestError } from "./logging.js";

const PORT = Number.parseInt(process.env.PORT ?? "3001", 10);
const REGION = process.env.AWS_REGION ?? "ap-southeast-2";
const TABLE_NAME = process.env.DYNAMODB_TABLE ?? "threefc_local";
const DYNAMODB_ENDPOINT = process.env.DYNAMODB_ENDPOINT ?? "http://localhost:8000";
const FAKE_SES_URL = process.env.FAKE_SES_URL ?? "http://localhost:4025/send-email";
const FAKE_SES_FROM = process.env.FAKE_SES_FROM ?? "noreply@3fc.football";
const APP_BASE_URL = process.env.APP_BASE_URL ?? "http://localhost:3000";
const PUBLIC_APP_BASE_URL = process.env.PUBLIC_APP_BASE_URL ?? APP_BASE_URL;
const MAGIC_LINK_CALLBACK_PATH = process.env.MAGIC_LINK_CALLBACK_PATH ?? "/auth/callback";
const MAGIC_LINK_TOKEN_TTL_SECONDS = Number.parseInt(
  process.env.MAGIC_LINK_TOKEN_TTL_SECONDS ?? "900",
  10,
);
const MAGIC_LINK_SESSION_TTL_SECONDS = Number.parseInt(
  process.env.MAGIC_LINK_SESSION_TTL_SECONDS ?? String(DEFAULT_SESSION_TTL_SECONDS),
  10,
);
const SESSION_COOKIE_NAME = process.env.SESSION_COOKIE_NAME ?? "threefc_session";
const SESSION_COOKIE_SECURE = resolveSessionCookieSecureFlag(
  process.env.SESSION_COOKIE_SECURE,
  APP_BASE_URL,
);
const CORS_ALLOWED_ORIGINS = parseAllowedOrigins(process.env.CORS_ALLOWED_ORIGINS);
const DEV_ITEM_SK = "METADATA";
const FINISHED_REPAIR_RETRY_DELAYS_MS = [25, 50, 100] as const;
const FINISHED_REPAIR_MAX_ATTEMPTS = 3;

const ddbClient = new DynamoDBClient({
  region: REGION,
  endpoint: DYNAMODB_ENDPOINT,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "local",
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "local",
  },
});

instrumentDynamoDb(ddbClient);

const magicLinkEmailSender: MagicLinkEmailSender = {
  async sendMagicLink(input) {
    const sendResponse = await fetch(FAKE_SES_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to: input.to,
        from: FAKE_SES_FROM,
        subject: input.subject,
        body: input.body,
      }),
    });

    if (!sendResponse.ok) {
      throw new Error(`Magic-link email send failed with status ${sendResponse.status}.`);
    }

    const payload = (await sendResponse.json()) as { messageId?: unknown };

    return {
      messageId: typeof payload.messageId === "string" ? payload.messageId : undefined,
    };
  },
};

const magicLinkService = new MagicLinkService(ddbClient, magicLinkEmailSender, {
  tableName: TABLE_NAME,
  appBaseUrl: APP_BASE_URL,
  callbackPath: MAGIC_LINK_CALLBACK_PATH,
  tokenTtlSeconds: MAGIC_LINK_TOKEN_TTL_SECONDS,
  sessionTtlSeconds: MAGIC_LINK_SESSION_TTL_SECONDS,
});
const magicLinkRateLimiter = new AuthRateLimiter(
  ddbClient,
  TABLE_NAME,
  readMagicLinkRateLimitConfig(),
);
const repository = new ThreeFcRepository(ddbClient, TABLE_NAME);

type LocalGetGameRouteRepository = Pick<ThreeFcRepository, "getGame" | "getLeagueAccess">;

type LocalFinishGameRouteRepository = Pick<
  ThreeFcRepository,
  | "getGame"
  | "finishGame"
  | "getLeagueAccess"
  | "getIdempotencyRecord"
  | "createIdempotencyRecord"
  | "listTeamsForSeason"
  | "createTeam"
  | "listTeamsForGame"
  | "createGameTeamOverride"
>;

type LocalUpdateGameTeamRouteRepository = Pick<
  ThreeFcRepository,
  "getGame" | "listTeamsForSeason" | "createTeam" | "listTeamsForGame" | "createGameTeamOverride"
>;

type LocalDeleteGameRouteRepository = Pick<ThreeFcRepository, "getGame" | "getLeagueAccess" | "deleteGame">;

type LocalIdempotencyRepository =
  Pick<ThreeFcRepository, "getIdempotencyRecord" | "createIdempotencyRecord">
  & Partial<Pick<ThreeFcRepository, "completeIdempotencyRecord" | "deleteIdempotencyRecord">>;

type LocalCreateGameRouteRepository = LocalIdempotencyRepository &
  Pick<
    ThreeFcRepository,
    | "createGame"
    | "getGame"
    | "createSessionGame"
    | "listTeamsForSeason"
    | "createTeam"
    | "listTeamsForGame"
    | "createGameTeamOverride"
  >;

async function ensureTable(): Promise<void> {
  try {
    await ddbClient.send(
      new CreateTableCommand({
        TableName: TABLE_NAME,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [
          { AttributeName: "pk", AttributeType: "S" },
          { AttributeName: "sk", AttributeType: "S" },
        ],
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
      }),
    );
  } catch (error) {
    const awsError = error as { name?: string };
    if (awsError.name !== "ResourceInUseException") {
      throw error;
    }
  }
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(statusCode, {
    ...headers,
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(payload));
}

function sendJsonWithCors(
  request: IncomingMessage,
  response: ServerResponse,
  statusCode: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  sendJson(response, statusCode, payload, {
    ...buildCorsHeaders(request.headers.origin, CORS_ALLOWED_ORIGINS),
    ...headers,
  });
}

function sendNoContentWithCors(request: IncomingMessage, response: ServerResponse): void {
  response.writeHead(204, {
    ...buildCorsHeaders(request.headers.origin, CORS_ALLOWED_ORIGINS),
  });
  response.end();
}

function getClientIp(request: IncomingMessage): string {
  const forwardedFor = request.headers["x-forwarded-for"];
  if (Array.isArray(forwardedFor) && forwardedFor[0]?.trim()) {
    return forwardedFor[0].split(",")[0]?.trim() || "unknown";
  }

  if (typeof forwardedFor === "string" && forwardedFor.trim().length > 0) {
    return forwardedFor.split(",")[0]?.trim() || "unknown";
  }

  return request.socket.remoteAddress ?? "unknown";
}

async function parseJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Uint8Array[] = [];

  for await (const chunk of request) {
    chunks.push(chunk as Uint8Array);
  }

  if (chunks.length === 0) {
    return {};
  }

  const raw = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

function badRequest(request: IncomingMessage, response: ServerResponse, message: string): number {
  sendJsonWithCors(request, response, 400, { error: message });
  return 400;
}

function forbiddenOrigin(request: IncomingMessage, response: ServerResponse): number {
  sendJsonWithCors(request, response, 403, {
    error: "forbidden_origin",
    message: "State-changing requests must originate from an allowed app domain.",
  });
  return 403;
}

function rateLimited(
  request: IncomingMessage,
  response: ServerResponse,
  retryAfterSeconds: number,
): number {
  sendJsonWithCors(
    request,
    response,
    429,
    {
      error: "rate_limited",
      message: "Too many sign-in link requests. Try again later.",
      retryAfterSeconds,
    },
    {
      "Retry-After": String(retryAfterSeconds),
    },
  );
  return 429;
}

function rateLimitedMutationResult(retryAfterSeconds: number): JsonMutationResult {
  return {
    statusCode: 429,
    payload: {
      error: "rate_limited",
      message: "Too many sign-in link requests. Try again later.",
      retryAfterSeconds,
    },
    headers: {
      "Retry-After": String(retryAfterSeconds),
    },
  };
}

function forbidden(
  request: IncomingMessage,
  response: ServerResponse,
  code: string,
  message: string,
): number {
  sendJsonWithCors(request, response, 403, {
    error: "forbidden",
    code,
    message,
  });
  return 403;
}

function notFound(request: IncomingMessage, response: ServerResponse, message: string): number {
  sendJsonWithCors(request, response, 404, {
    error: "not_found",
    message,
  });
  return 404;
}

function conflict(request: IncomingMessage, response: ServerResponse, message: string): number {
  sendJsonWithCors(request, response, 409, {
    error: "conflict",
    message,
  });
  return 409;
}

type UserIdCandidate = string | null | undefined;

async function ensureLeagueAccess(
  leagueId: string,
  userIds: UserIdCandidate | readonly UserIdCandidate[],
  repositoryClient: Pick<ThreeFcRepository, "getLeagueAccess"> = repository,
): Promise<{ allowed: boolean; role: "admin" | "scorekeeper" | "viewer" | null }> {
  for (const userId of normalizeUserIds(userIds)) {
    const access = await repositoryClient.getLeagueAccess(leagueId, userId);
    if (access) {
      return {
        allowed: true,
        role: access.role,
      };
    }
  }

  return {
    allowed: false,
    role: null,
  };
}

async function ensureLeagueAdmin(
  leagueId: string,
  userIds: UserIdCandidate | readonly UserIdCandidate[],
  repositoryClient: Pick<ThreeFcRepository, "getLeagueAccess"> = repository,
): Promise<boolean> {
  for (const userId of normalizeUserIds(userIds)) {
    const access = await repositoryClient.getLeagueAccess(leagueId, userId);
    if (access?.role === "admin") {
      return true;
    }
  }
  return false;
}

async function ensureLeagueRole(
  leagueId: string,
  userIds: UserIdCandidate | readonly UserIdCandidate[],
  allowedRoles: ReadonlySet<"admin" | "scorekeeper" | "viewer">,
): Promise<boolean> {
  for (const userId of normalizeUserIds(userIds)) {
    const access = await repository.getLeagueAccess(leagueId, userId);
    if (access && allowedRoles.has(access.role)) {
      return true;
    }
  }
  return false;
}

function normalizeUserIds(userIds: UserIdCandidate | readonly UserIdCandidate[]): string[] {
  const values = Array.isArray(userIds) ? userIds : [userIds];
  return values.filter(
    (value, index): value is string =>
      typeof value === "string" && value.trim().length > 0 && values.indexOf(value) === index,
  );
}

function sessionUserIds(session: Pick<AuthSessionRecord, "email" | "subject">): string[] {
  return normalizeUserIds([session.subject, session.email]);
}

function sessionSubject(session: Pick<AuthSessionRecord, "email" | "subject">): string {
  return session.subject ?? session.email;
}

type LeagueListRecord = Awaited<ReturnType<ThreeFcRepository["listLeaguesForUser"]>>[number];

async function listLeaguesForSession(
  session: Pick<AuthSessionRecord, "email" | "subject">,
  repositoryClient: Pick<ThreeFcRepository, "listLeaguesForUser"> = repository,
): Promise<{ leagues: Array<Omit<LeagueListRecord, "hasManagementAccess">>; hasManagementAccess: boolean }> {
  let hasManagementAccess = false;
  const leaguesById = new Map<string, LeagueListRecord>();
  for (const userId of sessionUserIds(session)) {
    const leagues = await repositoryClient.listLeaguesForUser(userId);
    for (const league of leagues) {
      hasManagementAccess ||= league.hasManagementAccess;
      leaguesById.set(league.leagueId, league);
    }
  }
  return { leagues: [...leaguesById.values()].map(({ hasManagementAccess: _management, ...league }) => league), hasManagementAccess };
}

function parseTeamId(value: string): TeamId | null {
  return TEAM_IDS.includes(value as TeamId) ? (value as TeamId) : null;
}

function compareTeamIds(left: TeamId, right: TeamId): number {
  return TEAM_IDS.indexOf(left) - TEAM_IDS.indexOf(right);
}

function sortTeams<T extends { teamId: TeamId }>(teams: T[]): T[] {
  return [...teams].sort((left, right) => compareTeamIds(left.teamId, right.teamId));
}

function buildGameResponse(game: {
  gameId: string;
  joinCode: string;
  createRequestHash?: string;
  leagueId: string;
  seasonId: string;
  sessionId: string;
  status: "scheduled" | "live" | "finished";
  gameStartTs: string;
  thirdLengthMinutes: ThirdLengthMinutes;
  thirds: ThirdTimerSegment[];
  finishedAt: string | null;
  result: GameResult | null;
  createdAt: string;
  updatedAt: string;
}) {
  const { createRequestHash: _createRequestHash, ...publicGame } = game;
  return {
    ...publicGame,
    timer: buildGameTimerState({
      thirdLengthMinutes: game.thirdLengthMinutes,
      thirds: game.thirds,
    }),
  };
}

function existingGameMatchesCreateRequest(input: {
  game: {
    gameId: string;
    leagueId: string;
    seasonId: string;
    sessionId: string;
    createRequestHash?: string;
  };
  leagueId: string;
  seasonId: string;
  sessionId: string;
  createRequestHash: string;
  request: {
    gameId: string;
  };
}): boolean {
  return (
    input.game.gameId === input.request.gameId &&
    input.game.createRequestHash === input.createRequestHash &&
    input.game.leagueId === input.leagueId &&
    input.game.seasonId === input.seasonId &&
    input.game.sessionId === input.sessionId
  );
}

function parseThirdRouteParam(value: string): ThirdNumber | null {
  if (value === "1" || value === "2" || value === "3") {
    const parsed = Number.parseInt(value, 10);
    return isThirdNumber(parsed) ? parsed : null;
  }

  return null;
}

function timerTransitionConflict(
  request: IncomingMessage,
  response: ServerResponse,
  error: GameTimerTransitionError,
): number {
  sendJsonWithCors(request, response, 409, {
    error: "conflict",
    code: error.code,
    message: error.message,
  });
  return 409;
}

function goalCreationError(
  request: IncomingMessage,
  response: ServerResponse,
  error: GoalCreationError,
): number {
  sendJsonWithCors(request, response, error.statusCode, {
    error: error.statusCode === 409 ? "conflict" : "bad_request",
    code: error.code,
    message: error.message,
  });
  return error.statusCode;
}

function goalCorrectionError(
  request: IncomingMessage,
  response: ServerResponse,
  error: GoalCorrectionError,
): number {
  sendJsonWithCors(request, response, error.statusCode, {
    error: error.statusCode === 409 ? "conflict" : "bad_request",
    code: error.code,
    message: error.message,
  });
  return error.statusCode;
}

async function buildFinishedGameMutationBlock(
  game: { gameId: string; leagueId: string; status: "scheduled" | "live" | "finished" },
  userIds: UserIdCandidate | readonly UserIdCandidate[],
  repositoryClient: Pick<ThreeFcRepository, "getLeagueAccess"> = repository,
): Promise<{ statusCode: 409; payload: { error: "conflict"; code: "game_finished"; message: string } } | null> {
  if (game.status !== "finished") {
    return null;
  }

  const isAdmin = await ensureLeagueAdmin(game.leagueId, userIds, repositoryClient);
  if (isAdmin) {
    return null;
  }

  return {
    statusCode: 409,
    payload: {
      error: "conflict",
      code: "game_finished",
      message: `Game ${game.gameId} is finished. Admin role is required to mutate finished games.`,
    },
  };
}

function finishedGameTeamOverrideConflict(
  request: IncomingMessage,
  response: ServerResponse,
  gameId: string,
): number {
  sendJsonWithCors(request, response, 409, {
    error: "conflict",
    code: "game_finished",
    message: `Game ${gameId} is finished. Team overrides are locked after finish.`,
  });
  return 409;
}

function finishedGameDeleteConflict(
  request: IncomingMessage,
  response: ServerResponse,
  gameId: string,
): number {
  sendJsonWithCors(request, response, 409, {
    error: "conflict",
    code: "game_finished",
    message: `Game ${gameId} is finished. Finished games cannot be deleted.`,
  });
  return 409;
}

function joinCodeRequired(request: IncomingMessage, response: ServerResponse): number {
  sendJsonWithCors(request, response, 400, {
    error: "bad_request",
    code: "join_code_required",
    message: "Join code is required.",
  });
  return 400;
}

function joinCodeInvalidFormat(request: IncomingMessage, response: ServerResponse): number {
  sendJsonWithCors(request, response, 400, {
    error: "bad_request",
    code: "join_code_invalid",
    message: "Join code must be 8 uppercase non-ambiguous letters or digits.",
  });
  return 400;
}

function joinCodeMalformed(request: IncomingMessage, response: ServerResponse): number {
  sendJsonWithCors(request, response, 400, {
    error: "bad_request",
    code: "join_code_invalid",
    message: "Join code must be URL encoded correctly.",
  });
  return 400;
}

function invalidJoinCode(request: IncomingMessage, response: ServerResponse): number {
  sendJsonWithCors(request, response, 404, {
    error: "not_found",
    code: "invalid_join_code",
    message: "Join code was not found.",
  });
  return 404;
}

function finishedGameJoinConflict(
  request: IncomingMessage,
  response: ServerResponse,
  message: string,
): number {
  sendJsonWithCors(request, response, 409, {
    error: "conflict",
    code: "game_finished",
    message,
  });
  return 409;
}

function joinStateChangedConflict(request: IncomingMessage, response: ServerResponse): number {
  sendJsonWithCors(request, response, 409, {
    error: "conflict",
    code: "join_state_changed",
    message: "Game join state changed while registering this player. Reload and try again.",
  });
  return 409;
}

function hasNonPersistedPublicJoinConflictCode(payload: unknown): boolean {
  const code = typeof payload === "object" && payload !== null && "code" in payload
    ? (payload as { code?: unknown }).code
    : null;
  return (
    code === "join_state_changed" ||
    code === "game_finished"
  );
}

function shouldPersistPublicJoinMutation(mutation: JsonMutationResult): boolean {
  if (mutation.statusCode === 404) {
    return false;
  }

  if (mutation.statusCode === 409 && hasNonPersistedPublicJoinConflictCode(mutation.payload)) {
    return false;
  }

  return true;
}

function gameAlreadyExistsConflict(
  request: IncomingMessage,
  response: ServerResponse,
  gameId: string,
): number {
  sendJsonWithCors(request, response, 409, {
    error: "conflict",
    code: "game_exists",
    message: `Game ${gameId} already exists.`,
  });
  return 409;
}

function gameJoinCodeCollisionConflict(request: IncomingMessage, response: ServerResponse): number {
  sendJsonWithCors(request, response, 409, {
    error: "conflict",
    code: "join_code_collision",
    message: "Join code is already assigned to another game.",
  });
  return 409;
}

async function ensureFinishedGameMutationAllowed(
  request: IncomingMessage,
  response: ServerResponse,
  game: { gameId: string; leagueId: string; status: "scheduled" | "live" | "finished" },
  userIds: UserIdCandidate | readonly UserIdCandidate[],
): Promise<{ allowed: boolean; status: number }> {
  const block = await buildFinishedGameMutationBlock(game, userIds);
  if (!block) {
    return { allowed: true, status: 200 };
  }

  sendJsonWithCors(request, response, block.statusCode, block.payload);
  return { allowed: false, status: block.statusCode };
}

function toPublicPlayer(player: {
  playerId: string;
  nickname: string;
  createdAt: string;
  updatedAt: string;
}) {
  return {
    playerId: player.playerId,
    nickname: player.nickname,
    createdAt: player.createdAt,
    updatedAt: player.updatedAt,
  };
}

async function toGamePlayerForLeagueRole(input: {
  canonicalPlayerId?: string;
  player: {
    playerId: string;
    nickname: string;
    claimedByUserId: string | null;
    createdAt: string;
    updatedAt: string;
  };
  leagueId: string;
  callerRole: "admin" | "scorekeeper" | "viewer" | null;
}) {
  const publicPlayer = { ...toPublicPlayer(input.player),
    ...(input.callerRole === "admin" && input.canonicalPlayerId && input.canonicalPlayerId !== input.player.playerId
      ? { canonicalPlayerId: input.canonicalPlayerId } : {}) };
  if (input.callerRole !== "admin" || !input.player.claimedByUserId) {
    return publicPlayer;
  }

  const access = await repository.getLeagueAccess(input.leagueId, input.player.claimedByUserId);
  return {
    ...publicPlayer,
    access: {
      userId: input.player.claimedByUserId,
      role: access?.role ?? null,
    },
  };
}

function buildReadOnlySeasonTeams(
  season: {
    seasonId: string;
    createdAt: string;
    updatedAt: string;
  },
  existingTeams: Array<{
    seasonId: string;
    teamId: TeamId;
    name: string;
    color: string | null;
    createdAt: string;
    updatedAt: string;
  }>,
) {
  const teamsById = new Map(existingTeams.map((team) => [team.teamId, team]));

  for (const defaultTeam of DEFAULT_TEAMS) {
    if (teamsById.has(defaultTeam.teamId)) {
      continue;
    }

    teamsById.set(defaultTeam.teamId, {
      seasonId: season.seasonId,
      teamId: defaultTeam.teamId,
      name: defaultTeam.name,
      color: defaultTeam.color,
      createdAt: season.createdAt,
      updatedAt: season.updatedAt,
    });
  }

  return sortTeams([...teamsById.values()]);
}

async function readSeasonTeams(season: {
  seasonId: string;
  createdAt: string;
  updatedAt: string;
}) {
  const existingTeams = await repository.listTeamsForSeason(season.seasonId);
  return buildReadOnlySeasonTeams(season, existingTeams);
}

async function ensureSeasonDefaultTeams(
  seasonId: string,
  repositoryClient: Pick<ThreeFcRepository, "listTeamsForSeason" | "createTeam"> = repository,
  options: { leagueId?: string } = {},
) {
  const existingTeams = await repositoryClient.listTeamsForSeason(seasonId, {
    consistentRead: true,
    leagueId: options.leagueId,
  });
  const teamsById = new Map(existingTeams.map((team) => [team.teamId, team]));

  for (const defaultTeam of DEFAULT_TEAMS) {
    if (teamsById.has(defaultTeam.teamId)) {
      continue;
    }

    const createdTeam = await repositoryClient.createTeam({
      leagueId: options.leagueId,
      seasonId,
      teamId: defaultTeam.teamId,
      name: defaultTeam.name,
      color: defaultTeam.color,
      createOnly: true,
    });
    teamsById.set(createdTeam.teamId, createdTeam);
  }

  return sortTeams([...teamsById.values()]);
}

async function ensureGameTeamsForGame(
  game: { gameId: string; seasonId: string },
  repositoryClient: Pick<
    ThreeFcRepository,
    "listTeamsForSeason" | "createTeam" | "listTeamsForGame" | "createGameTeamOverride"
  > = repository,
  options: { allowFinished?: boolean; leagueId?: string } = {},
) {
  const seasonTeams = await ensureSeasonDefaultTeams(game.seasonId, repositoryClient, {
    leagueId: options.leagueId,
  });
  const existingGameTeams = await repositoryClient.listTeamsForGame(game.gameId, {
    consistentRead: true,
  });
  const gameTeamsById = new Map(existingGameTeams.map((team) => [team.teamId, team]));

  for (const seasonTeam of seasonTeams) {
    if (gameTeamsById.has(seasonTeam.teamId)) {
      continue;
    }

    const gameTeam = await repositoryClient.createGameTeamOverride({
      gameId: game.gameId,
      teamId: seasonTeam.teamId,
      name: seasonTeam.name,
      color: seasonTeam.color,
      allowFinished: options.allowFinished,
      createOnly: true,
    });
    gameTeamsById.set(gameTeam.teamId, gameTeam);
  }

  return sortTeams([...gameTeamsById.values()]);
}

function isCompleteFinishedGame(game: GameRecord | null): game is GameRecord {
  const resultTeams = game?.result?.teams ?? [];
  const resultTeamIds = new Set(resultTeams.map((team) => team.teamId));
  return (
    game?.status === "finished" &&
    Boolean(game.finishedAt && game.result) &&
    resultTeams.length === TEAM_IDS.length &&
    TEAM_IDS.every((teamId) => resultTeamIds.has(teamId))
  );
}

function isRetryableFinishedRepairConflict(error: unknown): boolean {
  return (
    error instanceof GameMutationStateError ||
    (error instanceof GameTimerTransitionError && error.code === "game_state_changed")
  );
}

async function waitForLocalFinishedRepairCompletion(input: {
  repositoryClient: LocalFinishGameRouteRepository;
  gameId: string;
}): Promise<GameRecord | null> {
  let latest: GameRecord | null = null;

  for (const delayMs of FINISHED_REPAIR_RETRY_DELAYS_MS) {
    await sleep(delayMs);
    latest = await input.repositoryClient.getGame(input.gameId, {
      consistentRead: true,
    });
    if (!latest || latest.status !== "finished" || isCompleteFinishedGame(latest)) {
      return latest;
    }
  }

  return latest;
}

async function readGameTeams(game: {
  gameId: string;
  seasonId: string;
  createdAt: string;
  updatedAt: string;
}) {
  const season = await repository.getSeason(game.seasonId);
  const existingGameTeams = await repository.listTeamsForGame(game.gameId);
  const gameTeamsById = new Map(existingGameTeams.map((team) => [team.teamId, team]));
  const seasonTeams = season
    ? await readSeasonTeams(season)
    : DEFAULT_TEAMS.map((team) => ({
        seasonId: game.seasonId,
        teamId: team.teamId,
        name: team.name,
        color: team.color,
        createdAt: game.createdAt,
        updatedAt: game.updatedAt,
      }));

  for (const seasonTeam of seasonTeams) {
    if (gameTeamsById.has(seasonTeam.teamId)) {
      continue;
    }

    gameTeamsById.set(seasonTeam.teamId, {
      gameId: game.gameId,
      teamId: seasonTeam.teamId,
      name: seasonTeam.name,
      color: seasonTeam.color,
      scored: 0,
      conceded: 0,
      createdAt: game.createdAt,
      updatedAt: game.updatedAt,
    });
  }

  return sortTeams([...gameTeamsById.values()]);
}

async function buildRosterResponse(game: {
  gameId: string;
  seasonId: string;
  createdAt: string;
  updatedAt: string;
}) {
  const teams = await readGameTeams(game);
  const { roster, playersById, registrationRevisions, unassignedPlayers } = await readRosterPlayerData(repository, game.gameId);

  return {
    teams,
    unassignedPlayers,
    roster: roster
      .map((assignment) => ({
        ...assignment,
        registrationRevision: registrationRevisions.get(assignment.playerId),
        player: playersById.get(assignment.playerId) ?? null,
      }))
      .sort((left, right) => {
        const teamSort = compareTeamIds(left.teamId, right.teamId);
        if (teamSort !== 0) {
          return teamSort;
        }

        const leftName = left.player?.nickname ?? left.playerId;
        const rightName = right.player?.nickname ?? right.playerId;
        return leftName.localeCompare(rightName);
      }),
  };
}

function parseGamePatchBody(rawBody: Record<string, unknown>): {
  status?: "scheduled" | "live" | "finished";
  gameStartTs?: string;
  thirdLengthMinutes?: ThirdLengthMinutes;
} | null {
  const parsed: {
    status?: "scheduled" | "live" | "finished";
    gameStartTs?: string;
    thirdLengthMinutes?: ThirdLengthMinutes;
  } = {};

  if (rawBody.status !== undefined) {
    if (
      typeof rawBody.status !== "string" ||
      !["scheduled", "live", "finished"].includes(rawBody.status)
    ) {
      return null;
    }

    parsed.status = rawBody.status as "scheduled" | "live" | "finished";
  }

  if (rawBody.gameStartTs !== undefined) {
    if (typeof rawBody.gameStartTs !== "string" || rawBody.gameStartTs.trim().length === 0) {
      return null;
    }

    parsed.gameStartTs = rawBody.gameStartTs;
  }

  if (rawBody.thirdLengthMinutes !== undefined) {
    if (typeof rawBody.thirdLengthMinutes !== "number" || !isThirdLengthMinutes(rawBody.thirdLengthMinutes)) {
      return null;
    }

    parsed.thirdLengthMinutes = rawBody.thirdLengthMinutes;
  }

  if (
    parsed.status === undefined &&
    parsed.gameStartTs === undefined &&
    parsed.thirdLengthMinutes === undefined
  ) {
    return null;
  }

  return parsed;
}

function idempotencyConflict(request: IncomingMessage, response: ServerResponse): number {
  sendJsonWithCors(request, response, 409, {
    error: "idempotency_conflict",
    message: "Idempotency key has already been used with a different payload.",
  });
  return 409;
}

function idempotencyInProgress(request: IncomingMessage, response: ServerResponse): number {
  sendJsonWithCors(request, response, 409, {
    error: "idempotency_in_progress",
    message: "A request with this idempotency key is still in progress. Retry shortly.",
  });
  return 409;
}

function isPendingIdempotencyRecord(record: { responseStatusCode: number; responseBody: string }): boolean {
  if (record.responseStatusCode !== IDEMPOTENCY_PENDING_STATUS_CODE) {
    return false;
  }

  return parsePendingIdempotencyBody(record.responseBody)?.idempotencyState === "pending";
}

function pendingIdempotencyReservedAtEpochMs(record: {
  responseBody: string;
  createdAt?: string;
}): number | null {
  const parsed = parsePendingIdempotencyBody(record.responseBody);
  if (
    typeof parsed?.reservedAtEpochMs === "number" &&
    Number.isFinite(parsed.reservedAtEpochMs)
  ) {
    return parsed.reservedAtEpochMs;
  }

  if (record.createdAt) {
    const createdAtEpochMs = Date.parse(record.createdAt);
    if (Number.isFinite(createdAtEpochMs)) {
      return createdAtEpochMs;
    }
  }

  return null;
}

function pendingIdempotencyBodyHasExternalSideEffectStarted(responseBody: string): boolean {
  return parsePendingIdempotencyBody(responseBody)?.externalSideEffect ===
    IDEMPOTENCY_EXTERNAL_SIDE_EFFECT_EMAIL_DELIVERY_STARTED;
}

function isStalePendingIdempotencyRecord(record: {
  responseStatusCode: number;
  responseBody: string;
  createdAt?: string;
}): boolean {
  if (!isPendingIdempotencyRecord(record)) {
    return false;
  }

  const reservedAtEpochMs = pendingIdempotencyReservedAtEpochMs(record);
  return reservedAtEpochMs !== null && Date.now() - reservedAtEpochMs > IDEMPOTENCY_PENDING_STALE_AFTER_MS;
}

function isRecoverableStalePendingIdempotencyRecord(record: {
  responseStatusCode: number;
  responseBody: string;
  createdAt?: string;
}): boolean {
  return (
    isStalePendingIdempotencyRecord(record) &&
    !pendingIdempotencyBodyHasExternalSideEffectStarted(record.responseBody)
  );
}

function isRetryableReservedIdempotencyResult(result: JsonMutationResult): boolean {
  return result.statusCode === 429 || result.statusCode >= 500;
}

function readHeaderValue(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];

  if (Array.isArray(value)) {
    return value[0];
  }

  return value;
}

function normalizePayloadForHashing(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => normalizePayloadForHashing(entry));
  }

  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const normalizedEntries = Object.keys(source)
      .sort()
      .map((key) => [key, normalizePayloadForHashing(source[key])] as const);
    return Object.fromEntries(normalizedEntries);
  }

  return value;
}

function buildIdempotencyScope(sessionEmail: string, method: string, route: string): string {
  return `${sessionEmail}:${method}:${route}`;
}

function buildIdempotencyRequestHash(scope: string, payload: unknown): string {
  return createHash("sha256")
    .update(`${scope}:${JSON.stringify(normalizePayloadForHashing(payload))}`)
    .digest("hex");
}

function hashDiagnosticValue(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function hashMagicLinkTokenId(rawToken: string): string {
  const tokenId = rawToken.trim().split(".")[0]?.trim() ?? "";
  return hashDiagnosticValue(tokenId || "missing-token-id");
}

function hashEmailDiagnostic(email: string): string {
  return hashDiagnosticValue(normalizeMagicLinkEmail(email));
}

function parseOptionalIdempotencyKey(value: string | undefined): string | null {
  if (!value) {
    return null;
  }

  const parsed = idempotencyKeyHeaderSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function buildKeyedRecoveryRequestHash(input: {
  scope: string;
  idempotencyKey: string;
  payload: unknown;
}): string {
  return buildIdempotencyRequestHash(input.scope, {
    idempotencyKey: input.idempotencyKey,
    payload: input.payload,
  });
}

function buildCreateGameRecoveryRequestHash(input: {
  request: IncomingMessage;
  sessionEmail: string;
  method: string;
  route: string;
  payload: unknown;
}): string | null {
  const parsedIdempotencyKey = parseOptionalIdempotencyKey(
    readHeaderValue(input.request, "idempotency-key") ?? undefined,
  );
  if (!parsedIdempotencyKey) {
    return null;
  }

  return buildKeyedRecoveryRequestHash({
    scope: buildIdempotencyScope(input.sessionEmail, input.method, input.route),
    idempotencyKey: parsedIdempotencyKey,
    payload: input.payload,
  });
}

function buildPublicJoinPlayerId(joinCode: string, idempotencyKey: string): string {
  const fingerprint = createHash("sha256")
    .update(`public-join:${joinCode}:${idempotencyKey}`)
    .digest("hex")
    .slice(0, 32);
  return `player-join-${fingerprint}`;
}

const PUBLIC_JOIN_IDEMPOTENCY_SUBJECT = "public-join";
const IDEMPOTENCY_PENDING_STATUS_CODE = 202;
const IDEMPOTENCY_PENDING_STALE_AFTER_MS = 2 * 60 * 1000;
const IDEMPOTENCY_EXTERNAL_SIDE_EFFECT_EMAIL_DELIVERY_STARTED = "email_delivery_started";
const INVITE_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const INVITE_CODE_LENGTH = 8;

interface PendingIdempotencyBody {
  idempotencyState?: unknown;
  reservationId?: unknown;
  reservedAtEpochMs?: unknown;
  externalSideEffect?: unknown;
  externalSideEffectStartedAtEpochMs?: unknown;
}

interface ReservedIdempotencyMutationContext {
  markExternalSideEffectStarted: () => Promise<void>;
}

class ReservedIdempotencyReservationChangedError extends Error {
  constructor() {
    super("Idempotency reservation changed before external side effect could be marked.");
  }
}

function parsePendingIdempotencyBody(responseBody: string): PendingIdempotencyBody | null {
  try {
    const parsed = JSON.parse(responseBody) as unknown;
    return typeof parsed === "object" && parsed !== null ? parsed as PendingIdempotencyBody : null;
  } catch {
    return null;
  }
}

function buildPendingIdempotencyBody(input: {
  reservationId?: string;
  reservedAtEpochMs?: number;
  externalSideEffect?: typeof IDEMPOTENCY_EXTERNAL_SIDE_EFFECT_EMAIL_DELIVERY_STARTED;
  externalSideEffectStartedAtEpochMs?: number;
} = {}): string {
  const body: PendingIdempotencyBody = {
    idempotencyState: "pending",
    reservationId: input.reservationId ?? randomUUID(),
    reservedAtEpochMs: input.reservedAtEpochMs ?? Date.now(),
  };

  if (input.externalSideEffect === IDEMPOTENCY_EXTERNAL_SIDE_EFFECT_EMAIL_DELIVERY_STARTED) {
    body.externalSideEffect = IDEMPOTENCY_EXTERNAL_SIDE_EFFECT_EMAIL_DELIVERY_STARTED;
    body.externalSideEffectStartedAtEpochMs =
      input.externalSideEffectStartedAtEpochMs ?? Date.now();
  }

  return JSON.stringify(body);
}

function buildAppUrl(appBaseUrl: string, path: string): string {
  const normalizedBase = appBaseUrl.endsWith("/") ? appBaseUrl.slice(0, -1) : appBaseUrl;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}`;
}

function buildOrganiserInvitePath(inviteCode: string): string {
  return `/invites?code=${encodeURIComponent(inviteCode)}`;
}

type OrganiserInviteEmailDeliveryResponse =
  | { status: "sent"; email: string; expiresAt: string; messageId: string | null }
  | { status: "unknown"; email: string; expiresAt: null; messageId: null; message: string };

function buildOrganiserInviteResponse(
  invite: LeagueInviteRecord,
  publicAppBaseUrl: string,
  emailDelivery: OrganiserInviteEmailDeliveryResponse | null = null,
): Record<string, unknown> {
  const invitePath = buildOrganiserInvitePath(invite.inviteCode);
  return {
    invite,
    inviteCode: invite.inviteCode,
    inviteLink: buildAppUrl(publicAppBaseUrl, invitePath),
    emailDelivery,
  };
}

function buildOrganiserInviteIdempotencyCode(input: {
  request: IncomingMessage;
  sessionEmail: string;
  method: string;
  route: string;
}): string | null {
  const rawIdempotencyKey = readHeaderValue(input.request, "idempotency-key");
  const parsedIdempotencyKey = rawIdempotencyKey
    ? idempotencyKeyHeaderSchema.safeParse(rawIdempotencyKey)
    : null;

  if (!parsedIdempotencyKey?.success) {
    return null;
  }

  const scope = buildIdempotencyScope(input.sessionEmail, input.method, input.route);
  const digest = createHash("sha256")
    .update(`organiser-invite:${scope}:${parsedIdempotencyKey.data}`)
    .digest();
  let inviteCode = "";
  for (let index = 0; index < INVITE_CODE_LENGTH; index += 1) {
    inviteCode += INVITE_CODE_ALPHABET[digest[index] % INVITE_CODE_ALPHABET.length];
  }
  return inviteCode;
}

function isMatchingRecoveredOrganiserInvite(input: {
  invite: LeagueInviteRecord;
  leagueId: string;
  email: string | null;
  createdByUserId: string;
  kind: LeagueInviteRecord["kind"];
}): boolean {
  return (
    input.invite.leagueId === input.leagueId &&
    input.invite.kind === input.kind &&
    input.invite.role === "admin" &&
    input.invite.email === input.email &&
    input.invite.createdByUserId === input.createdByUserId
  );
}

async function createOrRecoverLeagueOrganiserInvite(input: {
  leagueId: string;
  email: string | null;
  createdByUserId: string;
  inviteCode: string | null;
  kind: LeagueInviteRecord["kind"];
}): Promise<LeagueInviteRecord> {
  try {
    return await repository.createLeagueOrganiserInvite({
      leagueId: input.leagueId,
      email: input.email,
      createdByUserId: input.createdByUserId,
      inviteCode: input.inviteCode,
      kind: input.kind,
    });
  } catch (error) {
    if (!(error instanceof LeagueInviteCodeCollisionError) || !input.inviteCode) {
      throw error;
    }

    const existingInvite = await repository.getLeagueOrganiserInvite(input.inviteCode);
    if (
      existingInvite &&
      isMatchingRecoveredOrganiserInvite({
        invite: existingInvite,
        leagueId: input.leagueId,
        email: input.email,
        createdByUserId: input.createdByUserId,
        kind: input.kind,
      })
    ) {
      return existingInvite;
    }

    throw error;
  }
}

function sendLeagueInviteError(
  request: IncomingMessage,
  response: ServerResponse,
  error: LeagueInviteError,
): number {
  sendJsonWithCors(request, response, error.statusCode, {
    error: error.statusCode === 404 ? "not_found" : error.statusCode === 403 ? "forbidden" : "conflict",
    code: error.code,
    message: error.message,
  });
  return error.statusCode;
}

function buildGoalEventId(input: {
  request: IncomingMessage;
  sessionEmail: string;
  method: string;
  route: string;
}): string {
  const rawIdempotencyKey = readHeaderValue(input.request, "idempotency-key");
  const parsedIdempotencyKey = rawIdempotencyKey
    ? idempotencyKeyHeaderSchema.safeParse(rawIdempotencyKey)
    : null;

  if (!parsedIdempotencyKey?.success) {
    return `goal-${randomUUID()}`;
  }

  const scope = buildIdempotencyScope(input.sessionEmail, input.method, input.route);
  const digest = createHash("sha256")
    .update(`${scope}:${parsedIdempotencyKey.data}`)
    .digest("hex")
    .slice(0, 32);
  return `goal-idem-${digest}`;
}

function buildGoalCorrectionOperation(input: {
  request: IncomingMessage;
  sessionEmail: string;
  method: string;
  route: string;
  requestPayload: unknown;
}): { operationId: string; operationRequestHash: string } | null {
  const rawIdempotencyKey = readHeaderValue(input.request, "idempotency-key");
  const parsedIdempotencyKey = rawIdempotencyKey
    ? idempotencyKeyHeaderSchema.safeParse(rawIdempotencyKey)
    : null;

  if (!parsedIdempotencyKey?.success) {
    return null;
  }

  const scope = buildIdempotencyScope(input.sessionEmail, input.method, input.route);
  const digest = createHash("sha256")
    .update(`${scope}:${parsedIdempotencyKey.data}`)
    .digest("hex")
    .slice(0, 32);

  return {
    operationId: `goal-correction-idem-${digest}`,
    operationRequestHash: buildIdempotencyRequestHash(scope, input.requestPayload),
  };
}

function parseStoredIdempotencyResponseBody(responseBody: string): unknown {
  try {
    return JSON.parse(responseBody);
  } catch {
    return {
      error: "Internal server error",
      detail: "Stored idempotency response could not be parsed.",
    };
  }
}

interface JsonMutationResult {
  statusCode: number;
  payload: unknown;
  headers?: Record<string, string>;
}

async function recoverLocalFinishedGameForFinishRoute(input: {
  repositoryClient: LocalFinishGameRouteRepository;
  gameId: string;
}): Promise<JsonMutationResult | null> {
  const current = await input.repositoryClient.getGame(input.gameId, {
    consistentRead: true,
  });
  if (!current || current.status !== "finished") {
    return null;
  }
  const currentLeagueId = current.leagueId;

  if (isCompleteFinishedGame(current)) {
    return {
      statusCode: 200,
      payload: buildGameResponse(current),
    };
  }

  let repaired: GameRecord | null = current;
  for (let attempt = 0; attempt < FINISHED_REPAIR_MAX_ATTEMPTS; attempt += 1) {
    try {
      await ensureGameTeamsForGame(current, input.repositoryClient, {
        allowFinished: true,
        leagueId: currentLeagueId,
      });
      repaired = await input.repositoryClient.finishGame({ gameId: input.gameId });
      if (isCompleteFinishedGame(repaired)) {
        break;
      }
    } catch (error) {
      if (!isRetryableFinishedRepairConflict(error)) {
        throw error;
      }

      repaired = await waitForLocalFinishedRepairCompletion({
        repositoryClient: input.repositoryClient,
        gameId: input.gameId,
      });
      if (!repaired || repaired.status !== "finished" || isCompleteFinishedGame(repaired)) {
        break;
      }
    }
  }

  if (!isCompleteFinishedGame(repaired)) {
    return null;
  }

  return {
    statusCode: 200,
    payload: buildGameResponse(repaired),
  };
}

async function readStoredIdempotentMutation(input: {
  request: IncomingMessage;
  sessionEmail: string;
  method: string;
  route: string;
  requestPayload: unknown;
  repositoryClient: LocalIdempotencyRepository;
}): Promise<JsonMutationResult | null> {
  const idempotencyKeyRaw = readHeaderValue(input.request, "idempotency-key");
  if (!idempotencyKeyRaw) {
    return null;
  }

  const parsedHeader = idempotencyKeyHeaderSchema.safeParse(idempotencyKeyRaw);
  if (!parsedHeader.success) {
    return null;
  }

  const scope = buildIdempotencyScope(input.sessionEmail, input.method, input.route);
  const requestHash = buildIdempotencyRequestHash(scope, input.requestPayload);
  const existing = await input.repositoryClient.getIdempotencyRecord(scope, parsedHeader.data);
  if (!existing || existing.requestHash !== requestHash) {
    return null;
  }

  return {
    statusCode: existing.responseStatusCode,
    payload: parseStoredIdempotencyResponseBody(existing.responseBody),
  };
}

async function executeIdempotentMutation(input: {
  request: IncomingMessage;
  response: ServerResponse;
  sessionEmail: string;
  method: string;
  route: string;
  requestPayload: unknown;
  execute: () => Promise<JsonMutationResult>;
  repositoryClient?: LocalIdempotencyRepository;
  shouldPersistResponse?: (response: JsonMutationResult) => boolean;
}): Promise<number> {
  const repositoryClient = input.repositoryClient ?? repository;
  const idempotencyKeyRaw = readHeaderValue(input.request, "idempotency-key");

  if (!idempotencyKeyRaw) {
    const mutation = await input.execute();
    sendJsonWithCors(
      input.request,
      input.response,
      mutation.statusCode,
      mutation.payload,
      mutation.headers,
    );
    return mutation.statusCode;
  }

  const parsedHeader = idempotencyKeyHeaderSchema.safeParse(idempotencyKeyRaw);
  if (!parsedHeader.success) {
    return badRequest(
      input.request,
      input.response,
      formatSchemaValidationError(parsedHeader.error),
    );
  }

  const scope = buildIdempotencyScope(input.sessionEmail, input.method, input.route);
  const key = parsedHeader.data;
  const requestHash = buildIdempotencyRequestHash(scope, input.requestPayload);

  const existing = await repositoryClient.getIdempotencyRecord(scope, key);
  if (existing) {
    if (existing.requestHash !== requestHash) {
      return idempotencyConflict(input.request, input.response);
    }

    if (isPendingIdempotencyRecord(existing)) {
      if (
        repositoryClient.deleteIdempotencyRecord &&
        isStalePendingIdempotencyRecord(existing) &&
        await repositoryClient.deleteIdempotencyRecord({
          scope,
          key,
          requestHash,
          responseStatusCode: existing.responseStatusCode,
          responseBody: existing.responseBody,
          updatedAt: existing.updatedAt,
        })
      ) {
        // Continue as a new mutation after clearing stale pending state.
      } else {
        const replay = await replayStoredIdempotencyMutation(input);
        return replay ?? idempotencyInProgress(input.request, input.response);
      }
    } else {
      sendJsonWithCors(
        input.request,
        input.response,
        existing.responseStatusCode,
        parseStoredIdempotencyResponseBody(existing.responseBody),
      );
      return existing.responseStatusCode;
    }
  }

  const mutation = await input.execute();
  if (input.shouldPersistResponse && !input.shouldPersistResponse(mutation)) {
    sendJsonWithCors(
      input.request,
      input.response,
      mutation.statusCode,
      mutation.payload,
      mutation.headers,
    );
    return mutation.statusCode;
  }

  const mutationBody = JSON.stringify(mutation.payload);
  const created = await repositoryClient.createIdempotencyRecord({
    scope,
    key,
    requestHash,
    responseStatusCode: mutation.statusCode,
    responseBody: mutationBody,
  });

  if (!created) {
    const raceRecord = await repositoryClient.getIdempotencyRecord(scope, key);
    if (raceRecord) {
      if (raceRecord.requestHash !== requestHash) {
        return idempotencyConflict(input.request, input.response);
      }

      if (isPendingIdempotencyRecord(raceRecord)) {
        if (
          repositoryClient.deleteIdempotencyRecord &&
          isStalePendingIdempotencyRecord(raceRecord) &&
          await repositoryClient.deleteIdempotencyRecord({
            scope,
            key,
            requestHash,
            responseStatusCode: raceRecord.responseStatusCode,
            responseBody: raceRecord.responseBody,
            updatedAt: raceRecord.updatedAt,
          })
        ) {
          sendJsonWithCors(
            input.request,
            input.response,
            mutation.statusCode,
            mutation.payload,
            mutation.headers,
          );
          return mutation.statusCode;
        }

        const replay = await replayStoredIdempotencyMutation(input);
        return replay ?? idempotencyInProgress(input.request, input.response);
      }

      sendJsonWithCors(
        input.request,
        input.response,
        raceRecord.responseStatusCode,
        parseStoredIdempotencyResponseBody(raceRecord.responseBody),
      );
      return raceRecord.responseStatusCode;
    }
  }

  sendJsonWithCors(
    input.request,
    input.response,
    mutation.statusCode,
    mutation.payload,
    mutation.headers,
  );
  return mutation.statusCode;
}

async function executeReservedIdempotentMutation(input: {
  request: IncomingMessage;
  response: ServerResponse;
  idempotencyKey?: string;
  sessionEmail: string;
  method: string;
  route: string;
  requestPayload: unknown;
  execute: (context: ReservedIdempotencyMutationContext) => Promise<JsonMutationResult>;
  recoverStartedExternalSideEffect?: (record: {
    scope: string;
    key: string;
    requestHash: string;
    responseStatusCode: number;
    responseBody: string;
    updatedAt: string;
  }) => Promise<JsonMutationResult | null>;
  repositoryClient?: LocalIdempotencyRepository;
}): Promise<number> {
  const repositoryClient = input.repositoryClient ?? repository;
  if (!repositoryClient.completeIdempotencyRecord || !repositoryClient.deleteIdempotencyRecord) {
    throw new Error("Reserved idempotency mutations require idempotency completion and deletion support.");
  }
  const completeIdempotencyRecord = repositoryClient.completeIdempotencyRecord.bind(repositoryClient);
  const deleteIdempotencyRecord = repositoryClient.deleteIdempotencyRecord.bind(repositoryClient);

  const idempotencyKeyRaw = input.idempotencyKey ?? readHeaderValue(input.request, "idempotency-key");

  if (!idempotencyKeyRaw) {
    const mutation = await input.execute({
      markExternalSideEffectStarted: async () => undefined,
    });
    sendJsonWithCors(
      input.request,
      input.response,
      mutation.statusCode,
      mutation.payload,
      mutation.headers,
    );
    return mutation.statusCode;
  }

  const parsedHeader = idempotencyKeyHeaderSchema.safeParse(idempotencyKeyRaw);
  if (!parsedHeader.success) {
    return badRequest(
      input.request,
      input.response,
      formatSchemaValidationError(parsedHeader.error),
    );
  }

  const scope = buildIdempotencyScope(input.sessionEmail, input.method, input.route);
  const key = parsedHeader.data;
  const requestHash = buildIdempotencyRequestHash(scope, input.requestPayload);
  let reserved = false;
  let reservedResponseBody: string | null = null;

  for (let reserveAttempt = 0; reserveAttempt < 2; reserveAttempt += 1) {
    const pendingResponseBody = buildPendingIdempotencyBody();
    reserved = await repositoryClient.createIdempotencyRecord({
      scope,
      key,
      requestHash,
      responseStatusCode: IDEMPOTENCY_PENDING_STATUS_CODE,
      responseBody: pendingResponseBody,
    });

    if (reserved) {
      reservedResponseBody = pendingResponseBody;
      break;
    }

    const existingRecord = await repositoryClient.getIdempotencyRecord(scope, key);
    if (!existingRecord) {
      continue;
    }

    if (existingRecord.requestHash !== requestHash) {
      return idempotencyConflict(input.request, input.response);
    }

    if (
      isPendingIdempotencyRecord(existingRecord) &&
      isRecoverableStalePendingIdempotencyRecord(existingRecord) &&
      await deleteIdempotencyRecord({
        scope,
        key,
        requestHash,
        responseStatusCode: existingRecord.responseStatusCode,
        responseBody: existingRecord.responseBody,
        updatedAt: existingRecord.updatedAt,
      })
    ) {
      continue;
    }

    if (isPendingIdempotencyRecord(existingRecord)) {
      if (
        input.recoverStartedExternalSideEffect &&
        isStalePendingIdempotencyRecord(existingRecord) &&
        pendingIdempotencyBodyHasExternalSideEffectStarted(existingRecord.responseBody)
      ) {
        const recovered = await input.recoverStartedExternalSideEffect(existingRecord);
        if (recovered) {
          const completed = await completeIdempotencyRecord({
            scope,
            key,
            requestHash,
            responseStatusCode: recovered.statusCode,
            responseBody: JSON.stringify(recovered.payload),
            expectedResponseStatusCode: existingRecord.responseStatusCode,
            expectedResponseBody: existingRecord.responseBody,
            expectedUpdatedAt: existingRecord.updatedAt,
          });
          if (completed) {
            sendJsonWithCors(
              input.request,
              input.response,
              recovered.statusCode,
              recovered.payload,
              recovered.headers,
            );
            return recovered.statusCode;
          }

          const replayAfterRecoveryRace = await replayStoredIdempotencyMutation(input);
          return replayAfterRecoveryRace ?? idempotencyInProgress(input.request, input.response);
        }
      }

      const replay = await replayStoredIdempotencyMutation(input);
      if (replay !== null) {
        return replay;
      }

      return idempotencyInProgress(input.request, input.response);
    }

    sendJsonWithCors(
      input.request,
      input.response,
      existingRecord.responseStatusCode,
      parseStoredIdempotencyResponseBody(existingRecord.responseBody),
    );
    return existingRecord.responseStatusCode;
  }

  if (!reserved) {
    return idempotencyInProgress(input.request, input.response);
  }
  if (!reservedResponseBody) {
    return idempotencyInProgress(input.request, input.response);
  }
  let ownedReservationBody = reservedResponseBody;

  const markExternalSideEffectStarted = async (): Promise<void> => {
    const parsed = parsePendingIdempotencyBody(ownedReservationBody);
    const markedResponseBody = buildPendingIdempotencyBody({
      reservationId: typeof parsed?.reservationId === "string" ? parsed.reservationId : undefined,
      reservedAtEpochMs: typeof parsed?.reservedAtEpochMs === "number" ? parsed.reservedAtEpochMs : undefined,
      externalSideEffect: IDEMPOTENCY_EXTERNAL_SIDE_EFFECT_EMAIL_DELIVERY_STARTED,
    });
    const marked = await completeIdempotencyRecord({
      scope,
      key,
      requestHash,
      responseStatusCode: IDEMPOTENCY_PENDING_STATUS_CODE,
      responseBody: markedResponseBody,
      expectedResponseStatusCode: IDEMPOTENCY_PENDING_STATUS_CODE,
      expectedResponseBody: ownedReservationBody,
    });
    if (!marked) {
      throw new ReservedIdempotencyReservationChangedError();
    }
    ownedReservationBody = markedResponseBody;
  };

  let mutation: JsonMutationResult;
  try {
    mutation = await input.execute({
      markExternalSideEffectStarted,
    });
  } catch (error) {
    if (error instanceof ReservedIdempotencyReservationChangedError) {
      const replay = await replayStoredIdempotencyMutation(input);
      return replay ?? idempotencyInProgress(input.request, input.response);
    }

    if (!pendingIdempotencyBodyHasExternalSideEffectStarted(ownedReservationBody)) {
      await deleteIdempotencyRecord({
        scope,
        key,
        requestHash,
        responseStatusCode: IDEMPOTENCY_PENDING_STATUS_CODE,
        responseBody: ownedReservationBody,
      });
    }
    throw error;
  }

  if (isRetryableReservedIdempotencyResult(mutation)) {
    if (!pendingIdempotencyBodyHasExternalSideEffectStarted(ownedReservationBody)) {
      await deleteIdempotencyRecord({
        scope,
        key,
        requestHash,
        responseStatusCode: IDEMPOTENCY_PENDING_STATUS_CODE,
        responseBody: ownedReservationBody,
      });
    }
    sendJsonWithCors(
      input.request,
      input.response,
      mutation.statusCode,
      mutation.payload,
      mutation.headers,
    );
    return mutation.statusCode;
  }

  await completeIdempotencyRecord({
    scope,
    key,
    requestHash,
    responseStatusCode: mutation.statusCode,
    responseBody: JSON.stringify(mutation.payload),
    expectedResponseStatusCode: IDEMPOTENCY_PENDING_STATUS_CODE,
    expectedResponseBody: ownedReservationBody,
  });

  sendJsonWithCors(
    input.request,
    input.response,
    mutation.statusCode,
    mutation.payload,
    mutation.headers,
  );
  return mutation.statusCode;
}

async function waitForIdempotencyRecord(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

async function replayStoredIdempotencyMutation(input: {
  request: IncomingMessage;
  response: ServerResponse;
  idempotencyKey?: string;
  sessionEmail: string;
  method: string;
  route: string;
  requestPayload: unknown;
  repositoryClient?: LocalIdempotencyRepository;
}): Promise<number | null> {
  const repositoryClient = input.repositoryClient ?? repository;
  const idempotencyKeyRaw = input.idempotencyKey ?? readHeaderValue(input.request, "idempotency-key");
  if (!idempotencyKeyRaw) {
    return null;
  }

  const parsedHeader = idempotencyKeyHeaderSchema.safeParse(idempotencyKeyRaw);
  if (!parsedHeader.success) {
    return null;
  }

  const scope = buildIdempotencyScope(input.sessionEmail, input.method, input.route);
  const key = parsedHeader.data;
  const requestHash = buildIdempotencyRequestHash(scope, input.requestPayload);
  let sawPendingRecord = false;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const record = await repositoryClient.getIdempotencyRecord(scope, key);
    if (record) {
      if (record.requestHash !== requestHash) {
        return idempotencyConflict(input.request, input.response);
      }

      if (isPendingIdempotencyRecord(record)) {
        sawPendingRecord = true;
        if (attempt < 2) {
          await waitForIdempotencyRecord();
        }
        continue;
      }

      sendJsonWithCors(
        input.request,
        input.response,
        record.responseStatusCode,
        parseStoredIdempotencyResponseBody(record.responseBody),
      );
      return record.responseStatusCode;
    }

    if (attempt < 2) {
      await waitForIdempotencyRecord();
    }
  }

  return sawPendingRecord ? idempotencyInProgress(input.request, input.response) : null;
}

export async function handleLocalGetGameRoute(input: {
  request: IncomingMessage;
  response: ServerResponse;
  gameId: string;
  sessionEmail: string;
  sessionUserIds?: UserIdCandidate | readonly UserIdCandidate[];
  repositoryClient?: LocalGetGameRouteRepository;
}): Promise<number> {
  const repositoryClient = input.repositoryClient ?? repository;
  const game = await repositoryClient.getGame(input.gameId);
  if (!game) {
    return notFound(input.request, input.response, `Game ${input.gameId} was not found.`);
  }

  const access = await ensureLeagueAccess(
    game.leagueId,
    input.sessionUserIds ?? input.sessionEmail,
    repositoryClient,
  );
  if (!access.allowed) {
    return forbidden(
      input.request,
      input.response,
      "league_access_required",
      `Access to league ${game.leagueId} is required.`,
    );
  }

  const responseGame =
    (await repositoryClient.getGame(input.gameId, {
      consistentRead: true,
      repairLegacyJoinCode: true,
      expectedLeagueId: game.leagueId,
      expectedSeasonId: game.seasonId,
    })) ?? game;

  sendJsonWithCors(input.request, input.response, 200, buildGameResponse(responseGame));
  return 200;
}

export async function handleLocalFinishGameRoute(input: {
  request: IncomingMessage;
  response: ServerResponse;
  method: string;
  route: string;
  gameId: string;
  sessionEmail: string;
  repositoryClient?: LocalFinishGameRouteRepository;
}): Promise<number> {
  const repositoryClient = input.repositoryClient ?? repository;

  try {
    return await executeIdempotentMutation({
      request: input.request,
      response: input.response,
      sessionEmail: input.sessionEmail,
      method: input.method,
      route: input.route,
      requestPayload: {},
      repositoryClient,
      execute: async () => {
        const currentGame = await repositoryClient.getGame(input.gameId);
        if (!currentGame) {
          return {
            statusCode: 404,
            payload: {
              error: "not_found",
              message: `Game ${input.gameId} was not found.`,
            },
          };
        }

        try {
          await ensureGameTeamsForGame(currentGame, repositoryClient, {
            leagueId: currentGame.leagueId,
          });
        } catch (error) {
          if (error instanceof GameMutationStateError) {
            const recovered = await recoverLocalFinishedGameForFinishRoute({
              repositoryClient,
              gameId: input.gameId,
            });
            if (recovered) {
              return recovered;
            }

            return {
              statusCode: 409,
              payload: {
                error: "conflict",
                code: error.code,
                message: error.message,
              },
            };
          }

          throw error;
        }
        let result;
        try {
          result = await repositoryClient.finishGame({ gameId: input.gameId });
        } catch (error) {
          if (error instanceof GameTimerTransitionError) {
            if (error.code === "game_state_changed") {
              const replay = await readStoredIdempotentMutation({
                request: input.request,
                sessionEmail: input.sessionEmail,
                method: input.method,
                route: input.route,
                requestPayload: {},
                repositoryClient,
              });
              if (replay && replay.statusCode >= 200 && replay.statusCode < 300) {
                return replay;
              }

              const recovered = await recoverLocalFinishedGameForFinishRoute({
                repositoryClient,
                gameId: input.gameId,
              });
              if (recovered) {
                return recovered;
              }

              await waitForIdempotencyRecord();
              const replayAfterWait = await readStoredIdempotentMutation({
                request: input.request,
                sessionEmail: input.sessionEmail,
                method: input.method,
                route: input.route,
                requestPayload: {},
                repositoryClient,
              });
              if (replayAfterWait) {
                return replayAfterWait;
              }

              const recoveredAfterWait = await recoverLocalFinishedGameForFinishRoute({
                repositoryClient,
                gameId: input.gameId,
              });
              if (recoveredAfterWait) {
                return recoveredAfterWait;
              }

              let retryFailure: unknown = null;
              try {
                result = await repositoryClient.finishGame({ gameId: input.gameId });
              } catch (retryError) {
                if (
                  retryError instanceof GameTimerTransitionError &&
                  retryError.code === "game_state_changed"
                ) {
                  const recoveredAfterRetry = await recoverLocalFinishedGameForFinishRoute({
                    repositoryClient,
                    gameId: input.gameId,
                  });
                  if (recoveredAfterRetry) {
                    return recoveredAfterRetry;
                  }
                }
                retryFailure = retryError;
              }

              if (retryFailure) {
                throw retryFailure;
              }

              if (replay) {
                return replay;
              }
            }

            if (!result) {
              return {
                statusCode: 409,
                payload: {
                  error: "conflict",
                  code: error.code,
                  message: error.message,
                },
              };
            }
          }

          if (!(error instanceof GameTimerTransitionError)) {
            throw error;
          }

          if (!result) {
            return {
              statusCode: 409,
              payload: {
                error: "conflict",
                code: error.code,
                message: error.message,
              },
            };
          }
        }
        if (!result) {
          return {
            statusCode: 404,
            payload: {
              error: "not_found",
              message: `Game ${input.gameId} was not found.`,
            },
          };
        }

        return {
          statusCode: 200,
          payload: buildGameResponse(result),
        };
      },
    });
  } catch (error) {
    if (error instanceof GameTimerTransitionError) {
      return timerTransitionConflict(input.request, input.response, error);
    }

    throw error;
  }
}

export async function handleLocalUpdateGameTeamRoute(input: {
  request: IncomingMessage;
  response: ServerResponse;
  gameId: string;
  teamId: TeamId;
  repositoryClient?: LocalUpdateGameTeamRouteRepository;
}): Promise<number> {
  const repositoryClient = input.repositoryClient ?? repository;
  const game = await repositoryClient.getGame(input.gameId);
  if (!game) {
    return notFound(input.request, input.response, `Game ${input.gameId} was not found.`);
  }

  let rawBody: Record<string, unknown>;
  try {
    rawBody = await parseJsonBody(input.request);
  } catch {
    return badRequest(input.request, input.response, "Request body must be valid JSON.");
  }

  const parsedBody = upsertTeamRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return badRequest(input.request, input.response, formatSchemaValidationError(parsedBody.error));
  }

  let team;
  try {
    await ensureGameTeamsForGame(game, repositoryClient, {
      leagueId: game.leagueId,
    });
    team = await repositoryClient.createGameTeamOverride({
      gameId: input.gameId,
      teamId: input.teamId,
      name: parsedBody.data.name,
      color: parsedBody.data.color ?? null,
      allowFinished: game.status === "finished",
    });
  } catch (error) {
    if (error instanceof GameMutationStateError) {
      const currentGame = await repositoryClient.getGame(input.gameId);
      if (
        error.code === "game_finished" ||
        (game.status !== "finished" && currentGame?.status === "finished")
      ) {
        return finishedGameTeamOverrideConflict(input.request, input.response, input.gameId);
      }

      sendJsonWithCors(input.request, input.response, 409, {
        error: "conflict",
        code: error.code,
        message: error.message,
      });
      return 409;
    }

    throw error;
  }
  sendJsonWithCors(input.request, input.response, 200, team);
  return 200;
}

export async function handleLocalDeleteGameRoute(input: {
  request: IncomingMessage;
  response: ServerResponse;
  gameId: string;
  sessionEmail: string;
  sessionUserIds?: UserIdCandidate | readonly UserIdCandidate[];
  repositoryClient?: LocalDeleteGameRouteRepository;
}): Promise<number> {
  const repositoryClient = input.repositoryClient ?? repository;
  const game = await repositoryClient.getGame(input.gameId);
  if (!game) {
    return notFound(input.request, input.response, `Game ${input.gameId} was not found.`);
  }

  const isAdmin = await ensureLeagueAdmin(
    game.leagueId,
    input.sessionUserIds ?? input.sessionEmail,
    repositoryClient,
  );
  if (!isAdmin) {
    return forbidden(
      input.request,
      input.response,
      "admin_required",
      `Admin role is required for league ${game.leagueId}.`,
    );
  }

  if (game.status === "finished") {
    return finishedGameDeleteConflict(input.request, input.response, input.gameId);
  }

  const deleted = await repositoryClient.deleteGame(input.gameId);
  if (!deleted) {
    const currentGame = await repositoryClient.getGame(input.gameId);
    if (currentGame?.status === "finished") {
      return finishedGameDeleteConflict(input.request, input.response, input.gameId);
    }
    if (!currentGame) {
      return notFound(input.request, input.response, `Game ${input.gameId} was not found.`);
    }

    sendJsonWithCors(input.request, input.response, 409, {
      error: "conflict",
      code: "game_state_changed",
      message: `Game ${input.gameId} changed before it could be deleted. Reload and try again.`,
    });
    return 409;
  }

  sendNoContentWithCors(input.request, input.response);
  return 204;
}

interface AclGateResult {
  allowed: boolean;
  status: number;
  scope: { leagueId: string; seasonId?: string; sessionId?: string } | null;
}

async function enforceAclIfRequired(
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  route: string,
  session: AuthSessionRecord | null,
): Promise<AclGateResult> {
  if (!session) {
    return {
      allowed: true,
      status: 200,
      scope: null,
    };
  }

  const aclResult = await authorizeProtectedMutation(method, route, sessionUserIds(session), repository);
  if (!aclResult.allowed) {
    sendJsonWithCors(request, response, aclResult.statusCode, aclResult.error);
    return {
      allowed: false,
      status: aclResult.statusCode,
      scope: null,
    };
  }

  return {
    allowed: true,
    status: 200,
    scope: aclResult.scope,
  };
}

async function handleCreateLeague(
  request: IncomingMessage,
  response: ServerResponse,
  session: AuthSessionRecord,
  method: string,
  route: string,
): Promise<number> {
  let rawBody: Record<string, unknown>;

  try {
    rawBody = await parseJsonBody(request);
  } catch {
    return badRequest(request, response, "Request body must be valid JSON.");
  }

  const parsedBody = createLeagueRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return badRequest(request, response, formatSchemaValidationError(parsedBody.error));
  }

  return executeIdempotentMutation({
    request,
    response,
    sessionEmail: session.email,
    method,
    route,
    requestPayload: parsedBody.data,
    execute: async () => {
      const league = await repository.createLeague({
        leagueId: parsedBody.data.leagueId,
        name: parsedBody.data.name,
        slug: parsedBody.data.slug ?? null,
        createdByUserId: session.email,
      });

      return {
        statusCode: 201,
        payload: league,
      };
    },
  });
}

async function handleCreateSeason(
  request: IncomingMessage,
  response: ServerResponse,
  leagueId: string,
  sessionEmail: string,
  method: string,
  route: string,
): Promise<number> {
  let rawBody: Record<string, unknown>;

  try {
    rawBody = await parseJsonBody(request);
  } catch {
    return badRequest(request, response, "Request body must be valid JSON.");
  }

  const parsedBody = createSeasonRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return badRequest(request, response, formatSchemaValidationError(parsedBody.error));
  }

  return executeIdempotentMutation({
    request,
    response,
    sessionEmail,
    method,
    route,
    requestPayload: parsedBody.data,
    execute: async () => {
      const season = await repository.createSeason({
        leagueId,
        seasonId: parsedBody.data.seasonId,
        name: parsedBody.data.name,
        slug: parsedBody.data.slug ?? null,
        startsOn: parsedBody.data.startsOn ?? null,
        endsOn: parsedBody.data.endsOn ?? null,
      });
      await ensureSeasonDefaultTeams(season.seasonId, repository, { leagueId: season.leagueId });

      return {
        statusCode: 201,
        payload: season,
      };
    },
  });
}

async function handleCreateSession(
  request: IncomingMessage,
  response: ServerResponse,
  seasonId: string,
  sessionEmail: string,
  method: string,
  route: string,
  leagueId?: string,
): Promise<number> {
  let rawBody: Record<string, unknown>;

  try {
    rawBody = await parseJsonBody(request);
  } catch {
    return badRequest(request, response, "Request body must be valid JSON.");
  }

  const parsedBody = createSessionRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return badRequest(request, response, formatSchemaValidationError(parsedBody.error));
  }

  return executeIdempotentMutation({
    request,
    response,
    sessionEmail,
    method,
    route,
    requestPayload: parsedBody.data,
    execute: async () => {
      let session: unknown;
      try {
        session = await repository.createSession({
          leagueId,
          seasonId,
          sessionId: parsedBody.data.sessionId,
          sessionDate: parsedBody.data.sessionDate,
        });
      } catch (error) {
        if (error instanceof GameMutationStateError) {
          return {
            statusCode: 409,
            payload: {
              error: "conflict",
              code: error.code,
              message: error.message,
            },
          };
        }

        throw error;
      }

      return {
        statusCode: 201,
        payload: session,
      };
    },
  });
}

async function createGameWithDerivedRecords(input: {
  repositoryClient: LocalCreateGameRouteRepository;
  scope: { leagueId: string; seasonId: string; sessionId: string };
  seasonTeamLeagueId?: string;
  allowExistingGameRecovery: boolean;
  request: {
    gameId: string;
    gameStartTs: string;
    status?: "scheduled" | "live" | "finished";
    thirdLengthMinutes?: ThirdLengthMinutes;
  };
  createRequestHash: string | null;
}) {
  let game;
  let recoveredExistingGame = false;
  try {
    game = await input.repositoryClient.createGame({
      gameId: input.request.gameId,
      createRequestHash: input.createRequestHash,
      leagueId: input.scope.leagueId,
      seasonId: input.scope.seasonId,
      sessionId: input.scope.sessionId,
      status: input.request.status,
      gameStartTs: input.request.gameStartTs,
      thirdLengthMinutes: input.request.thirdLengthMinutes,
      linkSession: true,
    });
  } catch (error) {
    if (!(error instanceof GameAlreadyExistsError)) {
      throw error;
    }
    if (!input.allowExistingGameRecovery) {
      throw error;
    }
    if (!input.createRequestHash) {
      throw error;
    }

    const existingGame = await input.repositoryClient.getGame(input.request.gameId);
    if (
      !existingGame ||
      !existingGameMatchesCreateRequest({
        game: existingGame,
        leagueId: input.scope.leagueId,
        seasonId: input.scope.seasonId,
        sessionId: input.scope.sessionId,
        createRequestHash: input.createRequestHash,
        request: input.request,
      })
    ) {
      throw error;
    }

    game = existingGame;
    recoveredExistingGame = true;
  }

  if (recoveredExistingGame) {
    await input.repositoryClient.createSessionGame({
      sessionId: game.sessionId,
      gameId: game.gameId,
      gameStartTs: game.gameStartTs,
      leagueId: game.leagueId,
      seasonId: game.seasonId,
      requireExistingGame: true,
    });
  }
  await ensureGameTeamsForGame(game, input.repositoryClient, {
    leagueId: input.seasonTeamLeagueId,
  });

  return game;
}

export async function handleLocalCreateGameRoute(input: {
  request: IncomingMessage;
  response: ServerResponse;
  scope: { leagueId: string; seasonId: string; sessionId: string };
  sessionEmail: string;
  method: string;
  route: string;
  repositoryClient?: LocalCreateGameRouteRepository;
}): Promise<number> {
  const repositoryClient = input.repositoryClient ?? repository;
  let rawBody: Record<string, unknown>;

  try {
    rawBody = await parseJsonBody(input.request);
  } catch {
    return badRequest(input.request, input.response, "Request body must be valid JSON.");
  }

  const parsedBody = createGameRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return badRequest(
      input.request,
      input.response,
      formatSchemaValidationError(parsedBody.error),
    );
  }

  try {
    const createRequestHash = buildCreateGameRecoveryRequestHash({
      request: input.request,
      sessionEmail: input.sessionEmail,
      method: input.method,
      route: input.route,
      payload: parsedBody.data,
    });
    return await executeIdempotentMutation({
      request: input.request,
      response: input.response,
      sessionEmail: input.sessionEmail,
      method: input.method,
      route: input.route,
      requestPayload: parsedBody.data,
      repositoryClient,
      execute: async () => {
        const game = await createGameWithDerivedRecords({
          repositoryClient,
          scope: input.scope,
          seasonTeamLeagueId: input.scope.leagueId,
          allowExistingGameRecovery: createRequestHash !== null,
          request: parsedBody.data,
          createRequestHash,
        });

        return {
          statusCode: 201,
          payload: buildGameResponse(game),
        };
      },
    });
  } catch (error) {
    if (error instanceof GameAlreadyExistsError) {
      const replayStatus = await replayStoredIdempotencyMutation({
        request: input.request,
        response: input.response,
        sessionEmail: input.sessionEmail,
        method: input.method,
        route: input.route,
        requestPayload: parsedBody.data,
        repositoryClient,
      });
      if (replayStatus !== null) {
        return replayStatus;
      }

      return gameAlreadyExistsConflict(input.request, input.response, parsedBody.data.gameId);
    }
    if (error instanceof GameJoinCodeCollisionError) {
      const replayStatus = await replayStoredIdempotencyMutation({
        request: input.request,
        response: input.response,
        sessionEmail: input.sessionEmail,
        method: input.method,
        route: input.route,
        requestPayload: parsedBody.data,
        repositoryClient,
      });
      if (replayStatus !== null) {
        return replayStatus;
      }

      return gameJoinCodeCollisionConflict(input.request, input.response);
    }
    if (error instanceof GameMutationStateError) {
      return conflict(input.request, input.response, error.message);
    }

    throw error;
  }
}

async function handleCreateGame(
  request: IncomingMessage,
  response: ServerResponse,
  scope: { leagueId: string; seasonId: string; sessionId: string },
  sessionEmail: string,
  method: string,
  route: string,
): Promise<number> {
  return handleLocalCreateGameRoute({
    request,
    response,
    scope,
    sessionEmail,
    method,
    route,
  });
}

async function handleCreateDevItem(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<number> {
  const body = await parseJsonBody(request);

  if (typeof body.id !== "string" || body.id.length === 0) {
    return badRequest(request, response, "Field `id` is required and must be a non-empty string.");
  }

  const record = {
    id: body.id,
    value: body.value ?? null,
    createdAt: new Date().toISOString(),
  };

  await ddbClient.send(
    new PutItemCommand({
      TableName: TABLE_NAME,
      Item: {
        pk: { S: body.id },
        sk: { S: DEV_ITEM_SK },
        data: { S: JSON.stringify(record) },
      },
    }),
  );

  sendJsonWithCors(request, response, 201, record);
  return 201;
}

async function handleGetDevItem(
  request: IncomingMessage,
  itemId: string,
  response: ServerResponse,
): Promise<number> {
  const output = await ddbClient.send(
    new GetItemCommand({
      TableName: TABLE_NAME,
      Key: {
        pk: { S: itemId },
        sk: { S: DEV_ITEM_SK },
      },
    }),
  );

  if (!output.Item?.data?.S) {
    sendJsonWithCors(request, response, 404, { error: "Not found" });
    return 404;
  }

  sendJsonWithCors(request, response, 200, JSON.parse(output.Item.data.S));
  return 200;
}

async function handleSendDevEmail(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<number> {
  const body = await parseJsonBody(request);

  if (typeof body.to !== "string" || body.to.length === 0) {
    return badRequest(request, response, "Field `to` is required.");
  }

  if (typeof body.subject !== "string" || body.subject.length === 0) {
    return badRequest(request, response, "Field `subject` is required.");
  }

  if (typeof body.body !== "string") {
    return badRequest(request, response, "Field `body` must be a string.");
  }

  const sendResponse = await fetch(FAKE_SES_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      to: body.to,
      from: FAKE_SES_FROM,
      subject: body.subject,
      body: body.body,
    }),
  });

  if (!sendResponse.ok) {
    sendJsonWithCors(request, response, 502, {
      error: "Failed to hand off to fake SES",
      statusCode: sendResponse.status,
    });
    return 502;
  }

  const payload = (await sendResponse.json()) as Record<string, unknown>;
  sendJsonWithCors(request, response, 202, {
    status: "queued",
    messageId: payload.messageId,
  });
  return 202;
}

function handleMagicLinkError(
  request: IncomingMessage,
  error: unknown,
  response: ServerResponse,
): number {
  if (!(error instanceof MagicLinkAuthError)) {
    throw error;
  }

  sendJsonWithCors(request, response, error.statusCode, {
    error: error.code,
    message: error.message,
  }, CLAIM_AUTH_HEADERS);

  return error.statusCode;
}

interface RequestContext {
  requestId: string;
  route: string;
  method: string;
}

async function handleMagicLinkStart(
  request: IncomingMessage,
  response: ServerResponse,
  context: RequestContext,
): Promise<number> {
  if (
    !isMagicLinkStartOriginPermitted(
      context.method,
      context.route,
      request.headers.origin,
      CORS_ALLOWED_ORIGINS,
    )
  ) {
    return forbiddenOrigin(request, response);
  }

  let body: Record<string, unknown>;

  try {
    body = await parseJsonBody(request);
  } catch {
    return badRequest(request, response, "Request body must be valid JSON.");
  }

  if (typeof body.email !== "string") {
    return badRequest(request, response, "Field `email` is required.");
  }

  const email = normalizeMagicLinkEmail(body.email);
  if (!isMagicLinkEmailLike(email)) {
    logMagicLinkEvent({
      requestId: context.requestId,
      route: context.route,
      method: context.method,
      status: 400,
      action: "start",
      outcome: "failure",
      reason: "invalid_email",
      emailHash: hashEmailDiagnostic(email),
    });
    return handleMagicLinkError(
      request,
      new MagicLinkAuthError("invalid_email", 400, "Email must be a valid email address."),
      response,
    );
  }

  const rateLimitDecision = await magicLinkRateLimiter.consumeMagicLinkStart({
    email,
    clientIp: getClientIp(request),
  });
  if (!rateLimitDecision.allowed) {
    logAuthRateLimit({
      requestId: context.requestId,
      route: context.route,
      method: context.method,
      status: 429,
      dimension: rateLimitDecision.dimension,
      retryAfterSeconds: rateLimitDecision.retryAfterSeconds,
    });
    logMagicLinkEvent({
      requestId: context.requestId,
      route: context.route,
      method: context.method,
      status: 429,
      action: "start",
      outcome: "blocked",
      reason: "rate_limited",
      emailHash: hashEmailDiagnostic(email),
    });
    return rateLimited(request, response, rateLimitDecision.retryAfterSeconds);
  }

  try {
    const timeZone = normalizeMagicLinkTimeZone(body.timeZone);
    const claim = Object.hasOwn(body, "playerProof")
      ? await playerClaimStartOptions(repository, body.playerProof, email) : undefined;
    const result = await magicLinkService.start(
      email,
      timeZone ? { ...claim, timeZone } : claim,
    );
    logMagicLinkEvent({
      requestId: context.requestId,
      route: context.route,
      method: context.method,
      status: 202,
      action: "start",
      outcome: "success",
      reason: "sent",
      emailHash: hashEmailDiagnostic(email),
      correlationId: result.messageId ?? undefined,
    });

    sendJsonWithCors(request, response, 202, {
      status: "sent",
      ...(claim ? { playerClaim: true } : {}),
      email: result.email,
      expiresAt: result.expiresAt,
      messageId: result.messageId,
    }, CLAIM_AUTH_HEADERS);

    return 202;
  } catch (failure) {
    const error = Object.hasOwn(body, "playerProof") ? claimMailError(failure) : failure;
    if (error instanceof MagicLinkAuthError) {
      logMagicLinkEvent({
        requestId: context.requestId,
        route: context.route,
        method: context.method,
        status: error.statusCode,
        action: "start",
        outcome: "failure",
        reason: error.code,
        emailHash: hashEmailDiagnostic(email),
      });
    }
    return handleMagicLinkError(request, error, response);
  }
}

export async function handleLocalResendPlayerClaim(request: IncomingMessage, response: ServerResponse): Promise<number> {
  if (!isMagicLinkStartOriginPermitted("POST", RESEND_PLAYER_CLAIM, request.headers.origin, CORS_ALLOWED_ORIGINS)) {
    return forbiddenOrigin(request, response);
  }
  let body: unknown;
  try { body = await parseJsonBody(request); }
  catch { return badRequest(request, response, "Request body must be valid JSON."); }
  try {
    const result = await resendPlayerClaim({ body, clientIp: getClientIp(request),
      repository, magic: magicLinkService, limiter: magicLinkRateLimiter });
    if (result.retryAfterSeconds !== undefined) return rateLimited(request, response, result.retryAfterSeconds);
    sendJsonWithCors(request, response, 202, { status: "sent" }, CLAIM_AUTH_HEADERS);
    return 202;
  } catch (error) {
    return handleMagicLinkError(request, claimMailError(error), response);
  }
}

export async function handleLocalJoinPlayerContextRoute(input: {
  request: IncomingMessage;
  response: ServerResponse;
  session: AuthSessionRecord | null;
  rawJoinCode: string;
  rawQueryString: string;
  playerRepository?: PlayerReadRepository;
}): Promise<number> {
  const headers = { "Cache-Control": "no-store" };
  if (!input.session) {
    sendJsonWithCors(input.request, input.response, 401, {
      error: "unauthorized", message: "Valid session cookie required.",
    }, headers);
    return 401;
  }
  const result = await readJoinPlayerContext(input.playerRepository ?? repository, input.rawJoinCode, input.rawQueryString);
  sendJsonWithCors(input.request, input.response, result.statusCode, result.payload, headers);
  return result.statusCode;
}

export async function handleLocalPlayerProofRoute(input: {
  request: IncomingMessage; response: ServerResponse; method: string; route: string;
  rawQueryString?: string; session: AuthSessionRecord | null; playerRepository?: PlayerProofRepository;
  emailServices?: { repository: LocalIdempotencyRepository & EmailInvitationRepository;
    magic: Pick<MagicLinkService, "start">; limiter: Pick<AuthRateLimiter, "consumeMagicLinkStart"> };
}): Promise<number> {
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
  let body: unknown = {};
  try { if (input.method !== "GET") body = await parseJsonBody(input.request); }
  catch {
    sendJsonWithCors(input.request, input.response, 400, { error: "bad_request", message: "Request body must be valid JSON." }, headers);
    return 400;
  }
  let sentEmailResponse = false;
  const result = await handlePlayerProofRoute({ ...input, body, repository: input.playerRepository ?? repository,
    emailInvitation: async (context, request) => {
      if (!isOriginAllowed(input.request.headers.origin, CORS_ALLOWED_ORIGINS)) {
        return { statusCode: 403, payload: { code: "forbidden_origin" } };
      }
      const session = input.session!;
      const services = input.emailServices ?? { repository, magic: magicLinkService, limiter: magicLinkRateLimiter };
      const email = directedInvitation({ context, request, issuer: sessionSubject(session),
        clientIp: getClientIp(input.request), ...services });
      for (const [name, value] of Object.entries(headers)) input.response.setHeader(name, value);
      const statusCode = await executeReservedIdempotentMutation({ ...input, idempotencyKey: request.requestId,
        sessionEmail: session.email, route: DIRECTED_INVITATION_OPERATION, requestPayload: email.requestPayload,
        repositoryClient: services.repository,
        recoverStartedExternalSideEffect: () => email.recover(),
        execute: ({ markExternalSideEffectStarted }) => email.send(markExternalSideEffectStarted) });
      sentEmailResponse = true;
      return { statusCode, payload: {} };
    } });
  if (!sentEmailResponse) sendJsonWithCors(input.request, input.response, result.statusCode, result.payload,
    { ...headers, ...result.headers });
  return result.statusCode;
}

export async function handleLocalPlayerDirectoryRoute(input: {
  request: IncomingMessage; response: ServerResponse; method: string; route: string;
  rawQueryString?: string; session: AuthSessionRecord | null; playerRepository?: PlayerDirectoryRepository;
}): Promise<number> {
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
  let body: unknown = {};
  try { if (input.method !== "GET" && input.method !== "DELETE") body = await parseJsonBody(input.request); }
  catch {
    sendJsonWithCors(input.request, input.response, 400, { error: "bad_request", message: "Request body must be valid JSON." }, headers);
    return 400;
  }
  const result = await handlePlayerDirectoryRoute({ ...input, body,
    idempotencyKey: readHeaderValue(input.request, "idempotency-key") ?? undefined,
    repository: input.playerRepository ?? repository });
  sendJsonWithCors(input.request, input.response, result.statusCode, result.payload, headers);
  return result.statusCode;
}

/** Bounded streaming input for owner edits. Oversized streams are drained
 * without retaining further chunks; Connection: close prevents request reuse. */
async function readBoundedProfileBody(request: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    const cleanup = () => { request.off("data", data); request.off("end", end); request.off("error", failure); request.off("aborted", aborted); };
    const failure = (error: Error) => { cleanup(); reject(error); };
    const aborted = () => failure(new Error("Request aborted"));
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { cleanup(); chunks.length = 0; request.resume(); reject(new RangeError("Body too large")); return; }
      chunks.push(chunk);
    };
    const end = () => { cleanup(); try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (error) { reject(error); } };
    request.on("data", data); request.on("end", end); request.on("error", failure); request.on("aborted", aborted);
  });
}
export async function handleLocalPlayerPortraitRoute(input: {
  request: IncomingMessage; response: ServerResponse; method: string; route: string;
  rawQueryString?: string; session: AuthSessionRecord | null; playerRepository?: PlayerPortraitRepository;
}): Promise<number> {
  let body: unknown;
  if (["PUT", "DELETE"].includes(input.method) && input.session && process.env.PLAYER_OWNER_EDITING_ENABLED === "true") {
    try { body = await readBoundedProfileBody(input.request, input.method === "PUT" ? PORTRAIT_JSON_BODY_LIMIT : PORTRAIT_DELETE_BODY_LIMIT); }
    catch (error) {
      const status = error instanceof RangeError ? 413 : 400;
      sendJsonWithCors(input.request, input.response, status, { error: status === 413 ? "payload_too_large" : "bad_request",
        message: status === 413 ? "Portrait request body is too large." : "Request body must be valid JSON." }, { ...PORTRAIT_HEADERS, "connection": "close" });
      return status;
    }
  }
  const keys: string[] = [];
  for (let index = 0; index < input.request.rawHeaders.length; index += 2)
    if (input.request.rawHeaders[index].toLowerCase() === "idempotency-key") keys.push(input.request.rawHeaders[index + 1]);
  const result = await handlePlayerPortraitRoute({ ...input, body, idempotencyKey: keys.length === 1 ? keys[0] : undefined,
    repository: input.playerRepository ?? repository });
  if (result.kind === "portrait") {
    input.response.writeHead(200, { ...buildCorsHeaders(input.request.headers.origin, CORS_ALLOWED_ORIGINS), ...PORTRAIT_HEADERS,
      "content-type": "image/png", "content-length": String(result.bytes.byteLength) });
    input.response.end(Buffer.from(result.bytes));
  } else sendJsonWithCors(input.request, input.response, result.statusCode, result.payload, PORTRAIT_HEADERS);
  return result.statusCode;
}

export async function handleLocalOwnerPlayerProfileRoute(input: {
  request: IncomingMessage; response: ServerResponse; method: string; route: string;
  rawQueryString?: string; session: AuthSessionRecord | null; playerRepository?: OwnerPlayerProfileRepository;
}): Promise<number> {
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
  let body: unknown;
  // Do not buffer unauthenticated/disabled requests; the shared handler owns
  // their stable 401/404 response and never invokes a repository method.
  if (input.method === "PATCH" && input.session && process.env.PLAYER_OWNER_EDITING_ENABLED === "true") {
    try { body = await readBoundedProfileBody(input.request, OWNER_PROFILE_BODY_LIMIT); }
    catch (error) {
      const status = error instanceof RangeError ? 413 : 400;
      sendJsonWithCors(input.request, input.response, status, { error: status === 413 ? "payload_too_large" : "bad_request",
        message: status === 413 ? "Request body must be at most 8 KiB." : "Request body must be valid JSON." }, { ...headers, "connection": "close" });
      return status;
    }
  }
  const keys: string[] = [];
  for (let index = 0; index < input.request.rawHeaders.length; index += 2)
    if (input.request.rawHeaders[index].toLowerCase() === "idempotency-key") keys.push(input.request.rawHeaders[index + 1]);
  const result = await handleOwnerPlayerProfileRoute({ ...input, body, idempotencyKey: keys.length === 1 ? keys[0] : undefined,
    repository: input.playerRepository ?? repository });
  sendJsonWithCors(input.request, input.response, result.statusCode, result.payload, headers);
  return result.statusCode;
}

export async function handleLocalPlayerProfileRoute(input: {
  request: IncomingMessage; response: ServerResponse; method: string; route: string;
  rawQueryString?: string; session: AuthSessionRecord | null; playerRepository?: PlayerProfileRepository;
}): Promise<number> {
  const result = await handlePlayerProfileRoute({ ...input, repository: input.playerRepository ?? repository });
  sendJsonWithCors(input.request, input.response, result.statusCode, result.payload,
    { "cache-control": "no-store", "referrer-policy": "no-referrer" });
  return result.statusCode;
}

export async function handleLocalOwnedPlayerJoinRoute(input: {
  request: IncomingMessage; response: ServerResponse; method: string; route: string;
  rawQueryString?: string; session: AuthSessionRecord | null; playerRepository?: OwnedPlayerJoinRepository;
}): Promise<number> {
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
  let body: unknown = {};
  try { if (input.method !== "GET") body = await parseJsonBody(input.request); }
  catch {
    sendJsonWithCors(input.request, input.response, 400, { error: "bad_request", message: "Request body must be valid JSON." }, headers);
    return 400;
  }
  const result = await handleOwnedPlayerJoinRoute({ ...input, body, idempotencyKey: readHeaderValue(input.request, "idempotency-key"),
    repository: input.playerRepository ?? repository });
  sendJsonWithCors(input.request, input.response, result.statusCode, result.payload, headers);
  return result.statusCode;
}

export async function handleLocalPlayerConsolidationRoute(input: {
  request: IncomingMessage; response: ServerResponse; method: string; route: string;
  rawQueryString?: string; session: AuthSessionRecord | null; playerRepository?: PlayerConsolidationRepository;
}): Promise<number> {
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
  let body: unknown = {};
  try { if (input.method !== "GET") body = await parseJsonBody(input.request); }
  catch {
    sendJsonWithCors(input.request, input.response, 400, { error: "bad_request", message: "Request body must be valid JSON." }, headers);
    return 400;
  }
  const result = await handlePlayerConsolidationRoute({ ...input, body, repository: input.playerRepository ?? repository });
  sendJsonWithCors(input.request, input.response, result.statusCode, result.payload, headers);
  return result.statusCode;
}

export async function handleLocalLogoutRoute(input: {
  request: IncomingMessage;
  response: ServerResponse;
  sessionService?: Pick<MagicLinkService, "revokeSession">;
  cookieName?: string;
  cookieSecure?: boolean;
}): Promise<number> {
  const { request, response } = input;
  if (!isStateChangeOriginPermitted("POST", request.headers.origin, CORS_ALLOWED_ORIGINS)) {
    return forbiddenOrigin(request, response);
  }
  const cookieName = input.cookieName ?? SESSION_COOKIE_NAME;
  const headers = { "Cache-Control": "no-store" };
  try {
    const sessionId = getCookieValue(request.headers.cookie, cookieName);
    if (sessionId) {
      await (input.sessionService ?? magicLinkService).revokeSession(sessionId);
    }
    response.writeHead(204, {
      ...buildCorsHeaders(request.headers.origin, CORS_ALLOWED_ORIGINS),
      ...headers,
      "Set-Cookie": buildExpiredSessionCookie(cookieName, input.cookieSecure ?? SESSION_COOKIE_SECURE),
    });
    response.end();
    return 204;
  } catch {
    // Deletion may have committed before response loss. Preserve the credential
    // for idempotent retry and keep diagnostics free of cookie/SDK details.
    sendJsonWithCors(request, response, 503, {
      error: "logout_unavailable",
      message: "Sign out could not be confirmed. Please try again.",
    }, headers);
    return 503;
  }
}

async function handleMagicLinkComplete(
  request: IncomingMessage,
  response: ServerResponse,
  context: RequestContext,
): Promise<number> {
  let body: Record<string, unknown>;

  try {
    body = await parseJsonBody(request);
  } catch {
    return badRequest(request, response, "Request body must be valid JSON.");
  }

  if (typeof body.token !== "string") {
    logMagicLinkEvent({
      requestId: context.requestId,
      route: context.route,
      method: context.method,
      status: 400,
      action: "complete",
      outcome: "failure",
      reason: "missing_token",
    });
    return badRequest(request, response, "Field `token` is required.");
  }

  try {
    const session = await magicLinkService.complete(body.token, {
      currentSession: () => readClaimCookie(() => resolveSessionFromCookie(request.headers.cookie, SESSION_COOKIE_NAME, magicLinkService)),
      replaceAccount: body.replaceAccount === true,
      validatePlayerClaim: validateCompletedClaim(repository),
    });
    logMagicLinkEvent({
      requestId: context.requestId,
      route: context.route,
      method: context.method,
      status: 200,
      action: "complete",
      outcome: "success",
      reason: "authenticated",
      tokenIdHash: hashMagicLinkTokenId(body.token),
    });

    sendJsonWithCors(
      request,
      response,
      200,
      {
        status: "authenticated",
        ...(session.playerClaim ? { claimProofId: session.playerClaim.proofId } : {}),
        session: {
          sessionId: session.sessionId,
          email: session.email,
          createdAt: session.createdAt,
          expiresAt: session.expiresAt,
        },
      },
      {
        ...CLAIM_AUTH_HEADERS,
        "Set-Cookie": buildSessionCookie(
          SESSION_COOKIE_NAME,
          session.sessionId,
          session.expiresAt,
          SESSION_COOKIE_SECURE,
        ),
      },
    );

    return 200;
  } catch (error) {
    if (error instanceof MagicLinkAuthError) {
      logMagicLinkEvent({
        requestId: context.requestId,
        route: context.route,
        method: context.method,
        status: error.statusCode,
        action: "complete",
        outcome: "failure",
        reason: error.code,
        tokenIdHash: hashMagicLinkTokenId(body.token),
      });
    }
    return handleMagicLinkError(request, error, response);
  }
}

export async function handleGetAuthSession(
  request: IncomingMessage,
  response: ServerResponse,
  session: AuthSessionRecord,
): Promise<number> {
  sendJsonWithCors(request, response, 200, {
    authenticated: true,
    session: publicAuthSession(session),
  }, { "Cache-Control": "no-store" });

  return 200;
}

interface AuthGateResult {
  allowed: boolean;
  session: AuthSessionRecord | null;
  status: number;
}

async function enforceSessionIfRequired(
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  route: string,
): Promise<AuthGateResult> {
  if (!isAuthenticatedApiRoute(method, route)) {
    return { allowed: true, session: null, status: 200 };
  }

  const sessionResolution = await resolveSessionFromCookie(
    request.headers.cookie,
    SESSION_COOKIE_NAME,
    magicLinkService,
  );
  if (sessionResolution.failure === "missing_cookie") {
    sendJsonWithCors(request, response, 401, {
      error: "unauthorized",
      message: "Valid session cookie required.",
    }, { "Cache-Control": "no-store" });

    return { allowed: false, session: null, status: 401 };
  }
  if (sessionResolution.failure === "invalid_session") {
    sendJsonWithCors(request, response, 401, {
      error: "unauthorized",
      message: "Session is missing, invalid, or expired.",
    }, { "Cache-Control": "no-store" });

    return { allowed: false, session: null, status: 401 };
  }

  return { allowed: true, session: sessionResolution.session, status: 200 };
}

function getRequestId(request: IncomingMessage): string {
  const header = request.headers["x-request-id"];

  if (Array.isArray(header) && header.length > 0 && header[0].length > 0) {
    return header[0];
  }

  if (typeof header === "string" && header.length > 0) {
    return header;
  }

  return randomUUID();
}

async function start(): Promise<void> {
  await ensureTable();

  const server = createServer(async (request, response) => withRequestPerformance(async () => {
    const requestUrl = new URL(request.url ?? "/", "http://localhost");
    const route = requestUrl.pathname;
    const method = request.method ?? "GET";
    const requestId = getRequestId(request);
    let status = 500;

    try {
      if (method === "OPTIONS" && route.startsWith("/v1/")) {
        status = 204;
        sendNoContentWithCors(request, response);
        return;
      }

      if (isPlayerPortraitRoute(method, route)) for (const [name, value] of Object.entries(PORTRAIT_HEADERS)) response.setHeader(name, value);
      if (!isStateChangeOriginPermitted(method, request.headers.origin, CORS_ALLOWED_ORIGINS)) {
        status = forbiddenOrigin(request, response);
        return;
      }

      const authGate = await enforceSessionIfRequired(request, response, method, route);
      if (!authGate.allowed) {
        status = authGate.status;
        return;
      }

      const aclGate = await enforceAclIfRequired(request, response, method, route, authGate.session);
      if (!aclGate.allowed) {
        status = aclGate.status;
        return;
      }

      if (method === "GET" && route === "/v1/health") {
        status = 200;
        sendJsonWithCors(request, response, status, buildHealthResponse());
        return;
      }

      if (method === "POST" && route === "/v1/dev/items") {
        status = await handleCreateDevItem(request, response);
        return;
      }

      if (method === "GET" && route.startsWith("/v1/dev/items/")) {
        const itemId = route.replace("/v1/dev/items/", "");
        status = await handleGetDevItem(request, itemId, response);
        return;
      }

      if (method === "POST" && route === "/v1/dev/send-email") {
        status = await handleSendDevEmail(request, response);
        return;
      }

      if (method === "POST" && route === "/v1/auth/logout") {
        status = await handleLocalLogoutRoute({ request, response });
        return;
      }

      if (method === "POST" && route === "/v1/auth/magic/start") {
        status = await handleMagicLinkStart(request, response, { requestId, route, method });
        return;
      }

      if (method === "POST" && route === "/v1/auth/magic/complete") {
        status = await handleMagicLinkComplete(request, response, { requestId, route, method });
        return;
      }

      if (method === "POST" && route === RESEND_PLAYER_CLAIM) {
        status = await handleLocalResendPlayerClaim(request, response);
        return;
      }

      const missingJoinCodeMatch = route.match(/^\/v1\/join\/?$/);
      if (method === "POST" && missingJoinCodeMatch) {
        status = joinCodeRequired(request, response);
        return;
      }

      const joinGameMatch = route.match(/^\/v1\/join\/([^/]+)$/);
      if (method === "POST" && joinGameMatch) {
        let joinCode: string;
        try {
          joinCode = normalizeJoinCodePathParam(decodeURIComponent(joinGameMatch[1]));
        } catch {
          status = joinCodeMalformed(request, response);
          return;
        }
        if (joinCode.length === 0) {
          status = joinCodeRequired(request, response);
          return;
        }
        if (!isJoinCodePathParamValid(joinCode)) {
          status = joinCodeInvalidFormat(request, response);
          return;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await parseJsonBody(request);
        } catch {
          status = badRequest(request, response, "Request body must be valid JSON.");
          return;
        }

        const parsedBody = joinGameRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          status = badRequest(request, response, formatSchemaValidationError(parsedBody.error));
          return;
        }

        const parsedIdempotencyKey = parseOptionalIdempotencyKey(
          readHeaderValue(request, "idempotency-key") ?? undefined,
        );
        status = await executeIdempotentMutation({
          request,
          response,
          sessionEmail: PUBLIC_JOIN_IDEMPOTENCY_SUBJECT,
          method,
          route: `/v1/join/${joinCode}`,
          requestPayload: parsedBody.data,
          shouldPersistResponse: shouldPersistPublicJoinMutation,
          execute: async () => {
            if (parsedBody.data.claimProof && !parsedIdempotencyKey) {
              return { statusCode: 400, payload: { error: "bad_request", message: "Idempotency-Key is required when requesting player claim proof." } };
            }
            let joinResult: Awaited<ReturnType<ThreeFcRepository["joinGameByCode"]>>;
            try {
              joinResult = await repository.joinGameByCode({
                joinCode,
                playerId: parsedIdempotencyKey
                  ? buildPublicJoinPlayerId(joinCode, parsedIdempotencyKey)
                  : `player-${randomUUID()}`,
                nickname: parsedBody.data.nickname,
                claimProof: parsedBody.data.claimProof,
              });
            } catch (error) {
              if (error instanceof PlayerProofError) return { statusCode: error.statusCode,
                payload: { error: error.statusCode === 400 ? "bad_request" : "conflict", code: error.code, message: error.message } };
              if (error instanceof GameJoinRegistrationError) {
                if (error.code === "game_finished") {
                  return {
                    statusCode: 409,
                    payload: {
                      error: "conflict",
                      code: "game_finished",
                      message: error.message,
                    },
                  };
                }

                return {
                  statusCode: 409,
                  payload: {
                    error: "conflict",
                    code: "join_state_changed",
                    message: "Game join state changed while registering this player. Reload and try again.",
                  },
                };
              }

              throw error;
            }

            if (!joinResult) {
              return {
                statusCode: 404,
                payload: {
                  error: "not_found",
                  code: "invalid_join_code",
                  message: "Join code was not found.",
                },
              };
            }

            return {
              statusCode: 201,
              payload: {
                gameId: joinResult.game.gameId,
                joinCode: joinResult.game.joinCode,
                player: toPublicPlayer(joinResult.player),
                ...(joinResult.claimProof ? { claimProof: joinResult.claimProof } : {}),
                ...(joinResult.linkingUnavailable ? { linkingUnavailable: true } : {}),
              },
            };
          },
        });
        return;
      }

      const joinPlayerContextMatch = route.match(/^\/v1\/join\/([^/]+)\/player-context$/);
      if (method === "GET" && joinPlayerContextMatch) {
        status = await handleLocalJoinPlayerContextRoute({
          request, response, session: authGate.session,
          rawJoinCode: joinPlayerContextMatch[1], rawQueryString: requestUrl.search.slice(1),
        });
        return;
      }

      if (
        authGate.session &&
        method === "GET" &&
        route === "/v1/leagues"
      ) {
        const page = await handleHomeLeaguePage({ rawQueryString: requestUrl.search.slice(1), session: authGate.session, repository });
        if (page) { status = page.statusCode; response.setHeader("Cache-Control", "no-store"); sendJsonWithCors(request, response, status, page.payload); return; }
        const payload = await listLeaguesForSession(authGate.session);
        status = 200;
        sendJsonWithCors(request, response, status, payload);
        return;
      }

      if (method === "POST" && route === "/v1/leagues") {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        status = await handleCreateLeague(request, response, authGate.session, method, route);
        return;
      }

      const getLeagueMatch = route.match(/^\/v1\/leagues\/([^/]+)$/);
      if (method === "GET" && getLeagueMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const leagueId = decodeURIComponent(getLeagueMatch[1]);
        const access = await ensureLeagueAccess(leagueId, sessionUserIds(authGate.session));
        if (!access.allowed) {
          status = forbidden(
            request,
            response,
            "league_access_required",
            `Access to league ${leagueId} is required.`,
          );
          return;
        }

        const league = await repository.getLeague(leagueId);
        if (!league) {
          status = notFound(request, response, `League ${leagueId} was not found.`);
          return;
        }

        status = 200;
        sendJsonWithCors(request, response, status, {
          ...league,
          access: {
            role: access.role,
          },
        });
        return;
      }

      const grantLeagueAccessMatch = route.match(/^\/v1\/leagues\/([^/]+)\/access$/);
      if (method === "POST" && grantLeagueAccessMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const leagueId = decodeURIComponent(grantLeagueAccessMatch[1]);
        const league = await repository.getLeague(leagueId);
        if (!league) {
          status = notFound(request, response, `League ${leagueId} was not found.`);
          return;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await parseJsonBody(request);
        } catch {
          status = badRequest(request, response, "Request body must be valid JSON.");
          return;
        }

        const parsedBody = grantLeagueAccessRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          status = badRequest(request, response, formatSchemaValidationError(parsedBody.error));
          return;
        }

        const accessGrant = await repository.grantLeagueAccess({
          leagueId,
          userId: parsedBody.data.userId,
          role: parsedBody.data.role,
          grantedByUserId: authGate.session.email,
        });
        status = 200;
        sendJsonWithCors(request, response, status, accessGrant);
        return;
      }

      const createLeagueOrganiserInviteMatch = route.match(
        /^\/v1\/leagues\/([^/]+)\/organiser-invites$/,
      );
      if (method === "POST" && createLeagueOrganiserInviteMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const session = authGate.session;
        const leagueId = decodeURIComponent(createLeagueOrganiserInviteMatch[1]);
        const league = await repository.getLeague(leagueId);
        if (!league) {
          status = notFound(request, response, `League ${leagueId} was not found.`);
          return;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await parseJsonBody(request);
        } catch {
          status = badRequest(request, response, "Request body must be valid JSON.");
          return;
        }

        const parsedBody = createLeagueOrganiserInviteRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          status = badRequest(request, response, formatSchemaValidationError(parsedBody.error));
          return;
        }

        const inviteEmail =
          typeof parsedBody.data.email === "string" && parsedBody.data.email.trim().length > 0
            ? normalizeMagicLinkEmail(parsedBody.data.email)
            : null;
        if (inviteEmail && !isMagicLinkEmailLike(inviteEmail)) {
          status = handleMagicLinkError(
            request,
            new MagicLinkAuthError("invalid_email", 400, "Email must be a valid email address."),
            response,
          );
          return;
        }

        const createdByUserId = sessionSubject(session);
        const inviteKind: LeagueInviteRecord["kind"] = inviteEmail ? "email" : "share";
        const inviteCode = inviteEmail
          ? buildOrganiserInviteIdempotencyCode({
              request,
              sessionEmail: session.email,
              method,
              route,
            })
          : null;
        const recoverStartedExternalSideEffect = inviteEmail && inviteCode
          ? async (): Promise<JsonMutationResult | null> => {
              const existingInvite = await repository.getLeagueOrganiserInvite(inviteCode);
              if (
                !existingInvite ||
                !isMatchingRecoveredOrganiserInvite({
                  invite: existingInvite,
                  leagueId,
                  email: inviteEmail,
                  createdByUserId,
                  kind: inviteKind,
                })
              ) {
                return null;
              }

              logMagicLinkEvent({
                requestId,
                route,
                method,
                status: 202,
                action: "organiser_invite_start",
                outcome: "unknown",
                reason: "stale_started_recovered",
                emailHash: hashEmailDiagnostic(inviteEmail),
              });

              return {
                statusCode: 202,
                payload: buildOrganiserInviteResponse(
                  existingInvite,
                  PUBLIC_APP_BASE_URL,
                  {
                    status: "unknown",
                    email: inviteEmail,
                    expiresAt: null,
                    messageId: null,
                    message: "Email delivery could not be confirmed. Share the invite link manually.",
                  },
                ),
              };
            }
          : undefined;

        status = await executeReservedIdempotentMutation({
          request,
          response,
          sessionEmail: session.email,
          method,
          route,
          requestPayload: { email: inviteEmail },
          ...(recoverStartedExternalSideEffect ? { recoverStartedExternalSideEffect } : {}),
          execute: async ({ markExternalSideEffectStarted }) => {
            if (inviteEmail) {
              const rateLimitDecision = await magicLinkRateLimiter.consumeMagicLinkStart({
                email: inviteEmail,
                clientIp: getClientIp(request),
              });
              if (!rateLimitDecision.allowed) {
                logAuthRateLimit({
                  requestId,
                  route,
                  method,
                  status: 429,
                  dimension: rateLimitDecision.dimension,
                  retryAfterSeconds: rateLimitDecision.retryAfterSeconds,
                });
                return rateLimitedMutationResult(rateLimitDecision.retryAfterSeconds);
              }
            }

            let invite: LeagueInviteRecord;
            try {
              invite = await createOrRecoverLeagueOrganiserInvite({
                leagueId,
                email: inviteEmail,
                createdByUserId,
                inviteCode,
                kind: inviteKind,
              });
            } catch (error) {
              if (error instanceof LeagueInviteCodeCollisionError) {
                return {
                  statusCode: 409,
                  payload: {
                    error: "conflict",
                    code: "invite_code_collision",
                    message: error.message,
                  },
                };
              }

              throw error;
            }

            const invitePath = buildOrganiserInvitePath(invite.inviteCode);
            let responseStatusCode = 201;
            let emailDelivery: OrganiserInviteEmailDeliveryResponse | null = null;
            if (inviteEmail) {
              await markExternalSideEffectStarted();
              try {
                const delivery = await magicLinkService.start(inviteEmail, {
                  returnTo: invitePath,
                  subject: `You're invited to organise ${league.name} on 3FC`,
                  introLines: [
                    `You have been invited to help organise ${league.name} on 3FC.`,
                  ],
                });
                emailDelivery = {
                  status: "sent",
                  email: delivery.email,
                  expiresAt: delivery.expiresAt,
                  messageId: delivery.messageId,
                };
                logMagicLinkEvent({
                  requestId,
                  route,
                  method,
                  status: responseStatusCode,
                  action: "organiser_invite_start",
                  outcome: "success",
                  reason: "sent",
                  emailHash: hashEmailDiagnostic(inviteEmail),
                  correlationId: delivery.messageId ?? undefined,
                });
              } catch {
                responseStatusCode = 202;
                emailDelivery = {
                  status: "unknown",
                  email: inviteEmail,
                  expiresAt: null,
                  messageId: null,
                  message: "Email delivery could not be confirmed. Share the invite link manually.",
                };
                logMagicLinkEvent({
                  requestId,
                  route,
                  method,
                  status: responseStatusCode,
                  action: "organiser_invite_start",
                  outcome: "unknown",
                  reason: "delivery_unconfirmed",
                  emailHash: hashEmailDiagnostic(inviteEmail),
                });
              }
            }

            return {
              statusCode: responseStatusCode,
              payload: buildOrganiserInviteResponse(
                invite,
                PUBLIC_APP_BASE_URL,
                emailDelivery,
              ),
            };
          },
        });
        return;
      }

      const acceptLeagueOrganiserInviteMatch = route.match(/^\/v1\/invites\/([^/]+)\/accept$/);
      if (method === "POST" && acceptLeagueOrganiserInviteMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await parseJsonBody(request);
        } catch {
          status = badRequest(request, response, "Request body must be valid JSON.");
          return;
        }

        const parsedBody = acceptLeagueOrganiserInviteRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          status = badRequest(request, response, formatSchemaValidationError(parsedBody.error));
          return;
        }

        try {
          const result = await repository.acceptLeagueOrganiserInvite({
            inviteCode: decodeURIComponent(acceptLeagueOrganiserInviteMatch[1]),
            userId: sessionSubject(authGate.session),
            email: authGate.session.email,
          });
          if (!result) {
            status = notFound(request, response, "Organiser invite was not found.");
            return;
          }

          status = 200;
          sendJsonWithCors(request, response, status, {
            ...result,
            inviteLink: buildAppUrl(PUBLIC_APP_BASE_URL, buildOrganiserInvitePath(result.invite.inviteCode)),
          });
          return;
        } catch (error) {
          if (error instanceof LeagueInviteError) {
            status = sendLeagueInviteError(request, response, error);
            return;
          }

          throw error;
        }
      }

      const createSeasonMatch = route.match(/^\/v1\/leagues\/([^/]+)\/seasons$/);
      if (method === "POST" && createSeasonMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        status = await handleCreateSeason(
          request,
          response,
          aclGate.scope?.leagueId ?? decodeURIComponent(createSeasonMatch[1]),
          authGate.session.email,
          method,
          route,
        );
        return;
      }

      const listSeasonsMatch = route.match(/^\/v1\/leagues\/([^/]+)\/seasons$/);
      if (method === "GET" && listSeasonsMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const leagueId = decodeURIComponent(listSeasonsMatch[1]);
        const access = await ensureLeagueAccess(leagueId, sessionUserIds(authGate.session));
        if (!access.allowed) {
          status = forbidden(
            request,
            response,
            "league_access_required",
            `Access to league ${leagueId} is required.`,
          );
          return;
        }

        const seasons = await repository.listSeasonsForLeague(leagueId);
        status = 200;
        sendJsonWithCors(request, response, status, {
          seasons,
        });
        return;
      }

      const getLeagueSeasonMatch = route.match(/^\/v1\/leagues\/([^/]+)\/seasons\/([^/]+)$/);
      if (method === "GET" && getLeagueSeasonMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const leagueId = decodeURIComponent(getLeagueSeasonMatch[1]);
        const seasonId = decodeURIComponent(getLeagueSeasonMatch[2]);
        const access = await ensureLeagueAccess(leagueId, sessionUserIds(authGate.session));
        if (!access.allowed) {
          status = forbidden(
            request,
            response,
            "league_access_required",
            `Access to league ${leagueId} is required.`,
          );
          return;
        }

        const season = await repository.getSeasonForLeague(leagueId, seasonId, {
          consistentRead: true,
        });
        if (!season) {
          status = notFound(request, response, `Season ${seasonId} was not found.`);
          return;
        }

        status = 200;
        sendJsonWithCors(request, response, status, season);
        return;
      }

      const listLeagueSeasonGamesMatch = route.match(/^\/v1\/leagues\/([^/]+)\/seasons\/([^/]+)\/games$/);
      if (method === "GET" && listLeagueSeasonGamesMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const leagueId = decodeURIComponent(listLeagueSeasonGamesMatch[1]);
        const seasonId = decodeURIComponent(listLeagueSeasonGamesMatch[2]);
        const access = await ensureLeagueAccess(leagueId, sessionUserIds(authGate.session));
        if (!access.allowed) {
          status = forbidden(
            request,
            response,
            "league_access_required",
            `Access to league ${leagueId} is required.`,
          );
          return;
        }

        const season = await repository.getSeasonForLeague(leagueId, seasonId, {
          consistentRead: true,
        });
        if (!season) {
          status = notFound(request, response, `Season ${seasonId} was not found.`);
          return;
        }

        const games = await repository.listGamesForSeason(seasonId, { leagueId });
        const gamesWithUsableJoinCodes = await Promise.all(
          games.map(async (game) => {
            const refreshedGame = await repository.getGame(game.gameId, {
              consistentRead: true,
              repairLegacyJoinCode: true,
              expectedLeagueId: leagueId,
              expectedSeasonId: seasonId,
            });
            if (
              !refreshedGame ||
              refreshedGame.leagueId !== leagueId ||
              refreshedGame.seasonId !== seasonId
            ) {
              return game;
            }

            return refreshedGame;
          }),
        );
        status = 200;
        sendJsonWithCors(request, response, status, {
          games: gamesWithUsableJoinCodes.map((game) => buildGameResponse(game)),
        });
        return;
      }

      const deleteLeagueMatch = route.match(/^\/v1\/leagues\/([^/]+)$/);
      if (method === "DELETE" && deleteLeagueMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const leagueId = decodeURIComponent(deleteLeagueMatch[1]);
        let deletionBody: Record<string, unknown>;
        try { deletionBody = await parseJsonBody(request); } catch {
          status = badRequest(request, response, "Request body must be valid JSON."); return;
        }
        if (!deletionBody || Array.isArray(deletionBody) || typeof deletionBody !== "object") {
          status = badRequest(request, response, "Request body must be an object."); return;
        }
        if (deletionBody.expectedAccountId !== undefined && deletionBody.expectedAccountId !== sessionSubject(authGate.session)) {
          status = forbidden(request, response, "account_changed", "Your sign-in changed. Reload before retrying."); return;
        }
        const isAdmin = await ensureLeagueAdmin(leagueId, sessionUserIds(authGate.session));
        const canResume = await repository.canResumeLeagueDeletion(leagueId, sessionUserIds(authGate.session));
        if (!isAdmin && !canResume) {
          status = forbidden(
            request,
            response,
            "admin_required",
            `Admin role is required for league ${leagueId}.`,
          );
          return;
        }

        try {
          const deleted = await repository.deleteLeague(leagueId, sessionUserIds(authGate.session));
          if (!deleted) {
            status = notFound(request, response, `League ${leagueId} was not found.`);
            return;
          }
        } catch (error) {
          if (error instanceof Error && /Cannot delete league/.test(error.message)) {
            status = conflict(request, response, error.message);
            return;
          }

          throw error;
        }

        status = 204;
        sendNoContentWithCors(request, response);
        return;
      }

      const createLeagueSeasonSessionMatch = route.match(/^\/v1\/leagues\/([^/]+)\/seasons\/([^/]+)\/sessions$/);
      if (method === "POST" && createLeagueSeasonSessionMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const leagueId = decodeURIComponent(createLeagueSeasonSessionMatch[1]);
        const seasonId = decodeURIComponent(createLeagueSeasonSessionMatch[2]);
        const isAdmin = await ensureLeagueAdmin(leagueId, sessionUserIds(authGate.session));
        if (!isAdmin) {
          status = forbidden(
            request,
            response,
            "admin_required",
            `Admin role is required for league ${leagueId}.`,
          );
          return;
        }

        const season = await repository.getSeasonForLeague(leagueId, seasonId, {
          consistentRead: true,
        });
        if (!season) {
          status = notFound(request, response, `Season ${seasonId} was not found.`);
          return;
        }

        status = await handleCreateSession(
          request,
          response,
          seasonId,
          authGate.session.email,
          method,
          route,
          leagueId,
        );
        return;
      }

      const createSessionMatch = route.match(/^\/v1\/seasons\/([^/]+)\/sessions$/);
      if (method === "POST" && createSessionMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        status = await handleCreateSession(
          request,
          response,
          aclGate.scope?.seasonId ?? decodeURIComponent(createSessionMatch[1]),
          authGate.session.email,
          method,
          route,
        );
        return;
      }

      const getSeasonMatch = route.match(/^\/v1\/seasons\/([^/]+)$/);
      if (method === "GET" && getSeasonMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const seasonId = decodeURIComponent(getSeasonMatch[1]);
        const season = await repository.getSeason(seasonId);
        if (!season) {
          status = notFound(request, response, `Season ${seasonId} was not found.`);
          return;
        }

        const access = await ensureLeagueAccess(season.leagueId, sessionUserIds(authGate.session));
        if (!access.allowed) {
          status = forbidden(
            request,
            response,
            "league_access_required",
            `Access to league ${season.leagueId} is required.`,
          );
          return;
        }

        status = 200;
        sendJsonWithCors(request, response, status, season);
        return;
      }

      const listSeasonGamesMatch = route.match(/^\/v1\/seasons\/([^/]+)\/games$/);
      if (method === "GET" && listSeasonGamesMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const seasonId = decodeURIComponent(listSeasonGamesMatch[1]);
        const season = await repository.getSeason(seasonId);
        if (!season) {
          status = notFound(request, response, `Season ${seasonId} was not found.`);
          return;
        }

        const access = await ensureLeagueAccess(season.leagueId, sessionUserIds(authGate.session));
        if (!access.allowed) {
          status = forbidden(
            request,
            response,
            "league_access_required",
            `Access to league ${season.leagueId} is required.`,
          );
          return;
        }

        const games = await repository.listGamesForSeason(seasonId, {
          leagueId: season.leagueId,
        });
        const gamesWithUsableJoinCodes = await Promise.all(
          games.map(async (game) => {
            const refreshedGame = await repository.getGame(game.gameId, {
              consistentRead: true,
              repairLegacyJoinCode: true,
              expectedLeagueId: season.leagueId,
              expectedSeasonId: seasonId,
            });
            if (
              !refreshedGame ||
              refreshedGame.leagueId !== season.leagueId ||
              refreshedGame.seasonId !== seasonId
            ) {
              return game;
            }

            return refreshedGame;
          }),
        );
        status = 200;
        sendJsonWithCors(request, response, status, {
          games: gamesWithUsableJoinCodes.map((game) => buildGameResponse(game)),
        });
        return;
      }

      const listSeasonTeamsMatch = route.match(/^\/v1\/seasons\/([^/]+)\/teams$/);
      if (method === "GET" && listSeasonTeamsMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const seasonId = decodeURIComponent(listSeasonTeamsMatch[1]);
        const season = await repository.getSeason(seasonId);
        if (!season) {
          status = notFound(request, response, `Season ${seasonId} was not found.`);
          return;
        }

        const access = await ensureLeagueAccess(season.leagueId, sessionUserIds(authGate.session));
        if (!access.allowed) {
          status = forbidden(
            request,
            response,
            "league_access_required",
            `Access to league ${season.leagueId} is required.`,
          );
          return;
        }

        const teams = await readSeasonTeams(season);
        status = 200;
        sendJsonWithCors(request, response, status, {
          teams,
        });
        return;
      }

      const updateSeasonTeamMatch = route.match(/^\/v1\/seasons\/([^/]+)\/teams\/([^/]+)$/);
      if (method === "PUT" && updateSeasonTeamMatch) {
        const seasonId = decodeURIComponent(updateSeasonTeamMatch[1]);
        const teamId = parseTeamId(decodeURIComponent(updateSeasonTeamMatch[2]));
        if (!teamId) {
          status = badRequest(request, response, "Team ID must be red, blue, or yellow.");
          return;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await parseJsonBody(request);
        } catch {
          status = badRequest(request, response, "Request body must be valid JSON.");
          return;
        }

        const parsedBody = upsertTeamRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          status = badRequest(request, response, formatSchemaValidationError(parsedBody.error));
          return;
        }

        let team;
        try {
          await ensureSeasonDefaultTeams(seasonId);
          team = await repository.createTeam({
            seasonId,
            teamId,
            name: parsedBody.data.name,
            color: parsedBody.data.color ?? null,
          });
        } catch (error) {
          if (error instanceof GameMutationStateError) {
            status = conflict(request, response, error.message);
            return;
          }

          throw error;
        }
        status = 200;
        sendJsonWithCors(request, response, status, team);
        return;
      }

      const deleteLeagueSeasonMatch = route.match(/^\/v1\/leagues\/([^/]+)\/seasons\/([^/]+)$/);
      if (method === "DELETE" && deleteLeagueSeasonMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const leagueId = decodeURIComponent(deleteLeagueSeasonMatch[1]);
        const seasonId = decodeURIComponent(deleteLeagueSeasonMatch[2]);
        const isAdmin = await ensureLeagueAdmin(leagueId, sessionUserIds(authGate.session));
        if (!isAdmin) {
          status = forbidden(
            request,
            response,
            "admin_required",
            `Admin role is required for league ${leagueId}.`,
          );
          return;
        }

        try {
          const deleted = await repository.deleteSeason(seasonId, { leagueId });
          if (!deleted) {
            status = notFound(request, response, `Season ${seasonId} was not found.`);
            return;
          }
        } catch (error) {
          if (error instanceof Error && /Cannot delete season/.test(error.message)) {
            status = conflict(request, response, error.message);
            return;
          }

          throw error;
        }

        status = 204;
        sendNoContentWithCors(request, response);
        return;
      }

      const deleteSeasonMatch = route.match(/^\/v1\/seasons\/([^/]+)$/);
      if (method === "DELETE" && deleteSeasonMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const seasonId = decodeURIComponent(deleteSeasonMatch[1]);
        const season = await repository.getSeason(seasonId);
        if (!season) {
          status = notFound(request, response, `Season ${seasonId} was not found.`);
          return;
        }

        const isAdmin = await ensureLeagueAdmin(season.leagueId, sessionUserIds(authGate.session));
        if (!isAdmin) {
          status = forbidden(
            request,
            response,
            "admin_required",
            `Admin role is required for league ${season.leagueId}.`,
          );
          return;
        }

        try {
          await repository.deleteSeason(seasonId);
        } catch (error) {
          if (error instanceof Error && /Cannot delete season/.test(error.message)) {
            status = conflict(request, response, error.message);
            return;
          }

          throw error;
        }

        status = 204;
        sendNoContentWithCors(request, response);
        return;
      }

      const createLeagueSeasonSessionGameMatch = route.match(
        /^\/v1\/leagues\/([^/]+)\/seasons\/([^/]+)\/sessions\/([^/]+)\/games$/,
      );
      if (method === "POST" && createLeagueSeasonSessionGameMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const leagueId = decodeURIComponent(createLeagueSeasonSessionGameMatch[1]);
        const seasonId = decodeURIComponent(createLeagueSeasonSessionGameMatch[2]);
        const sessionId = decodeURIComponent(createLeagueSeasonSessionGameMatch[3]);
        const isAdmin = await ensureLeagueAdmin(leagueId, sessionUserIds(authGate.session));
        if (!isAdmin) {
          status = forbidden(
            request,
            response,
            "admin_required",
            `Admin role is required for league ${leagueId}.`,
          );
          return;
        }

        const season = await repository.getSeasonForLeague(leagueId, seasonId, {
          consistentRead: true,
        });
        if (!season) {
          status = notFound(request, response, `Season ${seasonId} was not found.`);
          return;
        }

        const session = await repository.getSessionForSeason(seasonId, sessionId, {
          leagueId,
        });
        if (!session) {
          status = notFound(request, response, `Session ${sessionId} was not found.`);
          return;
        }

        status = await handleCreateGame(request, response, {
          leagueId,
          seasonId,
          sessionId,
        }, authGate.session.email, method, route);
        return;
      }

      if (method === "POST" && /^\/v1\/sessions\/[^/]+\/games$/.test(route)) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        if (!aclGate.scope?.leagueId || !aclGate.scope?.seasonId || !aclGate.scope?.sessionId) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "ACL scope should be available for create game route.",
          });
          return;
        }

        status = await handleCreateGame(request, response, {
          leagueId: aclGate.scope.leagueId,
          seasonId: aclGate.scope.seasonId,
          sessionId: aclGate.scope.sessionId,
        }, authGate.session.email, method, route);
        return;
      }

      const getGameMatch = route.match(/^\/v1\/games\/([^/]+)$/);
      if (method === "GET" && getGameMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        status = await handleLocalGetGameRoute({
          request,
          response,
          gameId: decodeURIComponent(getGameMatch[1]),
          sessionEmail: authGate.session.email,
          sessionUserIds: sessionUserIds(authGate.session),
        });
        return;
      }

      const startThirdMatch = route.match(/^\/v1\/games\/([^/]+)\/thirds\/([^/]*)\/start$/);
      if (method === "POST" && startThirdMatch) {
        const gameId = decodeURIComponent(startThirdMatch[1]);
        const third = parseThirdRouteParam(decodeURIComponent(startThirdMatch[2]));
        if (!third) {
          status = badRequest(request, response, "Third must be 1, 2, or 3.");
          return;
        }

        let updated;
        try {
          updated = await repository.startGameThird({ gameId, third });
        } catch (error) {
          if (error instanceof GameTimerTransitionError) {
            status = timerTransitionConflict(request, response, error);
            return;
          }

          throw error;
        }

        if (!updated) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        status = 200;
        sendJsonWithCors(request, response, status, buildGameResponse(updated));
        return;
      }

      const runningThirdMatch = route.match(/^\/v1\/games\/([^/]+)\/thirds\/([^/]*)\/(finish|pause|resume)$/);
      if (method === "POST" && runningThirdMatch) {
        const gameId = decodeURIComponent(runningThirdMatch[1]);
        const third = parseThirdRouteParam(decodeURIComponent(runningThirdMatch[2]));
        const action = runningThirdMatch[3] as "finish" | "pause" | "resume";
        const expectedVersion = expectedClockVersion(requestUrl.searchParams, action);
        if (expectedVersion === null) {
          status = badRequest(request, response, "Invalid or missing expectedVersion.");
          return;
        }
        if (!third) {
          status = badRequest(request, response, "Third must be 1, 2, or 3.");
          return;
        }

        let updated;
        try {
          const input = { gameId, third, expectedVersion };
          updated = action === "finish" ? await repository.finishGameThird(input)
            : await repository.changeRunningThird(input, action);
        } catch (error) {
          if (error instanceof GameTimerTransitionError) {
            status = timerTransitionConflict(request, response, error);
            return;
          }

          throw error;
        }

        if (!updated) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        status = 200;
        sendJsonWithCors(request, response, status, buildGameResponse(updated));
        return;
      }

      const finishGameMatch = route.match(/^\/v1\/games\/([^/]+)\/finish$/);
      if (method === "POST" && finishGameMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const gameId = decodeURIComponent(finishGameMatch[1]);
        const sessionEmail = authGate.session.email;

        status = await handleLocalFinishGameRoute({
          request,
          response,
          method,
          route,
          gameId,
          sessionEmail,
        });
        return;
      }

      const createGoalMatch = route.match(/^\/v1\/games\/([^/]+)\/goals$/);
      if (method === "POST" && createGoalMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const gameId = decodeURIComponent(createGoalMatch[1]);
        const game = await repository.getGame(gameId);
        if (!game) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await parseJsonBody(request);
        } catch {
          status = badRequest(request, response, "Request body must be valid JSON.");
          return;
        }

        const parsedBody = createGoalRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          status = badRequest(request, response, formatSchemaValidationError(parsedBody.error));
          return;
        }

        try {
          const sessionEmail = authGate.session.email;
          const authUserIds = sessionUserIds(authGate.session);
          status = await executeIdempotentMutation({
            request,
            response,
            sessionEmail,
            method,
            route,
            requestPayload: parsedBody.data,
            execute: async () => {
              const currentGame = await repository.getGame(gameId, { consistentRead: true });
              if (!currentGame) {
                return {
                  statusCode: 404,
                  payload: {
                    error: "not_found",
                    message: `Game ${gameId} was not found.`,
                  },
                };
              }

              const allowFinished = currentGame.status === "finished";
              if (currentGame.status === "finished") {
                const finishedBlock = await buildFinishedGameMutationBlock(
                  currentGame,
                  authUserIds,
                );
                if (finishedBlock) {
                  return finishedBlock;
                }
              }

              checkGoalClock(currentGame, parsedBody.data.clock);
              await ensureGameTeamsForGame(currentGame, repository, {
                allowFinished,
                leagueId: currentGame.leagueId,
              });
              const result = await repository.createGoal({
                gameId,
                eventId: buildGoalEventId({
                  request,
                  sessionEmail,
                  method,
                  route,
                }),
                actorUserId: sessionEmail,
                clock: parsedBody.data.clock,
                scoringTeamId: parsedBody.data.scoringTeamId,
                concedingTeamId: parsedBody.data.concedingTeamId,
                scorerPlayerId: parsedBody.data.scorerPlayerId,
                assistPlayerIds: parsedBody.data.assistPlayerIds,
                ownGoal: parsedBody.data.ownGoal,
                allowFinished,
              });

              if (!result) {
                return {
                  statusCode: 404,
                  payload: {
                    error: "not_found",
                    message: `Game ${gameId} was not found.`,
                  },
                };
              }

              return {
                statusCode: 201,
                payload: result,
              };
            },
          });
        } catch (error) {
          if (error instanceof GoalCreationError) {
            status = goalCreationError(request, response, error);
            return;
          }

          throw error;
        }
        return;
      }

      const updateGoalMatch = route.match(/^\/v1\/games\/([^/]+)\/goals\/([^/]+)$/);
      if (method === "PATCH" && updateGoalMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const gameId = decodeURIComponent(updateGoalMatch[1]);
        const eventId = decodeURIComponent(updateGoalMatch[2]);
        const game = await repository.getGame(gameId);
        if (!game) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await parseJsonBody(request);
        } catch {
          status = badRequest(request, response, "Request body must be valid JSON.");
          return;
        }

        const parsedBody = updateGoalRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          status = badRequest(request, response, formatSchemaValidationError(parsedBody.error));
          return;
        }

        try {
          const sessionEmail = authGate.session.email;
          const authUserIds = sessionUserIds(authGate.session);
          const correctionOperation = buildGoalCorrectionOperation({
            request,
            sessionEmail,
            method,
            route,
            requestPayload: parsedBody.data,
          });
          status = await executeIdempotentMutation({
            request,
            response,
            sessionEmail,
            method,
            route,
            requestPayload: parsedBody.data,
            execute: async () => {
              const currentGame = await repository.getGame(gameId);
              if (!currentGame) {
                return {
                  statusCode: 404,
                  payload: {
                    error: "not_found",
                    message: `Game ${gameId} was not found.`,
                  },
                };
              }

              const finishedBlock = await buildFinishedGameMutationBlock(
                currentGame,
                authUserIds,
              );
              if (finishedBlock) {
                return {
                  statusCode: finishedBlock.statusCode,
                  payload: finishedBlock.payload,
                };
              }

              const result = await repository.updateGoal({
                gameId,
                eventId,
                actorUserId: sessionEmail,
                operationId: correctionOperation?.operationId,
                operationRequestHash: correctionOperation?.operationRequestHash,
                allowFinished: currentGame.status === "finished",
                ...parsedBody.data,
              });

              if (!result) {
                return {
                  statusCode: 404,
                  payload: {
                    error: "not_found",
                    message: `Goal ${eventId} was not found for game ${gameId}.`,
                  },
                };
              }

              return {
                statusCode: 200,
                payload: result,
              };
            },
          });
        } catch (error) {
          if (error instanceof GoalCorrectionError) {
            status = error.code === "idempotency_conflict"
              ? idempotencyConflict(request, response)
              : goalCorrectionError(request, response, error);
            return;
          }

          throw error;
        }
        return;
      }

      const deleteGoalMatch = route.match(/^\/v1\/games\/([^/]+)\/goals\/([^/]+)$/);
      if (method === "DELETE" && deleteGoalMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const gameId = decodeURIComponent(deleteGoalMatch[1]);
        const eventId = decodeURIComponent(deleteGoalMatch[2]);
        const game = await repository.getGame(gameId);
        if (!game) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        try {
          const sessionEmail = authGate.session.email;
          const authUserIds = sessionUserIds(authGate.session);
          const requestPayload = { eventId };
          const correctionOperation = buildGoalCorrectionOperation({
            request,
            sessionEmail,
            method,
            route,
            requestPayload,
          });
          status = await executeIdempotentMutation({
            request,
            response,
            sessionEmail,
            method,
            route,
            requestPayload,
            execute: async () => {
              const currentGame = await repository.getGame(gameId);
              if (!currentGame) {
                return {
                  statusCode: 404,
                  payload: {
                    error: "not_found",
                    message: `Game ${gameId} was not found.`,
                  },
                };
              }

              const finishedBlock = await buildFinishedGameMutationBlock(
                currentGame,
                authUserIds,
              );
              if (finishedBlock) {
                return {
                  statusCode: finishedBlock.statusCode,
                  payload: finishedBlock.payload,
                };
              }

              const result = await repository.deleteGoal({
                gameId,
                eventId,
                actorUserId: sessionEmail,
                operationId: correctionOperation?.operationId,
                operationRequestHash: correctionOperation?.operationRequestHash,
                allowFinished: currentGame.status === "finished",
              });

              if (!result) {
                return {
                  statusCode: 404,
                  payload: {
                    error: "not_found",
                    message: `Goal ${eventId} was not found for game ${gameId}.`,
                  },
                };
              }

              return {
                statusCode: 200,
                payload: result,
              };
            },
          });
        } catch (error) {
          if (error instanceof GoalCorrectionError) {
            status = error.code === "idempotency_conflict"
              ? idempotencyConflict(request, response)
              : goalCorrectionError(request, response, error);
            return;
          }

          throw error;
        }
        return;
      }

      const undoLastGoalMatch = route.match(/^\/v1\/games\/([^/]+)\/goals\/undo-last$/);
      if (method === "POST" && undoLastGoalMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const gameId = decodeURIComponent(undoLastGoalMatch[1]);
        const game = await repository.getGame(gameId);
        if (!game) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await parseJsonBody(request);
        } catch {
          status = badRequest(request, response, "Request body must be valid JSON.");
          return;
        }

        const parsedBody = undoLastGoalRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          status = badRequest(request, response, formatSchemaValidationError(parsedBody.error));
          return;
        }

        try {
          const sessionEmail = authGate.session.email;
          const authUserIds = sessionUserIds(authGate.session);
          const correctionOperation = buildGoalCorrectionOperation({
            request,
            sessionEmail,
            method,
            route,
            requestPayload: parsedBody.data,
          });
          status = await executeIdempotentMutation({
            request,
            response,
            sessionEmail,
            method,
            route,
            requestPayload: parsedBody.data,
            execute: async () => {
              const currentGame = await repository.getGame(gameId);
              if (!currentGame) {
                return {
                  statusCode: 404,
                  payload: {
                    error: "not_found",
                    message: `Game ${gameId} was not found.`,
                  },
                };
              }

              const finishedBlock = await buildFinishedGameMutationBlock(
                currentGame,
                authUserIds,
              );
              if (finishedBlock) {
                return {
                  statusCode: finishedBlock.statusCode,
                  payload: finishedBlock.payload,
                };
              }

              const result = await repository.undoLastGoal({
                gameId,
                actorUserId: sessionEmail,
                operationId: correctionOperation?.operationId,
                operationRequestHash: correctionOperation?.operationRequestHash,
                allowFinished: currentGame.status === "finished",
                expectedEventId: parsedBody.data.expectedEventId,
              });

              if (!result) {
                return {
                  statusCode: 404,
                  payload: {
                    error: "not_found",
                    message: `No goal events were found for game ${gameId}.`,
                  },
                };
              }

              return {
                statusCode: 200,
                payload: result,
              };
            },
          });
        } catch (error) {
          if (error instanceof GoalCorrectionError) {
            status = error.code === "idempotency_conflict"
              ? idempotencyConflict(request, response)
              : goalCorrectionError(request, response, error);
            return;
          }

          throw error;
        }
        return;
      }

      const listGameGoalsMatch = route.match(/^\/v1\/games\/([^/]+)\/goals$/);
      if (method === "GET" && listGameGoalsMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const gameId = decodeURIComponent(listGameGoalsMatch[1]);
        const game = await repository.getGame(gameId);
        if (!game) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        const access = await ensureLeagueAccess(game.leagueId, sessionUserIds(authGate.session));
        if (!access.allowed) {
          status = forbidden(
            request,
            response,
            "league_access_required",
            `Access to league ${game.leagueId} is required.`,
          );
          return;
        }

        const teams = await readGameTeams(game);
        const timeline = await repository.listGoalEvents(gameId);
        status = 200;
        sendJsonWithCors(request, response, status, {
          scoreboard: {
            teams,
          },
          timeline,
        });
        return;
      }

      const listGameTeamsMatch = route.match(/^\/v1\/games\/([^/]+)\/teams$/);
      if (method === "GET" && listGameTeamsMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const gameId = decodeURIComponent(listGameTeamsMatch[1]);
        const game = await repository.getGame(gameId);
        if (!game) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        const access = await ensureLeagueAccess(game.leagueId, sessionUserIds(authGate.session));
        if (!access.allowed) {
          status = forbidden(
            request,
            response,
            "league_access_required",
            `Access to league ${game.leagueId} is required.`,
          );
          return;
        }

        const teams = await readGameTeams(game);
        status = 200;
        sendJsonWithCors(request, response, status, {
          teams,
        });
        return;
      }

      const updateGameTeamMatch = route.match(/^\/v1\/games\/([^/]+)\/teams\/([^/]+)$/);
      if (method === "PUT" && updateGameTeamMatch) {
        const gameId = decodeURIComponent(updateGameTeamMatch[1]);
        const teamId = parseTeamId(decodeURIComponent(updateGameTeamMatch[2]));
        if (!teamId) {
          status = badRequest(request, response, "Team ID must be red, blue, or yellow.");
          return;
        }

        status = await handleLocalUpdateGameTeamRoute({
          request,
          response,
          gameId,
          teamId,
        });
        return;
      }

      if (isPlayerPortraitRoute(method, route)) {
        status = await handleLocalPlayerPortraitRoute({ request, response, method, route,
          rawQueryString: requestUrl.search.slice(1), session: authGate.session });
        return;
      }
      if (isOwnerPlayerProfileRoute(method, route)) {
        status = await handleLocalOwnerPlayerProfileRoute({ request, response, method, route,
          rawQueryString: requestUrl.search.slice(1), session: authGate.session });
        return;
      }
      if (isPlayerProfileRoute(method, route)) {
        status = await handleLocalPlayerProfileRoute({ request, response, method, route,
          rawQueryString: requestUrl.search.slice(1), session: authGate.session });
        return;
      }
      if (isOwnedPlayerJoinRoute(method, route)) {
        status = await handleLocalOwnedPlayerJoinRoute({ request, response, method, route,
          rawQueryString: requestUrl.search.slice(1), session: authGate.session });
        return;
      }
      if (isPlayerConsolidationRoute(method, route)) {
        status = await handleLocalPlayerConsolidationRoute({ request, response, method, route,
          rawQueryString: requestUrl.search.slice(1), session: authGate.session });
        return;
      }
      if (isPlayerDirectoryRoute(method, route)) {
        status = await handleLocalPlayerDirectoryRoute({ request, response, method, route,
          rawQueryString: requestUrl.search.slice(1), session: authGate.session });
        return;
      }

      if (isPlayerProofRoute(method, route)) {
        status = await handleLocalPlayerProofRoute({ request, response, method, route, rawQueryString: requestUrl.search.slice(1), session: authGate.session });
        return;
      }

      const listGamePlayersMatch = route.match(/^\/v1\/games\/([^/]+)\/players$/);
      if (method === "GET" && listGamePlayersMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const gameId = decodeURIComponent(listGamePlayersMatch[1]);
        const game = await repository.getGame(gameId);
        if (!game) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        const access = await ensureLeagueAccess(game.leagueId, sessionUserIds(authGate.session));
        if (!access.allowed || (access.role !== "admin" && access.role !== "scorekeeper")) {
          status = forbidden(
            request,
            response,
            "scorekeeper_required",
            `Admin or scorekeeper role is required for league ${game.leagueId}.`,
          );
          return;
        }

        const search = requestUrl.searchParams.get("search")?.trim().toLowerCase() ?? "";
        const playerLinks = await repository.listGamePlayers(gameId);
        const views = await repository.getPlayerViews(playerLinks.map(link => link.playerId));
        const playerEntries = playerLinks.map(link => {
          if (!views.has(link.playerId)) throw new PlayerIdentityError("player_identity_unavailable", 503, "Player details could not be loaded. Try again.");
          const view = views.get(link.playerId);
          return { link, player: view?.player ?? null, canonicalPlayerId: view?.canonicalPlayerId };
        })
          .flatMap((entry) => (entry.player ? [{ link: entry.link, player: entry.player, canonicalPlayerId: entry.canonicalPlayerId }] : []))
          .filter((entry) =>
            search.length === 0 ? true : entry.player.nickname.toLowerCase().includes(search),
          )
          .sort((left, right) => {
            const updatedSort = right.link.updatedAt.localeCompare(left.link.updatedAt);
            if (updatedSort !== 0) {
              return updatedSort;
            }

            return left.player.nickname.localeCompare(right.player.nickname);
          })
          .slice(0, 20);
        const players = await Promise.all(
          playerEntries.map((entry) =>
            toGamePlayerForLeagueRole({
              canonicalPlayerId: entry.canonicalPlayerId,
              player: entry.player,
              leagueId: game.leagueId,
              callerRole: access.role,
            }),
          ),
        );
        status = 200;
        sendJsonWithCors(request, response, status, {
          players,
        });
        return;
      }

      const createGamePlayerMatch = route.match(/^\/v1\/games\/([^/]+)\/players$/);
      if (method === "POST" && createGamePlayerMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const gameId = decodeURIComponent(createGamePlayerMatch[1]);
        const game = await repository.getGame(gameId);
        if (!game) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await parseJsonBody(request);
        } catch {
          status = badRequest(request, response, "Request body must be valid JSON.");
          return;
        }

        const parsedBody = quickCreateGamePlayerRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          status = badRequest(request, response, formatSchemaValidationError(parsedBody.error));
          return;
        }

        const playerId = parsedBody.data.playerId ?? `player-${randomUUID()}`;
        const sessionEmail = authGate.session.email;
        const authUserIds = sessionUserIds(authGate.session);
        const creationKey = readHeaderValue(request, "idempotency-key")?.trim();
        status = await executeIdempotentMutation({
          request,
          response,
          sessionEmail,
          method,
          route,
          requestPayload: parsedBody.data,
          execute: async () => {
            const currentGame = await repository.getGame(gameId);
            if (!currentGame) {
              return {
                statusCode: 404,
                payload: {
                  error: "not_found",
                  message: `Game ${gameId} was not found.`,
                },
              };
            }

            const finishedBlock = await buildFinishedGameMutationBlock(
              currentGame,
              authUserIds,
            );
            if (finishedBlock) {
              return {
                statusCode: finishedBlock.statusCode,
                payload: finishedBlock.payload,
              };
            }

            const allowFinished =
              currentGame.status === "finished" &&
              (await ensureLeagueAdmin(currentGame.leagueId, authUserIds));
            let player;
            try {
              player = await repository.createAndLinkGamePlayer({
                gameId,
                playerId,
                nickname: parsedBody.data.nickname,
                allowFinished,
                ...(parsedBody.data.playerId && creationKey
                  ? { creationReceiptPk: idempotencyPk(buildIdempotencyScope(sessionEmail, method, route), creationKey) } : {}),
              });
            } catch (error) {
              if (error instanceof GameMutationStateError) {
                const latestGame = await repository.getGame(gameId);
                if (latestGame) {
                  const finishedBlockAfterRace = await buildFinishedGameMutationBlock(
                    latestGame,
                    authUserIds,
                  );
                  if (finishedBlockAfterRace) {
                    return {
                      statusCode: finishedBlockAfterRace.statusCode,
                      payload: finishedBlockAfterRace.payload,
                    };
                  }
                }

                return {
                  statusCode: 409,
                  payload: {
                    error: "conflict",
                    code: error.code,
                    message: error.message,
                  },
                };
              }

              throw error;
            }

            return {
              statusCode: 201,
              payload: toPublicPlayer(player),
            };
          },
        });
        return;
      }

      const listGameRosterMatch = route.match(/^\/v1\/games\/([^/]+)\/roster$/);
      if (method === "GET" && listGameRosterMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const gameId = decodeURIComponent(listGameRosterMatch[1]);
        const game = await repository.getGame(gameId);
        if (!game) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        const access = await ensureLeagueAccess(game.leagueId, sessionUserIds(authGate.session));
        if (!access.allowed) {
          status = forbidden(
            request,
            response,
            "league_access_required",
            `Access to league ${game.leagueId} is required.`,
          );
          return;
        }

        const rosterResponse = await buildRosterResponse(game);
        status = 200;
        sendJsonWithCors(request, response, status, rosterResponse);
        return;
      }

      const assignRosterPlayerMatch = route.match(/^\/v1\/games\/([^/]+)\/roster\/([^/]+)$/);
      if (method === "PUT" && assignRosterPlayerMatch) {
        const gameId = decodeURIComponent(assignRosterPlayerMatch[1]);
        const playerId = decodeURIComponent(assignRosterPlayerMatch[2]);
        const game = await repository.getGame(gameId);
        if (!game) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const finishedLock = await ensureFinishedGameMutationAllowed(
          request,
          response,
          game,
          sessionUserIds(authGate.session),
        );
        if (!finishedLock.allowed) {
          status = finishedLock.status;
          return;
        }

        const isAdmin = await ensureLeagueAdmin(game.leagueId, sessionUserIds(authGate.session));
        let rawBody: Record<string, unknown>;
        try {
          rawBody = await parseJsonBody(request);
        } catch {
          status = badRequest(request, response, "Request body must be valid JSON.");
          return;
        }

        const parsedBody = assignRosterPlayerRequestSchema.safeParse(rawBody);
        if (!parsedBody.success) {
          status = badRequest(request, response, formatSchemaValidationError(parsedBody.error));
          return;
        }

        const teams = await ensureGameTeamsForGame(game, repository, {
          leagueId: game.leagueId,
        });
        if (!teams.some((team) => team.teamId === parsedBody.data.teamId)) {
          status = badRequest(request, response, "Team ID must be active for this game.");
          return;
        }

        const player = await repository.getPlayer(playerId);
        if (!player) {
          status = notFound(request, response, `Player ${playerId} was not found.`);
          return;
        }

        let assignment;
        try {
          assignment = await repository.assignRosterPlayer({
            gameId,
            teamId: parsedBody.data.teamId,
            playerId,
            allowFinished: isAdmin,
          });
        } catch (error) {
          if (error instanceof GameMutationStateError) {
            const currentGame = await repository.getGame(gameId);
            if (currentGame) {
              const finishedLock = await ensureFinishedGameMutationAllowed(
                request,
                response,
                currentGame,
                sessionUserIds(authGate.session),
              );
              if (!finishedLock.allowed) {
                status = finishedLock.status;
                return;
              }
            }

            status = 409;
            sendJsonWithCors(request, response, status, {
              error: "conflict",
              code: error.code,
              message: error.message,
            });
            return;
          }

          throw error;
        }
        status = 200;
        sendJsonWithCors(request, response, status, {
          ...assignment,
          player: toPublicPlayer(player),
        });
        return;
      }

      const patchGameMatch = route.match(/^\/v1\/games\/([^/]+)$/);
      if (method === "PATCH" && patchGameMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        const gameId = decodeURIComponent(patchGameMatch[1]);
        const existingGame = await repository.getGame(gameId);
        if (!existingGame) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        const isAdmin = await ensureLeagueAdmin(existingGame.leagueId, sessionUserIds(authGate.session));
        if (!isAdmin) {
          status = forbidden(
            request,
            response,
            "admin_required",
            `Admin role is required for league ${existingGame.leagueId}.`,
          );
          return;
        }

        let rawBody: Record<string, unknown>;
        try {
          rawBody = await parseJsonBody(request);
        } catch {
          status = badRequest(request, response, "Request body must be valid JSON.");
          return;
        }

        const parsedPatch = parseGamePatchBody(rawBody);
        if (!parsedPatch) {
          status = badRequest(
            request,
            response,
            "PATCH /v1/games/{gameId} accepts status, gameStartTs, and/or thirdLengthMinutes.",
          );
          return;
        }

        let updated;
        try {
          updated = await repository.updateGame({
            gameId,
            status: parsedPatch.status,
            gameStartTs: parsedPatch.gameStartTs,
            thirdLengthMinutes: parsedPatch.thirdLengthMinutes,
          });
        } catch (error) {
          if (error instanceof GameTimerTransitionError) {
            status = timerTransitionConflict(request, response, error);
            return;
          }

          throw error;
        }

        if (!updated) {
          status = notFound(request, response, `Game ${gameId} was not found.`);
          return;
        }

        status = 200;
        sendJsonWithCors(request, response, status, buildGameResponse(updated));
        return;
      }

      const deleteGameMatch = route.match(/^\/v1\/games\/([^/]+)$/);
      if (method === "DELETE" && deleteGameMatch) {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        status = await handleLocalDeleteGameRoute({
          request,
          response,
          gameId: decodeURIComponent(deleteGameMatch[1]),
          sessionEmail: authGate.session.email,
          sessionUserIds: sessionUserIds(authGate.session),
        });
        return;
      }

      if (method === "GET" && route === "/v1/auth/session") {
        if (!authGate.session) {
          status = 500;
          sendJsonWithCors(request, response, status, {
            error: "internal_error",
            message: "Session should be available for authenticated route.",
          });
          return;
        }

        status = await handleGetAuthSession(request, response, authGate.session);
        return;
      }

      status = 404;
      sendJsonWithCors(request, response, status, { error: "Not found" });
    } catch (error) {
      if (method === "GET" && /^\/v1\/join\/[^/]+\/player-context$/.test(route)) {
        const result = unavailableJoinPlayerContext();
        status = result.statusCode;
        sendJsonWithCors(request, response, status, result.payload, { "Cache-Control": "no-store" });
        return;
      }
      if (error instanceof PlayerIdentityError) {
        status = error.status;
        sendJsonWithCors(request, response, status, { error: error.category,
          code: error.code, message: error.message }, { "Cache-Control": "no-store" });
        return;
      }
      status = 500;

      logRequestError({
        requestId,
        route,
        method,
        status,
        error: error instanceof Error ? error.message : "Unknown error",
      });

      sendJsonWithCors(request, response, status, {
        error: "Internal server error",
        detail: error instanceof Error ? error.message : "Unknown error",
      });
    } finally {
      logRequest({
        requestId,
        route,
        method,
        status,
      });
    }
  }));

  server.listen({ port: PORT, host: process.env.THREEFC_LISTEN_HOST }, () => {
    console.log(
      JSON.stringify({
        level: "info",
        service: "api",
        message: "API local server started",
        host: server.address(),
        port: PORT,
        tableName: TABLE_NAME,
        dynamodbEndpoint: DYNAMODB_ENDPOINT,
        fakeSesUrl: FAKE_SES_URL,
      }),
    );
  });
}

const invokedAsScript = process.argv[1]
  ? import.meta.url === pathToFileURL(process.argv[1]).href
  : false;

if (invokedAsScript) {
  start().catch((error) => {
    console.error(
      JSON.stringify({
        level: "error",
        service: "api",
        message: "Failed to start API local server",
        error: error instanceof Error ? error.message : "Unknown error",
      }),
    );
    process.exitCode = 1;
  });
}
