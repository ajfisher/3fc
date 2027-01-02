import { GetItemCommand, QueryCommand, type AttributeValue, type GetItemCommandOutput, type QueryCommandOutput, type TransactWriteItem } from "@aws-sdk/client-dynamodb";
import { createHash, randomUUID } from "node:crypto";
import { IdentityReadCache, type IdentityReadKey } from "./identity-read-cache.js";
import { PlayerIdentityError } from "./player-identity-error.js";
import { historyHash } from "./player-history-model.js";
export { PlayerIdentityError } from "./player-identity-error.js";

// Transaction planning only. The repository owns the single commit containing
// both the original domain writes and these identity/membership fences.
type Item = Record<string, AttributeValue>;
export interface IdentityClient { send(command: unknown): Promise<unknown> }
export interface IdentitySnapshot<T> { pk: string; sk: string; item: Item | null; value: T }
export interface IdentityControl {
  mode: "compatible" | "paused" | "fenced";
  epoch: string;
  coverage: "unknown" | "verified";
  writerVersion: 1;
}
export interface PlayerIdentity {
  playerId: string;
  rootId: string;
  members: string[];
  identityVersion: number;
  writeVersion: string;
  displayName: string;
  formerNames: string[];
  unusedGameProfile?: UnusedGameProfile & { writeVersion: string };
}
// Set only by a new organiser quick-create. Any other identity write drops
// this proof, including re-adding the player, claiming or issuing an invite.
export interface UnusedGameProfile {
  leagueId: string;
  seasonId: string;
  gameId: string;
  registrationRevision: string;
  receiptPk: string;
  state: "registered" | "removed";
}
export interface RetiredPlayer {
  kind: "player";
  ids: [string];
  leagueId: string;
  retiredAt: string;
  scopeHash: string;
  fingerprint: string;
  historyJobKey: string;
}
export interface ResolvedPlayerIdentity {
  original: IdentitySnapshot<PlayerIdentity>;
  root: IdentitySnapshot<PlayerIdentity>;
}
export interface PlayerDirectoryEntry {
  playerId: string;
  nickname: string;
  formerNames: string[];
  active: boolean;
  seasonIds?: string[];
  hasMoreSeasons?: boolean;
}
export interface MembershipContext { gameId: string; leagueId: string; seasonId: string; gameStartTs: string; registeredPlayerId?: string }
const projectionKey = (prefix: string, ...ids: string[]): string => `${prefix}#${createHash("sha256").update(JSON.stringify(ids)).digest("hex")}`;
export const identitySeasonKey = (leagueId: string, seasonId: string): string => projectionKey("SEASON", leagueId, seasonId);
export const identityDirectorySk = (playerId: string): string => projectionKey("PLAYER", playerId);
export const identityGameSk = (gameId: string): string => projectionKey("GAME", gameId);
export const identityLeagueSk = (leagueId: string): string => projectionKey("LEAGUE", leagueId);
export const identityTombstoneSk = (kind: "game" | "season" | "league", ids: string[]): string => projectionKey(kind, ...ids);
export const retiredPlayerSk = (playerId: string): string => `PLAYER#${historyHash(playerId)}`;
export const IDENTITY_CONTROL_KEY = { pk: "PLAYER_IDENTITY", sk: "CONTROL" } as const;
export const IDENTITY_MAX_MEMBERS = 20;

