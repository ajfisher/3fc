import { z } from "zod";
import { TEAM_IDS } from "@3fc/contracts";
import type { AuthSessionRecord } from "./auth/magic-link.js";
import { idempotencyKeyHeaderSchema } from "./contracts/core-write.js";
import { PlayerIdentityError } from "./data/player-identity.js";
import { GameMutationStateError, type ThreeFcRepository } from "./data/repository.js";

export type PlayerDirectoryRepository = Pick<ThreeFcRepository,
  "listLeaguePlayers" | "createLeaguePlayer" | "addExistingLeaguePlayer" | "removeGamePlayer" |
  "previewLeaguePlayerDeletion" | "confirmLeaguePlayerDeletion">;
// Opaque historical IDs are not limited by an arbitrary shared byte cap.
// The transaction planner checks the actual partition/sort keys for writes.
const identifier = (prefix: string, limit = 2048) => z.string().min(1).refine(value => {
  try { encodeURIComponent(value); } catch { return false; }
  return value.trim().length > 0 && Buffer.byteLength(`${prefix}${value}`) <= limit;
});
const id = identifier("PLAYER#"), leagueIdSchema = identifier("LEAGUE#"), gameIdSchema = identifier("GAME#");
const seasonIdSchema = identifier("SEASON#", 1024); // Scoped season metadata sort key.
export const createLeaguePlayerSchema = z.object({ playerId: id, nickname: z.string().trim().min(1).max(80) }).strict();
export const addExistingLeaguePlayerSchema = z.object({ playerId: id, teamId: z.enum(TEAM_IDS).nullable().optional(),
  allowFinished: z.boolean().optional() }).strict();
const deletionApprovalSchema = z.string().length(64).regex(/^[a-f0-9]{64}$/);
const confirmLeaguePlayerDeletionSchema = z.object({ approval: deletionApprovalSchema }).strict();
const leaguePlayerDeletionPreviewSchema = z.object({
  status: z.literal("eligible"),
  player: z.object({ playerId: id, nickname: z.string().min(1) }),
  approval: deletionApprovalSchema,
});
const leaguePlayerDeletionResultSchema = z.object({ status: z.literal("deleted"), playerId: id });
export const leaguePlayerPageSchema = z.object({ players: z.array(z.object({ playerId: id, nickname: z.string().min(1),
  claimed: z.boolean(), seasons: z.array(z.object({ seasonId: seasonIdSchema, name: z.string().min(1) }).strict()).max(3), hasMoreSeasons: z.boolean(), inGame: z.boolean().optional(),
  games: z.array(z.object({ gameId: gameIdSchema, kickoffAt: z.string().datetime(), seasonId: seasonIdSchema, seasonName: z.string().min(1).optional() }).strict()).max(20).optional(),
  gamesIncomplete: z.boolean().optional(),
}).strict()), cursor: z.string().nullable(), searchIncomplete: z.boolean().optional() }).strict();

export function isPlayerDirectoryRoute(method: string, route: string): boolean {
  return ((method === "GET" || method === "POST") && (route === "/v1/league-players" || route === "/v1/league-player-deletion")) ||
    (method === "POST" && route === "/v1/game-player-registrations") ||
    (method === "DELETE" && /^\/v1\/games\/[^/]+\/player-registration$/.test(route));
}

function queryFields(raw: string, allowed: readonly string[]): Record<string, string> {
  if (!raw || raw.length > 16_000) throw new URIError();
  const result: Record<string, string> = Object.create(null);
  for (const field of raw.split("&")) {
    const separator = field.indexOf("=");
    if (separator < 0) throw new URIError();
    const key = decodeURIComponent(field.slice(0, separator).replaceAll("+", " "));
    const value = decodeURIComponent(field.slice(separator + 1).replaceAll("+", " "));
    // Decode once and reject replacement/invalid Unicode rather than changing an
    // opaque identity. Fixed routes survive API Gateway's encoded-slash handling.
    encodeURIComponent(value);
    if (!allowed.includes(key) || Object.hasOwn(result, key)) throw new URIError();
    result[key] = value;
  }
  return result;
}

