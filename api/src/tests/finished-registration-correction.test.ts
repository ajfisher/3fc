import assert from "node:assert/strict";
import test from "node:test";
import { GetItemCommand, QueryCommand, TransactWriteItemsCommand, type AttributeValue, type TransactWriteItem } from "@aws-sdk/client-dynamodb";
import { FinishedRegistrationCorrection, validateFinishedCorrectionScope } from "../data/finished-registration-correction.js";
import { identityDirectorySk, identityGameSk, identityItem, identityLeagueSk, identitySeasonKey } from "../data/player-identity.js";

type Item = Record<string, AttributeValue>;
const at = "2026-11-14T22:30:00.000Z";
const finishedAt = "2026-11-15T01:33:06.014Z";
const leagueId = "qa-finished-correction-00000000-0000-4000-8000-000000000001";
const gameId = `game-${leagueId}`, seasonId = "fixture-season";
const game = `GAME#${gameId}`, league = `LEAGUE#${leagueId}`;
const scope = validateFinishedCorrectionScope("qa", { leagueId, gameId, seasonId, gameStartTs: at, playerIds: ["c", "b", "a"] });
const goalSk = "GOAL#1#0002#000060#fixture-goal";
const auditSk = `AUDIT#GOAL#${at}#fixture-audit`;
const goal = { gameId, eventId: "fixture-goal", scorerPlayerId: "playing", assistPlayerIds: [] };
const keyId = ({ pk, sk }: Item) => JSON.stringify([pk!.S, sk!.S]);
const actor = "a".repeat(64);

class Fixture {
  readonly items = new Map<string, Item>();
  readonly correction = new FinishedRegistrationCorrection(this, "fixture");
  readonly writes: TransactWriteItem[][] = [];
  beforeWrite?: () => void;

  put(pk: string, sk: string, type: string, data: unknown, updatedAt = at) {
    const item = identityItem(pk, sk, type, data, updatedAt, at);
    this.items.set(keyId(item), item);
  }

  constructor() {
    this.put(league, "METADATA", "league", { leagueId });
    this.put(league, `SEASON#${seasonId}`, "season", { leagueId, seasonId });
    this.put(league, "PLAYER_DIRECTORY", "playerDirectoryRevision", { revision: "directory" });
    this.put(league, "HISTORY_SOURCE", "playerHistorySource", { leagueId, revision: "stable-source", version: 1 });
    this.put("PLAYER_IDENTITY", "CONTROL", "playerIdentityControl", {
      mode: "fenced", coverage: "verified", writerVersion: 1, epoch: "fixture",
    });
    this.put(game, "METADATA", "game", { ...scope, playerIds: undefined, status: "finished", finishedAt, result: { winnerTeamId: "red" } });
    this.put(game, "GOAL_STATE", "goalState", { gameId, revision: 1, latestGoalSk: goalSk, latestEventId: goal.eventId });
    this.put(game, goalSk, "goal", goal);
    this.put(game, `GOAL_EVENT#${goal.eventId}`, "goalEventId", { gameId, eventId: goal.eventId, goalSk });
    this.put(game, auditSk, "goalAudit", { gameId, auditId: "fixture-audit", eventId: goal.eventId, action: "goal_created", before: null, after: goal });
    this.put(game, "ROSTER#red#playing", "roster", { gameId, playerId: "playing", teamId: "red" });
    this.put(game, "PLAYER#playing", "gamePlayer", { gameId, playerId: "playing" });
    for (const playerId of scope.playerIds) {
      const pk = `PLAYER#${playerId}`;
      this.put(pk, "PROFILE", "player", { playerId, nickname: playerId, claimedByUserId: null });
      this.put(pk, "IDENTITY", "playerIdentity", { playerId, rootId: playerId, members: [playerId],
        identityVersion: 0, writeVersion: "initial", displayName: playerId, formerNames: [] });
      this.put(league, identityDirectorySk(playerId), "leaguePlayer", { playerId, nickname: playerId, active: true, formerNames: [] });
      this.put(pk, identityLeagueSk(leagueId), "playerLeagueMembership", { playerId, leagueId });
      this.put(pk, identitySeasonKey(leagueId, seasonId), "playerSeasonMembership", { playerId, leagueId, seasonId });
      this.put(pk, identityGameSk(gameId), "playerGameMembership", { playerId, leagueId, seasonId, gameId, gameStartTs: at, status: "scheduled" });
      this.put(game, `PLAYER#${playerId}`, "gamePlayer", { gameId, playerId });
    }
  }