function invalid(message = "Player identity information is unavailable. Please try again later."): never {
  throw new PlayerIdentityError("player_identity_unavailable", 503, message);
}
function keyBudget(pk: string, sk: string): void {
  if (!pk || !sk || Buffer.byteLength(pk) > 2048 || Buffer.byteLength(sk) > 1024) invalid("Player identity key is too large.");
}
function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
export function validPlayerIdentityId(value: unknown): value is string {
  if (!text(value)) return false;
  try { encodeURIComponent(value); } catch { return false; }
  return Buffer.byteLength(`PLAYER#${value}`) <= 2048;
}
function strings(value: unknown, maximum: number): value is string[] {
  return Array.isArray(value) && value.length <= maximum && value.every(text) && new Set(value).size === value.length;
}
function date(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
}
function directoryEntry(value: unknown, playerId: string): PlayerDirectoryEntry {
  const entry = value as Partial<PlayerDirectoryEntry> | null;
  if (!entry || !validPlayerIdentityId(entry.playerId) || entry.playerId !== playerId || !text(entry.nickname) ||
      !strings(entry.formerNames, 20) || typeof entry.active !== "boolean") return invalid();
  if ((entry.seasonIds !== undefined && !strings(entry.seasonIds, 3)) ||
      (entry.hasMoreSeasons !== undefined && typeof entry.hasMoreSeasons !== "boolean")) return invalid();
  return entry as PlayerDirectoryEntry;
}
function parse(item: Item, pk: string, sk: string, entityType: string): unknown {
  if (item.pk?.S !== pk || item.sk?.S !== sk || item.entityType?.S !== entityType || !item.data?.S) return invalid();
  try { return JSON.parse(item.data.S); } catch { return invalid(); }
}
export function validateIdentity(value: unknown, playerId: string): PlayerIdentity {
  const v = value as Partial<PlayerIdentity> | null;
  if (!v || v.playerId !== playerId || !validPlayerIdentityId(v.rootId) || !validPlayerIdentityId(v.playerId) ||
      !Number.isSafeInteger(v.identityVersion) || v.identityVersion! < 0 || !text(v.writeVersion) ||
      !text(v.displayName) || !strings(v.formerNames, IDENTITY_MAX_MEMBERS) || !strings(v.members, IDENTITY_MAX_MEMBERS) ||
      !v.members.every(validPlayerIdentityId)) return invalid();
  if (v.rootId === playerId ? !v.members.includes(playerId) : v.members.length !== 0) return invalid();
  const origin = v.unusedGameProfile;
  if (origin !== undefined && (!origin ||
      ![origin.leagueId, origin.seasonId, origin.gameId, origin.registrationRevision, origin.receiptPk, origin.writeVersion].every(text) ||
      !origin.receiptPk.startsWith("IDEMPOTENCY#") || Buffer.byteLength(origin.receiptPk) > 2048 ||
      !["registered", "removed"].includes(origin.state))) return invalid();
  return v as PlayerIdentity;
}
export function validateRetiredPlayer(value: unknown, playerHash: string): RetiredPlayer {
  const marker = value as Partial<RetiredPlayer> | null;
  const digest = /^[a-f0-9]{64}$/;
  if (!marker || marker.kind !== "player" || !Array.isArray(marker.ids) || marker.ids.length !== 1 ||
      !validPlayerIdentityId(marker.ids[0]) || historyHash(marker.ids[0]) !== playerHash ||
      !text(marker.leagueId) || !date(marker.retiredAt) ||
      !text(marker.scopeHash) || !digest.test(marker.scopeHash) ||
      !text(marker.fingerprint) || !digest.test(marker.fingerprint) ||
      marker.historyJobKey !== `HISTORY_JOB#${playerHash}`) return invalid();
  return marker as RetiredPlayer;
}
export function validateControl(value: unknown): IdentityControl {
  const v = value as Partial<IdentityControl> | null;
  if (!v || !["compatible", "paused", "fenced"].includes(v.mode ?? "") || !text(v.epoch) ||
      !["unknown", "verified"].includes(v.coverage ?? "") || v.writerVersion !== 1 ||
      (v.coverage === "verified" && v.mode !== "fenced")) return invalid();
  return v as IdentityControl;
}
export function identityItem(pk: string, sk: string, entityType: string, value: unknown, now: string, createdAt = now): Item {
  return { pk: { S: pk }, sk: { S: sk }, entityType: { S: entityType }, data: { S: JSON.stringify(value) },
    createdAt: { S: createdAt }, updatedAt: { S: now } };
}
export function identityCondition(tableName: string, snapshot: IdentitySnapshot<unknown>): TransactWriteItem {
  const Key = { pk: { S: snapshot.pk }, sk: { S: snapshot.sk } };
  return { ConditionCheck: snapshot.item ? {
    TableName: tableName, Key, ConditionExpression: "#data = :data AND #type = :type",
    ExpressionAttributeNames: { "#data": "data", "#type": "entityType" },
    ExpressionAttributeValues: { ":data": snapshot.item.data!, ":type": snapshot.item.entityType! },
  } : { TableName: tableName, Key, ConditionExpression: "attribute_not_exists(pk) AND attribute_not_exists(sk)" } };
}
export function identityPut(tableName: string, snapshot: IdentitySnapshot<unknown>, entityType: string, value: unknown, now: string): TransactWriteItem {
  const check = identityCondition(tableName, snapshot).ConditionCheck!;
  const { Key: _key, ...condition } = check;
  return { Put: { ...condition, Item: identityItem(snapshot.pk, snapshot.sk, entityType, value, now, snapshot.item?.createdAt?.S ?? now) } };
}

function identityDelete(tableName: string, snapshot: IdentitySnapshot<unknown>): TransactWriteItem {
  const check = identityCondition(tableName, snapshot).ConditionCheck!;
  const { Key, ...condition } = check;
  return { Delete: { ...condition, Key } };
}

