import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import test from "node:test";
import { publicPlayerSchema } from "../contracts/core-write.js";
import { readJoinPlayerContext, readRosterPlayerData, type PlayerReadRepository } from "../player-reads.js";
import { handleLocalJoinPlayerContextRoute } from "../server.js";

const timestamp = "2026-09-08T10:00:00.000Z";
const player = { playerId: "player-one", nickname: "Same name", createdAt: timestamp, updatedAt: timestamp };
const link = { gameId: "game-one", playerId: player.playerId, registrationRevision: "registration-revision",
  createdAt: timestamp, updatedAt: timestamp };
const contextQuery = (id: string) => new URLSearchParams({ playerId: id }).toString();
function fixture(overrides: Partial<PlayerReadRepository> = {}): PlayerReadRepository {
  return {
    async getGameByJoinCode(code) { return code === "ABCD2345" ? { gameId: "game-one", joinCode: code } : null; },
    async getGamePlayer(gameId, playerId) { return gameId === link.gameId && playerId === link.playerId ? link : null; },
    async getPlayer(id, options) { assert.equal(options?.consistentRead, true); return id === player.playerId ? { ...player, claimedByUserId: "private@example.com", access: { userId: "private-subject" } } : null; },
    async getPlayerView(id) {
      const resolved = await this.getPlayer(id, { consistentRead: true });
      return resolved ? { originalPlayerId: id, canonicalPlayerId: id, player: resolved } : null;
    },
    async getPlayerViews(ids) {
      return new Map(await Promise.all(ids.map(async id => [id, await this.getPlayerView(id)] as const)));
    },
    async listGamePlayers(_id, options) { assert.deepEqual(options, { complete: true, consistentRead: true }); return [link]; },
    async listGameRoster(_id, options) { assert.deepEqual(options, { complete: true, consistentRead: true }); return []; },
    ...overrides,
  };
}

test("join context identifies exact membership without private fields, claiming or nickname resolution", async () => {
  assert.deepEqual(await readJoinPlayerContext(fixture(), "abcd2345", contextQuery("player-one")), {
    statusCode: 200, payload: { gameId: "game-one", joinCode: "ABCD2345", player },
  });
  assert.equal(publicPlayerSchema.safeParse({ ...player, access: { userId: "private" } }).success, false);
  assert.equal(publicPlayerSchema.safeParse({ ...player, claimedByUserId: "private" }).success, false);
  let profileReads = 0;
  const mismatched = fixture({
    async getGamePlayer() { return { ...link, gameId: "another-game" }; },
    async getPlayer() { profileReads += 1; return player; },
  });
  const expected = { statusCode: 404, payload: { error: "not_found", message: "This player link is unavailable." } };
  assert.deepEqual(await readJoinPlayerContext(mismatched, "ABCD2345", contextQuery("player-one")), expected);
  assert.equal(profileReads, 0);
  assert.deepEqual(await readJoinPlayerContext(fixture(), "ABCD2345", contextQuery("same-name-but-other-id")), expected);
  assert.deepEqual(await readJoinPlayerContext(fixture(), "BCDE2345", contextQuery("player-one")), expected);
  assert.deepEqual(await readJoinPlayerContext(fixture({ async getPlayer() { return null; } }), "ABCD2345", contextQuery("player-one")), expected);
});

test("canonical display preserves the historical registration ID in join and roster responses", async () => {
  const repository = fixture({
    async getPlayer() { throw new Error("Raw profile must not be presented"); },
    async getPlayerView(id) { return { originalPlayerId: id, canonicalPlayerId: "retained-player",
      player: { ...player, playerId: id, nickname: "Retained name", claimedByUserId: "private-owner" } }; },
  });
  const context = await readJoinPlayerContext(repository, "ABCD2345", contextQuery(player.playerId));
  assert.equal(context.statusCode, 200);
  assert.equal("player" in context.payload && context.payload.player.playerId, player.playerId);
  assert.equal("player" in context.payload && context.payload.player.nickname, "Retained name");
  const roster = await readRosterPlayerData(repository, link.gameId);
  assert.equal(roster.unassignedPlayers[0].playerId, player.playerId);
  assert.equal(roster.unassignedPlayers[0].nickname, "Retained name");
  assert.doesNotMatch(JSON.stringify([context, roster.unassignedPlayers]), /private-owner|retained-player|claimedBy/);
});

