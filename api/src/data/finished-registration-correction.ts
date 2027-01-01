import { GetItemCommand, QueryCommand, TransactWriteItemsCommand, type AttributeValue,
  type GetItemCommandOutput, type QueryCommandOutput, type TransactWriteItem } from "@aws-sdk/client-dynamodb";
import { createHash } from "node:crypto";
import { gamePk, gamePlayerSk, goalAuditSk, goalCorrectionOperationSk, goalEventIdSk, goalStateSk, leaguePk, metadataSk, playerPk, profileSk, rosterSk, seasonSk } from "./keys.js";
import { boundedIdentityTransaction, identityCondition, identityGameSk, identityPut, PlayerIdentityError,
  PlayerIdentityPlanner, type IdentityClient, type IdentitySnapshot } from "./player-identity.js";
import { historyGameFactsKey } from "./player-history-game-facts.js";
import { historySourceKey, historySourceVersion } from "./player-history-model.js";

type Item = Record<string, AttributeValue>;
type Row = IdentitySnapshot<Record<string, unknown> | null>;
type Key = { pk: string; sk: string };
type Outcome = "eligible" | "applied" | "already_applied";
type Failure = "invalid_scope" | "match_unavailable" | "match_history_unavailable" | "player_assigned" |
  "player_has_match_history" | "player_unavailable" | "stale_preview" | "receipt_conflict" | "transaction_failed";

interface Scope {
  leagueId: string;
  seasonId: string;
  gameId: string;
  gameStartTs: string;
  playerIds: string[];
}

interface Receipt {
  version: 1;
  scopeHash: string;
  fingerprint: string;
  actorRef: string;
  appliedAt: string;
}

const receiptSk = "FINISHED_REGISTRATION_CORRECTION";
const receiptType = "finishedRegistrationCorrection";
const teams = ["red", "blue", "yellow"];
const digestPattern = /^[0-9a-f]{64}$/;
const idPattern = /^[a-z0-9-]{1,128}$/;
const qaLeaguePattern = /^qa-finished-correction-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const prodScopeHash = "834d7349b1fb80b6c1039f2552f7611e91d5df1cff9271e88452911c9a099f49";

export class FinishedRegistrationCorrectionError extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