// Refuse conflicting actions instead of accidentally updating a root twice in
// one DynamoDB transaction. Identical condition checks may be shared by plans.
export function boundedIdentityTransaction(actions: TransactWriteItem[]): TransactWriteItem[] {
  const byKey = new Map<string, TransactWriteItem>();
  for (const action of actions) {
    const operations = [action.Put, action.Update, action.Delete, action.ConditionCheck].filter(Boolean);
    if (operations.length !== 1) return invalid("Invalid identity transaction.");
    const op = operations[0]!;
    const key = action.Put?.Item ?? (op as { Key?: Item }).Key;
    if (!key?.pk?.S || !key.sk?.S || !op.TableName) return invalid("Invalid identity transaction key.");
    keyBudget(key.pk.S, key.sk.S);
    const id = JSON.stringify([op.TableName, key.pk.S, key.sk.S]);
    const previous = byKey.get(id);
    if (previous) {
      if (previous.ConditionCheck && action.ConditionCheck && JSON.stringify(previous) === JSON.stringify(action)) continue;
      return invalid("Conflicting identity transaction actions.");
    }
    if (action.Put && Buffer.byteLength(JSON.stringify(action.Put.Item)) > 350_000) return invalid("Identity record is too large.");
    byKey.set(id, action);
  }
  const result = [...byKey.values()];
  // Conservative serialized limits leave room for attribute names and DynamoDB
  // encoding. Never split an atomic identity operation to make it fit.
  if (result.length > 100 || Buffer.byteLength(JSON.stringify(result)) > 3_500_000) return invalid("Identity transaction is too large.");
  return result;
}

export class PlayerIdentityPlanner {
  constructor(private readonly client: IdentityClient, private readonly tableName: string) {}

  private async get(pk: string, sk: string): Promise<Item | null> {
    keyBudget(pk, sk);
    const response = await this.client.send(new GetItemCommand({ TableName: this.tableName,
      Key: { pk: { S: pk }, sk: { S: sk } }, ConsistentRead: true })) as GetItemCommandOutput;
    return response.Item ?? null;
  }

  async readControl(): Promise<IdentitySnapshot<IdentityControl>> {
    const { pk, sk } = IDENTITY_CONTROL_KEY;
    const item = await this.get(pk, sk);
    return { pk, sk, item, value: item ? validateControl(parse(item, pk, sk, "playerIdentityControl")) :
      { mode: "compatible", epoch: "legacy", coverage: "unknown", writerVersion: 1 } };
  }

  private async record<T>(pk: string, sk: string, entityType: string, missing: T): Promise<IdentitySnapshot<T>> {
    const item = await this.get(pk, sk);
    return { pk, sk, item, value: item ? parse(item, pk, sk, entityType) as T : missing };
  }

  async planDirectory(identity: ResolvedPlayerIdentity, leagueId: string, now: string,
    game?: MembershipContext, requireExisting = false): Promise<TransactWriteItem[]> {
    if (!text(leagueId) || (game && (game.leagueId !== leagueId || !text(game.gameId) ||
        !text(game.seasonId) || !date(game.gameStartTs)))) return invalid();
    const playerId = identity.root.value.playerId;
    const pk = `PLAYER#${playerId}`;
    const directory = await this.record<PlayerDirectoryEntry>(`LEAGUE#${leagueId}`, identityDirectorySk(playerId), "leaguePlayer", {
      playerId, nickname: identity.root.value.displayName, formerNames: identity.root.value.formerNames,
      active: true, seasonIds: [], hasMoreSeasons: false,
    });
    const entry = directoryEntry(directory.value, playerId);
    if (requireExisting && !directory.item) throw new PlayerIdentityError("player_unavailable", 409, "Choose a player from this league.");
    if (!entry.active) return invalid();
    const revision = await this.record(`LEAGUE#${leagueId}`, "PLAYER_DIRECTORY", "playerDirectoryRevision", { revision: "legacy" });
    if (!revision.value || !text(revision.value.revision)) return invalid();
    const league = await this.record(pk, identityLeagueSk(leagueId), "playerLeagueMembership", { playerId, leagueId });
    if (!league.value || league.value.playerId !== playerId || league.value.leagueId !== leagueId) return invalid();
    const actions: TransactWriteItem[] = [];
    if (game) {
      const memberId = game.registeredPlayerId ?? playerId;
      if (!identity.root.value.members.includes(memberId)) return invalid();
      const memberPk = `PLAYER#${memberId}`;
      const membership = await this.record(memberPk, identityGameSk(game.gameId), "playerGameMembership", { ...game, playerId: memberId });
      if (!membership.value || membership.value.playerId !== memberId || membership.value.gameId !== game.gameId ||
          membership.value.leagueId !== leagueId || membership.value.seasonId !== game.seasonId || !date(membership.value.gameStartTs)) return invalid();
      const season = await this.record(memberPk, identitySeasonKey(leagueId, game.seasonId), "playerSeasonMembership",
        { playerId: memberId, leagueId, seasonId: game.seasonId });
      if (!season.value || season.value.playerId !== memberId || season.value.leagueId !== leagueId || season.value.seasonId !== game.seasonId) return invalid();
      actions.push(identityPut(this.tableName, membership, "playerGameMembership", membership.value, now),
        identityPut(this.tableName, season, "playerSeasonMembership", season.value, now));
    }
    const seasons = [...new Set([...(entry.seasonIds ?? []), ...(game ? [game.seasonId] : [])])]
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    actions.push(identityPut(this.tableName, directory, "leaguePlayer", {
      ...entry, nickname: identity.root.value.displayName, formerNames: identity.root.value.formerNames,
      seasonIds: seasons.slice(0, 3), hasMoreSeasons: entry.hasMoreSeasons === true || seasons.length > 3,
    }, now), identityPut(this.tableName, league, "playerLeagueMembership", league.value, now),
    identityPut(this.tableName, revision, "playerDirectoryRevision", { revision: randomUUID() }, now));
    return actions;
  }