test("join context rejects ambiguous or malformed queries and preserves exact opaque player IDs", async () => {
  let reads = 0;
  const unread = fixture({ async getGameByJoinCode() { reads += 1; return null; } });
  for (const [code, query] of [
    ["short", "playerId=player-one"], ["%E0%A4%A", "playerId=player-one"],
    ["ABCD2345", ""], ["ABCD2345", "playerId"], ["ABCD2345", "playerId="],
    ["ABCD2345", "playerId=%20"], ["ABCD2345", "playerId=%E0%A4%A"],
    ["ABCD2345", "playerId=%ZZ"], ["ABCD2345", "playerId=%ED%A0%80"],
    ["ABCD2345", "playerId=\ud800"], ["ABCD2345", "playerId=one&playerId=two"],
    ["ABCD2345", "playerId=one&%70layerId=two"], ["ABCD2345", "playerId=one&extra=two"],
    ["ABCD2345", "other=one"], ["ABCD2345", "player%ZZId=one"],
  ]) {
    assert.equal((await readJoinPlayerContext(unread, code, query)).statusCode, 400);
  }
  assert.equal(reads, 0);
  for (const id of ["player\\one", "player/one", "player-" + "x".repeat(700), "player-\rlegacy", "player-\u0000legacy", "player%2Fone%ZZ", "player+one", "player one", "player&one=two", "..", "Zoë ⚽"]) {
    const opaque = fixture({
      async getGamePlayer(gameId, requestedId) { assert.equal(requestedId, id); return { ...link, gameId, playerId: id }; },
      async getPlayer(requestedId, options) { assert.equal(requestedId, id); assert.equal(options?.consistentRead, true); return { ...player, playerId: id }; },
    });
    const result = await readJoinPlayerContext(opaque, "ABCD2345", contextQuery(id));
    assert.equal(result.statusCode, 200);
    assert.equal("player" in result.payload && result.payload.player.playerId, id);
  }
  const failed = await readJoinPlayerContext(fixture({ async getGamePlayer() { throw new Error("private SDK diagnostic"); } }), "ABCD2345", contextQuery("player-one"));
  assert.equal(failed.statusCode, 503);
  assert.doesNotMatch(JSON.stringify(failed), /private|SDK/);
});

test("complete roster identities use the bulk reader beyond the recent-search cap", async () => {
  const records = Array.from({ length: 45 }, (_, index) => ({ ...player, playerId: `player-${index}`, nickname: "Same name", claimedByUserId: "private@example.com" }));
  const reads: string[][] = [];
  const repository = fixture({
    async listGamePlayers(gameId, options) { assert.deepEqual(options, { complete: true, consistentRead: true }); return [...records, records[0]].map((entry) => ({ ...link, gameId, playerId: entry.playerId })); },
    async listGameRoster(gameId, options) { assert.deepEqual(options, { complete: true, consistentRead: true }); return records.slice(0, 21).map((entry) => ({ ...link, gameId, playerId: entry.playerId, teamId: "red" as const })); },
    async getPlayerView() { assert.fail("rosters must not fan out individual player reads"); },
    async getPlayerViews(ids) {
      reads.push([...ids]);
      return new Map(ids.map(id => [id, { originalPlayerId: id, canonicalPlayerId: id, player: records.find(entry => entry.playerId === id)! }]));
    },
  });
  const result = await readRosterPlayerData(repository, "game-one");
  assert.equal(result.roster.length, 21);
  assert.equal(result.unassignedPlayers.length, 24);
  assert.equal(new Set(result.unassignedPlayers.map((entry) => entry.playerId)).size, 24);
  assert.equal(reads.length, 1); assert.equal(reads[0].length, 45); assert.equal(new Set(reads[0]).size, 45);
  for (const entry of result.unassignedPlayers) assert.deepEqual(Object.keys(entry).sort(),
    ["createdAt", "nickname", "playerId", "registrationRevision", "updatedAt"]);
  assert.doesNotMatch(JSON.stringify(result.unassignedPlayers), /private|claimedBy|access/);
  const moved = await readRosterPlayerData({ ...repository, async listGameRoster(gameId) { return records.slice(0, 22).map((entry) => ({ ...link, gameId, playerId: entry.playerId, teamId: "red" as const })); } }, "game-one");
  assert.equal(moved.unassignedPlayers.length, 23);
  assert.equal(moved.unassignedPlayers.some((entry) => entry.playerId === "player-21"), false);
});