function reject(code: Failure): never {
  throw new FinishedRegistrationCorrectionError(code);
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const scopeHash = ({ leagueId, seasonId, gameId, gameStartTs, playerIds }: Scope) =>
  digest([leagueId, seasonId, gameId, gameStartTs, playerIds]);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === "string" && idPattern.test(value);
const isoDate = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
const isDigest = (value: unknown): value is string => typeof value === "string" && digestPattern.test(value);

export function validateFinishedCorrectionScope(stage: unknown, value: unknown): Scope {
  if (!isObject(value)) return reject("invalid_scope");
  const { leagueId, seasonId, gameId, gameStartTs, playerIds } = value;
  if (!identifier(leagueId) || !identifier(seasonId) || !identifier(gameId) || !isoDate(gameStartTs) ||
      !Array.isArray(playerIds) || playerIds.length !== 3 || !playerIds.every(identifier) ||
      new Set(playerIds).size !== 3) return reject("invalid_scope");
  const scope = { leagueId, seasonId, gameId, gameStartTs, playerIds: [...playerIds].sort() };
  if (stage === "qa" && qaLeaguePattern.test(leagueId) && gameId === `game-${leagueId}`) return scope;
  if (stage === "prod" && scopeHash(scope) === prodScopeHash) return scope;
  return reject("invalid_scope");
}

function record(key: Key, item: Item | null): Row {
  if (!item) return { ...key, item, value: null };
  if (item.pk?.S !== key.pk || item.sk?.S !== key.sk || !item.entityType?.S || !item.data?.S) {
    return reject("match_history_unavailable");
  }
  let value: unknown;
  try { value = JSON.parse(item.data.S); } catch { return reject("match_history_unavailable"); }
  if (!isObject(value)) return reject("match_history_unavailable");
  return { ...key, item, value };
}

function requireType(row: Row, type: string, code: Failure): Record<string, unknown> {
  if (!row.value || row.item?.entityType?.S !== type) return reject(code);
  return row.value;
}

function evidence(row: Row) {
  return [row.pk, row.sk, row.item?.entityType?.S, row.item?.data?.S, row.item?.createdAt?.S, row.item?.updatedAt?.S];
}

function check(tableName: string, row: Row) {
  const condition = identityCondition(tableName, row).ConditionCheck!;
  if (row.item?.createdAt?.S && row.item.updatedAt?.S) {
    condition.ConditionExpression += " AND #created = :created AND #updated = :updated";
    Object.assign(condition.ExpressionAttributeNames!, { "#created": "createdAt", "#updated": "updatedAt" });
    Object.assign(condition.ExpressionAttributeValues!, { ":created": row.item.createdAt, ":updated": row.item.updatedAt });
  }
  return condition;
}

function referencesTarget(value: unknown, targets: Set<string>): boolean {
  if (typeof value === "string") return targets.has(value);
  if (Array.isArray(value)) return value.some(entry => referencesTarget(entry, targets));
  return isObject(value) && Object.entries(value).some(([key, entry]) => targets.has(key) || referencesTarget(entry, targets));
}

function registrationKeys(scope: Scope) {
  const pk = gamePk(scope.gameId);
  return scope.playerIds.flatMap(id => [
    { pk, sk: gamePlayerSk(id) },
    { pk: playerPk(id), sk: identityGameSk(scope.gameId) },
  ]);
}

function response(scope: Scope, status: Outcome, fingerprint: string) {
  return { status, fingerprint, removals: registrationKeys(scope),
    revisions: [...scope.playerIds.map(id => ({ pk: playerPk(id), sk: "IDENTITY" })),
      { pk: leaguePk(scope.leagueId), sk: "PLAYER_DIRECTORY" }],
    receipt: { pk: gamePk(scope.gameId), sk: receiptSk } };
}

function hasGoalCredits(value: unknown, eventId: string): boolean {
  return isObject(value) && value.eventId === eventId && typeof value.scorerPlayerId === "string" &&
    Array.isArray(value.assistPlayerIds) && value.assistPlayerIds.every(id => typeof id === "string");
}

function validateMatchHistory(scope: Scope, rows: Map<string, Row>, game: Record<string, unknown>, goalState: Row) {
  const value = requireType(goalState, "goalState", "match_history_unavailable");
  if (value.gameId !== scope.gameId || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1) {
    return reject("match_history_unavailable");
  }
  const targets = new Set(scope.playerIds);
  if (referencesTarget(game.result, targets)) return reject("player_has_match_history");
  const audits = new Set<string>();
  const goals = new Map<string, string>();
  const guards = new Map<string, string>();
  for (const [sk, row] of rows) {
    if (sk.startsWith("ROSTER#")) {
      const roster = requireType(row, "roster", "match_history_unavailable");
      if (roster.gameId !== scope.gameId || typeof roster.playerId !== "string" ||
          typeof roster.teamId !== "string" || !teams.includes(roster.teamId) ||
          sk !== rosterSk(roster.teamId, roster.playerId)) return reject("match_history_unavailable");
      if (targets.has(roster.playerId)) return reject("player_assigned");
    }
    if (sk.startsWith("GOAL#")) {
      const goal = requireType(row, "goal", "match_history_unavailable");
      if (goal.gameId !== scope.gameId || typeof goal.eventId !== "string" || goals.has(goal.eventId) ||
          !hasGoalCredits(goal, goal.eventId)) return reject("match_history_unavailable");
      if (referencesTarget(goal, targets)) return reject("player_has_match_history");
      goals.set(goal.eventId, sk);
    }
    if (sk.startsWith("AUDIT#GOAL#")) {
      const audit = requireType(row, "goalAudit", "match_history_unavailable");
      const at = row.item?.createdAt?.S;
      if (audit.gameId !== scope.gameId || typeof audit.eventId !== "string" || typeof audit.auditId !== "string" ||
          !isoDate(at) || sk !== goalAuditSk(at, audit.auditId)) return reject("match_history_unavailable");
      const before = hasGoalCredits(audit.before, audit.eventId);
      const after = hasGoalCredits(audit.after, audit.eventId);
      const valid = (audit.action === "goal_created" && audit.before === null && after) ||
        (audit.action === "goal_updated" && before && after) ||
        ((audit.action === "goal_deleted" || audit.action === "goal_undo_last") && before && audit.after === null);
      if (!valid) return reject("match_history_unavailable");
      if (referencesTarget(audit, targets)) return reject("player_has_match_history");
      audits.add(audit.eventId);
    }
    if (sk.startsWith("GOAL_EVENT#")) {
      const guard = requireType(row, "goalEventId", "match_history_unavailable");
      if (guard.gameId !== scope.gameId || typeof guard.eventId !== "string" || typeof guard.goalSk !== "string" ||
          sk !== goalEventIdSk(guard.eventId)) return reject("match_history_unavailable");
      guards.set(guard.eventId, guard.goalSk);
    }
    if (sk.startsWith("GOAL_CORRECTION#")) {
      const operation = requireType(row, "goalCorrectionOperation", "match_history_unavailable");
      if (operation.gameId !== scope.gameId || typeof operation.eventId !== "string" || typeof operation.operationId !== "string" ||
          sk !== goalCorrectionOperationSk(operation.operationId) || !isObject(operation.result) ||
          !["goal_updated", "goal_deleted", "goal_undo_last"].includes(String(operation.action))) return reject("match_history_unavailable");
      if (referencesTarget(operation, targets)) return reject("player_has_match_history");
    }
  }
  // The one historical match has recorded goals. An empty or partial ledger is
  // insufficient evidence for this exception, even if no target appears in it.
  if (typeof value.latestEventId !== "string" || goals.get(value.latestEventId) !== value.latestGoalSk ||
      typeof value.latestGoalSk !== "string" || goals.size !== guards.size ||
      [...goals].some(([id, sk]) => !audits.has(id) || guards.get(id) !== sk)) return reject("match_history_unavailable");
}

export class FinishedRegistrationCorrection {
  private readonly identities: PlayerIdentityPlanner;

  constructor(private readonly client: IdentityClient, private readonly tableName: string) {
    this.identities = new PlayerIdentityPlanner(client, tableName);
  }

  private async read(pk: string, sk: string): Promise<Row> {
    const output = await this.client.send(new GetItemCommand({
      TableName: this.tableName, Key: { pk: { S: pk }, sk: { S: sk } }, ConsistentRead: true,
    })) as GetItemCommandOutput;
    return record({ pk, sk }, output.Item ?? null);
  }

  private async matchRows(pk: string) {
    const rows = new Map<string, Row>();
    let start: Item | undefined;
    let bytes = 0;
    do {
      const output = await this.client.send(new QueryCommand({
        TableName: this.tableName, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": { S: pk } },
        ConsistentRead: true, Limit: 128, ExclusiveStartKey: start,
      })) as QueryCommandOutput;
      for (const item of output.Items ?? []) {
        const sk = item.sk?.S;
        if (!sk || rows.has(sk)) return reject("match_history_unavailable");
        rows.set(sk, record({ pk, sk }, item));
        bytes += Buffer.byteLength(item.data?.S ?? "");
        if (rows.size > 512 || bytes > 1024 * 1024) return reject("match_history_unavailable");
      }
      if (output.LastEvaluatedKey && !output.Items?.length) return reject("match_history_unavailable");
      start = output.LastEvaluatedKey;
    } while (start);
    return rows;
  }

  private async getReceipt(scope: Scope): Promise<Receipt | null> {
    const row = await this.read(gamePk(scope.gameId), receiptSk);
    if (!row.item) return null;
    const value = requireType(row, receiptType, "receipt_conflict");
    if (value.version !== 1 || value.scopeHash !== scopeHash(scope) || !isDigest(value.fingerprint) ||
        !isDigest(value.actorRef) || !isoDate(value.appliedAt)) return reject("receipt_conflict");
    return { version: 1, scopeHash: value.scopeHash, fingerprint: value.fingerprint,
      actorRef: value.actorRef, appliedAt: value.appliedAt };
  }

  private async plan(scope: Scope, now: string) {
    const pk = gamePk(scope.gameId), league = leaguePk(scope.leagueId);
    const [metadata, goalState, leagueRow, season, source, facts, control, ...liveChecks] = await Promise.all([
      this.read(pk, metadataSk()), this.read(pk, goalStateSk()), this.read(league, metadataSk()),
      this.read(league, seasonSk(scope.seasonId)), this.read(league, historySourceKey(scope.leagueId).sk),
      this.read(league, historyGameFactsKey(scope.leagueId, scope.gameId).sk), this.identities.readControl(),
      this.identities.liveScope("league", [scope.leagueId]), this.identities.liveScope("season", [scope.leagueId, scope.seasonId]),
      this.identities.liveScope("game", [scope.gameId]),
    ] as const);
    this.identities.requireCoverage(control);
    const game = requireType(metadata, "game", "match_unavailable");
    const leagueData = requireType(leagueRow, "league", "match_unavailable");
    const seasonData = requireType(season, "season", "match_unavailable");
    if (game.gameId !== scope.gameId || game.leagueId !== scope.leagueId || game.seasonId !== scope.seasonId ||
        game.gameStartTs !== scope.gameStartTs || game.status !== "finished" || !isoDate(game.finishedAt) ||
        !isObject(game.result) || leagueData.leagueId !== scope.leagueId ||
        seasonData.leagueId !== scope.leagueId || seasonData.seasonId !== scope.seasonId) return reject("match_unavailable");
    const historySource = requireType(source, "playerHistorySource", "match_history_unavailable");
    if (historySource.leagueId !== scope.leagueId || historySource.version !== historySourceVersion ||
        typeof historySource.revision !== "string" || !historySource.revision.trim()) return reject("match_history_unavailable");
    const rows = await this.matchRows(pk);
    const currentMetadata = rows.get(metadata.sk), currentState = rows.get(goalState.sk);
    if (!currentMetadata || !currentState || digest(evidence(metadata)) !== digest(evidence(currentMetadata)) ||
        digest(evidence(goalState)) !== digest(evidence(currentState))) return reject("stale_preview");
    validateMatchHistory(scope, rows, game, goalState);
    if (facts.item) {
      const cached = requireType(facts, "playerHistoryGameFacts", "match_history_unavailable");
      if (!isObject(cached.facts) || cached.facts.leagueId !== scope.leagueId || cached.facts.gameId !== scope.gameId) {
        return reject("match_history_unavailable");
      }
      if (referencesTarget(cached, new Set(scope.playerIds))) return reject("player_has_match_history");
    }
    const players = await Promise.all(scope.playerIds.map(async registeredPlayerId => {
      const forward = rows.get(gamePlayerSk(registeredPlayerId));
      if (!forward) return reject("player_unavailable");
      const registration = requireType(forward, "gamePlayer", "player_unavailable");
      const [profile, identity] = await Promise.all([
        this.read(playerPk(registeredPlayerId), profileSk()), this.identities.resolve(registeredPlayerId),
      ]);
      const value = requireType(profile, "player", "player_unavailable");
      if (registration.gameId !== scope.gameId || registration.playerId !== registeredPlayerId ||
          value.playerId !== registeredPlayerId || value.claimedByUserId !== null ||
          identity.root.value.playerId !== registeredPlayerId || identity.root.value.members.length !== 1) {
        return reject("player_unavailable");
      }
      const slots = teams.map(team => ({ pk, sk: rosterSk(team, registeredPlayerId), item: null, value: null }));
      return { registeredPlayerId, identity, forward, profile, slots };
    }));
    const [identityActions, endMetadata, endGoalState, endControl] = await Promise.all([
      this.identities.planGameRemovals(players, scope, now), this.read(pk, metadataSk()), this.read(pk, goalStateSk()),
      this.identities.readControl(),
    ]);
    if (digest(evidence(metadata)) !== digest(evidence(endMetadata)) || digest(evidence(goalState)) !== digest(evidence(endGoalState)) ||
        control.item?.data?.S !== endControl.item?.data?.S) return reject("stale_preview");
    const checks = [metadata, goalState, leagueRow, season, source, facts, ...players.flatMap(player => [player.profile, ...player.slots])];
    const actions = boundedIdentityTransaction([
      this.identities.writableControl(control), ...liveChecks, ...identityActions,
      ...checks.map(row => ({ ConditionCheck: check(this.tableName, row) })),
      ...players.map(({ forward }) => ({ Delete: check(this.tableName, forward) })),
    ]);
    // The plan includes conditions for the reverse links, identity roots and
    // shared revision. Exclude freshly generated versions from the fingerprint.
    const conditions = actions.map(({ Put, Delete, ConditionCheck }) => Put
      ? { key: [Put.Item!.pk!.S, Put.Item!.sk!.S], expression: Put.ConditionExpression, values: Put.ExpressionAttributeValues }
      : Delete ?? ConditionCheck);
    const fingerprint = digest([1, this.tableName, scopeHash(scope), [...rows.values()].map(evidence), evidence(source),
      evidence(facts), conditions]);
    return { fingerprint, actions };
  }

  async preview(scope: Scope) {
    const receipt = await this.getReceipt(scope);
    if (receipt) return response(scope, "already_applied", receipt.fingerprint);
    const { fingerprint } = await this.plan(scope, new Date().toISOString());
    return response(scope, "eligible", fingerprint);
  }

  async apply(scope: Scope, expectedFingerprint: string, actorRef: string) {
    if (!isDigest(expectedFingerprint) || !isDigest(actorRef)) return reject("invalid_scope");
    const replay = (receipt: Receipt) => {
      if (receipt.fingerprint !== expectedFingerprint) return reject("receipt_conflict");
      return response(scope, "already_applied", receipt.fingerprint);
    };
    const prior = await this.getReceipt(scope);
    if (prior) return replay(prior);
    const now = new Date().toISOString();
    try {
      const { fingerprint, actions } = await this.plan(scope, now);
      if (fingerprint !== expectedFingerprint) return reject("stale_preview");
      const receipt: Receipt = { version: 1, scopeHash: scopeHash(scope), fingerprint, actorRef, appliedAt: now };
      const write = identityPut(this.tableName, { pk: gamePk(scope.gameId), sk: receiptSk, item: null, value: null },
        receiptType, receipt, now);
      await this.client.send(new TransactWriteItemsCommand({ TransactItems: boundedIdentityTransaction([...actions, write]) }));
      return response(scope, "applied", fingerprint);
    } catch (error) {
      const concurrent = await this.getReceipt(scope);
      if (concurrent) return replay(concurrent);
      if (error instanceof FinishedRegistrationCorrectionError || error instanceof PlayerIdentityError) throw error;
      return reject("transaction_failed");
    }
  }
}