  async registeredOriginal(identity: ResolvedPlayerIdentity, gameId: string): Promise<string | null> {
    if (!text(gameId)) return invalid();
    const matches: string[] = [];
    for (const member of identity.root.value.members) {
      // Some readable standalone legacy profiles cannot fit a game sort key.
      // Such a physical record cannot exist; keep directory reads available.
      const item = Buffer.byteLength(`PLAYER#${member}`) <= 1024 ? await this.get(`GAME#${gameId}`, `PLAYER#${member}`) : null;
      let present = Boolean(item);
      if (item) {
        const value = parse(item, `GAME#${gameId}`, `PLAYER#${member}`, "gamePlayer") as { gameId?: unknown; playerId?: unknown };
        if (!value || value.gameId !== gameId || value.playerId !== member) return invalid();
      }
      for (const teamId of ["red", "blue", "yellow"]) {
        const sk = `ROSTER#${teamId}#${member}`;
        if (Buffer.byteLength(sk) > 1024) continue;
        const roster = await this.get(`GAME#${gameId}`, sk);
        if (!roster) continue;
        const value = parse(roster, `GAME#${gameId}`, sk, "roster") as Record<string, unknown>;
        if (!value || value.gameId !== gameId || value.playerId !== member || value.teamId !== teamId) return invalid();
        present = true;
      }
      if (present) matches.push(member);
    }
    if (matches.length > 1) return invalid("This player has conflicting registrations. Ask the organiser for help.");
    return matches[0] ?? null;
  }

  async planGameRemoval(identity: ResolvedPlayerIdentity, input: MembershipContext & { registeredPlayerId: string },
    now: string, unusedGameProfile?: UnusedGameProfile): Promise<TransactWriteItem[]> {
    return this.planGameRemovals([{
      identity, registeredPlayerId: input.registeredPlayerId, unusedGameProfile,
    }], input, now);
  }

  async planGameRemovals(removals: readonly { identity: ResolvedPlayerIdentity; registeredPlayerId: string;
    unusedGameProfile?: UnusedGameProfile }[],
    input: MembershipContext, now: string): Promise<TransactWriteItem[]> {
    if (!text(input.gameId) || !text(input.leagueId) || !text(input.seasonId) ||
        !date(input.gameStartTs) || removals.length === 0) return invalid();
    const control = await this.readControl();
    // Require fenced writers and the exact rows for each registration. Ordinary
    // game deletion can invalidate table-wide coverage independently.
    this.requireDirectory(control);
    const members = await Promise.all(removals.map(({ identity, registeredPlayerId, unusedGameProfile }) =>
      this.planGameRemovalMember(identity, { ...input, registeredPlayerId }, now, unusedGameProfile)));
    const revision = await this.record(`LEAGUE#${input.leagueId}`, "PLAYER_DIRECTORY", "playerDirectoryRevision", { revision: "legacy" });
    if (!revision.item || !text(revision.value.revision)) return invalid();
    return [this.writableControl(control), ...members.flat(),
      identityPut(this.tableName, revision, "playerDirectoryRevision", { revision: randomUUID() }, now)];
  }