  async send(command: unknown) {
    if (command instanceof GetItemCommand) {
      assert.equal(command.input.ConsistentRead, true);
      return { Item: this.items.get(keyId(command.input.Key!)) };
    }
    if (command instanceof QueryCommand) {
      assert.equal(command.input.ConsistentRead, true);
      return { Items: [...this.items.values()].filter(row => row.pk!.S === game) };
    }
    if (!(command instanceof TransactWriteItemsCommand)) throw new Error("Unexpected command");
    const actions = command.input.TransactItems!;
    this.writes.push(actions);
    this.beforeWrite?.();
    for (const { ConditionCheck, Delete, Put } of actions) {
      const action = (ConditionCheck ?? Delete ?? Put)!;
      const prior = this.items.get(keyId((ConditionCheck ?? Delete)?.Key ?? Put!.Item!));
      if (action.ConditionExpression?.includes("attribute_not_exists")) {
        if (prior) throw new Error("Conditional failure");
      } else {
        for (const [name, token] of [["data", ":data"], ["entityType", ":type"], ["createdAt", ":created"], ["updatedAt", ":updated"]]) {
          const expected = action.ExpressionAttributeValues?.[token];
          if (expected && prior?.[name]?.S !== expected.S) throw new Error("Conditional failure");
        }
      }
    }
    for (const { Delete, Put } of actions) {
      if (Delete) this.items.delete(keyId(Delete.Key!));
      if (Put) this.items.set(keyId(Put.Item!), Put.Item!);
    }
    return {};
  }
}

test("preview and apply touch only the reviewed pairs and concurrency revisions", async () => {
  const f = new Fixture();
  const untouched = new Map(f.items);
  const first = await f.correction.preview(scope);
  assert.equal(first.status, "eligible");
  assert.deepEqual(await f.correction.preview(scope), first);
  assert.deepEqual(f.items, untouched);
  assert.equal(f.writes.length, 0);
  assert.equal((await f.correction.apply(scope, first.fingerprint, actor)).status, "applied");
  const [write] = f.writes;
  assert.equal(write!.filter(action => action.Delete).length, 6);
  assert.equal(write!.filter(action => action.Put).length, 5);
  for (const { pk, sk } of first.removals) {
    const id = JSON.stringify([pk, sk]);
    assert.equal(f.items.has(id), false);
    untouched.delete(id);
  }
  for (const { pk, sk } of [...first.revisions, first.receipt]) {
    const id = JSON.stringify([pk, sk]);
    assert(f.items.delete(id));
    untouched.delete(id);
  }
  assert.deepEqual(f.items, untouched);
});

test("same approval returns the receipt even after a forward registration is recreated", async () => {
  const f = new Fixture();
  const first = await f.correction.preview(scope);
  await f.correction.apply(scope, first.fingerprint, actor);
  f.put(game, "PLAYER#a", "gamePlayer", { gameId, playerId: "a", registrationRevision: "readded" });
  const prior = new Map(f.items);
  assert.equal((await f.correction.apply(scope, first.fingerprint, actor)).status, "already_applied");
  await assert.rejects(f.correction.apply(scope, "b".repeat(64), actor), { code: "receipt_conflict" });
  assert.deepEqual(f.items, prior);
});

test("stale preview and commit race leave all six registrations present", async () => {
  const f = new Fixture();
  const first = await f.correction.preview(scope);
  f.put(game, "PLAYER#a", "gamePlayer", { gameId, playerId: "a", registrationRevision: "replaced" });
  await assert.rejects(f.correction.apply(scope, first.fingerprint, actor), { code: "stale_preview" });
  assert.equal(f.writes.length, 0);
  const second = await f.correction.preview(scope);
  f.beforeWrite = () => f.put(game, "ROSTER#blue#a", "roster", { gameId, playerId: "a", teamId: "blue" });
  await assert.rejects(f.correction.apply(scope, second.fingerprint, actor), { code: "transaction_failed" });
  for (const { pk, sk } of first.removals) assert(f.items.has(JSON.stringify([pk, sk])));
  assert.equal(f.items.has(JSON.stringify([first.receipt.pk, first.receipt.sk])), false);
});

test("assignment, historical scoring and claimed profiles each block the whole correction", async () => {
  const assigned = new Fixture();
  assigned.put(game, "ROSTER#red#a", "roster", { gameId, playerId: "a", teamId: "red" });
  await assert.rejects(assigned.correction.preview(scope), { code: "player_assigned" });
  const credited = new Fixture();
  credited.put(game, auditSk, "goalAudit", { gameId, auditId: "fixture-audit", eventId: goal.eventId, action: "goal_updated",
    before: { ...goal, assistPlayerIds: ["b"] }, after: goal });
  await assert.rejects(credited.correction.preview(scope), { code: "player_has_match_history" });
  const incomplete = new Fixture();
  incomplete.put(game, auditSk, "goalAudit", { gameId, auditId: "fixture-audit", eventId: goal.eventId,
    action: "goal_updated", before: {}, after: goal });
  await assert.rejects(incomplete.correction.preview(scope), { code: "match_history_unavailable" });
  const claimed = new Fixture();
  claimed.put("PLAYER#c", "PROFILE", "player", { playerId: "c", claimedByUserId: "owner" });
  await assert.rejects(claimed.correction.preview(scope), { code: "player_unavailable" });
  assert.equal(assigned.writes.length + credited.writes.length + claimed.writes.length, 0);
});

test("cloud scope is restricted to the reviewed production set or a named QA fixture", () => {
  assert.throws(() => validateFinishedCorrectionScope("prod", scope), { code: "invalid_scope" });
  assert.throws(() => validateFinishedCorrectionScope("qa", { ...scope, gameId: "another-game" }), { code: "invalid_scope" });
  assert.throws(() => validateFinishedCorrectionScope("qa", { ...scope, playerIds: ["a", "a", "c"] }), { code: "invalid_scope" });
  assert.deepEqual(scope.playerIds, ["a", "b", "c"]);
});