test("roster reads never pair a pre-transfer assignment with its replacement registration revision", async () => {
  let playerReads = 0; let rosterReads = 0;
  const oldLink = { ...link, registrationRevision: "old-revision", updatedAt: "2026-09-08T10:00:00.000Z" };
  const newLink = { ...link, registrationRevision: "new-revision", updatedAt: "2026-09-08T10:00:01.000Z" };
  const repository = fixture({
    async listGamePlayers(_gameId, options) {
      assert.deepEqual(options, { complete: true, consistentRead: true });
      playerReads += 1;
      return playerReads === 1 ? [oldLink] : [newLink];
    },
    async listGameRoster(gameId, options) {
      assert.deepEqual(options, { complete: true, consistentRead: true });
      rosterReads += 1;
      return [{ ...link, gameId, teamId: rosterReads === 1 ? "red" as const : "blue" as const }];
    },
  });
  const result = await readRosterPlayerData(repository, "game-one");
  assert.equal(playerReads, 4); assert.equal(rosterReads, 2);
  assert.equal(result.roster[0]?.teamId, "blue");
  assert.equal(result.registrationRevisions.get(player.playerId), "new-revision");
});

test("roster reads fail closed when registration revisions keep changing", async () => {
  let playerReads = 0; let rosterReads = 0;
  await assert.rejects(readRosterPlayerData(fixture({
    async listGamePlayers(gameId) {
      playerReads += 1;
      return [{ ...link, gameId, registrationRevision: `revision-${playerReads}` }];
    },
    async listGameRoster(gameId) {
      rosterReads += 1;
      return [{ ...link, gameId, teamId: "red" as const }];
    },
  }), "game-one"), /membership could not be confirmed/);
  assert.equal(playerReads, 6); assert.equal(rosterReads, 3);
});

test("roster read rejects missing or failed bulk results without falling back to individual reads", async () => {
  await assert.rejects(readRosterPlayerData(fixture({ async getPlayer() { return null; } }), "game-one"), /could not be loaded/);
  await assert.rejects(readRosterPlayerData(fixture({ async listGamePlayers() { return [{ ...link, gameId: "other" }]; } }), "game-one"), /membership/);
  await assert.rejects(readRosterPlayerData(fixture({ async getPlayerViews() { return new Map(); } }), "game-one"), /could not be loaded/);
  let reads = 0;
  await assert.rejects(readRosterPlayerData(fixture({
    async listGamePlayers() { return Array.from({ length: 30 }, (_, index) => ({ ...link, playerId: `player-${index}` })); },
    async getPlayerView() { assert.fail("failed bulk reads cannot restore per-player fan-out"); },
    async getPlayerViews() { reads++; throw new Error("unavailable"); },
  }), "game-one"), /could not be loaded/);
  assert.equal(reads, 1);
});

test("local join context adapter requires a session and returns shared safe no-store responses", async () => {
  const request = { headers: { origin: "https://qa.3fc.football" } } as IncomingMessage;
  const session = { sessionId: "session", email: "person@example.com", createdAt: timestamp, expiresAt: "2026-09-16T10:00:00.000Z" };
  for (const signedIn of [false, true]) {
    let read = false; let code = 0; let headers: Record<string, string> = {}; let body = "";
    const response = { writeHead(status: number, values: Record<string, string>) { code = status; headers = values; }, end(value: string) { body = value; } } as unknown as ServerResponse;
    await handleLocalJoinPlayerContextRoute({ request, response, session: signedIn ? session : null,
      rawJoinCode: "ABCD2345", rawQueryString: contextQuery("player-one"), playerRepository: fixture({ async getGameByJoinCode(joinCode) { read = true; return { gameId: "game-one", joinCode }; } }),
    });
    assert.equal(code, signedIn ? 200 : 401); assert.equal(read, signedIn);
    assert.equal(headers["Cache-Control"], "no-store");
    if (signedIn) assert.deepEqual(JSON.parse(body), { gameId: "game-one", joinCode: "ABCD2345", player });
    assert.doesNotMatch(body, /person@example|private@example|claimedByUserId|access/);
  }
  for (const scenario of [
    { code: "short", id: "player-one", repository: fixture(), expected: 400 },
    { code: "ABCD2345", id: "missing", repository: fixture(), expected: 404 },
    { code: "BCDE2345", id: "player-one", repository: fixture(), expected: 404 },
    { code: "ABCD2345", id: "player-one", repository: fixture({ async getGamePlayer() { throw new Error("private SDK diagnostic"); } }), expected: 503 },
  ]) {
    let code = 0; let headers: Record<string, string> = {}; let body = "";
    const response = { writeHead(status: number, values: Record<string, string>) { code = status; headers = values; }, end(value: string) { body = value; } } as unknown as ServerResponse;
    await handleLocalJoinPlayerContextRoute({ request, response, session, rawJoinCode: scenario.code, rawQueryString: contextQuery(scenario.id), playerRepository: scenario.repository });
    assert.equal(code, scenario.expected); assert.equal(headers["Cache-Control"], "no-store");
    assert.doesNotMatch(body, /person@example|private|SDK|claimedByUserId|access/);
  }
});