  private async planGameRemovalMember(identity: ResolvedPlayerIdentity, input: MembershipContext & { registeredPlayerId: string },
    now: string, unusedGameProfile?: UnusedGameProfile): Promise<TransactWriteItem[]> {
    if (!identity.root.value.members.includes(input.registeredPlayerId)) return invalid();
    if (!identity.root.item || !identity.original.item) throw new PlayerIdentityError("player_membership_unavailable", 503,
      "This player registration could not be checked. Try again.");
    const marker = await this.record<{ playerId: string; gameId: string; leagueId: string; seasonId: string; gameStartTs: string }>(
      `PLAYER#${input.registeredPlayerId}`, identityGameSk(input.gameId), "playerGameMembership",
      { ...input, playerId: input.registeredPlayerId },
    );
    if (!marker.item || marker.value.playerId !== input.registeredPlayerId || marker.value.gameId !== input.gameId ||
        marker.value.leagueId !== input.leagueId || marker.value.seasonId !== input.seasonId || marker.value.gameStartTs !== input.gameStartTs) {
      throw new PlayerIdentityError("player_membership_unavailable", 503, "This player registration could not be checked. Try again.");
    }
    const directory = await this.record<PlayerDirectoryEntry>(`LEAGUE#${input.leagueId}`,
      identityDirectorySk(identity.root.value.playerId), "leaguePlayer", {
        playerId: identity.root.value.playerId, nickname: identity.root.value.displayName,
        formerNames: identity.root.value.formerNames, active: true, seasonIds: [], hasMoreSeasons: false,
      });
    const entry = directoryEntry(directory.value, identity.root.value.playerId);
    if (!directory.item || !entry.active) throw new PlayerIdentityError("player_membership_unavailable", 503,
      "This player registration could not be checked. Try again.");
    const league = await this.record<{ playerId: string; leagueId: string }>(`PLAYER#${identity.root.value.playerId}`,
      identityLeagueSk(input.leagueId), "playerLeagueMembership", { playerId: identity.root.value.playerId, leagueId: input.leagueId });
    if (!league.item || league.value.playerId !== identity.root.value.playerId || league.value.leagueId !== input.leagueId) {
      throw new PlayerIdentityError("player_membership_unavailable", 503, "This player registration could not be checked. Try again.");
    }
    const season = await this.record<{ playerId: string; leagueId: string; seasonId: string }>(`PLAYER#${input.registeredPlayerId}`,
      identitySeasonKey(input.leagueId, input.seasonId), "playerSeasonMembership",
      { playerId: input.registeredPlayerId, leagueId: input.leagueId, seasonId: input.seasonId });
    if (!season.item || season.value.playerId !== input.registeredPlayerId || season.value.leagueId !== input.leagueId ||
        season.value.seasonId !== input.seasonId) {
      throw new PlayerIdentityError("player_membership_unavailable", 503, "This player registration could not be checked. Try again.");
    }
    return [...this.planRevision(identity, now, false, unusedGameProfile), identityDelete(this.tableName, marker),
      identityCondition(this.tableName, directory), identityCondition(this.tableName, league),
      identityCondition(this.tableName, season)];
  }