export async function handlePlayerDirectoryRoute(input: {
  method: string; route: string; rawQueryString?: string; body: unknown;
  idempotencyKey?: string;
  session: AuthSessionRecord | null; repository: PlayerDirectoryRepository;
}): Promise<{ statusCode: number; payload: Record<string, unknown> }> {
  const { method, route, repository, session } = input;
  if (!session) return { statusCode: 401, payload: { error: "unauthorized", message: "Sign in to continue." } };
  const userIds = [...new Set([session.subject ?? session.email, session.email])];
  const invalid = () => ({ statusCode: 400, payload: { error: "bad_request", message: "Check the player details and try again." } });
  try {
    if (route === "/v1/league-players") {
      const fields = queryFields(input.rawQueryString ?? "", method === "GET" ? ["leagueId", "seasonId", "gameId", "query", "cursor", "limit", "includeGames"] : ["leagueId"]);
      if (!leagueIdSchema.safeParse(fields.leagueId).success) return invalid();
      if (method === "GET") {
        if ((fields.seasonId !== undefined && !seasonIdSchema.safeParse(fields.seasonId).success) ||
            (fields.gameId !== undefined && !gameIdSchema.safeParse(fields.gameId).success) ||
            (fields.query !== undefined && fields.query.length > 100) ||
            (fields.includeGames !== undefined && !["true", "false"].includes(fields.includeGames)) ||
            (fields.includeGames === "true" && fields.limit !== undefined && Number(fields.limit) > 10) ||
            (fields.cursor !== undefined && (!fields.cursor || fields.cursor.length > 8000)) ||
            (fields.limit !== undefined && !/^(?:[1-9]|[1-4][0-9]|50)$/.test(fields.limit))) return invalid();
        const page = await repository.listLeaguePlayers({ leagueId: fields.leagueId, userIds, seasonId: fields.seasonId, gameId: fields.gameId,
          query: fields.query, cursor: fields.cursor, limit: fields.limit === undefined ? undefined : Number(fields.limit), includeGames: fields.includeGames === "true" });
        return { statusCode: 200, payload: leaguePlayerPageSchema.parse(page) };
      }
      if (method === "POST") {
        const body = createLeaguePlayerSchema.safeParse(input.body);
        if (!body.success) return invalid();
        return { statusCode: 201, payload: { player: await repository.createLeaguePlayer({ ...body.data, leagueId: fields.leagueId, userIds }) } };
      }
    }
    if (route === "/v1/league-player-deletion" && (method === "GET" || method === "POST")) {
      const fields = queryFields(input.rawQueryString ?? "", ["leagueId", "playerId"]);
      const leagueId = leagueIdSchema.safeParse(fields.leagueId);
      const playerId = id.safeParse(fields.playerId);
      if (!leagueId.success || !playerId.success) return invalid();

      const target = { leagueId: leagueId.data, playerId: playerId.data, userIds };
      if (method === "GET") {
        const preview = await repository.previewLeaguePlayerDeletion(target);
        return { statusCode: 200, payload: leaguePlayerDeletionPreviewSchema.parse(preview) };
      }
      const body = confirmLeaguePlayerDeletionSchema.safeParse(input.body);
      if (!body.success) return invalid();
      const result = await repository.confirmLeaguePlayerDeletion({ ...target, approval: body.data.approval });
      return { statusCode: 200, payload: leaguePlayerDeletionResultSchema.parse(result) };
    }
    if (route === "/v1/game-player-registrations" && method === "POST") {
      const fields = queryFields(input.rawQueryString ?? "", ["gameId"]);
      const body = addExistingLeaguePlayerSchema.safeParse(input.body);
      if (!body.success || !gameIdSchema.safeParse(fields.gameId).success) return invalid();
      const registration = await repository.addExistingLeaguePlayer({ ...body.data, gameId: fields.gameId, userIds });
      return { statusCode: 200, payload: { registration } };
    }
    const opaqueRemoval = /^\/v1\/games\/([^/]+)\/player-registration$/.exec(route);
    if (opaqueRemoval && method === "DELETE") {
      let gameId: string; let playerId: string; let expectedRegistrationRevision: string;
      try {
        gameId = decodeURIComponent(opaqueRemoval[1]);
        const fields = queryFields(input.rawQueryString ?? "", ["playerId", "registrationRevision"]);
        playerId = fields.playerId; expectedRegistrationRevision = fields.registrationRevision;
        encodeURIComponent(gameId); encodeURIComponent(playerId); encodeURIComponent(expectedRegistrationRevision);
      }
      catch { return invalid(); }
      if (!gameIdSchema.safeParse(gameId).success || !id.safeParse(playerId).success ||
          !z.string().min(1).max(128).safeParse(expectedRegistrationRevision).success) return invalid();
      const key = idempotencyKeyHeaderSchema.safeParse(input.idempotencyKey);
      if (!key.success) return { statusCode: 400, payload: { error: "bad_request", message: "Idempotency-Key is required for player removal." } };
      const removalResult = await repository.removeGamePlayer({ gameId, playerId, expectedRegistrationRevision,
        userIds, idempotencyKey: key.data });
      return { statusCode: 200, payload: { removal: {
        gameId: removalResult.gameId, playerId: removalResult.playerId, teamId: removalResult.teamId, removedAt: removalResult.removedAt,
      } } };
    }
    return { statusCode: 404, payload: { error: "not_found", message: "Not found." } };
  } catch (error) {
    if (error instanceof URIError) return invalid();
    if (error instanceof PlayerIdentityError) return { statusCode: error.status,
      payload: { error: error.category, code: error.code, message: error.message } };
    if (error instanceof GameMutationStateError) return { statusCode: 409,
      payload: { error: "conflict", code: error.code, message: error.message } };
    // A cancelled transaction is retryable only if DynamoDB identifies a
    // condition conflict. Capacity/validation failures must not masquerade as it.
    const failure = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
    if (failure?.name === "ConditionalCheckFailedException" || (failure?.name === "TransactionCanceledException" &&
        failure.CancellationReasons?.some(reason => reason.Code === "ConditionalCheckFailed") &&
        failure.CancellationReasons.every(reason => !reason.Code || ["None", "ConditionalCheckFailed"].includes(reason.Code)))) {
      return { statusCode: 409, payload: { error: "conflict", code: "player_list_changed", message: "The player list changed. Refresh and try again." } };
    }
    throw error;
  }
}