  async directoryPage(input: { leagueId: string; seasonId?: string; gameId?: string; query?: string; cursor?: string; limit?: number },
    timing: { deadlineMs?: number; now?: () => number } = {}): Promise<{
    entries: Array<PlayerDirectoryEntry & { inGame?: boolean }>; cursor: string | null; searchIncomplete?: boolean;
  }> {
    const { leagueId, seasonId } = input;
    const now = timing.now ?? Date.now, deadlineMs = timing.deadlineMs ?? now() + 6000;
    if (!Number.isFinite(deadlineMs)) return invalid();
    const budgetExpired = new Error("Directory scheduling budget exhausted");
    const checkBudget = () => { if (now() >= deadlineMs) throw budgetExpired; };
    const query = input.query?.trim().toLocaleLowerCase("en-AU") ?? "";
    const limit = input.limit ?? 25;
    if (!text(leagueId) || (seasonId !== undefined && !text(seasonId)) || (input.gameId !== undefined && !text(input.gameId)) || query.length > 100 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new PlayerIdentityError("invalid_player_search", 400, "Check the player search.");
    const control = await this.readControl(); this.requireDirectory(control);
    const pk = `LEAGUE#${leagueId}`;
    const revision = await this.record(pk, "PLAYER_DIRECTORY", "playerDirectoryRevision", { revision: "legacy" });
    if (!revision.value || !text(revision.value.revision)) return invalid();
    let ExclusiveStartKey: Item | undefined;
    if (input.cursor) {
      try {
        if (input.cursor.length > 8000 || !/^[A-Za-z0-9_-]+$/.test(input.cursor)) throw new Error();
        const cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
        if (cursor.version !== 1 || cursor.leagueId !== leagueId || cursor.seasonId !== (seasonId ?? null) || (cursor.gameId ?? null) !== (input.gameId ?? null) ||
            cursor.query !== query || !text(cursor.sk) || !cursor.sk.startsWith("PLAYER#") || Buffer.byteLength(cursor.sk) > 1024) throw new Error();
        if (cursor.revision !== revision.value.revision || cursor.epoch !== control.value.epoch) {
          throw new PlayerIdentityError("player_search_changed", 409, "The player list changed. Search again.");
        }
        ExclusiveStartKey = { pk: { S: pk }, sk: { S: cursor.sk } };
      } catch (error) {
        if (error instanceof PlayerIdentityError) throw error;
        throw new PlayerIdentityError("invalid_player_cursor", 400, "Start a new player search.");
      }
    }
    const entries: Array<PlayerDirectoryEntry & { inGame?: boolean }> = [];
    const cache = new IdentityReadCache(this.client, this.tableName, { now, deadlineMs, deadlineError: budgetExpired });
    const cachedPlanner = new PlayerIdentityPlanner(cache, this.tableName);
    let key: Item | undefined = ExclusiveStartKey;
    // PLAYER# precedes every valid hashed directory row. It is a valid restart
    // position when the deadline expires before even the first row is consumed.
    let processedKey: Item = ExclusiveStartKey ?? { pk: { S: pk }, sk: { S: "PLAYER#" } };
    let rowsRead = 0, pagesRead = 0;
    const compare = (left: string, right: string) => Buffer.compare(Buffer.from(left), Buffer.from(right));
    const validCursor = (candidate: Item) => candidate.pk?.S === pk && text(candidate.sk?.S) &&
      candidate.sk.S.startsWith("PLAYER#") && Buffer.byteLength(candidate.sk.S) <= 1024;
    try { do {
    checkBudget();
    const physicalLimit = Math.min(25, 250 - rowsRead);
    const page = await this.client.send(new QueryCommand({ TableName: this.tableName,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :skPrefix)",
      ExpressionAttributeValues: { ":pk": { S: pk }, ":skPrefix": { S: "PLAYER#" } },
      ConsistentRead: true, Limit: physicalLimit, ExclusiveStartKey: key })) as QueryCommandOutput;
    pagesRead++;
    const items = page.Items ?? [];
    if (!Array.isArray(items) || items.length > physicalLimit) return invalid();
    rowsRead += items.length;
    const next = page.LastEvaluatedKey && Object.keys(page.LastEvaluatedKey).length ? page.LastEvaluatedKey : undefined;
    let previous = key?.sk?.S;
    // Validate the complete physical page before treating any prefix as a
    // logical result page. Query order is UTF-8 key order, not locale order.
    for (const item of items) {
      if (!validCursor(item) || (previous !== undefined && compare(item.sk!.S!, previous) <= 0)) return invalid();
      previous = item.sk!.S!;
    }
    if (next && (!validCursor(next) || (key && compare(next.sk!.S!, key.sk!.S!) <= 0) ||
        (previous !== undefined && compare(next.sk!.S!, previous) < 0))) return invalid();
    const pageEntries = items.map(item => {
      const raw = parse(item, pk, item.sk!.S!, "leaguePlayer") as PlayerDirectoryEntry;
      const entry = directoryEntry(raw, raw?.playerId);
      if (item.sk!.S! !== identityDirectorySk(entry.playerId)) return invalid();
      return entry;
    });
    const candidates = pageEntries.filter(entry => entry.active && [entry.nickname, ...entry.formerNames].some(name => name.toLocaleLowerCase("en-AU").includes(query)));
    checkBudget();
    await cache.prefetch(candidates.map(entry => ({ pk: `PLAYER#${entry.playerId}`, sk: "IDENTITY" })));
    const metadataKeys: IdentityReadKey[] = [], registrationKeys: IdentityReadKey[] = [];
    for (const entry of candidates) {
      const item = await cachedPlanner.get(`PLAYER#${entry.playerId}`, "IDENTITY");
      if (!item) return invalid();
      const identity = validateIdentity(parse(item, `PLAYER#${entry.playerId}`, "IDENTITY", "playerIdentity"), entry.playerId);
      if (identity.rootId !== entry.playerId) return invalid();
      for (const member of identity.members) {
        metadataKeys.push({ pk: `PLAYER#${member}`, sk: "IDENTITY" });
        if (seasonId) metadataKeys.push({ pk: `PLAYER#${member}`, sk: identitySeasonKey(leagueId, seasonId) });
        if (input.gameId !== undefined) for (const sk of [`PLAYER#${member}`, ...["red", "blue", "yellow"].map(team => `ROSTER#${team}#${member}`)]) {
          if (Buffer.byteLength(sk) <= 1024) registrationKeys.push({ pk: `GAME#${input.gameId}`, sk });
        }
      }
    }
    await cache.prefetch(metadataKeys);
    await cache.prefetch(registrationKeys);
    checkBudget();
    key = next;
    for (const [index, item] of items.entries()) {
      checkBudget();
      const entry = pageEntries[index]!;
      if (!entry.active || ![entry.nickname, ...entry.formerNames].some(name => name.toLocaleLowerCase("en-AU").includes(query))) {
        processedKey = { pk: item.pk!, sk: item.sk! }; continue;
      }
      const identity = await cachedPlanner.resolve(entry.playerId);
      if (identity.root.value.playerId !== entry.playerId) return invalid();
      if (seasonId) {
        let included = false;
        for (const member of identity.root.value.members) {
          const marker = await cachedPlanner.get(`PLAYER#${member}`, identitySeasonKey(leagueId, seasonId));
          if (!marker) continue;
          const value = parse(marker, `PLAYER#${member}`, identitySeasonKey(leagueId, seasonId), "playerSeasonMembership") as Record<string, unknown>;
          if (!value || value.playerId !== member || value.leagueId !== leagueId || value.seasonId !== seasonId) return invalid();
          included = true;
        }
        if (!included) { processedKey = { pk: item.pk!, sk: item.sk! }; continue; }
      }
      entries.push({ ...entry, ...(input.gameId === undefined ? {} : { inGame: await cachedPlanner.registeredOriginal(identity, input.gameId) !== null }) });
      processedKey = { pk: item.pk!, sk: item.sk! };
      if (entries.length === limit) {
        // Never skip unconsumed rows from the fetched page. Re-query strictly
        // after this processed key, not after the page's continuation key.
        if (index + 1 < items.length || next) key = { pk: item.pk!, sk: item.sk! };
        break;
      }
    }
    if (key && entries.length < limit) processedKey = key;
    } while (key && entries.length < limit && rowsRead < 250 && pagesRead < 10);
    } catch (error) {
      if (error !== budgetExpired) throw error;
      key = processedKey;
    }
    const [after, afterControl] = await Promise.all([
      this.record(pk, "PLAYER_DIRECTORY", "playerDirectoryRevision", { revision: "legacy" }), this.readControl(),
    ]);
    if (!after.value || !text(after.value.revision)) return invalid();
    if (after.value.revision !== revision.value.revision || JSON.stringify(afterControl.value) !== JSON.stringify(control.value)) {
      throw new PlayerIdentityError("player_search_changed", 409, "The player list changed. Search again.");
    }
    return { entries, cursor: key ? Buffer.from(JSON.stringify({ version: 1, leagueId, seasonId: seasonId ?? null, gameId: input.gameId ?? null,
      query, revision: revision.value.revision, epoch: control.value.epoch, sk: key.sk!.S })).toString("base64url") : null,
      ...(key && entries.length < limit ? { searchIncomplete: true } : {}) };
  }

  writableControl(control: IdentitySnapshot<IdentityControl>): TransactWriteItem {
    if (control.value.mode === "paused") throw new PlayerIdentityError("player_writes_paused", 503,
      "Player updates are temporarily paused. Please try again shortly.");
    return identityCondition(this.tableName, control);
  }

  requireCoverage(control: IdentitySnapshot<IdentityControl>): void {
    if (!control.item || control.value.mode !== "fenced" || control.value.coverage !== "verified") {
      throw new PlayerIdentityError("player_directory_preparing", 503, "The player list is being prepared. Please try again shortly.");
    }
  }

  requireDirectory(control: IdentitySnapshot<IdentityControl>): void {
    // Only audited cutover enters fenced mode. Later deletion invalidates merge
    // coverage, but retained historical league/season associations stay valid
    // for reuse. Directory presentation must not claim live game counts/dates.
    if (!control.item || control.value.mode !== "fenced") {
      throw new PlayerIdentityError("player_directory_preparing", 503, "The player list is being prepared. Please try again shortly.");
    }
  }

  async resolve(playerId: string, fallbackName?: string): Promise<ResolvedPlayerIdentity> {
    if (!validPlayerIdentityId(playerId)) throw new PlayerIdentityError("invalid_player_id", 400, "Choose a valid player.");
    const pk = `PLAYER#${playerId}`, sk = "IDENTITY";
    const item = await this.get(pk, sk);
    if (!item) {
      const retiredPk = "PLAYER_IDENTITY_TOMBSTONE", retiredSk = retiredPlayerSk(playerId);
      const retired = await this.get(retiredPk, retiredSk);
      if (retired) {
        validateRetiredPlayer(parse(retired, retiredPk, retiredSk, "playerIdentityTombstone"), retiredSk.slice("PLAYER#".length));
        throw new PlayerIdentityError("player_deleted", 410, "This player profile is no longer available.");
      }
      if (!text(fallbackName)) return invalid();
      const root = { pk, sk, item: null, value: { playerId, rootId: playerId, members: [playerId],
        identityVersion: 0, writeVersion: "legacy", displayName: fallbackName, formerNames: [] } };
      return { original: root, root };
    }
    const original = { pk, sk, item, value: validateIdentity(parse(item, pk, sk, "playerIdentity"), playerId) };
    if (original.value.rootId === playerId) { await this.verifyMembers(original); return { original, root: original }; }
    const rootId = original.value.rootId, rootPk = `PLAYER#${rootId}`;
    const rootItem = await this.get(rootPk, sk);
    if (!rootItem) return invalid();
    const root = { pk: rootPk, sk, item: rootItem, value: validateIdentity(parse(rootItem, rootPk, sk, "playerIdentity"), rootId) };
    // Consolidation rewrites the complete bounded alias closure atomically.
    // Chains, cycles and unlisted aliases are corruption, not partial groups.
    if (root.value.rootId !== rootId || !root.value.members.includes(playerId)) return invalid();
    await this.verifyMembers(root);
    return { original, root };
  }

  private async verifyMembers(root: IdentitySnapshot<PlayerIdentity>): Promise<void> {
    for (const member of root.value.members) {
      if (member === root.value.playerId) continue;
      const pk = `PLAYER#${member}`;
      const item = await this.get(pk, "IDENTITY");
      if (!item) return invalid();
      const alias = validateIdentity(parse(item, pk, "IDENTITY", "playerIdentity"), member);
      if (alias.rootId !== root.value.playerId) return invalid();
    }
  }

  planRevision(identity: ResolvedPlayerIdentity, now: string, ownershipChanged = false,
    unusedGameProfile?: UnusedGameProfile): TransactWriteItem[] {
    const version = identity.root.value.identityVersion + (ownershipChanged ? 1 : 0);
    if (!Number.isSafeInteger(version)) return invalid();
    const checks: TransactWriteItem[] = [];
    if (!identity.root.item) {
      // A writer can observe an absent identity on either side of retirement.
      // Require the retirement marker to still be absent when creating a root.
      checks.push(identityCondition(this.tableName, { pk: "PLAYER_IDENTITY_TOMBSTONE",
        sk: retiredPlayerSk(identity.root.value.playerId), item: null, value: null }));
    }
    if (identity.original.pk !== identity.root.pk) checks.push(identityCondition(this.tableName, identity.original));
    const { unusedGameProfile: _previousOrigin, ...current } = identity.root.value;
    const writeVersion = randomUUID();
    return [
      ...checks,
      identityPut(this.tableName, identity.root, "playerIdentity", {
        ...current, identityVersion: version, writeVersion,
        ...(unusedGameProfile ? { unusedGameProfile: { ...unusedGameProfile, writeVersion } } : {}),
      }, now),
    ];
  }

  planCoverageInvalidation(control: IdentitySnapshot<IdentityControl>, now: string): TransactWriteItem {
    this.writableControl(control);
    return identityPut(this.tableName, control, "playerIdentityControl", {
      ...control.value, epoch: randomUUID(), coverage: "unknown",
    }, now);
  }

  planStructureChange(control: IdentitySnapshot<IdentityControl>, now: string): TransactWriteItem {
    this.writableControl(control);
    // Structure creation is infrequent. Advancing the shared epoch also fences
    // legacy sessions without a league field: a delete cannot commit using an
    // emptiness read made before a concurrent child was created.
    return identityPut(this.tableName, control, "playerIdentityControl", { ...control.value, epoch: randomUUID() }, now);
  }

  async liveScope(kind: "game" | "season" | "league", ids: string[]): Promise<TransactWriteItem> {
    if (!ids.every(text) || ids.length !== (kind === "season" ? 2 : 1)) return invalid();
    const snapshot = await this.record("PLAYER_IDENTITY_TOMBSTONE", identityTombstoneSk(kind, ids), "playerIdentityTombstone", { kind, ids });
    if (snapshot.item) throw new PlayerIdentityError("player_context_deleted", 409, "This game or league is no longer available.");
    return identityCondition(this.tableName, snapshot);
  }

  async planDeletion(kind: "game" | "season" | "league", ids: string[], now: string,
    game?: Omit<MembershipContext, "registeredPlayerId">,
    expectedControl?: IdentitySnapshot<IdentityControl>): Promise<TransactWriteItem[]> {
    if (!ids.every(text) || ids.length !== (kind === "season" ? 2 : 1)) return invalid();
    // Registrations and event targets survive game deletion. Retain only the
    // original membership scope so reconciliation never has to guess its league
    // from an opaque ID. This is not a public result or a games-played count.
    if (kind === "game" ? !game || game.gameId !== ids[0] || !text(game.leagueId) ||
        !text(game.seasonId) || !date(game.gameStartTs) : game !== undefined) return invalid();
    const value = { kind, ids, ...(game ? { game } : {}) };
    const control = expectedControl ?? await this.readControl();
    const snapshot = await this.record("PLAYER_IDENTITY_TOMBSTONE", identityTombstoneSk(kind, ids), "playerIdentityTombstone", value);
    if (JSON.stringify(snapshot.value) !== JSON.stringify(value)) return invalid();
    return [this.planCoverageInvalidation(control, now), identityPut(this.tableName, snapshot, "playerIdentityTombstone", snapshot.value, now)];
  }
}
