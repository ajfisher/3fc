import { HomeLeagueRead, setHomeLeagueReader } from "../data/home-league-read.js";
import { handleHomeLeaguePage } from "../home-league-routes.js";
import { HomeLeagueCoverageRunner } from "../data/home-league-coverage.js";
import { homeAccountPk, homeLeagueSk, homeLeagueLookupPut } from "../data/home-league-lookup.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hashPlayerProofSecret, PlayerProofError } from "../auth/player-proof.js";
import { magicLinkSubjectForEmail, type MagicLinkStartOptions } from "../auth/magic-link.js";
import { PlayerIdentityPlanner, PlayerIdentityError, identityItem, boundedIdentityTransaction, identityCondition,
  validateIdentity, identityDirectorySk, identitySeasonKey, identityTombstoneSk, identityGameSk, identityLeagueSk,
  retiredPlayerSk } from "../data/player-identity.js";
import { PlayerIdentityMigration, type IdentityMigrationManifest } from "../data/player-identity-migration.js";
import { goalStateSk, idempotencyPk, playerClaimSk, rosterRemovalSk } from "../data/keys.js";
import { emptyAccumulator } from "../achievements/evaluate.js";
import { historyJobKey } from "../data/player-history-coordinator.js";
import { historyHash, historyPartition, historyRow, type HistoryGeneration, type HistoryPublication } from "../data/player-history-model.js";
import { createLambdaCoreHandler } from "../lambda-core.js";
import { handleGetAuthSession, handleLocalPlayerProofRoute, handleLocalPlayerDirectoryRoute } from "../server.js";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  BatchGetItemCommand,
  DeleteItemCommand,
  GetItemCommand,
  ScanCommand,
  type AttributeValue,
  PutItemCommand,
  QueryCommand,
  TransactGetItemsCommand,
  TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import {
  activeSeconds, clockVersion, MAX_CLOCK_HOLDS, validClockHolds,
  createDefaultThirdTimerSegments,
  DEFAULT_THIRD_LENGTH_MINUTES,
  formatThirdDisplayTime,
  type TeamId,
} from "@3fc/contracts";

import {
  buildJoinCodeForGameId,
  GameAlreadyExistsError,
  GameJoinCodeCollisionError,
  GameJoinRegistrationError,
  GameMutationStateError,
  GameTimerTransitionError,
  GoalCreationError,
  LeagueInviteError,
  PlayerClaimError,
  ThreeFcRepository,
} from "../data/repository.js";

type Item = Record<string, AttributeValue>;

interface ObservedQuery {
  pk: string;
  skPrefix: string;
  consistentRead?: boolean;
}

class InMemoryDynamoClient {
  private readonly items = new Map<string, Item>();
  private readonly queries: ObservedQuery[] = [];
  private beforeNextPut: (() => void) | null = null;
  private afterNextQuery: (() => void) | null = null;
  private queryPageSize: number | null = null;
  readonly getItemRequests: Array<{ pk: string; sk: string; consistentRead: boolean }> = [];
  readonly transactGetRequests: Array<Array<{ pk: string; sk: string }>> = [];

  seedItem(item: Item): void {
    const pk = this.readString(item.pk, "pk");
    const sk = this.readString(item.sk, "sk");
    this.items.set(`${pk}|${sk}`, item);
  }

  readItem(pk: string, sk: string): Item | undefined {
    return this.items.get(`${pk}|${sk}`);
  }

  deleteItem(pk: string, sk: string): void {
    this.items.delete(`${pk}|${sk}`);
  }

  readQueries(): readonly ObservedQuery[] {
    return this.queries;
  }

  runBeforeNextPut(callback: () => void): void {
    this.beforeNextPut = callback;
  }

  runAfterNextQuery(callback: () => void): void {
    this.afterNextQuery = callback;
  }

  setQueryPageSize(size: number | null): void {
    this.queryPageSize = size;
  }

  async send(command: unknown): Promise<unknown> {
    if (command instanceof PutItemCommand) {
      const item = command.input.Item;
      if (!item) {
        throw new Error("PutItemCommand is missing Item.");
      }

      const pk = this.readString(item.pk, "pk");
      const sk = this.readString(item.sk, "sk");
      const id = `${pk}|${sk}`;

      if (this.beforeNextPut) {
        const callback = this.beforeNextPut;
        this.beforeNextPut = null;
        callback();
      }

      if (
        command.input.ConditionExpression &&
        !this.conditionMatches(
        command.input.ConditionExpression,
          this.items.get(id),
          command.input.ExpressionAttributeNames ?? {},
          command.input.ExpressionAttributeValues ?? {},
        )
      ) {
        const error = new Error("Conditional request failed.");
        (error as Error & { name: string }).name = "ConditionalCheckFailedException";
        throw error;
      }

      this.items.set(id, item);
      return {};
    }

    if (command instanceof BatchGetItemCommand) {
      const responses: Record<string, Array<Record<string, AttributeValue>>> = {};
      for (const [table, request] of Object.entries(command.input.RequestItems ?? {})) {
        if (request.ConsistentRead !== true || !request.Keys || request.Keys.length > 100) throw new Error("Invalid batch fixture read");
        responses[table] = request.Keys.flatMap(key => {
          const pk = this.readString(key.pk, "pk"), sk = this.readString(key.sk, "sk");
          const item = this.items.get(`${pk}|${sk}`); return item ? [structuredClone(item)] : [];
        });
      }
      return { Responses: responses };
    }
    if (command instanceof GetItemCommand) {
      const key = command.input.Key;
      if (!key) {
        throw new Error("GetItemCommand is missing Key.");
      }

      const pk = this.readString(key.pk, "pk");
      const sk = this.readString(key.sk, "sk");
      this.getItemRequests.push({
        pk,
        sk,
        consistentRead: command.input.ConsistentRead === true,
      });
      const item = this.items.get(`${pk}|${sk}`);
      return { Item: item };
    }

    if (command instanceof QueryCommand) {
      const values = command.input.ExpressionAttributeValues ?? {};
      const pk = this.readString(values[":pk"], ":pk");
      const prefix = command.input.KeyConditionExpression === "pk = :pk"
        ? "" : this.readString(values[":skPrefix"], ":skPrefix");
      this.queries.push({
        pk,
        skPrefix: prefix,
        consistentRead: command.input.ConsistentRead,
      });

      const items = [...this.items.values()]
        .filter((item) => this.readString(item.pk, "pk") === pk)
        .filter((item) => this.readString(item.sk, "sk").startsWith(prefix))
        .sort((left, right) =>
          Buffer.compare(Buffer.from(this.readString(left.sk, "sk")), Buffer.from(this.readString(right.sk, "sk"))),
        );
      if (this.afterNextQuery) {
        const callback = this.afterNextQuery;
        this.afterNextQuery = null;
        callback();
      }

      const start = command.input.ExclusiveStartKey?.sk?.S;
      const remaining = start ? items.filter(item => Buffer.compare(Buffer.from(item.sk!.S!), Buffer.from(start)) > 0) : items;
      const pageSize = command.input.Limit ?? this.queryPageSize;
      const page = pageSize ? remaining.slice(0, pageSize) : remaining;
      const last = page.at(-1);
      return { Items: page, ...(last && page.length < remaining.length ? { LastEvaluatedKey: { pk: last.pk, sk: last.sk } } : {}) };
    }

    if (command instanceof ScanCommand) {
      const order = (item: Item) => JSON.stringify([item.pk!.S!, item.sk!.S!]);
      const start = command.input.ExclusiveStartKey;
      const items = [...this.items.values()].sort((a, b) => Buffer.compare(Buffer.from(order(a)), Buffer.from(order(b))))
        .filter(item => !start || Buffer.compare(Buffer.from(order(item)), Buffer.from(order(start))) > 0);
      const page = command.input.Limit ? items.slice(0, command.input.Limit) : items;
      const last = page.at(-1);
      const filtered = command.input.FilterExpression?.includes(':aclPrefix')
        ? page.filter(item => item.entityType?.S === 'acl' || item.pk?.S?.startsWith('LEAGUE#') && item.sk?.S?.startsWith('ACL#USER#')) : page;
      return { Items: filtered, ...(last && page.length < items.length ? { LastEvaluatedKey: { pk: last.pk, sk: last.sk } } : {}) };
    }

    if (command instanceof TransactGetItemsCommand) {
      const gets = command.input.TransactItems ?? [];
      const request = gets.map((item) => {
        const key = item.Get?.Key;
        if (!key) {
          throw new Error("TransactGetItemsCommand item is missing Get.Key.");
        }

        return {
          pk: this.readString(key.pk, "pk"),
          sk: this.readString(key.sk, "sk"),
        };
      });
      this.transactGetRequests.push(request);

      return {
        Responses: request.map(({ pk, sk }) => {
          const item = this.items.get(`${pk}|${sk}`);
          return item ? { Item: item } : {};
        }),
      };
    }

    if (command instanceof DeleteItemCommand) {
      const key = command.input.Key;
      if (!key) {
        throw new Error("DeleteItemCommand is missing Key.");
      }

      const pk = this.readString(key.pk, "pk");
      const sk = this.readString(key.sk, "sk");
      const id = `${pk}|${sk}`;
      if (
        command.input.ConditionExpression &&
        !this.conditionMatches(
          command.input.ConditionExpression,
          this.items.get(id),
          command.input.ExpressionAttributeNames ?? {},
          command.input.ExpressionAttributeValues ?? {},
        )
      ) {
        const error = new Error("Conditional request failed.");
        (error as Error & { name: string }).name = "ConditionalCheckFailedException";
        throw error;
      }

      this.items.delete(id);
      return {};
    }

    if (command instanceof TransactWriteItemsCommand) {
      const writes = command.input.TransactItems ?? [];

      for (const write of writes) {
        if (!write.Put && !write.Delete && !write.ConditionCheck) {
          throw new Error("Test client only supports Put, Delete, and ConditionCheck transaction items.");
        }
      }

      if (this.beforeNextPut) {
        const callback = this.beforeNextPut;
        this.beforeNextPut = null;
        callback();
      }

      const throwConditionalCancellation = (failedWrite: (typeof writes)[number]): never => {
        const error = new Error("Conditional transaction request failed.");
        (
          error as Error & {
            name: string;
            CancellationReasons: Array<{ Code: string }>;
          }
        ).name = "TransactionCanceledException";
        (
          error as Error & {
            name: string;
            CancellationReasons: Array<{ Code: string }>;
          }
        ).CancellationReasons = writes.map((write) => ({
          Code: write === failedWrite ? "ConditionalCheckFailed" : "None",
        }));
        throw error;
      };

      for (const write of writes) {
        if (write.Put) {
          const item = write.Put.Item;
          if (!item) {
            throw new Error("TransactWriteItemsCommand Put is missing Item.");
          }

          const pk = this.readString(item.pk, "pk");
          const sk = this.readString(item.sk, "sk");
          const id = `${pk}|${sk}`;

          if (
            write.Put.ConditionExpression &&
            !this.conditionMatches(
              write.Put.ConditionExpression,
              this.items.get(id),
              write.Put.ExpressionAttributeNames ?? {},
              write.Put.ExpressionAttributeValues ?? {},
            )
          ) {
            throwConditionalCancellation(write);
          }
        }

        if (write.Delete) {
          const key = write.Delete.Key;
          if (!key) {
            throw new Error("TransactWriteItemsCommand Delete is missing Key.");
          }

          const pk = this.readString(key.pk, "pk");
          const sk = this.readString(key.sk, "sk");
          const id = `${pk}|${sk}`;

          if (
            write.Delete.ConditionExpression &&
            !this.conditionMatches(
              write.Delete.ConditionExpression,
              this.items.get(id),
              write.Delete.ExpressionAttributeNames ?? {},
              write.Delete.ExpressionAttributeValues ?? {},
            )
          ) {
            throwConditionalCancellation(write);
          }
        }

        if (write.ConditionCheck) {
          const key = write.ConditionCheck.Key;
          if (!key) {
            throw new Error("TransactWriteItemsCommand ConditionCheck is missing Key.");
          }

          const pk = this.readString(key.pk, "pk");
          const sk = this.readString(key.sk, "sk");
          const id = `${pk}|${sk}`;

          if (
            write.ConditionCheck.ConditionExpression &&
            !this.conditionMatches(
              write.ConditionCheck.ConditionExpression,
              this.items.get(id),
              write.ConditionCheck.ExpressionAttributeNames ?? {},
              write.ConditionCheck.ExpressionAttributeValues ?? {},
            )
          ) {
            throwConditionalCancellation(write);
          }
        }
      }

      for (const write of writes) {
        if (write.Put) {
          const item = write.Put.Item;
          if (!item) {
            throw new Error("TransactWriteItemsCommand Put is missing Item.");
          }

          const pk = this.readString(item.pk, "pk");
          const sk = this.readString(item.sk, "sk");
          this.items.set(`${pk}|${sk}`, item);
        }

        if (write.Delete) {
          const key = write.Delete.Key;
          if (!key) {
            throw new Error("TransactWriteItemsCommand Delete is missing Key.");
          }

          const pk = this.readString(key.pk, "pk");
          const sk = this.readString(key.sk, "sk");
          this.items.delete(`${pk}|${sk}`);
        }
      }

      return {};
    }

    throw new Error(`Unsupported command: ${(command as { constructor?: { name?: string } }).constructor?.name ?? "unknown"}`);
  }

  private readString(value: AttributeValue | undefined, name: string): string {
    if (!value || value.S === undefined) {
      throw new Error(`Missing string attribute ${name}`);
    }

    return value.S;
  }

  private conditionMatches(
    expression: string,
    existing: Item | undefined,
    attributeNames: Record<string, string>,
    attributeValues: Record<string, AttributeValue>,
  ): boolean {
    return expression.split(/\s+AND\s+/).every((clause) => {
      const attributeNotExists = clause.match(/^attribute_not_exists\(([^)]+)\)$/);
      if (attributeNotExists) {
        const attributeName = this.resolveAttributeName(attributeNotExists[1], attributeNames);
        return !existing || existing[attributeName] === undefined;
      }

      const attributeExists = clause.match(/^attribute_exists\(([^)]+)\)$/);
      if (attributeExists) {
        const attributeName = this.resolveAttributeName(attributeExists[1], attributeNames);
        return Boolean(existing && existing[attributeName] !== undefined);
      }

      const equality = clause.match(/^(.+?)\s*=\s*(.+)$/);
      if (equality) {
        const attributeName = this.resolveAttributeName(equality[1], attributeNames);
        const expected = attributeValues[equality[2].trim()];
        const actual = existing?.[attributeName];
        return this.attributeValueEquals(actual, expected);
      }

      throw new Error(`Unsupported condition expression in test client: ${expression}`);
    });
  }

  private resolveAttributeName(value: string, attributeNames: Record<string, string>): string {
    const trimmed = value.trim();
    return attributeNames[trimmed] ?? trimmed;
  }

  private attributeValueEquals(left: AttributeValue | undefined, right: AttributeValue | undefined): boolean {
    if (!left || !right) {
      return false;
    }

    return JSON.stringify(left) === JSON.stringify(right);
  }
}

function enforceDynamoKeyBounds(client: InMemoryDynamoClient): void {
  const send = client.send.bind(client);
  const check = (key: Record<string, AttributeValue> | undefined): void => {
    if (!key) return;
    assert(Buffer.byteLength(key.pk?.S ?? "") <= 2048, "DynamoDB partition key exceeds 2048 bytes");
    assert(Buffer.byteLength(key.sk?.S ?? "") <= 1024, "DynamoDB sort key exceeds 1024 bytes");
  };
  client.send = async (command: unknown): Promise<unknown> => {
    if (command instanceof GetItemCommand) check(command.input.Key);
    if (command instanceof TransactWriteItemsCommand) {
      for (const item of command.input.TransactItems ?? []) {
        check(item.Put?.Item); check(item.Delete?.Key); check(item.ConditionCheck?.Key);
      }
    }
    return send(command);
  };
}

class IncrementingClock {
  private offset = 0;

  now(): string {
    const stamp = new Date(Date.UTC(2026, 1, 22, 0, 0, this.offset));
    this.offset += 1;
    return stamp.toISOString();
  }
}

class MutableClock {
  constructor(private stamp: string) {}

  set(stamp: string): void {
    this.stamp = stamp;
  }

  now(): string {
    return this.stamp;
  }
}

function createRepository(): ThreeFcRepository {
  return new ThreeFcRepository(new InMemoryDynamoClient(), "threefc_test", new IncrementingClock());
}

function createRepositoryHarness(): { repository: ThreeFcRepository; client: InMemoryDynamoClient } {
  const client = new InMemoryDynamoClient();
  return {
    client,
    repository: new ThreeFcRepository(client, "threefc_test", new IncrementingClock(), undefined, "a".repeat(40)),
  };
}

function newClaimProof() {
  const secret = randomBytes(32).toString("base64url");
  return { proofId: randomBytes(18).toString("base64url"), secret, verifier: hashPlayerProofSecret(secret) };
}

test("canonical player view preserves historical IDs and raw proof records", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createPlayer({ playerId: "original", nickname: "Old nickname" });
  await repository.createPlayer({ playerId: "retained", nickname: "Retained nickname" });
  const now = "2026-09-11T00:00:00Z";
  const base = { identityVersion: 1, writeVersion: "revision", displayName: "Chosen nickname", formerNames: ["Old nickname"] };
  client.seedItem(identityItem("PLAYER#original", "IDENTITY", "playerIdentity",
    { ...base, playerId: "original", rootId: "retained", members: [] }, now));
  client.seedItem(identityItem("PLAYER#retained", "IDENTITY", "playerIdentity",
    { ...base, playerId: "retained", rootId: "retained", members: ["retained", "original"] }, now));
  const profile = client.readItem("PLAYER#retained", "PROFILE")!;
  client.seedItem({ ...profile, data: { S: JSON.stringify({ ...JSON.parse(profile.data!.S!), claimedByUserId: "owner" }) } });
  const raw = await repository.getPlayer("original");
  const view = await repository.getPlayerView("original");
  assert.equal(view?.originalPlayerId, "original");
  assert.equal(view?.canonicalPlayerId, "retained");
  assert.equal(view?.player.playerId, "original", "event and correction targets remain original IDs");
  assert.equal(view?.player.nickname, "Chosen nickname");
  assert.equal(view?.player.claimedByUserId, "owner");
  assert.deepEqual(await repository.getPlayer("original"), raw, "presentation never rewrites proof or historical records");
  assert.equal(raw?.nickname, "Old nickname");
  assert.equal(raw?.claimedByUserId, null);
  assert.equal(await repository.getPlayerView("missing"), null);
});

test("canonical player view rejects incomplete alias groups", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createPlayer({ playerId: "original", nickname: "Old nickname" });
  client.seedItem(identityItem("PLAYER#original", "IDENTITY", "playerIdentity", {
    playerId: "original", rootId: "missing", members: [], identityVersion: 1, writeVersion: "revision",
    displayName: "Old nickname", formerNames: [],
  }, "2026-09-11T00:00:00Z"));
  await assert.rejects(repository.getPlayerView("original"), PlayerIdentityError);
});

function bulkPlayerFixture(count = 30) {
  const fixture = createRepositoryHarness(), at = "2026-10-19T00:00:00.000Z";
  const ids = Array.from({ length: count }, (_, i) => `bulk-${String(i).padStart(2, "0")}`);
  for (const playerId of ids) {
    fixture.client.seedItem(identityItem(`PLAYER#${playerId}`, "PROFILE", "player", { playerId, nickname: playerId, claimedByUserId: null }, at));
    fixture.client.seedItem(identityItem(`PLAYER#${playerId}`, "IDENTITY", "playerIdentity", { playerId, rootId: playerId, members: [playerId],
      identityVersion: 1, writeVersion: "stable", displayName: playerId, formerNames: [] }, at));
  }
  return { ...fixture, ids, at };
}

test("bulk player views hydrate thirty alias-free identities in four consistent SDK commands", async () => {
  const { client, repository, ids } = bulkPlayerFixture(), send = client.send.bind(client), commands: unknown[] = [];
  client.send = async command => { commands.push(command); return send(command); };
  const views = await repository.getPlayerViews([...ids, ids[0]]);
  assert.equal(views.size, 30);
  assert.equal(commands.length, 4, "route/authentication and owner ACL reads are outside this hydration budget");
  assert.deepEqual(commands.map(command => (command as object).constructor.name),
    ["BatchGetItemCommand", "TransactWriteItemsCommand", "BatchGetItemCommand", "TransactWriteItemsCommand"]);
  assert.deepEqual(commands.filter(command => command instanceof BatchGetItemCommand)
    .map(command => command.input.RequestItems!.threefc_test.Keys!.length), [40, 20]);
  for (const command of commands) {
    if (command instanceof BatchGetItemCommand) assert.equal(command.input.RequestItems!.threefc_test.ConsistentRead, true);
    if (command instanceof TransactWriteItemsCommand) {
      assert(command.input.TransactItems!.every(action => action.ConditionCheck && !action.Put));
      assert(command.input.TransactItems!.length <= 40);
    }
  }
  for (const id of ids) assert.equal(views.get(id)?.player.playerId, id);
  assert.deepEqual(await repository.getPlayerViews([]), new Map());
});

for (const changed of ["identity", "profile", "timestamp", "deleted"] as const) {
  test(`bulk player views reject concurrent ${changed} changes without returning a validated prefix`, async () => {
    const { client, repository, ids } = bulkPlayerFixture(), send = client.send.bind(client);
    let fences = 0;
    client.send = async command => {
      if (command instanceof TransactWriteItemsCommand && ++fences === 2) {
        const pk = `PLAYER#${ids[25]}`, sk = changed === "identity" ? "IDENTITY" : "PROFILE";
        const stored = structuredClone(client.readItem(pk, sk)!);
        if (changed === "deleted") client.deleteItem(pk, sk);
        else {
          if (changed === "timestamp") stored.updatedAt = { S: "2026-10-19T00:00:01.000Z" };
          else stored.data = { S: JSON.stringify({ ...JSON.parse(stored.data!.S!),
            ...(changed === "identity" ? { writeVersion: "changed" } : { claimedByUserId: "another-owner" }) }) };
          client.seedItem(stored);
        }
      }
      return send(command);
    };
    let returned: unknown;
    await assert.rejects(async () => { returned = await repository.getPlayerViews(ids); },
      error => error instanceof PlayerIdentityError && error.code === "player_identity_changed");
    assert.equal(returned, undefined); assert.equal(fences, 2);
  });
}

for (const changeOwner of [false, true]) test(`bulk player views share alias closure reads while fencing canonical ownership ${changeOwner}`, async () => {
  const { client, repository, ids, at } = bulkPlayerFixture(), send = client.send.bind(client);
  const rootId = "canonical/Zoë", sibling = "unrequested-alias", aliases = [ids[0], ids[25]];
  const sourceBefore = structuredClone(client.readItem(`PLAYER#${ids[0]}`, "PROFILE"));
  client.seedItem(identityItem(`PLAYER#${rootId}`, "PROFILE", "player", { playerId: rootId, nickname: "Retained", claimedByUserId: "canonical-owner" }, at));
  client.seedItem(identityItem(`PLAYER#${rootId}`, "IDENTITY", "playerIdentity", { playerId: rootId, rootId, members: [rootId, ...aliases, sibling],
    identityVersion: 2, writeVersion: "root-version", displayName: "Chosen display", formerNames: [] }, at));
  for (const playerId of [...aliases, sibling]) client.seedItem(identityItem(`PLAYER#${playerId}`, "IDENTITY", "playerIdentity", {
    playerId, rootId, members: [], identityVersion: 2, writeVersion: "alias-version", displayName: "Previous", formerNames: [] }, at));
  const batches: Array<Array<{ pk: string; sk: string }>> = []; let fences = 0;
  client.send = async command => {
    if (command instanceof BatchGetItemCommand) batches.push(command.input.RequestItems!.threefc_test.Keys!.map(key => ({ pk: key.pk.S!, sk: key.sk.S! })));
    if (command instanceof TransactWriteItemsCommand) {
      fences++;
      if (changeOwner && fences === 2) client.seedItem(identityItem(`PLAYER#${rootId}`, "PROFILE", "player",
        { playerId: rootId, nickname: "Retained", claimedByUserId: "changed-owner" }, at));
    }
    return send(command);
  };
  if (changeOwner) await assert.rejects(repository.getPlayerViews(ids), error => error instanceof PlayerIdentityError && error.code === "player_identity_changed");
  else {
    const views = await repository.getPlayerViews(ids);
    for (const id of aliases) {
      assert.equal(views.get(id)?.originalPlayerId, id); assert.equal(views.get(id)?.player.playerId, id);
      assert.equal(views.get(id)?.canonicalPlayerId, rootId); assert.equal(views.get(id)?.player.nickname, "Chosen display");
      assert.equal(views.get(id)?.player.claimedByUserId, "canonical-owner");
    }
    assert.equal(views.has(rootId), false);
  }
  const keys = batches.flat();
  assert.equal(keys.filter(key => key.pk === `PLAYER#${rootId}` && key.sk === "PROFILE").length, 1, "canonical snapshots are cached only within this request");
  assert.equal(keys.filter(key => key.pk === `PLAYER#${sibling}` && key.sk === "IDENTITY").length, 1);
  assert.equal(keys.some(key => key.pk === `PLAYER#${sibling}` && key.sk === "PROFILE"), false);
  assert.deepEqual(client.readItem(`PLAYER#${ids[0]}`, "PROFILE"), sourceBefore);
});

test("bulk player views bound unprocessed-key recovery and never fall back to GetItem", async () => {
  for (const exhausted of [false, true]) {
    const { client, repository, ids } = bulkPlayerFixture(), send = client.send.bind(client);
    let batches = 0; const retrySizes: number[] = [];
    client.send = async command => {
      assert(!(command instanceof GetItemCommand), "all profile/identity reads must remain prefetched");
      if (command instanceof BatchGetItemCommand) {
        batches++; const keys = command.input.RequestItems!.threefc_test.Keys!; retrySizes.push(keys.length);
        if (exhausted) return { Responses: { threefc_test: [] }, UnprocessedKeys: { threefc_test: { Keys: keys } } };
        if (batches === 1) {
          const result = await send(command) as { Responses: { threefc_test: Item[] } };
          const deferred = keys[0];
          result.Responses.threefc_test = result.Responses.threefc_test.filter(row => row.pk.S !== deferred.pk.S || row.sk.S !== deferred.sk.S);
          return { ...result, UnprocessedKeys: { threefc_test: { Keys: [deferred] } } };
        }
      }
      return send(command);
    };
    if (exhausted) {
      await assert.rejects(repository.getPlayerViews(ids), error => error instanceof PlayerIdentityError && error.code === "player_identity_unavailable" && !/linked players/.test(error.message));
      assert.equal(batches, 3);
    } else {
      assert.equal((await repository.getPlayerViews(ids)).size, 30);
      assert.deepEqual(retrySizes, [40, 1, 20]);
    }
  }
});

for (const malformed of ["duplicate-row", "unexpected-key", "profile-json", "profile-id", "profile-type", "identity-members"] as const) {
  test(`bulk player views reject malformed ${malformed} without a partial result`, async () => {
    const { client, repository, ids } = bulkPlayerFixture(), send = client.send.bind(client);
    let fences = 0, altered = false;
    client.send = async command => {
      if (command instanceof TransactWriteItemsCommand) fences++;
      const result = await send(command);
      if (command instanceof BatchGetItemCommand && !altered) {
        altered = true; const rows = (result as { Responses: { threefc_test: Item[] } }).Responses.threefc_test;
        const profile = rows.find(row => row.sk.S === "PROFILE")!;
        if (malformed === "duplicate-row") rows.push(structuredClone(profile));
        if (malformed === "unexpected-key") profile.pk = { S: "PLAYER#unrequested" };
        if (malformed === "profile-json") profile.data = { S: "{" };
        if (malformed === "profile-id") profile.data = { S: JSON.stringify({ playerId: "different", nickname: "Invalid", claimedByUserId: null }) };
        if (malformed === "profile-type") profile.entityType = { S: "acl" };
        if (malformed === "identity-members") {
          const identity = rows.find(row => row.sk.S === "IDENTITY")!;
          identity.data = { S: JSON.stringify({ ...JSON.parse(identity.data!.S!), members: [] }) };
        }
      }
      return result;
    };
    await assert.rejects(repository.getPlayerViews(ids), error => error instanceof PlayerIdentityError && error.status === 503);
    assert.equal(fences, 0);
  });
}

test("bulk player views preserve complete player fences when the transaction byte budget requires multiple commits", async () => {
  const { client, repository, ids } = bulkPlayerFixture(20), send = client.send.bind(client);
  for (const id of ids) {
    const row = structuredClone(client.readItem(`PLAYER#${id}`, "PROFILE")!);
    row.data = { S: JSON.stringify({ ...JSON.parse(row.data!.S!), historicalMetadata: "x".repeat(210_000) }) }; client.seedItem(row);
  }
  const transactions: TransactWriteItemsCommand[] = [];
  client.send = async command => { if (command instanceof TransactWriteItemsCommand) transactions.push(command); return send(command); };
  assert.equal((await repository.getPlayerViews(ids)).size, 20); assert.equal(transactions.length, 2);
  for (const command of transactions) {
    const actions = command.input.TransactItems!;
    assert(Buffer.byteLength(JSON.stringify(actions)) <= 3_500_000);
    const keys = new Set(actions.map(action => `${action.ConditionCheck!.Key!.pk!.S}:${action.ConditionCheck!.Key!.sk!.S}`));
    for (const action of actions) {
      const pk = action.ConditionCheck!.Key!.pk!.S;
      assert(keys.has(`${pk}:PROFILE`) && keys.has(`${pk}:IDENTITY`), "an individual player's fence cannot be split");
    }
  }
});

test("bulk player views share one deadline across chunks and stop before returning a validated prefix", async t => {
  let now = 1000; t.mock.method(Date, "now", () => now);
  const { client, repository, ids } = bulkPlayerFixture(), send = client.send.bind(client);
  let batches = 0, fences = 0;
  client.send = async command => {
    if (command instanceof TransactWriteItemsCommand) { fences++; now += 5000; }
    if (command instanceof BatchGetItemCommand && ++batches === 2) now += 1500;
    return send(command);
  };
  await assert.rejects(repository.getPlayerViews(ids), error => error instanceof PlayerIdentityError && error.code === "player_identity_unavailable");
  assert.equal(batches, 2); assert.equal(fences, 1);
});

test("identity planner preserves raw profiles and atomically fences membership/revision plans", async () => {
  const { client, repository } = createRepositoryHarness();
  const planner = new PlayerIdentityPlanner(client, "threefc_test");
  await repository.createPlayer({ playerId: "kesh", nickname: "Kesh" });
  const original = JSON.stringify(client.readItem("PLAYER#kesh", "PROFILE"));
  const originalIdentity = JSON.stringify(client.readItem("PLAYER#kesh", "IDENTITY"));
  const control = await planner.readControl(), identity = await planner.resolve("kesh", "Kesh");
  const game = { gameId: "week-one", leagueId: "league", seasonId: "season", gameStartTs: "2026-09-13T00:00:00Z" };
  const actions = boundedIdentityTransaction([planner.writableControl(control), ...planner.planRevision(identity, "2026-09-11T00:00:00Z"),
    ...await planner.planDirectory(identity, "league", "2026-09-11T00:00:00Z", game)]);
  assert.equal(JSON.stringify(client.readItem("PLAYER#kesh", "IDENTITY")), originalIdentity, "planning makes no writes");
  await client.send(new TransactWriteItemsCommand({ TransactItems: actions }));
  assert.equal(JSON.stringify(client.readItem("PLAYER#kesh", "PROFILE")), original);
  const root = await planner.resolve("kesh");
  assert.equal(root.root.value.identityVersion, 0);
  assert.notEqual(root.root.value.writeVersion, "legacy");
  assert.deepEqual(JSON.parse(client.readItem("LEAGUE#league", identityDirectorySk("kesh"))!.data!.S!).seasonIds, ["season"]);
  await assert.rejects(client.send(new TransactWriteItemsCommand({ TransactItems: actions })), /Conditional/);
  const repeat = boundedIdentityTransaction([planner.writableControl(await planner.readControl()), ...planner.planRevision(root, "2026-09-11T00:01:00Z"),
    ...await planner.planDirectory(root, "league", "2026-09-11T00:01:00Z", game)]);
  await client.send(new TransactWriteItemsCommand({ TransactItems: repeat }));
  assert.deepEqual(JSON.parse(client.readItem("LEAGUE#league", identityDirectorySk("kesh"))!.data!.S!).seasonIds, ["season"], "reprojection does not duplicate season context");
});

test("identity directory retains empty-page continuation and binds cursor to scope and revision", async () => {
  const client = new InMemoryDynamoClient(), planner = new PlayerIdentityPlanner(client, "threefc_test");
  const now = "2026-09-11T00:00:00Z";
  await assert.rejects(planner.directoryPage({ leagueId: "league" }), PlayerIdentityError);
  client.seedItem(identityItem("PLAYER_IDENTITY", "CONTROL", "playerIdentityControl",
    { mode: "fenced", epoch: "epoch1", coverage: "verified", writerVersion: 1 }, now));
  const ids = ["a", "B", "!c"].sort((a, b) => Buffer.compare(Buffer.from(identityDirectorySk(a)), Buffer.from(identityDirectorySk(b))));
  for (const [index, playerId] of ids.entries()) {
    const nickname = index === 0 ? "Ari" : "Kesh";
    const identity = await planner.resolve(playerId!, nickname!);
    await client.send(new TransactWriteItemsCommand({ TransactItems: boundedIdentityTransaction([
      planner.writableControl(await planner.readControl()), ...planner.planRevision(identity, now),
      ...await planner.planDirectory(identity, "league", now, { gameId: playerId!, leagueId: "league", seasonId: "winter", gameStartTs: now }),
    ]) }));
  }
  const first = await planner.directoryPage({ leagueId: "league", seasonId: "winter", query: "kesh", limit: 1 });
  assert.equal(first.entries[0]?.playerId, ids[1]); assert(first.cursor);
  const second = await planner.directoryPage({ leagueId: "league", seasonId: "winter", query: "kesh", cursor: first.cursor, limit: 1 });
  assert.equal(second.entries[0]?.playerId, ids[2]); assert.equal(second.cursor, null);
  await assert.rejects(planner.directoryPage({ leagueId: "other", seasonId: "winter", query: "kesh", cursor: first.cursor }), /new player search/);
  await assert.rejects(planner.directoryPage({ leagueId: "league", query: "kesh", cursor: first.cursor }), /new player search/);
  client.seedItem(identityItem("LEAGUE#league", "PLAYER_DIRECTORY", "playerDirectoryRevision", { revision: "changed" }, now));
  await assert.rejects(planner.directoryPage({ leagueId: "league", seasonId: "winter", query: "kesh", cursor: first.cursor }), /list changed/);
});

test("identity aliases reject cycles, incomplete roots, oversized groups and overlapping registrations", async () => {
  const client = new InMemoryDynamoClient(), planner = new PlayerIdentityPlanner(client, "threefc_test");
  const now = "2026-09-11T00:00:00Z";
  const base = { identityVersion: 1, writeVersion: "revision", displayName: "Kesh", formerNames: [] };
  client.seedItem(identityItem("PLAYER#alias", "IDENTITY", "playerIdentity", { ...base, playerId: "alias", rootId: "root", members: [] }, now));
  await assert.rejects(planner.resolve("alias"), PlayerIdentityError);
  client.seedItem(identityItem("PLAYER#root", "IDENTITY", "playerIdentity", { ...base, playerId: "root", rootId: "alias", members: [] }, now));
  await assert.rejects(planner.resolve("alias"), PlayerIdentityError);
  client.seedItem(identityItem("PLAYER#root", "IDENTITY", "playerIdentity", { ...base, playerId: "root", rootId: "root", members: ["root"] }, now));
  await assert.rejects(planner.resolve("alias"), PlayerIdentityError);
  client.seedItem(identityItem("PLAYER#root", "IDENTITY", "playerIdentity", { ...base, playerId: "root", rootId: "root", members: ["root", "alias"] }, now));
  const resolved = await planner.resolve("alias");
  assert.equal(resolved.root.value.playerId, "root");
  client.seedItem(identityItem("GAME#old", "ROSTER#red#alias", "roster", { gameId: "old", playerId: "alias", teamId: "red" }, now));
  assert.equal(await planner.registeredOriginal(resolved, "old"), "alias", "roster-only history retains the original ID");
  client.seedItem(identityItem("GAME#old", "PLAYER#alias", "gamePlayer", { gameId: "old", playerId: "alias" }, now));
  assert.equal(await planner.registeredOriginal(resolved, "old"), "alias");
  client.seedItem(identityItem("GAME#old", "PLAYER#root", "gamePlayer", { gameId: "old", playerId: "root" }, now));
  await assert.rejects(planner.registeredOriginal(resolved, "old"), /conflicting registrations/);
  assert.throws(() => validateIdentity({ ...base, playerId: "root", rootId: "root", members: ["root", ...Array.from({ length: 20 }, (_, i) => String(i))] }, "root"));
});

test("identity pause and transaction budgets fail closed", async () => {
  const client = new InMemoryDynamoClient(), planner = new PlayerIdentityPlanner(client, "threefc_test");
  const now = "2026-09-11T00:00:00Z";
  client.seedItem(identityItem("PLAYER_IDENTITY", "CONTROL", "playerIdentityControl", { mode: "paused", epoch: "pause", coverage: "unknown", writerVersion: 1 }, now));
  const control = await planner.readControl();
  assert.throws(() => planner.writableControl(control), /temporarily paused/);
  assert.throws(() => planner.planCoverageInvalidation(control, now), /temporarily paused/);
  const check = identityCondition("threefc_test", control);
  assert.equal(boundedIdentityTransaction([check, check]).length, 1);
  assert.throws(() => boundedIdentityTransaction([check, { Delete: { TableName: "threefc_test", Key: check.ConditionCheck!.Key } }]));
  assert.throws(() => boundedIdentityTransaction(Array.from({ length: 101 }, (_, i) => ({ Delete: { TableName: "threefc_test", Key: { pk: { S: String(i) }, sk: { S: "key" } } } }))));
  const put = (id: string, bytes: number) => ({ Put: { TableName: "threefc_test", Item: identityItem(id, "key", "test", { value: "x".repeat(bytes) }, now) } });
  assert.throws(() => boundedIdentityTransaction([put("big", 350_000)]), /record is too large/);
  assert.throws(() => boundedIdentityTransaction(Array.from({ length: 100 }, (_, i) => put(String(i), 36_000))), /transaction is too large/);
  assert.throws(() => boundedIdentityTransaction([{ Delete: { TableName: "threefc_test", Key: { pk: { S: "pk" }, sk: { S: "x".repeat(1025) } } } }]), /key is too large/);
  assert.ok(Buffer.byteLength(identitySeasonKey("l".repeat(1000), "s".repeat(1000))) < 1024);
  assert.notEqual(identitySeasonKey("a#b", "c"), identitySeasonKey("a", "b#c"));
});

test("identity directory rejects malformed persisted fields and incomplete active alias rows", async () => {
  const client = new InMemoryDynamoClient(), planner = new PlayerIdentityPlanner(client, "threefc_test");
  const now = "2026-09-11T00:00:00Z";
  client.seedItem(identityItem("PLAYER_IDENTITY", "CONTROL", "playerIdentityControl", { mode: "fenced", epoch: "verified", coverage: "verified", writerVersion: 1 }, now));
  const base = { playerId: "p", nickname: "Kesh", formerNames: [], active: true, seasonIds: [], hasMoreSeasons: false };
  for (const override of [{ playerId: 7 }, { seasonIds: [1] }, { hasMoreSeasons: -1 }, { formerNames: [null] }]) {
    client.seedItem(identityItem("LEAGUE#league", identityDirectorySk("p"), "leaguePlayer", { ...base, ...override }, now));
    await assert.rejects(planner.directoryPage({ leagueId: "league" }), PlayerIdentityError);
  }
  client.seedItem(identityItem("LEAGUE#league", identityDirectorySk("p"), "leaguePlayer", base, now));
  await assert.rejects(planner.directoryPage({ leagueId: "league" }), PlayerIdentityError, "active row cannot claim missing identity coverage");
  const root = { playerId: "p", rootId: "p", members: ["p"], identityVersion: 0, writeVersion: "r", displayName: "Kesh", formerNames: [] };
  client.seedItem(identityItem("PLAYER#p", "IDENTITY", "playerIdentity", root, now));
  assert.equal((await planner.directoryPage({ leagueId: "league" })).entries.length, 1);
  client.runAfterNextQuery(() => client.seedItem(identityItem("LEAGUE#league", "PLAYER_DIRECTORY", "playerDirectoryRevision", null, now)));
  await assert.rejects(planner.directoryPage({ leagueId: "league" }), PlayerIdentityError);
  assert.ok(client.getItemRequests.every(request => request.consistentRead));
  assert.ok(client.readQueries().every(request => request.consistentRead));
});

test("identity pagination fixture uses DynamoDB byte ordering for mixed opaque keys", async () => {
  const client = new InMemoryDynamoClient();
  const ids = ["a", "Z", "!", "é", "_", "😀"];
  for (const id of ids) client.seedItem(identityItem("pk", id, "fixture", {}, "2026-09-11T00:00:00Z"));
  const actual: string[] = [];
  let cursor: Item | undefined;
  do {
    const result = await client.send(new QueryCommand({ TableName: "threefc_test", Limit: 1, ExclusiveStartKey: cursor,
      ExpressionAttributeValues: { ":pk": { S: "pk" }, ":skPrefix": { S: "" } } })) as { Items: Item[]; LastEvaluatedKey?: Item };
    actual.push(...result.Items.map(item => item.sk!.S!)); cursor = result.LastEvaluatedKey;
  } while (cursor);
  assert.deepEqual(actual, ids.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
});

test("identity deletion retains exact membership scope and prevents opaque game ID reuse", async () => {
  const { client, repository } = createRepositoryHarness();
  const game = await repository.createGame({ gameId: "deleted-id", leagueId: "league", seasonId: "season", sessionId: "session",
    gameStartTs: "2026-09-13T00:00:00Z" });
  await repository.createAndLinkGamePlayer({ gameId: game.gameId, playerId: "history", nickname: "Kesh" });
  const registration = JSON.stringify(client.readItem("GAME#deleted-id", "PLAYER#history"));
  assert.equal(await repository.deleteGame(game.gameId), true);
  const tombstone = JSON.parse(client.readItem("PLAYER_IDENTITY_TOMBSTONE", identityTombstoneSk("game", [game.gameId]))!.data!.S!);
  assert.deepEqual(tombstone.game, { gameId: game.gameId, leagueId: "league", seasonId: "season", gameStartTs: game.gameStartTs });
  assert.equal(JSON.stringify(client.readItem("GAME#deleted-id", "PLAYER#history")), registration, "historical registration remains unchanged");
  assert.equal(JSON.parse(client.readItem("PLAYER_IDENTITY", "CONTROL")!.data!.S!).coverage, "unknown");
  await assert.rejects(repository.createGame({ gameId: game.gameId, leagueId: "another", seasonId: "other", sessionId: "session",
    gameStartTs: game.gameStartTs }), /no longer available/);
});

test("identity structure epoch rejects stale empty-parent deletion and stale child creation", async () => {
  const { client, repository } = createRepositoryHarness();
  const planner = new PlayerIdentityPlanner(client, "threefc_test"), now = "2026-09-11T00:00:00Z";
  await repository.createLeague({ leagueId: "league", name: "League", createdByUserId: "organiser" });
  const beforeListing = await planner.readControl();
  const deletion = await planner.planDeletion("league", ["league"], now, undefined, beforeListing);
  await repository.createSeason({ leagueId: "league", seasonId: "season", name: "Winter" });
  await assert.rejects(client.send(new TransactWriteItemsCommand({ TransactItems: deletion })), /Conditional/);
  assert.equal(client.readItem("PLAYER_IDENTITY_TOMBSTONE", identityTombstoneSk("league", ["league"])), undefined);
  const creation = [planner.planStructureChange(await planner.readControl(), now), await planner.liveScope("game", ["new-game"])];
  await client.send(new TransactWriteItemsCommand({ TransactItems: await planner.planDeletion("game", ["new-game"], now,
    { gameId: "new-game", leagueId: "league", seasonId: "season", gameStartTs: now }) }));
  await assert.rejects(client.send(new TransactWriteItemsCommand({ TransactItems: creation })), /Conditional/);
});

test("identity structure creation cannot take over a league or retarget a legacy season", async () => {
  const { client, repository } = createRepositoryHarness();
  const input = { leagueId: "owned", name: "Original", createdByUserId: "owner" };
  const league = await repository.createLeague(input);
  assert.deepEqual(await repository.createLeague(input), league, "verified owner retry returns the original timestamps");
  await assert.rejects(repository.createLeague({ ...input, createdByUserId: "attacker" }), /already exists/);
  await assert.rejects(repository.createLeague({ ...input, name: "Replacement" }), /already exists/);
  assert.equal(client.readItem("LEAGUE#owned", "ACL#USER#attacker"), undefined);
  assert.deepEqual(await repository.getLeague("owned"), league);
  await client.send(new DeleteItemCommand({ TableName: "threefc_test", Key: { pk: { S: "LEAGUE#owned" }, sk: { S: "ACL#USER#owner" } } }));
  await assert.rejects(repository.createLeague(input), /already exists/);
  assert.equal(client.readItem("LEAGUE#owned", "ACL#USER#owner"), undefined, "retry cannot resurrect revoked authority");

  const season = await repository.createSeason({ leagueId: "owned", seasonId: "winter", name: "Winter" });
  assert.deepEqual(await repository.createSeason({ leagueId: "owned", seasonId: "winter", name: "Winter" }), season,
    "exact retry recovers metadata after default-team setup or response loss");
  await repository.createSeason({ leagueId: "other", seasonId: "winter", name: "Other winter" });
  assert.deepEqual(await repository.getSeason("winter"), season, "legacy route remains bound to its original league");
  assert.equal((await repository.getSeasonForLeague("other", "winter"))?.name, "Other winter");
  await assert.rejects(repository.createSeason({ leagueId: "owned", seasonId: "winter", name: "Replacement" }), /season list changed/);
  assert.deepEqual(await repository.getSeasonForLeague("owned", "winter"), season);
});

test("identity structure creation commits league metadata and creator access atomically", async () => {
  const client = new InMemoryDynamoClient();
  let captured: TransactWriteItemsCommand | undefined;
  const repository = new ThreeFcRepository({ send: async command => {
    if (command instanceof TransactWriteItemsCommand) {
      captured = command;
      throw new Error("Simulated transaction failure");
    }
    return client.send(command);
  } }, "threefc_test");
  await assert.rejects(repository.createLeague({ leagueId: "atomic", name: "Atomic", createdByUserId: "owner" }), /Simulated/);
  const writes = captured!.input.TransactItems!.filter(action => action.Put).map(action => action.Put!.Item!.sk.S);
  assert.deepEqual(writes.sort(), ["ACL#USER#owner", "CONTROL", homeLeagueSk("atomic"), "METADATA"].sort());
  assert.equal(client.readItem("LEAGUE#atomic", "METADATA"), undefined);
  assert.equal(client.readItem("LEAGUE#atomic", "ACL#USER#owner"), undefined);
});

test("identity pause blocks actual profile, registration and structure writers without partial records", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createGame({ gameId: "paused-game", leagueId: "league", seasonId: "season", sessionId: "session",
    gameStartTs: "2026-09-13T00:00:00Z" });
  client.seedItem(identityItem("PLAYER_IDENTITY", "CONTROL", "playerIdentityControl",
    { mode: "paused", epoch: "pause", coverage: "unknown", writerVersion: 1 }, "2026-09-11T00:00:00Z"));
  await assert.rejects(repository.createPlayer({ playerId: "new", nickname: "New" }), /temporarily paused/);
  await assert.rejects(repository.createAndLinkGamePlayer({ gameId: "paused-game", playerId: "new", nickname: "New" }), /temporarily paused/);
  await assert.rejects(repository.createSeason({ leagueId: "league", seasonId: "new", name: "New" }), /temporarily paused/);
  await assert.rejects(repository.createSession({ seasonId: "season", sessionId: "new", sessionDate: "2026-09-13" }), /temporarily paused/);
  await assert.rejects(repository.deleteGame("paused-game"), /temporarily paused/);
  assert.equal(client.readItem("PLAYER#new", "PROFILE"), undefined);
  assert.equal(client.readItem("GAME#paused-game", "PLAYER#new"), undefined);
  assert.equal(client.readItem("SEASON#new", "METADATA"), undefined);
  assert.equal(client.readItem("SESSION#new", "METADATA"), undefined);
  assert.ok(await repository.getGame("paused-game"));
});

function migrationManifest(): IdentityMigrationManifest {
  return { migrationId: "test-migration", accountId: "123456789012", region: "ap-southeast-2", tableName: "threefc_test",
    tableArn: "arn:aws:dynamodb:ap-southeast-2:123456789012:table/threefc_test", writerSha: "a".repeat(40),
    reviewedPlan: "https://github.com/ajfisher/3fc/pull/163", drainedAt: "2026-09-11T00:00:00Z", writerVersion: 1 };
}

test("identity migration resumes complete paginated inventory and preserves profiles before atomic activation", async () => {
  const client = new InMemoryDynamoClient(), now = "2026-09-11T00:00:00Z";
  const original = identityItem("PLAYER#legacy", "PROFILE", "player", { playerId: "legacy", nickname: "Kesh", claimedByUserId: null }, now);
  client.seedItem(original);
  client.seedItem(identityItem("PLAYER#standalone", "PROFILE", "player", { playerId: "standalone", nickname: "Other", claimedByUserId: "private-owner" }, now));
  client.seedItem(identityItem("GAME#old", "METADATA", "game", { gameId: "old", leagueId: "league", seasonId: "season", gameStartTs: now }, now));
  client.seedItem(identityItem("GAME#old", "PLAYER#legacy", "gamePlayer", { gameId: "old", playerId: "legacy" }, now));
  client.seedItem(identityItem("GAME#old", "ROSTER#red#legacy", "roster", { gameId: "old", playerId: "legacy", teamId: "red" }, now));
  let runner = new PlayerIdentityMigration(client, migrationManifest(), () => now);
  let audit = await runner.begin();
  assert.equal(audit.phase, "inventory");
  const planner = new PlayerIdentityPlanner(client, "threefc_test");
  assert.throws(() => planner.writableControl({ pk: "PLAYER_IDENTITY", sk: "CONTROL", item: client.readItem("PLAYER_IDENTITY", "CONTROL")!,
    value: JSON.parse(client.readItem("PLAYER_IDENTITY", "CONTROL")!.data!.S!) }), /temporarily paused/);
  for (let pages = 0; ["inventory", "verification"].includes(audit.phase); pages += 1) {
    assert(pages < 100, "bounded test must terminate");
    runner = new PlayerIdentityMigration(client, migrationManifest(), () => now);
    assert.deepEqual(await runner.begin(), audit, "resume retains confirmed checkpoint");
    audit = await runner.step(2);
  }
  assert.equal(audit.phase, "ready", JSON.stringify(audit.issues));
  assert.equal(audit.inventory.count, 4); assert.deepEqual(audit.verification, audit.inventory);
  assert.deepEqual(client.readItem("PLAYER#legacy", "PROFILE"), original);
  assert.equal((await planner.resolve("standalone")).root.value.identityVersion, 0);
  assert.equal(client.readItem("LEAGUE#league", identityDirectorySk("standalone")), undefined, "global profile alone supplies no league association");
  assert.equal((await runner.activate()).phase, "active");
  planner.requireCoverage(await planner.readControl());
  assert.equal((await planner.directoryPage({ leagueId: "league" })).entries[0]?.playerId, "legacy");
});

test("identity migration blocks orphan references and loses ownership after epoch takeover", async () => {
  const client = new InMemoryDynamoClient(), now = "2026-09-11T00:00:00Z";
  client.seedItem(identityItem("GAME#missing", "PLAYER#missing", "gamePlayer", { gameId: "missing", playerId: "missing" }, now));
  const runner = new PlayerIdentityMigration(client, migrationManifest(), () => now);
  await runner.begin();
  const audit = await runner.step(100);
  assert.equal(audit.phase, "blocked"); assert.equal(audit.issueCount, 1);
  assert.deepEqual(audit.issues, [{ pk: "GAME#missing", sk: "PLAYER#missing", code: "migration_orphan_game" }]);
  await assert.rejects(runner.activate(), /No coverage was enabled/);
  client.seedItem(identityItem("PLAYER_IDENTITY", "CONTROL", "playerIdentityControl", { mode: "paused", coverage: "unknown", epoch: "new-owner", writerVersion: 1 }, now));
  await assert.rejects(runner.step(), (error: unknown) => error instanceof PlayerIdentityError && error.code === "migration_pause_lost");
  assert.throws(() => new PlayerIdentityMigration(client, { ...migrationManifest(), tableName: "different" }), /No coverage was enabled/);
});

test("identity migration safely replays a committed projection whose response was lost", async () => {
  const client = new InMemoryDynamoClient(), now = "2026-09-11T00:00:00Z";
  client.seedItem(identityItem("PLAYER#legacy", "PROFILE", "player", { playerId: "legacy", nickname: "Kesh", claimedByUserId: null }, now));
  let lose = false;
  const runner = new PlayerIdentityMigration({ async send(command) {
    const result = await client.send(command);
    if (lose && command instanceof TransactWriteItemsCommand && command.input.TransactItems?.some(item => item.Put?.Item?.sk?.S === "IDENTITY")) {
      lose = false; throw new Error("Simulated lost response");
    }
    return result;
  } }, migrationManifest(), () => now);
  const started = await runner.begin(); lose = true;
  await assert.rejects(runner.step(), /lost response/);
  assert.deepEqual(await runner.begin(), started, "failed page has no checkpoint");
  assert.equal((await runner.step()).phase, "verification");
  const verified = await runner.step();
  assert.equal(verified.phase, "ready"); assert.equal(verified.inventory.count, 1);
});

test("identity migration rejects mistyped reserved references and archives explicit blocked-run restart", async () => {
  const client = new InMemoryDynamoClient(), now = "2026-09-11T00:00:00Z";
  client.seedItem(identityItem("GAME#external", "PLAYER#p", "wrong-type", { gameId: "external", playerId: "p" }, now));
  const runner = new PlayerIdentityMigration(client, migrationManifest(), () => now);
  const started = await runner.begin();
  const blocked = await runner.step();
  assert.equal(blocked.phase, "blocked"); assert.equal(blocked.issues[0]?.code, "migration_reserved_key_type_mismatch");
  // Disposable fixture repair represents a separately investigated operator
  // repair, not something the migration silently performs to pass its checks.
  client.deleteItem("GAME#external", "PLAYER#p");
  const restart = await runner.restartBlocked();
  assert.notEqual(restart.pausedEpoch, started.pausedEpoch);
  assert.deepEqual(JSON.parse(client.readItem("PLAYER_MIGRATION#test-migration", `ATTEMPT#${started.pausedEpoch}`)!.data!.S!), blocked);
  assert.equal((await runner.step()).phase, "verification");
  assert.equal((await runner.step()).phase, "ready");
});

test("identity migration checkpoints valid long physical keys and rejects orphan reverse projections", async () => {
  const client = new InMemoryDynamoClient(), now = "2026-09-11T00:00:00Z", playerId = "p".repeat(1025);
  client.seedItem(identityItem(`PLAYER#${playerId}`, "PROFILE", "player", { playerId, nickname: "Kesh", claimedByUserId: null }, now));
  const runner = new PlayerIdentityMigration(client, migrationManifest(), () => now);
  let audit = await runner.begin();
  for (let pages = 0; audit.phase === "inventory"; pages += 1) {
    assert(pages < 20); audit = await runner.step(1);
  }
  assert.equal(audit.phase, "verification");
  client.seedItem(identityItem(`PLAYER#${playerId}`, identitySeasonKey("external", "unknown"), "playerSeasonMembership",
    { playerId, leagueId: "external", seasonId: "unknown" }, now));
  for (let pages = 0; audit.phase === "verification"; pages += 1) {
    assert(pages < 20); audit = await runner.step(1);
  }
  assert.equal(audit.phase, "blocked"); assert.equal(audit.issues[0]?.code, "migration_orphan_season_membership");
  await assert.rejects(runner.activate(), /No coverage was enabled/);
});

test("identity migration never certifies a missing or independently rooted alias member", async () => {
  for (const independentAlias of [false, true]) {
    const client = new InMemoryDynamoClient(), now = "2026-09-11T00:00:00Z";
    for (const playerId of ["root", "alias"]) client.seedItem(identityItem(`PLAYER#${playerId}`, "PROFILE", "player",
      { playerId, nickname: "Kesh", claimedByUserId: null }, now));
    const base = { identityVersion: 1, writeVersion: "existing", displayName: "Kesh", formerNames: [] };
    client.seedItem(identityItem("PLAYER#root", "IDENTITY", "playerIdentity", { ...base, playerId: "root", rootId: "root", members: ["root", "alias"] }, now));
    if (independentAlias) client.seedItem(identityItem("PLAYER#alias", "IDENTITY", "playerIdentity", { ...base, playerId: "alias", rootId: "alias", members: ["alias"] }, now));
    const runner = new PlayerIdentityMigration(client, migrationManifest(), () => now);
    await runner.begin();
    const audit = await runner.step(100);
    assert.equal(audit.phase, "blocked"); assert(audit.issueCount > 0);
    await assert.rejects(runner.activate(), /No coverage was enabled/);
    assert.equal(JSON.parse(client.readItem("PLAYER#root", "IDENTITY")!.data!.S!).writeVersion, "existing", "do not repair grouping by guessing");
  }
});

async function directoryHarness() {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "directory", name: "League", createdByUserId: "organiser" });
  await repository.createSeason({ leagueId: "directory", seasonId: "winter", name: "Winter" });
  await repository.createGame({ gameId: "directory-game", leagueId: "directory", seasonId: "winter", sessionId: "session",
    gameStartTs: "2026-09-13T00:00:00Z" });
  // Isolated unit fixture only. Operational coverage activation must be owned by
  // the audited migration, never an API request or a deployed test bypass.
  client.seedItem(identityItem("PLAYER_IDENTITY", "CONTROL", "playerIdentityControl",
    { mode: "fenced", epoch: "verified-fixture", coverage: "verified", writerVersion: 1 }, "2026-09-11T00:00:00Z"));
  return { client, repository };
}

type CurrentRemovalInput = Omit<Parameters<ThreeFcRepository["removeGamePlayer"]>[0], "expectedRegistrationRevision">;
async function removeCurrentGamePlayer(repository: ThreeFcRepository, input: CurrentRemovalInput) {
  const registration = await repository.getGamePlayer(input.gameId, input.playerId);
  assert(registration?.registrationRevision, "fixture must expose the current registration revision");
  return repository.removeGamePlayer({ ...input, expectedRegistrationRevision: registration.registrationRevision });
}

async function quickCreatePlayerForDeletion(repository: ThreeFcRepository, playerId: string) {
  const gameId = "directory-game", nickname = "Quick Player";
  const scope = `organiser@example.com:POST:/v1/games/${encodeURIComponent(gameId)}/players`;
  const key = `quick-create-${playerId}`;
  const requestHash = createHash("sha256").update(`${scope}:${JSON.stringify({ nickname, playerId })}`).digest("hex");
  const creation = { gameId, playerId, nickname, creationReceiptPk: idempotencyPk(scope, key) };
  const profile = await repository.createAndLinkGamePlayer(creation);
  const responseBody = JSON.stringify({ playerId: profile.playerId, nickname: profile.nickname,
    createdAt: profile.createdAt, updatedAt: profile.updatedAt });
  assert.equal(await repository.createIdempotencyRecord({ scope, key, requestHash,
    responseStatusCode: 201, responseBody }), true);
  return { creation, receipt: { scope, key, requestHash },
    deletion: { leagueId: "directory", playerId, userIds: ["organiser"] },
    remove: (userIds = ["organiser"]) => removeCurrentGamePlayer(repository, {
      gameId, playerId, userIds, idempotencyKey: `remove-${playerId}`,
    }) };
}

function seedEmptyPlayerHistory(client: InMemoryDynamoClient, { leagueId, playerId }: { leagueId: string; playerId: string }) {
  const generation = randomUUID(), calculatedAt = "2026-09-11T00:00:00.000Z";
  const sourceRevision = randomUUID(), identityWriteVersion = randomUUID(), identityEpoch = "verified-fixture";
  const pk = historyPartition(leagueId, playerId), suffix = historyHash(generation), prefix = `GEN#${suffix}#`;
  const publication: HistoryPublication = { leagueId, playerId, generation, calculatedAt, sourceRevision, identityWriteVersion,
    identityEpoch, previousGeneration: null, latest: null, seasons: [] };
  const spec: HistoryGeneration = { generation, calculatedAt, context: { leagueId, playerId, members: [playerId],
    displayName: "Quick Player", sourceRevision, identityWriteVersion, identityEpoch, checks: [] } };
  const careerKey = `${prefix}STATE#0000000000000000#CAREER`;
  const rows = [historyRow(pk, "PUBLISHED", "playerHistoryPublication", publication),
    historyRow(pk, `PUBLICATION#${suffix}`, "playerHistoryPublicationAudit", publication),
    historyRow(pk, `${prefix}META`, "playerHistoryGeneration", { spec, phase: "published", previousPublication: null,
      version: 4, member: 1, sourceCursor: null, collected: 0, evaluated: 0, evaluationCursor: null, evaluationDone: true,
      summaryKeys: { CAREER: careerKey }, latest: null, seasons: [] }),
    historyRow(pk, careerKey, "playerHistorySummary", { state: emptyAccumulator() }),
    historyRow(`LEAGUE#${leagueId}`, historyJobKey(playerId), "playerHistoryJob", { version: 1, leagueId, playerId,
      status: "done", requestedRevision: sourceRevision, spec: null, updatedAt: calculatedAt })];
  for (const row of rows) client.seedItem(row);
  return rows;
}

test("an organiser can verify and delete a quick-created unassigned profile after removal", async () => {
  const { client, repository } = await directoryHarness();
  const playerId = "quick-unused";
  const { creation, receipt, deletion, remove } = await quickCreatePlayerForDeletion(repository, playerId);
  await repository.grantLeagueAccess({ leagueId: deletion.leagueId, userId: "scorer", role: "scorekeeper", grantedByUserId: "organiser" });
  const other = await repository.createLeaguePlayer({ ...deletion, playerId: "keep", nickname: "Keep" });
  const otherHistory = seedEmptyPlayerHistory(client, { leagueId: deletion.leagueId, playerId: other.playerId });
  await assert.rejects(repository.previewLeaguePlayerDeletion(deletion),
    (error: unknown) => error instanceof PlayerIdentityError && error.code === "profile_deletion_blocked");

  const removed = await remove(["scorer"]);
  assert.equal(removed.teamId, null);
  const expectedProfile = await repository.getPlayer(playerId);
  assert(expectedProfile);
  const preview = await repository.previewLeaguePlayerDeletion(deletion);
  assert.equal(preview.status, "eligible");
  assert.deepEqual(preview.player, { playerId, nickname: creation.nickname });
  assert.deepEqual(await repository.getPlayer(playerId), expectedProfile);
  const confirmation = { ...deletion, approval: preview.approval };
  const scorer = { ...confirmation, userIds: ["scorer"] };
  const forbidden = (error: unknown) => error instanceof PlayerIdentityError && error.status === 403;
  await assert.rejects(repository.previewLeaguePlayerDeletion(scorer), forbidden);
  await assert.rejects(repository.confirmLeaguePlayerDeletion(scorer), forbidden);

  const result = { status: "deleted", playerId };
  assert.deepEqual(await repository.confirmLeaguePlayerDeletion(confirmation), result);
  assert.deepEqual(await repository.confirmLeaguePlayerDeletion(confirmation), result);
  assert.equal(await repository.getPlayer(playerId), null);
  assert.equal(client.readItem("LEAGUE#directory", identityDirectorySk(playerId)), undefined);
  assert(client.readItem("PLAYER_IDENTITY_TOMBSTONE", retiredPlayerSk(playerId)));
  assert(client.readItem(`GAME#${creation.gameId}`, rosterRemovalSk(`remove-${playerId}`)));
  assert(await repository.getPlayer(other.playerId));
  for (const row of otherHistory) assert.deepEqual(client.readItem(row.pk.S!, row.sk.S!), row);
  const retiredReceipt = await repository.getIdempotencyRecord(receipt.scope, receipt.key);
  assert(retiredReceipt);
  assert.equal(retiredReceipt.requestHash, receipt.requestHash);
  assert.equal(retiredReceipt.responseStatusCode, 410);
  assert.equal(JSON.parse(retiredReceipt.responseBody).code, "player_deleted");
  await assert.rejects(repository.addExistingLeaguePlayer({ gameId: creation.gameId, playerId, userIds: deletion.userIds }),
    (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_unavailable");
  await assert.rejects(repository.createAndLinkGamePlayer(creation),
    (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_deleted");
  assert.equal(await repository.getGamePlayer(creation.gameId, playerId), null);
});

test("organiser deletion removes the player's completed empty publication and keeps the removal receipt", async () => {
  const { client, repository } = await directoryHarness();
  const playerId = "quick-with-history";
  const { creation, deletion, remove } = await quickCreatePlayerForDeletion(repository, playerId);
  await remove();
  const receiptKey = rosterRemovalSk(`remove-${playerId}`);
  const removalReceipt = client.readItem(`GAME#${creation.gameId}`, receiptKey);
  assert(removalReceipt);
  const history = seedEmptyPlayerHistory(client, deletion);
  const { approval } = await repository.previewLeaguePlayerDeletion(deletion);
  for (const row of history) assert.deepEqual(client.readItem(row.pk.S!, row.sk.S!), row);
  assert.deepEqual(await repository.confirmLeaguePlayerDeletion({ ...deletion, approval }), { status: "deleted", playerId });
  for (const row of history) assert.equal(client.readItem(row.pk.S!, row.sk.S!), undefined);
  assert.deepEqual(client.readItem(`GAME#${creation.gameId}`, receiptKey), removalReceipt);
});

test("profile deletion fails closed if a rolled-back writer preserves stale provenance", async () => {
  const { client, repository } = await directoryHarness();
  const { deletion, remove } = await quickCreatePlayerForDeletion(repository, "quick-after-rollback");
  await remove();
  const { approval } = await repository.previewLeaguePlayerDeletion(deletion);
  const row = client.readItem(`PLAYER#${deletion.playerId}`, "IDENTITY");
  assert(row);
  // The older writer spreads unknown fields but advances the identity revision.
  const body = JSON.parse(row.data.S!);
  body.writeVersion = randomUUID();
  client.seedItem({ ...row, data: { S: JSON.stringify(body) } });
  const blocked = (error: unknown) => error instanceof PlayerIdentityError && error.code === "profile_deletion_blocked";
  await assert.rejects(repository.previewLeaguePlayerDeletion(deletion), blocked);
  await assert.rejects(repository.confirmLeaguePlayerDeletion({ ...deletion, approval }), blocked);
  assert(await repository.getPlayer(deletion.playerId));
});

for (const change of ["registration", "ownership"] as const) {
  test(`an organiser's deletion approval expires when the player's ${change} changes`, async () => {
    const { client, repository } = await directoryHarness();
    const playerId = `quick-${change}`;
    const { creation, receipt, deletion, remove } = await quickCreatePlayerForDeletion(repository, playerId);
    await remove();
    const { approval } = await repository.previewLeaguePlayerDeletion(deletion);
    if (change === "registration") {
      await repository.addExistingLeaguePlayer({ gameId: creation.gameId, playerId, userIds: deletion.userIds });
    } else {
      const proof = newClaimProof();
      await repository.createPlayerInvitation({ ...deletion, scope: "league", proofId: proof.proofId, verifier: proof.verifier });
      const claimant = { userId: "owner", sessionId: "owner-session" };
      const claim = await repository.previewPlayerProof({ ...proof, ...claimant });
      await repository.claimPlayer({ playerId, ...claimant, proof: { ...proof, confirmation: claim.confirmation } });
      assert.equal((await repository.getPlayer(playerId))?.claimedByUserId, "owner");
    }

    await assert.rejects(repository.confirmLeaguePlayerDeletion({ ...deletion, approval }),
      (error: unknown) => error instanceof PlayerIdentityError && error.status === 409);
    if (change === "registration") assert(await repository.getGamePlayer(creation.gameId, playerId));
    assert(await repository.getPlayer(playerId));
    assert(client.readItem("LEAGUE#directory", identityDirectorySk(playerId)));
    assert.equal(client.readItem("PLAYER_IDENTITY_TOMBSTONE", retiredPlayerSk(playerId)), undefined);
    assert.equal((await repository.getIdempotencyRecord(receipt.scope, receipt.key))?.responseStatusCode, 201);
  });
}

test("historical standalone IDs migrate at partition-key boundaries without narrowing reads", async () => {
  for (const playerId of ["x".repeat(1025), "x".repeat(2041), "é".repeat(1020), "😀".repeat(510)]) {
    const client = new InMemoryDynamoClient(), now = "2026-09-11T00:00:00Z";
    const original = identityItem(`PLAYER#${playerId}`, "PROFILE", "player", { playerId, nickname: "Legacy", claimedByUserId: null }, now);
    client.seedItem(original);
    const runner = new PlayerIdentityMigration(client, migrationManifest(), () => now);
    let audit = await runner.begin();
    for (let pages = 0; ["inventory", "verification"].includes(audit.phase); pages += 1) {
      assert(pages < 30); audit = await runner.step(1);
    }
    assert.equal(audit.phase, "ready");
    assert.deepEqual(audit.inventory, audit.verification);
    assert.deepEqual(client.readItem(`PLAYER#${playerId}`, "PROFILE"), original);
    const planner = new PlayerIdentityPlanner(client, "proof-test");
    const identity = await planner.resolve(playerId);
    assert.equal(identity.root.value.playerId, playerId);
    assert.equal(await planner.registeredOriginal(identity, "game"), null);
    assert(client.getItemRequests.every(request => Buffer.byteLength(request.sk) <= 1024));
  }
});

test("historical oversized standalone IDs remain searchable and claimable but reject impossible game keys before writes", async () => {
  const { client, repository } = await directoryHarness();
  const playerId = "x".repeat(1025);
  await repository.createLeaguePlayer({ leagueId: "directory", playerId, nickname: "Legacy", userIds: ["organiser"] });
  const rootBefore = client.readItem(`PLAYER#${playerId}`, "IDENTITY");
  const list = await repository.listLeaguePlayers({ leagueId: "directory", gameId: "directory-game", userIds: ["organiser"] });
  assert.equal(list.players[0].playerId, playerId); assert.equal(list.players[0].inGame, false);
  await assert.rejects(repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId, userIds: ["organiser"] }),
    (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_registration_key_too_large" && error.status === 400);
  assert.deepEqual(client.readItem(`PLAYER#${playerId}`, "IDENTITY"), rootBefore);
  assert.equal(client.readItem("GAME#directory-game", `PLAYER#${playerId}`), undefined);
  const proof = newClaimProof();
  await assert.rejects(repository.createPlayerInvitation({ gameId: "directory-game", playerId, userIds: ["organiser"], ...proof }),
    (error: unknown) => error instanceof PlayerProofError && error.code === "claim_context_unavailable");
  await repository.createPlayerInvitation({ scope: "league", leagueId: "directory", playerId, userIds: ["organiser"], ...proof });
  const preview = await repository.previewPlayerProof({ ...proof, userId: "owner", sessionId: "owner-session" });
  const input = { playerId, userId: "owner", sessionId: "owner-session", proof: { ...proof, confirmation: preview.confirmation } };
  const claimed = await repository.claimPlayer(input);
  assert.equal(claimed?.claimedByUserId, "owner");
  assert.deepEqual(await repository.claimPlayer(input), claimed);
  assert.match(playerClaimSk(playerId), /^PLAYER_HASH#[a-f0-9]{64}$/);
  assert.equal(JSON.parse(client.readItem("USER#owner", playerClaimSk(playerId))!.data.S!).playerId, playerId);
  assert.equal(playerClaimSk("normal"), "PLAYER#normal");
  assert(client.getItemRequests.every(request => Buffer.byteLength(request.sk) <= 1024));
});

test("historical registration-sized ID rejects a larger roster key atomically", async () => {
  const { client, repository } = await directoryHarness();
  const playerId = "x".repeat(1017);
  await repository.createLeaguePlayer({ leagueId: "directory", playerId, nickname: "Legacy", userIds: ["organiser"] });
  const before = client.readItem(`PLAYER#${playerId}`, "IDENTITY");
  await assert.rejects(repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId, teamId: "yellow", userIds: ["organiser"] }),
    (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_roster_key_too_large");
  assert.deepEqual(client.readItem(`PLAYER#${playerId}`, "IDENTITY"), before);
  assert.equal(client.readItem("GAME#directory-game", `PLAYER#${playerId}`), undefined);
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId, userIds: ["organiser"] });
  await assert.rejects(repository.assignRosterPlayer({ gameId: "directory-game", playerId, teamId: "red" }),
    (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_roster_key_too_large");
  assert(client.readItem("GAME#directory-game", `PLAYER#${playerId}`));
  assert.equal(client.readItem("GAME#directory-game", `ROSTER#red#${playerId}`), undefined);
});

test("player removal skips only Dynamo-impossible roster slots for a boundary legacy ID", async () => {
  const { client, repository } = await directoryHarness();
  const playerId = "x".repeat(1013);
  await repository.createLeaguePlayer({ leagueId: "directory", playerId, nickname: "Boundary legacy", userIds: ["organiser"] });
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId, teamId: "red", userIds: ["organiser"] });
  assert.equal(Buffer.byteLength(`PLAYER#${playerId}`) <= 1024, true);
  assert.equal(Buffer.byteLength(`ROSTER#red#${playerId}`), 1024);
  assert.equal(Buffer.byteLength(`ROSTER#blue#${playerId}`) > 1024, true);
  enforceDynamoKeyBounds(client);

  const result = await removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId,
    userIds: ["organiser"], idempotencyKey: "boundary-legacy-removal" });

  assert.equal(result.teamId, "red");
  assert.equal(client.readItem("GAME#directory-game", `PLAYER#${playerId}`), undefined);
  assert.equal(client.readItem("GAME#directory-game", `ROSTER#red#${playerId}`), undefined);
  assert.equal(client.readItem(`PLAYER#${playerId}`, identityGameSk("directory-game")), undefined);
  assert(client.readItem("GAME#directory-game", rosterRemovalSk("boundary-legacy-removal")));
});

test("league directory creates an unclaimed standalone player and reuses it without duplicate registration or transfer", async () => {
  const { client, repository } = await directoryHarness();
  const input = { leagueId: "directory", playerId: "kesh", nickname: "Kesh", userIds: ["organiser"] };
  assert.deepEqual(await repository.createLeaguePlayer(input), { playerId: "kesh", nickname: "Kesh" });
  const raw = JSON.stringify(client.readItem("PLAYER#kesh", "PROFILE"));
  assert.deepEqual(await repository.createLeaguePlayer(input), { playerId: "kesh", nickname: "Kesh" }, "response-loss retry reuses the creation receipt");
  const list = await repository.listLeaguePlayers({ leagueId: "directory", userIds: ["organiser"] });
  assert.deepEqual(list.players, [{ playerId: "kesh", nickname: "Kesh", claimed: false, seasons: [], hasMoreSeasons: false }]);
  assert.equal((await repository.listLeaguePlayers({ leagueId: "directory", gameId: "directory-game", userIds: ["organiser"] })).players[0].inGame, false);
  assert.deepEqual((await repository.listLeaguePlayers({ leagueId: "directory", seasonId: "winter", userIds: ["organiser"] })).players, []);
  assert.deepEqual(await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "kesh", userIds: ["organiser"], teamId: "red" }),
    { playerId: "kesh", alreadyInGame: false });
  assert.deepEqual(await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "kesh", userIds: ["organiser"], teamId: "blue" }),
    { playerId: "kesh", alreadyInGame: true });
  assert.ok(client.readItem("GAME#directory-game", "ROSTER#red#kesh"));
  assert.equal(client.readItem("GAME#directory-game", "ROSTER#blue#kesh"), undefined, "rejoining is not a transfer");
  assert.equal((await repository.listGamePlayers("directory-game", { complete: true })).length, 1);
  assert.equal((await repository.listLeaguePlayers({ leagueId: "directory", gameId: "directory-game", userIds: ["organiser"] })).players[0].inGame, true);
  await assert.rejects(repository.listLeaguePlayers({ leagueId: "directory", gameId: "foreign-game", userIds: ["organiser"] }), /no longer available/);
  assert.deepEqual((await repository.listLeaguePlayers({ leagueId: "directory", seasonId: "winter", userIds: ["organiser"] })).players[0]?.seasons,
    [{ seasonId: "winter", name: "Winter" }]);
  assert.equal(JSON.stringify(client.readItem("PLAYER#kesh", "PROFILE")), raw, "registration never rewrites identity or ownership");
  await assert.rejects(repository.createLeaguePlayer({ ...input, nickname: "Someone else" }), /new player entry/);
});

test("scheduled removal settles assigned and Unassigned registrations without deleting reusable identity", async () => {
  const { client, repository } = await directoryHarness();
  for (const [playerId, teamId] of [["assigned", "blue"], ["unassigned", null]] as const) {
    await repository.createLeaguePlayer({ leagueId: "directory", playerId, nickname: playerId, userIds: ["organiser"] });
    await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId, teamId, userIds: ["organiser"] });
    const profileBefore = structuredClone(client.readItem(`PLAYER#${playerId}`, "PROFILE"));
    const leagueMembershipBefore = structuredClone(client.readItem(`PLAYER#${playerId}`, identitySeasonKey("directory", "winter")));
    const directoryBefore = structuredClone(client.readItem("LEAGUE#directory", identityDirectorySk(playerId)));
    const revisionBefore = structuredClone(client.readItem("LEAGUE#directory", "PLAYER_DIRECTORY"));
    assert(directoryBefore); assert(revisionBefore);
    const key = `remove-${playerId}-fixture`;
    const input = { gameId: "directory-game", playerId, userIds: ["organiser"], idempotencyKey: key };
    const registration = await repository.getGamePlayer(input.gameId, input.playerId);
    assert(registration?.registrationRevision);
    const exactInput = { ...input, expectedRegistrationRevision: registration.registrationRevision };
    const result = await repository.removeGamePlayer(exactInput);
    assert.equal(result.playerId, playerId); assert.equal(result.teamId, teamId);
    assert.equal(client.readItem("GAME#directory-game", `PLAYER#${playerId}`), undefined);
    for (const team of ["red", "blue", "yellow"]) assert.equal(client.readItem("GAME#directory-game", `ROSTER#${team}#${playerId}`), undefined);
    assert.equal(client.readItem(`PLAYER#${playerId}`, identityGameSk("directory-game")), undefined);
    assert.deepEqual(client.readItem(`PLAYER#${playerId}`, "PROFILE"), profileBefore);
    assert.deepEqual(client.readItem(`PLAYER#${playerId}`, identitySeasonKey("directory", "winter")), leagueMembershipBefore);
    assert.deepEqual(client.readItem("LEAGUE#directory", identityDirectorySk(playerId)), directoryBefore);
    assert.notDeepEqual(client.readItem("LEAGUE#directory", "PLAYER_DIRECTORY"), revisionBefore);
    const receipt = client.readItem("GAME#directory-game", rosterRemovalSk(key)); assert(receipt);
    assert.equal(receipt.entityType.S, "rosterRemoval");
    const privateReceipt = JSON.parse(receipt.data!.S!);
    assert.equal(privateReceipt.leagueId, "directory");
    assert.equal(Object.hasOwn(privateReceipt, "email"), false); assert.match(privateReceipt.actorRef, /^[a-f0-9]{64}$/);
    assert.deepEqual(await repository.removeGamePlayer(exactInput), result);
    await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId, userIds: ["organiser"] });
    assert.deepEqual(await repository.removeGamePlayer(exactInput), result,
      "old-key replay returns its original result");
    assert(client.readItem("GAME#directory-game", `PLAYER#${playerId}`), "old-key replay cannot remove the re-added registration");
    const nextRemoval = await removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId, userIds: ["organiser"], idempotencyKey: `${key}-different` });
    assert.notEqual(nextRemoval.removedAt, result.removedAt, "a new key may explicitly remove the later registration");
    assert.equal(client.readItem("GAME#directory-game", `PLAYER#${playerId}`), undefined);
  }
});

test("settled player removal remains authority-checked and replayable after game deletion", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "deleted-game-player", nickname: "Player",
    userIds: ["organiser"] });
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "deleted-game-player", teamId: "blue",
    userIds: ["organiser"] });
  const registration = await repository.getGamePlayer("directory-game", "deleted-game-player");
  assert(registration?.registrationRevision);
  const input = { gameId: "directory-game", playerId: "deleted-game-player",
    expectedRegistrationRevision: registration.registrationRevision, userIds: ["organiser"], idempotencyKey: "deleted-game-replay" };
  const settled = await repository.removeGamePlayer(input);
  assert.equal(await repository.deleteGame("directory-game"), true);
  assert.equal(await repository.getGame("directory-game"), null);
  assert(client.readItem("GAME#directory-game", rosterRemovalSk("deleted-game-replay")), "game deletion retains the audit receipt");
  assert.deepEqual(await repository.removeGamePlayer(input), settled);
  await assert.rejects(repository.removeGamePlayer({ ...input, userIds: ["viewer"] }),
    (error: unknown) => error instanceof PlayerIdentityError && error.status === 403);
  await assert.rejects(repository.removeGamePlayer({ ...input, playerId: "another-player" }),
    (error: unknown) => error instanceof PlayerIdentityError && error.code === "idempotency_conflict");
});

test("settled player removal converges when receipt creation and game deletion straddle retry reads", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "interleaved-player", nickname: "Player",
    userIds: ["organiser"] });
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "interleaved-player",
    userIds: ["organiser"] });
  const registration = await repository.getGamePlayer("directory-game", "interleaved-player");
  assert(registration?.registrationRevision);
  const input = { gameId: "directory-game", playerId: "interleaved-player",
    expectedRegistrationRevision: registration.registrationRevision, userIds: ["organiser"], idempotencyKey: "interleaved-replay" };
  const settled = await repository.removeGamePlayer(input);
  const receiptSk = rosterRemovalSk(input.idempotencyKey), send = client.send.bind(client);
  let hidInitialReceipt = false, receiptReads = 0;
  client.send = async (command: unknown): Promise<unknown> => {
    if (command instanceof GetItemCommand && command.input.Key?.pk.S === "GAME#directory-game" && command.input.Key.sk.S === receiptSk) {
      receiptReads += 1;
      if (!hidInitialReceipt) {
        hidInitialReceipt = true;
        client.deleteItem("GAME#directory-game", "METADATA");
        return {};
      }
    }
    return send(command);
  };
  assert.deepEqual(await repository.removeGamePlayer(input), settled);
  assert.equal(hidInitialReceipt, true, "fixture forced receipt-absent then game-absent interleaving");
  assert.equal(receiptReads, 2, "retry re-reads the settled receipt before returning game_unavailable");
});

test("player removal enforces scorer authority and scheduled state", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "player", nickname: "Player", userIds: ["organiser"] });
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "player", userIds: ["organiser"] });
  await assert.rejects(removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "player", userIds: ["viewer"], idempotencyKey: "denied-key" }),
    (error: unknown) => error instanceof PlayerIdentityError && error.status === 403);
  client.seedItem(identityItem("LEAGUE#directory", "ACL#USER#scorer", "acl", { leagueId: "directory", userId: "scorer", role: "scorekeeper",
    grantedByUserId: "organiser" }, "2026-09-11T00:00:00Z"));
  assert.equal((await removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "player", userIds: ["scorer"],
    idempotencyKey: "scorer-key" })).playerId, "player");
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "player", userIds: ["organiser"] });
  await repository.startGameThird({ gameId: "directory-game", third: 1 });
  await assert.rejects(removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "player", userIds: ["scorer"], idempotencyKey: "live-key" }),
    (error: unknown) => error instanceof GameMutationStateError && error.code === "game_not_scheduled");
  assert(client.readItem("GAME#directory-game", "PLAYER#player"));
  const game = client.readItem("GAME#directory-game", "METADATA")!;
  client.seedItem(identityItem("GAME#directory-game", "METADATA", "game", { ...JSON.parse(game.data!.S!), status: "finished" },
    "2026-09-12T00:00:00Z", game.createdAt!.S));
  await assert.rejects(removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "player", userIds: ["organiser"], idempotencyKey: "finished-key" }),
    (error: unknown) => error instanceof GameMutationStateError && error.code === "game_not_scheduled");
});

test("player removal rejects conflicting key reuse and loses a concurrent transfer without partial deletion", async () => {
  const { client, repository } = await directoryHarness();
  for (const playerId of ["first", "second"]) {
    await repository.createLeaguePlayer({ leagueId: "directory", playerId, nickname: playerId, userIds: ["organiser"] });
    await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId, teamId: "red", userIds: ["organiser"] });
  }
  const key = "shared-removal-key";
  await removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "first", userIds: ["organiser"], idempotencyKey: key });
  await assert.rejects(removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "second", userIds: ["organiser"], idempotencyKey: key }),
    (error: unknown) => error instanceof PlayerIdentityError && error.code === "idempotency_conflict");
  assert(client.readItem("GAME#directory-game", "PLAYER#second"));
  const red = client.readItem("GAME#directory-game", "ROSTER#red#second")!;
  client.runBeforeNextPut(() => {
    client.deleteItem("GAME#directory-game", "ROSTER#red#second");
    client.seedItem({ ...red, sk: { S: "ROSTER#blue#second" },
      data: { S: JSON.stringify({ ...JSON.parse(red.data!.S!), teamId: "blue" }) } });
  });
  await assert.rejects(removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "second", userIds: ["organiser"], idempotencyKey: "transfer-race" }),
    (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_registration_changed");
  assert(client.readItem("GAME#directory-game", "PLAYER#second"));
  assert(client.readItem("GAME#directory-game", "ROSTER#blue#second"));
  assert(client.readItem("PLAYER#second", identityGameSk("directory-game")));
  assert.equal(client.readItem("GAME#directory-game", rosterRemovalSk("transfer-race")), undefined);
});

test("stale removal confirmation cannot delete a transferred or re-added registration", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "stale", nickname: "Stale", userIds: ["organiser"] });
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "stale", teamId: "red", userIds: ["organiser"] });
  const original = await repository.getGamePlayer("directory-game", "stale"); assert(original?.registrationRevision);

  await repository.assignRosterPlayer({ gameId: "directory-game", playerId: "stale", teamId: "blue" });
  const transferred = await repository.getGamePlayer("directory-game", "stale");
  assert(transferred?.registrationRevision); assert.notEqual(transferred.registrationRevision, original.registrationRevision);
  await assert.rejects(repository.removeGamePlayer({ gameId: "directory-game", playerId: "stale",
    expectedRegistrationRevision: original.registrationRevision, userIds: ["organiser"], idempotencyKey: "stale-transfer" }),
  (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_registration_changed");
  assert(client.readItem("GAME#directory-game", "PLAYER#stale"));
  assert(client.readItem("GAME#directory-game", "ROSTER#blue#stale"));

  await repository.removeGamePlayer({ gameId: "directory-game", playerId: "stale",
    expectedRegistrationRevision: transferred.registrationRevision, userIds: ["organiser"], idempotencyKey: "other-client-removal" });
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "stale", teamId: "yellow", userIds: ["organiser"] });
  const readded = await repository.getGamePlayer("directory-game", "stale");
  assert(readded?.registrationRevision); assert.notEqual(readded.registrationRevision, transferred.registrationRevision);
  await assert.rejects(repository.removeGamePlayer({ gameId: "directory-game", playerId: "stale",
    expectedRegistrationRevision: transferred.registrationRevision, userIds: ["organiser"], idempotencyKey: "stale-readd" }),
  (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_registration_changed");
  assert(client.readItem("GAME#directory-game", "PLAYER#stale"));
  assert(client.readItem("GAME#directory-game", "ROSTER#yellow#stale"));
  assert.equal(client.readItem("GAME#directory-game", rosterRemovalSk("stale-readd")), undefined);
});

test("legacy registration revision is stable across DynamoDB map field order", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "legacy-revision", nickname: "Legacy", userIds: ["organiser"] });
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "legacy-revision", userIds: ["organiser"] });
  const stored = client.readItem("GAME#directory-game", "PLAYER#legacy-revision"); assert(stored);
  client.seedItem({ ...stored, data: { S: JSON.stringify({ playerId: "legacy-revision", gameId: "directory-game" }) } });
  const first = await repository.getGamePlayer("directory-game", "legacy-revision"); assert(first?.registrationRevision);
  client.seedItem({ ...stored, data: { S: JSON.stringify({ gameId: "directory-game", playerId: "legacy-revision" }) } });
  const second = await repository.getGamePlayer("directory-game", "legacy-revision");
  assert.equal(second?.registrationRevision, first.registrationRevision);
});

test("concurrent identical removals converge on one durable receipt", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "same", nickname: "Same", userIds: ["organiser"] });
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "same", teamId: "yellow", userIds: ["organiser"] });
  const registration = await repository.getGamePlayer("directory-game", "same"); assert(registration?.registrationRevision);
  const input = { gameId: "directory-game", playerId: "same", expectedRegistrationRevision: registration.registrationRevision,
    userIds: ["organiser"], idempotencyKey: "same-key-race" };
  const [first, second] = await Promise.all([repository.removeGamePlayer(input), repository.removeGamePlayer(input)]);
  assert.deepEqual(second, first);
  assert.equal(client.readItem("GAME#directory-game", "PLAYER#same"), undefined);
  assert(client.readItem("GAME#directory-game", rosterRemovalSk("same-key-race")));
});

test("player removal fails closed for incomplete identity and reverse-membership coverage", async () => {
  const corruptions: Array<[string, (client: InMemoryDynamoClient) => void]> = [
    ["missing identity root", client => client.deleteItem("PLAYER#guarded", "IDENTITY")],
    ["missing game marker", client => client.deleteItem("PLAYER#guarded", identityGameSk("directory-game"))],
    ["missing league marker", client => client.deleteItem("PLAYER#guarded", identityLeagueSk("directory"))],
    ["missing season marker", client => client.deleteItem("PLAYER#guarded", identitySeasonKey("directory", "winter"))],
  ];
  for (const [name, corrupt] of corruptions) {
    const { client, repository } = await directoryHarness();
    await repository.createLeaguePlayer({ leagueId: "directory", playerId: "guarded", nickname: "Guarded", userIds: ["organiser"] });
    await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "guarded", teamId: "blue", userIds: ["organiser"] });
    corrupt(client);
    await assert.rejects(removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "guarded", userIds: ["organiser"],
      idempotencyKey: `guard-${name}` }), (error: unknown) => error instanceof PlayerIdentityError && error.status === 503, name);
    assert(client.readItem("GAME#directory-game", "PLAYER#guarded"), name);
    assert(client.readItem("GAME#directory-game", "ROSTER#blue#guarded"), name);
    assert.equal(client.readItem("GAME#directory-game", rosterRemovalSk(`guard-${name}`)), undefined, name);
  }
});

test("row-complete removal remains available after a prior deletion invalidates global coverage", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "complete", nickname: "Complete", userIds: ["organiser"] });
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "complete", userIds: ["organiser"] });
  client.seedItem(identityItem("PLAYER_IDENTITY", "CONTROL", "playerIdentityControl",
    { mode: "fenced", epoch: "post-deletion", coverage: "unknown", writerVersion: 1 }, "2026-09-11T00:00:00Z"));
  const removal = await removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "complete", userIds: ["organiser"],
    idempotencyKey: "row-complete" });
  assert.equal(removal.playerId, "complete");
  assert.equal(client.readItem("GAME#directory-game", "PLAYER#complete"), undefined);
});

test("player removal resolves an aliased historical registration while retaining canonical membership", async () => {
  const { client, repository } = await directoryHarness();
  for (const id of ["root", "alias"]) {
    await repository.createLeaguePlayer({ leagueId: "directory", playerId: id, nickname: "Xavier", userIds: ["organiser"] });
  }
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "alias", teamId: "red", userIds: ["organiser"] });
  const now = "2026-09-12T00:00:00Z";
  client.seedItem(identityItem("PLAYER#root", "IDENTITY", "playerIdentity", { playerId: "root", rootId: "root", members: ["root", "alias"],
    identityVersion: 1, writeVersion: "combined-root", displayName: "Xavier", formerNames: [] }, now));
  client.seedItem(identityItem("PLAYER#alias", "IDENTITY", "playerIdentity", { playerId: "alias", rootId: "root", members: [],
    identityVersion: 1, writeVersion: "combined-alias", displayName: "Xavier", formerNames: [] }, now));
  client.seedItem(identityItem("LEAGUE#directory", identityDirectorySk("root"), "leaguePlayer", { playerId: "root", nickname: "Xavier",
    formerNames: [], active: true, seasonIds: ["winter"], hasMoreSeasons: false }, now));
  client.seedItem(identityItem("LEAGUE#directory", identityDirectorySk("alias"), "leaguePlayer", { playerId: "alias", nickname: "Xavier",
    formerNames: [], active: false, seasonIds: ["winter"], hasMoreSeasons: false }, now));
  const result = await removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "alias", userIds: ["organiser"], idempotencyKey: "alias-removal" });
  assert.equal(result.playerId, "alias"); assert.equal(result.teamId, "red");
  assert.equal(client.readItem("PLAYER#alias", identityGameSk("directory-game")), undefined);
  assert(client.readItem("PLAYER#root", identityLeagueSk("directory")));
  assert(client.readItem("PLAYER#alias", identitySeasonKey("directory", "winter")));
  assert.equal(JSON.parse(client.readItem("PLAYER#alias", "IDENTITY")!.data!.S!).rootId, "root");
});

test("player removal scans complete goal and audit history before deleting a scheduled registration", async () => {
  const goal = (scorerPlayerId: string, eventId: string) => ({ gameId: "directory-game", eventId, third: 1, thirdMinute: 1,
    gameMinute: 1, elapsedSeconds: 1, stoppageMinute: null, displayTime: "1′", scoringTeamId: "red", concedingTeamId: "blue",
    scorerPlayerId, assistPlayerIds: [], ownGoal: false });
  {
    const { client, repository } = await directoryHarness();
    await repository.createLeaguePlayer({ leagueId: "directory", playerId: "history", nickname: "History", userIds: ["organiser"] });
    await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "history", userIds: ["organiser"] });
    client.seedItem(identityItem("GAME#directory-game", "GOAL#a", "goal", goal("someone-else", "a"), "2026-09-11T00:00:00Z"));
    client.seedItem(identityItem("GAME#directory-game", "GOAL#z", "goal", goal("history", "z"), "2026-09-11T00:00:00Z"));
    client.setQueryPageSize(1);
    await assert.rejects(removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "history", userIds: ["organiser"],
      idempotencyKey: "goal-history" }), (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_has_match_history");
    assert(client.readItem("GAME#directory-game", "PLAYER#history"));
  }
  {
    const { client, repository } = await directoryHarness();
    await repository.createLeaguePlayer({ leagueId: "directory", playerId: "audit", nickname: "Audit", userIds: ["organiser"] });
    await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "audit", userIds: ["organiser"] });
    client.seedItem(identityItem("GAME#directory-game", "AUDIT#GOAL#1", "goalAudit", { auditId: "1", gameId: "directory-game",
      eventId: "old", actorUserId: "private", action: "goal_deleted", before: goal("audit", "old"), after: null }, "2026-09-11T00:00:00Z"));
    await assert.rejects(removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "audit", userIds: ["organiser"],
      idempotencyKey: "audit-history" }), (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_has_match_history");
    assert(client.readItem("GAME#directory-game", "PLAYER#audit"));
  }
});

test("player removal loses a scoring-revision race after its complete history read", async () => {
  const { client, repository } = await directoryHarness();
  for (const [playerId, teamId] of [["target", "red"], ["other", "blue"]] as const) {
    await repository.createLeaguePlayer({ leagueId: "directory", playerId, nickname: playerId, userIds: ["organiser"] });
    await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId, teamId, userIds: ["organiser"] });
  }
  const goal = (scorerPlayerId: string) => ({ gameId: "directory-game", eventId: "scoring-race", third: 1, thirdMinute: 1,
    gameMinute: 1, elapsedSeconds: 1, stoppageMinute: null, displayTime: "1′", scoringTeamId: "red", concedingTeamId: "blue",
    scorerPlayerId, assistPlayerIds: [], ownGoal: false });
  const goalKey = "GOAL#race";
  client.seedItem(identityItem("GAME#directory-game", goalKey, "goal", goal("other"), "2026-09-11T00:00:00Z"));
  client.seedItem(identityItem("GAME#directory-game", goalStateSk(), "goalState", { gameId: "directory-game",
    latestEventId: "scoring-race", latestGoalSk: goalKey, revision: 1 }, "2026-09-11T00:00:00Z"));
  client.runBeforeNextPut(() => {
    client.seedItem(identityItem("GAME#directory-game", goalKey, "goal", goal("target"), "2026-09-12T00:00:00Z"));
    client.seedItem(identityItem("GAME#directory-game", goalStateSk(), "goalState", { gameId: "directory-game",
      latestEventId: "scoring-race", latestGoalSk: goalKey, revision: 2 }, "2026-09-12T00:00:00Z"));
  });
  await assert.rejects(removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "target", userIds: ["organiser"],
    idempotencyKey: "scoring-revision-race" }),
  (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_registration_changed");
  assert(client.readItem("GAME#directory-game", "PLAYER#target"));
  assert(client.readItem("GAME#directory-game", "ROSTER#red#target"));
  assert.equal(client.readItem("GAME#directory-game", rosterRemovalSk("scoring-revision-race")), undefined);
});

test("player removal rejects a scoring revision committed between its bracketing history reads", async () => {
  const { client, repository } = await directoryHarness();
  for (const [playerId, teamId] of [["target", "red"], ["other", "blue"]] as const) {
    await repository.createLeaguePlayer({ leagueId: "directory", playerId, nickname: playerId, userIds: ["organiser"] });
    await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId, teamId, userIds: ["organiser"] });
  }
  const goal = (scorerPlayerId: string) => ({ gameId: "directory-game", eventId: "bracket-race", third: 1, thirdMinute: 1,
    gameMinute: 1, elapsedSeconds: 1, stoppageMinute: null, displayTime: "1′", scoringTeamId: "red", concedingTeamId: "blue",
    scorerPlayerId, assistPlayerIds: [], ownGoal: false });
  const goalKey = "GOAL#bracket";
  client.seedItem(identityItem("GAME#directory-game", goalKey, "goal", goal("other"), "2026-09-11T00:00:00Z"));
  client.seedItem(identityItem("GAME#directory-game", goalStateSk(), "goalState", { gameId: "directory-game",
    latestEventId: "bracket-race", latestGoalSk: goalKey, revision: 1 }, "2026-09-11T00:00:00Z"));
  client.runAfterNextQuery(() => {
    client.seedItem(identityItem("GAME#directory-game", goalKey, "goal", goal("target"), "2026-09-12T00:00:00Z"));
    client.seedItem(identityItem("GAME#directory-game", goalStateSk(), "goalState", { gameId: "directory-game",
      latestEventId: "bracket-race", latestGoalSk: goalKey, revision: 2 }, "2026-09-12T00:00:00Z"));
  });
  await assert.rejects(removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "target", userIds: ["organiser"],
    idempotencyKey: "scoring-bracket-race" }),
  (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_registration_changed");
  assert(client.readItem("GAME#directory-game", "PLAYER#target"));
  assert(client.readItem("GAME#directory-game", "ROSTER#red#target"));
  assert.equal(client.readItem("GAME#directory-game", rosterRemovalSk("scoring-bracket-race")), undefined);
});

test("player removal loses game-start, join/re-add and consolidation races without partial deletion", async () => {
  for (const race of ["game", "registration", "identity"] as const) {
    const { client, repository } = await directoryHarness();
    await repository.createLeaguePlayer({ leagueId: "directory", playerId: "raced", nickname: "Raced", userIds: ["organiser"] });
    await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "raced", teamId: "yellow", userIds: ["organiser"] });
    client.runBeforeNextPut(() => {
      if (race === "game") {
        const item = client.readItem("GAME#directory-game", "METADATA")!;
        client.seedItem(identityItem("GAME#directory-game", "METADATA", "game", { ...JSON.parse(item.data!.S!), status: "live" },
          "2026-09-12T00:00:00Z", item.createdAt!.S));
      } else if (race === "registration") {
        const item = client.readItem("GAME#directory-game", "PLAYER#raced")!;
        client.seedItem(identityItem("GAME#directory-game", "PLAYER#raced", "gamePlayer", JSON.parse(item.data!.S!),
          "2026-09-12T00:00:00Z", item.createdAt!.S));
      } else {
        const item = client.readItem("PLAYER#raced", "IDENTITY")!;
        client.seedItem(identityItem("PLAYER#raced", "IDENTITY", "playerIdentity", { ...JSON.parse(item.data!.S!), writeVersion: "concurrent" },
          "2026-09-12T00:00:00Z", item.createdAt!.S));
      }
    });
    await assert.rejects(removeCurrentGamePlayer(repository, { gameId: "directory-game", playerId: "raced", userIds: ["organiser"],
      idempotencyKey: `${race}-race` }), (error: unknown) => error instanceof PlayerIdentityError && error.code === "player_registration_changed");
    assert(client.readItem("GAME#directory-game", "PLAYER#raced"));
    assert(client.readItem("GAME#directory-game", "ROSTER#yellow#raced"));
    assert(client.readItem("PLAYER#raced", identityGameSk("directory-game")));
    assert.equal(client.readItem("GAME#directory-game", rosterRemovalSk(`${race}-race`)), undefined);
  }
});

test("league directory separates management authority from scorer reuse and never imports known foreign IDs", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "aj", nickname: "AJ", userIds: ["organiser"] });
  client.seedItem(identityItem("LEAGUE#directory", "ACL#USER#scorer", "acl", {
    leagueId: "directory", userId: "scorer", role: "scorekeeper", grantedByUserId: "organiser",
  }, "2026-09-11T00:00:00Z"));
  assert.equal((await repository.listLeaguePlayers({ leagueId: "directory", userIds: ["scorer"] })).players.length, 1);
  await assert.rejects(repository.createLeaguePlayer({ leagueId: "directory", playerId: "denied", nickname: "Denied", userIds: ["scorer"] }),
    (error: unknown) => error instanceof PlayerIdentityError && error.status === 403);
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "aj", userIds: ["scorer"] });
  assert.ok(client.readItem("GAME#directory-game", "PLAYER#aj"));
  assert.equal(client.readItem("GAME#directory-game", "ROSTER#red#aj"), undefined, "no team means Unassigned");
  await assert.rejects(repository.listLeaguePlayers({ leagueId: "directory", userIds: ["outsider"] }),
    (error: unknown) => error instanceof PlayerIdentityError && error.status === 403);
  await repository.createPlayer({ playerId: "foreign", nickname: "AJ", claimedByUserId: "private-account" });
  await assert.rejects(repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "foreign", userIds: ["organiser"] }), /from this league/);
  assert.equal(client.readItem("GAME#directory-game", "PLAYER#foreign"), undefined);
  assert.equal(client.readItem("LEAGUE#directory", identityDirectorySk("foreign")), undefined);
  await assert.rejects(repository.createLeaguePlayer({ leagueId: "directory", playerId: "foreign", nickname: "AJ", userIds: ["organiser"] }), /existing player/);
  assert.equal((await repository.getPlayer("foreign"))?.claimedByUserId, "private-account");
});

test("league directory insertion loses an ACL race atomically", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "p", nickname: "Player", userIds: ["organiser"] });
  const before = JSON.stringify(client.readItem("LEAGUE#directory", identityDirectorySk("p")));
  client.runBeforeNextPut(() => client.deleteItem("LEAGUE#directory", "ACL#USER#organiser"));
  await assert.rejects(repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "p", userIds: ["organiser"], teamId: "yellow" }), /Conditional/);
  assert.equal(client.readItem("GAME#directory-game", "PLAYER#p"), undefined);
  assert.equal(client.readItem("GAME#directory-game", "ROSTER#yellow#p"), undefined);
  assert.equal(JSON.stringify(client.readItem("LEAGUE#directory", identityDirectorySk("p"))), before);
});

test("league directory creation retry survives a new subject ACL for the same account", async () => {
  const { client, repository } = await directoryHarness();
  const input = { leagueId: "directory", playerId: "p", nickname: "Player", userIds: ["subject", "organiser"] };
  const created = await repository.createLeaguePlayer(input);
  client.seedItem(identityItem("LEAGUE#directory", "ACL#USER#subject", "acl", {
    leagueId: "directory", userId: "subject", role: "admin", grantedByUserId: "organiser",
  }, "2026-09-11T00:00:00Z"));
  assert.deepEqual(await repository.createLeaguePlayer(input), created);
});

test("league directory retains truthful season context after kickoff changes and game deletion", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "p", nickname: "Player", userIds: ["organiser"] });
  await repository.addExistingLeaguePlayer({ gameId: "directory-game", playerId: "p", userIds: ["organiser"] });
  for (const gameStartTs of ["2026-09-06T00:00:00Z", "2026-10-01T00:00:00Z"]) {
    await repository.updateGame({ gameId: "directory-game", gameStartTs });
    const row = (await repository.listLeaguePlayers({ leagueId: "directory", userIds: ["organiser"] })).players[0]!;
    assert.deepEqual(row.seasons, [{ seasonId: "winter", name: "Winter" }]);
    assert.equal(Object.hasOwn(row, "lastGameAt"), false); assert.equal(Object.hasOwn(row, "gameCount"), false);
  }
  assert.equal(await repository.deleteGame("directory-game"), true);
  const planner = new PlayerIdentityPlanner(client, "threefc_test");
  assert.throws(() => planner.requireCoverage({ pk: "PLAYER_IDENTITY", sk: "CONTROL", item: client.readItem("PLAYER_IDENTITY", "CONTROL")!,
    value: JSON.parse(client.readItem("PLAYER_IDENTITY", "CONTROL")!.data!.S!) }), /being prepared/, "consolidation remains closed until reverse coverage is reconciled");
  const page = await repository.listLeaguePlayers({ leagueId: "directory", userIds: ["organiser"] });
  assert.equal(page.players[0]?.playerId, "p", "deleting a game does not delete its reusable league players");
  await repository.createGame({ gameId: "future-game", leagueId: "directory", seasonId: "winter", sessionId: "future-session",
    gameStartTs: "2026-10-04T00:00:00Z" });
  await repository.addExistingLeaguePlayer({ gameId: "future-game", playerId: "p", userIds: ["organiser"] });
  assert.ok(client.readItem("GAME#future-game", "PLAYER#p"));
});

test("league directory local and Lambda routes preserve scoped privacy and reject proof minting", async () => {
  for (const adapter of ["local", "lambda"]) {
    const { client, repository } = await directoryHarness();
    const session = { sessionId: "session", subject: "organiser", email: "private@example.com",
      createdAt: "2026-09-11T00:00:00Z", expiresAt: "2026-09-19T00:00:00Z" };
    const handler = createLambdaCoreHandler({ repository,
      magicLinkService: { async getSession(key) { return key === "session" ? session : null; }, async revokeSession() {},
        async start() { throw new Error("No email in directory tests"); }, async complete() { throw new Error("No auth completion in directory tests"); } },
      magicLinkRateLimiter: { async consumeMagicLinkStart() { return { allowed: true }; } },
      sessionCookieName: "threefc_session", sessionCookieSecure: true,
      corsAllowedOrigins: ["https://qa.3fc.football"], appBaseUrl: "https://qa.3fc.football",
    });
    async function request(route: string, rawQueryString: string, body: object = {}, method = "POST", signedIn = true) {
      if (adapter === "lambda") {
        const result = await handler({ rawPath: route, rawQueryString, body: JSON.stringify(body),
          headers: { cookie: `threefc_session=${signedIn ? "session" : "missing"}`, origin: "https://qa.3fc.football",
            "idempotency-key": "directory-removal-parity" },
          requestContext: { requestId: "directory-test", http: { method, path: route } } });
        return { status: result.statusCode, body: JSON.parse(result.body), headers: result.headers };
      }
      const result = { status: 0, body: {} as Record<string, any>, headers: {} as Record<string, string> };
      const response = { writeHead(status: number, headers: Record<string, string>) { result.status = status; result.headers = headers; },
        end(value: string) { result.body = JSON.parse(value); } } as unknown as ServerResponse;
      const incoming = { headers: { origin: "https://qa.3fc.football", "idempotency-key": "directory-removal-parity" },
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } } as unknown as IncomingMessage;
      await handleLocalPlayerDirectoryRoute({ request: incoming, response, method, route, rawQueryString,
        session: signedIn ? session : null, playerRepository: repository });
      return result;
    }
    for (const query of ["leagueId=%ZZ", "leagueId=%E0%A4", "leagueId=directory&leagueId=other", "leagueId=directory&userId=organiser"]) {
      assert.equal((await request("/v1/league-players", query, {}, "GET")).status, 400);
    }
    assert.equal((await request("/v1/league-players", "leagueId=directory", {}, "GET", false)).status, 401);
    assert.equal((await request("/v1/league-players", "leagueId=directory", { playerId: "p", nickname: "Player", claimProof: newClaimProof() })).status, 400);
    assert.equal(client.readItem("PLAYER#p", "PROFILE"), undefined);
    assert.equal((await request("/v1/league-players", "leagueId=directory", { playerId: "p", nickname: "Player" })).status, 201);
    const page = await request("/v1/league-players", "leagueId=directory", {}, "GET");
    assert.equal(page.status, 200);
    assert.equal(page.headers["cache-control"], "no-store");
    assert.equal(JSON.stringify(page.body).includes("private@example.com"), false);
    assert.equal(JSON.stringify(page.body).includes("claimedByUserId"), false);
    assert.equal((await request("/v1/game-player-registrations", "gameId=directory-game", { playerId: "p", teamId: "blue" })).status, 200);
    assert.ok(client.readItem("GAME#directory-game", "ROSTER#blue#p"));
    const registration = await repository.getGamePlayer("directory-game", "p"); assert(registration?.registrationRevision);
    const removed = await request("/v1/games/directory-game/player-registration",
      new URLSearchParams({ playerId: "p", registrationRevision: registration.registrationRevision }).toString(), {}, "DELETE");
    assert.equal(removed.status, 200); assert.deepEqual(removed.body.removal.teamId, "blue");
    assert.equal(JSON.stringify(removed.body).includes("actor"), false); assert.equal(JSON.stringify(removed.body).includes("private@example.com"), false);
    assert.equal(client.readItem("GAME#directory-game", "PLAYER#p"), undefined);
    client.seedItem(identityItem("PLAYER_IDENTITY", "CONTROL", "playerIdentityControl",
      { mode: "paused", epoch: "paused", coverage: "unknown", writerVersion: 1 }, "2026-09-11T00:00:00Z"));
    const paused = await request("/v1/league-players", "leagueId=directory", { playerId: "new", nickname: "New" });
    assert.equal(paused.status, 503); assert.equal(paused.body.error, "unavailable");
    assert.equal(client.readItem("PLAYER#new", "PROFILE"), undefined);
  }
});

test("league directory invitation adapters enforce exact scope, replacement, revocation and private acceptance", async () => {
  for (const adapter of ["local", "lambda"]) {
    const { client, repository } = await directoryHarness();
    await repository.createLeaguePlayer({ leagueId: "directory", playerId: "opaque/player", nickname: "Xavier", userIds: ["organiser"] });
    await repository.grantLeagueAccess({ leagueId: "directory", userId: "scorer", role: "scorekeeper", grantedByUserId: "organiser" });
    const sessions = Object.fromEntries(["organiser", "scorer", "recipient", "other"].map(subject => [subject,
      { sessionId: subject, subject, email: `${subject}@private.example`, createdAt: "2026-09-11T00:00:00Z", expiresAt: "2026-09-19T00:00:00Z" }]));
    const handler = createLambdaCoreHandler({ repository,
      magicLinkService: { async getSession(key) { return sessions[key] ?? null; }, async revokeSession() {},
        async start() { throw new Error("No email in directory tests"); }, async complete() { throw new Error("No completion in directory tests"); } },
      magicLinkRateLimiter: { async consumeMagicLinkStart() { return { allowed: true }; } },
      sessionCookieName: "threefc_session", sessionCookieSecure: true, corsAllowedOrigins: ["https://qa.3fc.football"], appBaseUrl: "https://qa.3fc.football",
    });
    async function request(path: string, body: object = {}, account = "organiser", method = "POST") {
      const [route, rawQueryString = ""] = path.split("?");
      if (adapter === "lambda") {
        const result = await handler({ rawPath: route, rawQueryString, body: JSON.stringify(body),
          headers: { cookie: `threefc_session=${account}`, origin: "https://qa.3fc.football" },
          requestContext: { requestId: "directory-invite-test", http: { method, path: route } } });
        return { status: result.statusCode, body: JSON.parse(result.body), headers: result.headers };
      }
      const result = { status: 0, body: {} as Record<string, any>, headers: {} as Record<string, string> };
      const response = { writeHead(status: number, headers: Record<string, string>) { result.status = status; result.headers = headers; }, end(value: string) { result.body = JSON.parse(value); } } as unknown as ServerResponse;
      const incoming = { headers: { origin: "https://qa.3fc.football" }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } } as unknown as IncomingMessage;
      await handleLocalPlayerProofRoute({ request: incoming, response, method, route, rawQueryString,
        session: sessions[account] ?? null, playerRepository: repository });
      return result;
    }
    const query = "leagueId=directory&playerId=opaque%2Fplayer";
    const path = `/v1/player-proofs/league-invitation?${query}`;
    const revoke = `/v1/player-proofs/league-invitation/revoke?${query}`;
    const first = newClaimProof(), second = newClaimProof();
    for (const [route, method, body] of [[path, "GET", {}], [path, "POST", { proofId: first.proofId, verifier: first.verifier }], [revoke, "POST", { proofId: first.proofId }]] as const) {
      assert.equal((await request(route, body, "missing", method)).status, 401);
      assert.equal((await request(route, body, "scorer", method)).status, 403);
      assert.equal((await request(route.replace("leagueId=directory", "leagueId=foreign"), body, "organiser", method)).status, 403);
      assert.equal((await request(`${route}&playerId=other`, body, "organiser", method)).status, 400);
      assert.equal((await request(route.replace("opaque%2Fplayer", "%E0%A4"), body, "organiser", method)).status, 400);
    }
    assert.equal((await request(path, {}, "organiser", "GET")).body.invitation, null);
    const created = await request(path, { proofId: first.proofId, verifier: first.verifier });
    assert.equal(created.status, 201); assert.equal(created.headers["cache-control"], "no-store");
    assert.equal(created.headers["referrer-policy"], "no-referrer");
    const metadata = await request(path, {}, "organiser", "GET");
    assert.equal(metadata.body.invitation.proofId, first.proofId);
    assert.equal(JSON.stringify(metadata.body).includes(first.verifier), false);
    assert.equal(JSON.stringify(metadata.body).includes("private.example"), false);
    assert.equal((await request(path, { proofId: second.proofId, verifier: second.verifier })).status, 409);
    assert.equal((await request(path, { proofId: second.proofId, verifier: second.verifier, replacesProofId: first.proofId })).status, 201);
    assert.equal((await request(revoke, { proofId: first.proofId })).status, 409);
    assert.equal((await request("/v1/player-proofs/preview", { proofId: first.proofId, secret: first.secret }, "recipient")).status, 409);
    const credentials = { proofId: second.proofId, secret: second.secret };
    const preview = await request("/v1/player-proofs/preview", credentials, "recipient");
    assert.equal(preview.status, 200); assert.equal(preview.body.preview.player.nickname, "Xavier");
    assert.equal((await request(revoke, { proofId: second.proofId })).status, 200);
    const claim = await request("/v1/player-proofs/claim?playerId=opaque%2Fplayer", { proof: { ...credentials, confirmation: preview.body.preview.confirmation } }, "recipient");
    assert.equal(claim.status, 409);
    assert.equal((await repository.getPlayer("opaque/player"))?.claimedByUserId, null);
    assert.equal(client.readItem("GAME#directory-game", "PLAYER#opaque/player"), undefined);
  }
});

test("rescheduling cannot invalidate coverage without committing its guarded game update", async () => {
  const { client, repository } = await directoryHarness();
  const before = client.readItem("PLAYER_IDENTITY", "CONTROL");
  const game = client.readItem("GAME#directory-game", "METADATA")!;
  client.runBeforeNextPut(() => client.seedItem({ ...game, updatedAt: { S: "2026-09-12T00:00:00Z" } }));
  await assert.rejects(repository.updateGame({ gameId: "directory-game", gameStartTs: "2026-09-14T00:00:00Z" }));
  assert.deepEqual(client.readItem("PLAYER_IDENTITY", "CONTROL"), before);
  assert.equal((await repository.getGame("directory-game"))?.gameStartTs, "2026-09-13T00:00:00Z");
});

for (const tamper of [false, true]) test(`rescheduling invalidates coverage and reconciliation ${tamper ? "rejects changed verification" : "repairs the kickoff"}`, async () => {
  const { client, repository } = await directoryHarness();
  await repository.createAndLinkGamePlayer({ gameId: "directory-game", playerId: "rescheduled-player", nickname: "Kesh" });
  const planner = new PlayerIdentityPlanner(client, "threefc_test");
  await repository.updateGame({ gameId: "directory-game", thirdLengthMinutes: 25 });
  assert.equal((await planner.readControl()).value.coverage, "verified");
  const before = await planner.readControl();
  const kickoff = "2026-09-14T00:00:00Z";
  await repository.updateGame({ gameId: "directory-game", gameStartTs: kickoff });
  const after = await planner.readControl(); assert.equal(after.value.coverage, "unknown"); assert.notEqual(after.value.epoch, before.value.epoch);
  const key = identityGameSk("directory-game");
  assert.notEqual(JSON.parse(client.readItem("PLAYER#rescheduled-player", key)!.data.S!).gameStartTs, kickoff);
  const runner = new PlayerIdentityMigration(client, migrationManifest());
  let audit = await runner.begin();
  for (let count = 0; audit.phase === "inventory"; count++) { assert(count < 100); audit = await runner.step(2); }
  assert.equal(audit.phase, "verification");
  const repaired = client.readItem("PLAYER#rescheduled-player", key)!;
  assert.equal(JSON.parse(repaired.data.S!).gameStartTs, kickoff);
  if (tamper) client.seedItem({ ...repaired, data: { S: JSON.stringify({ ...JSON.parse(repaired.data.S!), gameStartTs: "2026-09-12T00:00:00Z" }) } });
  for (let count = 0; audit.phase === "verification"; count++) { assert(count < 100); audit = await runner.step(2); }
  assert.equal(audit.phase, tamper ? "blocked" : "ready", JSON.stringify(audit.issues));
  if (tamper) await assert.rejects(runner.activate());
  else { await runner.activate(); assert.equal((await planner.readControl()).value.coverage, "verified"); }
});

for (const state of ["pending", "expired", "expired-unscoped", "consumed"] as const) test(`league deletion clears ${state} profile-link pointers without stranding other league players`, async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeague({ leagueId: "removed-profile-league", name: "Former league", createdByUserId: "organiser" });
  await repository.createLeaguePlayer({ leagueId: "removed-profile-league", playerId: "shared-profile", nickname: "Kesh", userIds: ["organiser"] });
  // A pre-cutover cross-league registration is reconciled, not imported through
  // the new API (which deliberately rejects cross-league player discovery).
  client.seedItem(identityItem("GAME#directory-game", "PLAYER#shared-profile", "gamePlayer",
    { gameId: "directory-game", playerId: "shared-profile" }, "2026-09-11T00:00:00Z"));
  const migration = new PlayerIdentityMigration(client, migrationManifest());
  let audit = await migration.begin();
  for (let count = 0; ["inventory", "verification"].includes(audit.phase); count++) { assert(count < 100); audit = await migration.step(20); }
  assert.equal(audit.phase, "ready"); await migration.activate();
  const proof = newClaimProof(), target = { scope: "league" as const, leagueId: "removed-profile-league", playerId: "shared-profile", userIds: ["organiser"] };
  await repository.createPlayerInvitation({ ...target, ...proof });
  let claimed;
  if (state === "consumed") {
    const preview = await repository.previewPlayerProof({ ...proof, userId: "owner", sessionId: "session" });
    claimed = await repository.claimPlayer({ playerId: "shared-profile", userId: "owner", sessionId: "session", proof: { ...proof, confirmation: preview.confirmation } });
  }
  if (state.startsWith("expired")) client.deleteItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA");
  if (state === "expired-unscoped") {
    const pointer = client.readItem("PLAYER#shared-profile", "CLAIM_INVITATION")!;
    const data = JSON.parse(pointer.data.S!); delete data.leagueId;
    client.seedItem({ ...pointer, data: { S: JSON.stringify(data) } });
  }
  let removed = false;
  for (let count = 0; count < 10 && !removed; count++) {
    try { removed = await repository.deleteLeague("removed-profile-league", ["organiser"]); }
    catch (error) { assert(error instanceof PlayerIdentityError && error.code === "league_cleanup_pending"); }
  }
  assert(removed);
  if (state !== "expired-unscoped") assert.equal(client.readItem("PLAYER#shared-profile", "CLAIM_INVITATION"), undefined);
  if (state === "consumed") {
    const preview = await repository.previewPlayerProof({ ...proof, userId: "owner", sessionId: "session" });
    assert.deepEqual(await repository.claimPlayer({ playerId: "shared-profile", userId: "owner", sessionId: "session", proof: { ...proof, confirmation: preview.confirmation } }), claimed);
  } else {
    assert.equal(client.readItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA"), undefined);
    if (state === "expired-unscoped") {
      assert.equal((await repository.getPlayerInvitation({ scope: "league", leagueId: "directory", playerId: "shared-profile", userIds: ["organiser"] }))?.state, "expired");
    }
    await repository.createPlayerInvitation({ scope: "league", leagueId: "directory", playerId: "shared-profile", userIds: ["organiser"],
      ...(state === "expired-unscoped" ? { replacesProofId: proof.proofId } : {}), ...newClaimProof() });
    assert.equal((await repository.getPlayerInvitation({ scope: "league", leagueId: "directory", playerId: "shared-profile", userIds: ["organiser"] }))?.state, "pending");
  }
});

test("league cleanup processes legacy pointers before a proof-first paginated scan can erase their provenance", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeague({ leagueId: "legacy-removal", name: "Former", createdByUserId: "organiser" });
  await repository.createLeaguePlayer({ leagueId: "legacy-removal", playerId: "legacy-pointer", nickname: "Kesh", userIds: ["organiser"] });
  const proof = newClaimProof();
  await repository.createPlayerInvitation({ scope: "league", leagueId: "legacy-removal", playerId: "legacy-pointer", userIds: ["organiser"], ...proof });
  const pointer = client.readItem("PLAYER#legacy-pointer", "CLAIM_INVITATION")!;
  const data = JSON.parse(pointer.data.S!); delete data.leagueId;
  client.seedItem({ ...pointer, data: { S: JSON.stringify(data) } });
  const ordered = new ThreeFcRepository({ async send(command: unknown) {
    if (command instanceof ScanCommand) {
      const first = !command.input.ExclusiveStartKey;
      const item = client.readItem(first ? `PLAYER_PROOF#${proof.proofId}` : "PLAYER#legacy-pointer", first ? "METADATA" : "CLAIM_INVITATION");
      return { Items: item ? [item] : [], ...(first ? { LastEvaluatedKey: { pk: { S: `PLAYER_PROOF#${proof.proofId}` }, sk: { S: "METADATA" } } } : {}) };
    }
    return client.send(command);
  } }, "threefc_test");
  let complete = false;
  for (let attempt = 0; attempt < 5 && !complete; attempt++) {
    try { complete = await ordered.deleteLeague("legacy-removal", ["organiser"]); }
    catch (error) { assert(error instanceof PlayerIdentityError && error.code === "league_cleanup_pending"); }
  }
  assert(complete);
  assert.equal(client.readItem("PLAYER#legacy-pointer", "CLAIM_INVITATION"), undefined);
  assert.equal(client.readItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA"), undefined);
});

test("league directory profile invitations link standalone players without changing organiser permissions", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "xavier", nickname: "Xavier", userIds: ["organiser"] });
  const acl = identityItem("LEAGUE#directory", "ACL#USER#xavier-account", "acl",
    { leagueId: "directory", userId: "xavier-account", role: "admin", grantedByUserId: "organiser" }, "2026-09-11T00:00:00Z");
  client.seedItem(acl);
  const proof = newClaimProof();
  const target = { scope: "league" as const, leagueId: "directory", playerId: "xavier", userIds: ["organiser"] };
  const created = await repository.createPlayerInvitation({ ...target, proofId: proof.proofId, verifier: proof.verifier });
  assert.deepEqual(await repository.createPlayerInvitation({ ...target, proofId: proof.proofId, verifier: proof.verifier }), created);
  const stored = JSON.parse(client.readItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA")!.data!.S!);
  assert.equal(stored.scope, "league"); assert.equal(stored.gameId, null);
  assert.equal(client.readItem("GAME#directory-game", "PLAYER#xavier"), undefined);
  const preview = await repository.previewPlayerProof({ ...proof, userId: "xavier-account", sessionId: "xavier-session" });
  assert.deepEqual(preview.player, { playerId: "xavier", nickname: "Xavier" });
  const claimed = await repository.claimPlayer({ playerId: "xavier", userId: "xavier-account", sessionId: "xavier-session",
    proof: { ...proof, confirmation: preview.confirmation } });
  assert.equal(claimed?.claimedByUserId, "xavier-account");
  assert.deepEqual(client.readItem("LEAGUE#directory", "ACL#USER#xavier-account"), acl);
  assert.equal((await repository.listLeaguePlayers({ leagueId: "directory", userIds: ["organiser"] })).players[0]?.claimed, true);
});

test("league directory invitation scope is explicit and revocation prevents first ownership", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createLeaguePlayer({ leagueId: "directory", playerId: "p", nickname: "Player", userIds: ["organiser"] });
  const proof = newClaimProof(), target = { scope: "league" as const, leagueId: "directory", playerId: "p", userIds: ["organiser"] };
  await repository.createPlayerInvitation({ ...target, proofId: proof.proofId, verifier: proof.verifier });
  const item = client.readItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA")!;
  const malformed = JSON.parse(item.data!.S!); delete malformed.scope;
  client.seedItem({ ...item, data: { S: JSON.stringify(malformed) } });
  await assert.rejects(repository.previewPlayerProof({ ...proof, userId: "owner", sessionId: "session" }), PlayerProofError,
    "a missing game is never interpreted as league scope");
  client.seedItem(item);
  const preview = await repository.previewPlayerProof({ ...proof, userId: "owner", sessionId: "session" });
  await repository.revokePlayerInvitation({ ...target, proofId: proof.proofId });
  await assert.rejects(repository.claimPlayer({ playerId: "p", userId: "owner", sessionId: "session",
    proof: { ...proof, confirmation: preview.confirmation } }), PlayerProofError);
  assert.equal((await repository.getPlayer("p"))?.claimedByUserId, null);
});

test("league directory activated legacy add paths cannot bypass the league reuse boundary", async () => {
  const { client, repository } = await directoryHarness();
  await repository.createPlayer({ playerId: "foreign", nickname: "Other" });
  for (const operation of [
    () => repository.createAndLinkGamePlayer({ gameId: "directory-game", playerId: "foreign", nickname: "Other" }),
    () => repository.linkGamePlayer({ gameId: "directory-game", playerId: "foreign" }),
    () => repository.assignRosterPlayer({ gameId: "directory-game", playerId: "foreign", teamId: "red" }),
  ]) await assert.rejects(operation(), /from this league/);
  assert.equal(client.readItem("GAME#directory-game", "PLAYER#foreign"), undefined);
  assert.equal(client.readItem("GAME#directory-game", "ROSTER#red#foreign"), undefined);
});

async function proofHarness() {
  const client = new InMemoryDynamoClient();
  const clock = new MutableClock("2026-09-10T00:00:00.000Z");
  const repository = new ThreeFcRepository(client, "proof-test", clock);
  await repository.createLeague({ leagueId: "proof-league", name: "Test league", createdByUserId: "organiser" });
  const game = await repository.createGame({ gameId: "proof-game", leagueId: "proof-league", seasonId: "season",
    sessionId: "session", gameStartTs: "2026-09-10T10:00:00Z" });
  return { repository, client, clock, game };
}

test("player proof: atomic self-join, explicit confirmation and durable same-owner recovery", async () => {
  const { repository, client, clock, game } = await proofHarness();
  const proof = newClaimProof();
  const input = { joinCode: game.joinCode, playerId: "self", nickname: "Ari",
    claimProof: { proofId: proof.proofId, verifier: proof.verifier } };
  const joined = await repository.joinGameByCode(input);
  assert.equal(joined?.claimProof?.expiresAt, "2026-09-17T00:00:00.000Z");
  assert.equal((await repository.getPlayer("self"))?.claimedByUserId, null);
  const pending = client.readItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA");
  assert(pending?.ttlEpoch);
  assert.ok(!JSON.stringify(pending).includes(proof.secret));
  assert.deepEqual(await repository.joinGameByCode(input), joined);
  await assert.rejects(repository.joinGameByCode({ ...input, claimProof: { ...input.claimProof, verifier: "0".repeat(64) } }));
  const credential = { proofId: proof.proofId, secret: proof.secret, userId: "owner", sessionId: "session-owner" };
  const preview = await repository.previewPlayerProof(credential);
  assert.equal((await repository.getPlayer("self"))?.claimedByUserId, null);
  await assert.rejects(repository.claimPlayer({ playerId: "self", userId: "other", sessionId: "session-other",
    proof: { ...proof, confirmation: preview.confirmation } }), PlayerProofError);
  const claim = { playerId: "self", userId: "owner", sessionId: "session-owner", proof: { ...proof, confirmation: preview.confirmation } };
  const committed = await repository.claimPlayer(claim);
  assert.equal(committed?.claimedByUserId, "owner");
  assert.equal(client.readItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA")?.ttlEpoch, undefined);
  assert.equal(client.readItem("USER#owner", "PLAYER#self")?.entityType?.S, "playerClaim");
  assert.deepEqual(await repository.claimPlayer(claim), committed);
  clock.set("2026-10-10T00:00:00.000Z");
  client.deleteItem("GAME#proof-game", "METADATA");
  const recovery = await repository.previewPlayerProof({ ...credential, sessionId: "new-session" });
  assert.equal(recovery.alreadyLinked, true);
  assert.deepEqual(await repository.claimPlayer({ ...claim, sessionId: "new-session", proof: { ...proof, confirmation: recovery.confirmation } }), committed);
  await assert.rejects(repository.previewPlayerProof({ ...credential, userId: "other" }), PlayerProofError);
});

test("removing a fresh registration retains its proof receipt but makes the game-bound proof unusable", async () => {
  const { repository, client, game } = await proofHarness();
  const proof = newClaimProof();
  await repository.joinGameByCode({ joinCode: game.joinCode, playerId: "self", nickname: "Ari", claimProof: proof });
  const storedProof = structuredClone(client.readItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA")); assert(storedProof);
  client.seedItem(identityItem("PLAYER_IDENTITY", "CONTROL", "playerIdentityControl",
    { mode: "fenced", epoch: "verified-proof", coverage: "verified", writerVersion: 1 }, "2026-09-10T00:00:00.000Z"));
  await removeCurrentGamePlayer(repository, { gameId: "proof-game", playerId: "self", userIds: ["organiser"], idempotencyKey: "remove-proof-player" });
  assert.deepEqual(client.readItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA"), storedProof, "normal proof expiry remains authoritative");
  await assert.rejects(repository.previewPlayerProof({ ...proof, userId: "owner", sessionId: "owner-session" }),
    (error: unknown) => error instanceof PlayerProofError && error.code === "claim_profile_changed");
});

test("player proof: arbitrary IDs and organiser-created participants cannot claim without private proof", async () => {
  const { repository } = await proofHarness();
  await repository.createAndLinkGamePlayer({ gameId: "proof-game", playerId: "participant", nickname: "Xavier" });
  await assert.rejects(repository.claimPlayer({ playerId: "participant", userId: "organiser" }),
    (e: unknown) => e instanceof PlayerProofError && e.code === "claim_proof_required");
  assert.equal((await repository.getPlayer("participant"))?.claimedByUserId, null);
});

test("player proof: malformed persisted eligibility and receipt identities fail closed", async () => {
  for (const mutation of [
    { expiresAt: "not-a-date" }, { expiresAt: null }, { kind: "unknown" }, { state: "unknown" },
    { proofId: "different-proof-identifier" }, { gameId: null }, { playerRevision: "" },
    { issuerAclUserId: null }, { replacesProofId: "invalid" }, { consumedByUserId: "owner" },
  ]) {
    const { repository, client } = await proofHarness();
    await repository.createAndLinkGamePlayer({ gameId: "proof-game", playerId: "participant", nickname: "Xavier" });
    const credential = newClaimProof();
    await repository.createPlayerInvitation({ gameId: "proof-game", playerId: "participant", userIds: ["organiser"], ...credential });
    const input = { ...credential, userId: "owner", sessionId: "owner-session" };
    const preview = await repository.previewPlayerProof(input);
    const stored = client.readItem(`PLAYER_PROOF#${credential.proofId}`, "METADATA")!;
    const malformed = { ...stored, data: { S: JSON.stringify({ ...JSON.parse(stored.data.S!), ...mutation }) } };
    client.seedItem(malformed);
    await assert.rejects(repository.previewPlayerProof(input), PlayerProofError);
    await assert.rejects(repository.claimPlayer({ ...input, playerId: "participant", proof: { ...credential, confirmation: preview.confirmation } }), PlayerProofError);
    assert.equal((await repository.getPlayer("participant"))?.claimedByUserId, null);
    assert.equal(client.readItem("USER#owner", "PLAYER#participant"), undefined);
    assert.deepEqual(client.readItem(`PLAYER_PROOF#${credential.proofId}`, "METADATA"), malformed);
  }
  for (const field of ["playerId", "claimedByUserId", "nickname", "createdAt"]) {
    const { repository, client, clock, game } = await proofHarness();
    const credential = newClaimProof();
    await repository.joinGameByCode({ joinCode: game.joinCode, playerId: "self", nickname: "Ari", claimProof: credential });
    const input = { ...credential, userId: "owner", sessionId: "owner-session" };
    const preview = await repository.previewPlayerProof(input);
    const claimed = await repository.claimPlayer({ ...input, playerId: "self", proof: { ...credential, confirmation: preview.confirmation } });
    clock.set("2026-10-10T00:00:00.000Z");
    assert.equal((await repository.previewPlayerProof(input)).alreadyLinked, true, "valid expired receipt remains recoverable");
    const stored = client.readItem(`PLAYER_PROOF#${credential.proofId}`, "METADATA")!;
    const record = JSON.parse(stored.data.S!);
    record.committedPlayer[field] = field === "nickname" ? "" : "wrong";
    client.seedItem({ ...stored, data: { S: JSON.stringify(record) } });
    await assert.rejects(repository.previewPlayerProof(input), PlayerProofError);
    assert.deepEqual(await repository.getPlayer("self"), claimed);
  }
});

test("player proof: private invitation requires admin and revocation or issuer demotion blocks acquisition", async () => {
  for (const revoke of [true, false]) {
    const { repository, client } = await proofHarness();
    await repository.createAndLinkGamePlayer({ gameId: "proof-game", playerId: "participant", nickname: "Xavier" });
    const proof = newClaimProof();
    const input = { gameId: "proof-game", playerId: "participant", userIds: ["organiser"], proofId: proof.proofId, verifier: proof.verifier };
    await assert.rejects(repository.createPlayerInvitation({ ...input, userIds: ["outsider"] }), PlayerProofError);
    const invitation = await repository.createPlayerInvitation(input);
    assert.deepEqual(await repository.createPlayerInvitation(input), invitation);
    const preview = await repository.previewPlayerProof({ ...proof, userId: "xavier", sessionId: "session-xavier" });
    if (revoke) await repository.revokePlayerInvitation(input);
    else client.deleteItem("LEAGUE#proof-league", "ACL#USER#organiser");
    await assert.rejects(repository.claimPlayer({ playerId: "participant", userId: "xavier", sessionId: "session-xavier",
      proof: { ...proof, confirmation: preview.confirmation } }), PlayerProofError);
    assert.equal((await repository.getPlayer("participant"))?.claimedByUserId, null);
    assert.equal(client.readItem("USER#xavier", "PLAYER#participant"), undefined);
  }
});

test("player proof: disabled mode retains confirmed receipts but blocks fresh proof and first claim", async () => {
  const { repository, client, clock, game } = await proofHarness();
  const proof = newClaimProof();
  await repository.joinGameByCode({ joinCode: game.joinCode, playerId: "self", nickname: "Ari", claimProof: proof });
  const disabled = new ThreeFcRepository(client, "proof-test", clock, "disabled");
  await assert.rejects(disabled.previewPlayerProof({ ...proof, userId: "owner", sessionId: "session" }), PlayerProofError);
  const disabledProof = newClaimProof();
  const disabledInput = { joinCode: game.joinCode, playerId: "new", nickname: "New", claimProof: disabledProof };
  const unclaimed = await disabled.joinGameByCode(disabledInput);
  assert.equal(unclaimed?.linkingUnavailable, true);
  assert.equal(unclaimed?.claimProof, undefined);
  assert.equal(client.readItem(`PLAYER_PROOF#${disabledProof.proofId}`, "METADATA"), undefined);
  assert.deepEqual(await disabled.joinGameByCode(disabledInput), unclaimed);
  assert.deepEqual(await repository.joinGameByCode(disabledInput), unclaimed);
  await assert.rejects(repository.joinGameByCode({ ...disabledInput, claimProof: newClaimProof() }));
  await repository.linkGamePlayer({ gameId: game.gameId, playerId: "new" });
  assert.equal((await repository.joinGameByCode(disabledInput))?.linkingUnavailable, true);
  assert.equal(client.readItem(`PLAYER_PROOF#${disabledProof.proofId}`, "METADATA"), undefined);
  assert.equal((await disabled.joinGameByCode({ joinCode: game.joinCode, playerId: "self", nickname: "Ari", claimProof: proof }))?.claimProof?.proofId, proof.proofId);
  assert(await disabled.joinGameByCode({ joinCode: game.joinCode, playerId: "unclaimed", nickname: "New" }));
  const preview = await repository.previewPlayerProof({ ...proof, userId: "owner", sessionId: "session" });
  const input = { playerId: "self", userId: "owner", sessionId: "session", proof: { ...proof, confirmation: preview.confirmation } };
  const committed = await repository.claimPlayer(input);
  assert.deepEqual(await disabled.claimPlayer(input), committed);
});

test("player proof: revocation fences replacement before read and at transaction", async () => {
  for (const phase of ["before", "transaction", "missing", "old-revoked", "old-deleted"]) {
    const { repository, client } = await proofHarness();
    await repository.createAndLinkGamePlayer({ gameId: "proof-game", playerId: "participant", nickname: "Xavier" });
    const context = { gameId: "proof-game", playerId: "participant", userIds: ["organiser"] };
    const first = newClaimProof(); const second = newClaimProof();
    await repository.createPlayerInvitation({ ...context, ...first });
    if (phase === "old-revoked") {
      await repository.revokePlayerInvitation({ ...context, proofId: first.proofId });
      await repository.revokePlayerInvitation({ ...context, proofId: first.proofId });
    }
    if (phase === "transaction") {
      client.runBeforeNextPut(() => client.deleteItem("PLAYER#participant", "CLAIM_INVITATION"));
    } else if (phase === "missing") client.deleteItem("PLAYER#participant", "CLAIM_INVITATION");
    else {
      await repository.createPlayerInvitation({ ...context, ...second, replacesProofId: first.proofId });
      if (phase === "old-deleted") client.deleteItem(`PLAYER_PROOF#${first.proofId}`, "METADATA");
    }
    await assert.rejects(repository.revokePlayerInvitation({ ...context, proofId: first.proofId }),
      (error: unknown) => error instanceof PlayerProofError && error.code === "claim_invite_changed");
    if (phase !== "transaction" && phase !== "missing") {
      assert.equal((await repository.previewPlayerProof({ ...second, userId: "xavier", sessionId: "session" })).player.nickname, "Xavier");
    }
    assert.equal((await repository.getPlayer("participant"))?.claimedByUserId, null);
  }
});

test("player proof: revoked and missing receipt retries still fence the active pointer", async () => {
  for (const state of ["revoked", "missing"]) {
    const { repository, client } = await proofHarness();
    await repository.createAndLinkGamePlayer({ gameId: "proof-game", playerId: "participant", nickname: "Xavier" });
    const input = { gameId: "proof-game", playerId: "participant", userIds: ["organiser"], ...newClaimProof() };
    await repository.createPlayerInvitation(input);
    await repository.revokePlayerInvitation(input);
    if (state === "missing") client.deleteItem(`PLAYER_PROOF#${input.proofId}`, "METADATA");
    await repository.revokePlayerInvitation(input);
    client.runBeforeNextPut(() => client.deleteItem("PLAYER#participant", "CLAIM_INVITATION"));
    await assert.rejects(repository.revokePlayerInvitation(input),
      (error: unknown) => error instanceof PlayerProofError && error.code === "claim_invite_changed");
    assert.equal((await repository.getPlayer("participant"))?.claimedByUserId, null);
  }
});

test("player proof: creation replay rejects revoked, replaced, consumed and raced invitations", async () => {
  for (const state of ["revoked", "replaced", "consumed", "race"]) {
    const { repository, client } = await proofHarness();
    await repository.createAndLinkGamePlayer({ gameId: "proof-game", playerId: "participant", nickname: "Xavier" });
    const credential = newClaimProof();
    const input = { gameId: "proof-game", playerId: "participant", userIds: ["organiser"], ...credential };
    await repository.createPlayerInvitation(input);
    if (state === "revoked") await repository.revokePlayerInvitation(input);
    if (state === "replaced") await repository.createPlayerInvitation({ ...input, ...newClaimProof(), replacesProofId: input.proofId });
    if (state === "consumed") {
      const preview = await repository.previewPlayerProof({ ...credential, userId: "owner", sessionId: "owner-session" });
      await repository.claimPlayer({ playerId: "participant", userId: "owner", sessionId: "owner-session", proof: { ...credential, confirmation: preview.confirmation } });
    }
    if (state === "race") client.runBeforeNextPut(() => client.deleteItem("PLAYER#participant", "CLAIM_INVITATION"));
    await assert.rejects(repository.createPlayerInvitation(input),
      (error: unknown) => error instanceof PlayerProofError && error.code === "claim_invite_changed");
  }
});

test("player proof: competing accounts converge on exactly one ownership receipt", async () => {
  const { repository, client, game } = await proofHarness();
  const proof = newClaimProof();
  await repository.joinGameByCode({ joinCode: game.joinCode, playerId: "competing", nickname: "Ari", claimProof: proof });
  const inputs = await Promise.all(["A", "B"].map(async userId => ({ playerId: "competing", userId, sessionId: `session-${userId}`,
    proof: { ...proof, confirmation: (await repository.previewPlayerProof({ ...proof, userId, sessionId: `session-${userId}` })).confirmation } })));
  const results = await Promise.allSettled(inputs.map(input => repository.claimPlayer(input)));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.filter(result => result.status === "rejected").length, 1);
  const owner = (await repository.getPlayer("competing"))!.claimedByUserId;
  assert(owner === "A" || owner === "B");
  assert(client.readItem(`USER#${owner}`, "PLAYER#competing"));
  assert.equal(client.readItem(`USER#${owner === "A" ? "B" : "A"}`, "PLAYER#competing"), undefined);
  const receipt = JSON.parse(client.readItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA")!.data.S!);
  assert.equal(receipt.consumedByUserId, owner);
  assert.equal(client.readItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA")!.ttlEpoch, undefined);
});

test("player proof: invitation replay retains its valid legacy issuer after a subject ACL is added", async () => {
  for (const state of ["replay", "concurrent", "demoted", "demotion-race", "different-caller"]) {
    const { repository, client } = await proofHarness();
    await repository.createAndLinkGamePlayer({ gameId: "proof-game", playerId: "participant", nickname: "Xavier" });
    const legacy = "organiser@example.invalid";
    const subject = "cognito-organiser";
    await repository.grantLeagueAccess({ leagueId: "proof-league", userId: legacy, role: "admin", grantedByUserId: "organiser" });
    const input = { gameId: "proof-game", playerId: "participant", userIds: [subject, legacy], ...newClaimProof() };
    const invitation = await repository.createPlayerInvitation(input);
    const stored = client.readItem(`PLAYER_PROOF#${input.proofId}`, "METADATA")!;
    const pointer = client.readItem("PLAYER#participant", "CLAIM_INVITATION")!;
    assert.equal(JSON.parse(stored.data.S!).issuerAclUserId, legacy);
    await repository.grantLeagueAccess({ leagueId: "proof-league", userId: subject, role: "admin", grantedByUserId: "organiser" });
    if (state === "concurrent") {
      // A competing email-authorised request commits after this subject-first
      // request read no receipt: exercise the conditional-write recovery branch.
      client.deleteItem(`PLAYER_PROOF#${input.proofId}`, "METADATA");
      client.deleteItem("PLAYER#participant", "CLAIM_INVITATION");
      client.runBeforeNextPut(() => { client.seedItem(stored); client.seedItem(pointer); });
    }
    if (state === "demoted") client.deleteItem("LEAGUE#proof-league", `ACL#USER#${legacy}`);
    if (state === "demotion-race") client.runBeforeNextPut(() => client.deleteItem("LEAGUE#proof-league", `ACL#USER#${legacy}`));
    if (state === "different-caller") input.userIds = ["organiser"];
    if (state === "replay" || state === "concurrent") assert.deepEqual(await repository.createPlayerInvitation(input), invitation);
    else await assert.rejects(repository.createPlayerInvitation(input), PlayerProofError);
    assert.deepEqual(client.readItem(`PLAYER_PROOF#${input.proofId}`, "METADATA"), stored);
    assert.deepEqual(client.readItem("PLAYER#participant", "CLAIM_INVITATION"), pointer);
    assert.equal((await repository.getPlayer("participant"))?.claimedByUserId, null);
  }
});

test("player proof: transaction fences invitation authority, pointer and player revision", async () => {
  for (const changed of ["authority", "pointer", "player"] as const) {
    const { repository, client } = await proofHarness();
    await repository.createAndLinkGamePlayer({ gameId: "proof-game", playerId: "participant", nickname: "Xavier" });
    const proof = newClaimProof();
    await repository.createPlayerInvitation({ gameId: "proof-game", playerId: "participant", userIds: ["organiser"], ...proof });
    const preview = await repository.previewPlayerProof({ ...proof, userId: "xavier", sessionId: "session-xavier" });
    client.runBeforeNextPut(() => {
      if (changed === "authority") client.deleteItem("LEAGUE#proof-league", "ACL#USER#organiser");
      if (changed === "pointer") client.deleteItem("PLAYER#participant", "CLAIM_INVITATION");
      if (changed === "player") {
        const item = client.readItem("PLAYER#participant", "PROFILE")!;
        client.seedItem({ ...item, updatedAt: { S: "changed-after-read" } });
      }
    });
    await assert.rejects(repository.claimPlayer({ playerId: "participant", userId: "xavier", sessionId: "session-xavier",
      proof: { ...proof, confirmation: preview.confirmation } }), PlayerProofError);
    assert.equal((await repository.getPlayer("participant"))!.claimedByUserId, null);
    assert.equal(client.readItem("USER#xavier", "PLAYER#participant"), undefined);
    assert.equal(JSON.parse(client.readItem(`PLAYER_PROOF#${proof.proofId}`, "METADATA")!.data.S!).state, "pending");
  }
});

test("player proof: replacement fences predecessors and consumed invitation receipts survive later eligibility changes", async () => {
  const { repository, client, clock } = await proofHarness();
  await repository.createAndLinkGamePlayer({ gameId: "proof-game", playerId: "participant", nickname: "Xavier" });
  const context = { gameId: "proof-game", playerId: "participant", userIds: ["organiser"] };
  const first = newClaimProof(); const second = newClaimProof();
  const original = await repository.createPlayerInvitation({ ...context, ...first });
  await assert.rejects(repository.createPlayerInvitation({ ...context, ...first, verifier: second.verifier }), PlayerProofError);
  await assert.rejects(repository.createPlayerInvitation({ ...context, ...second }), PlayerProofError);
  const replacement = await repository.createPlayerInvitation({ ...context, ...second, replacesProofId: first.proofId });
  assert.deepEqual(await repository.createPlayerInvitation({ ...context, ...second, replacesProofId: first.proofId }), replacement);
  await assert.rejects(repository.previewPlayerProof({ ...first, userId: "xavier", sessionId: "session-xavier" }), PlayerProofError);
  const preview = await repository.previewPlayerProof({ ...second, userId: "xavier", sessionId: "session-xavier" });
  const input = { playerId: "participant", userId: "xavier", sessionId: "session-xavier", proof: { ...second, confirmation: preview.confirmation } };
  const committed = await repository.claimPlayer(input);
  await repository.revokePlayerInvitation({ ...context, proofId: second.proofId });
  client.deleteItem("LEAGUE#proof-league", "ACL#USER#organiser");
  client.deleteItem("PLAYER#participant", "CLAIM_INVITATION");
  client.deleteItem("GAME#proof-game", "METADATA");
  clock.set("2026-10-10T00:00:00.000Z");
  const disabled = new ThreeFcRepository(client, "proof-test", clock, "disabled");
  const recovered = await disabled.previewPlayerProof({ ...second, userId: "xavier", sessionId: "new-session" });
  assert.equal(recovered.alreadyLinked, true);
  assert.deepEqual(await disabled.claimPlayer({ ...input, sessionId: "new-session", proof: { ...second, confirmation: recovered.confirmation } }), committed);
  assert.equal(original.expiresAt, replacement.expiresAt);
  assert.equal((await repository.getPlayer("participant"))!.claimedByUserId, "xavier");
});

test("player proof: deadlines are rechecked after asynchronous context reads", async () => {
  for (const deadline of ["proof", "confirmation"]) {
    const { repository, client, clock, game } = await proofHarness();
    const proof = newClaimProof();
    await repository.joinGameByCode({ joinCode: game.joinCode, playerId: "self", nickname: "Ari", claimProof: proof });
    if (deadline === "proof") clock.set("2026-09-16T23:59:59.000Z");
    const preview = await repository.previewPlayerProof({ ...proof, userId: "owner", sessionId: "session" });
    const delayed = new ThreeFcRepository({ async send(command: unknown) {
      if (command instanceof GetItemCommand && command.input.Key?.pk.S === "GAME#proof-game") {
        clock.set(deadline === "proof" ? "2026-09-17T00:00:00.000Z" : "2026-09-10T00:05:00.000Z");
      }
      return client.send(command);
    } }, "proof-test", clock);
    await assert.rejects(delayed.claimPlayer({ playerId: "self", userId: "owner", sessionId: "session",
      proof: { ...proof, confirmation: preview.confirmation } }), PlayerProofError);
    assert.equal((await repository.getPlayer("self"))?.claimedByUserId, null);
    assert.equal(client.readItem("USER#owner", "PLAYER#self"), undefined);
  }
});

test("player proof: local and Lambda routes pair account display with confirmation and reject switched cookies", async () => {
  for (const adapter of ["local", "lambda"]) {
    const { repository, game, client, clock } = await proofHarness();
    let activeRepository = repository;
    const proof = newClaimProof();
    await repository.joinGameByCode({ joinCode: game.joinCode, playerId: "self", nickname: "Ari", claimProof: proof });
    const sessions = Object.fromEntries(["A", "B"].map((id) => [id, {
      sessionId: id, subject: `account-${id}`, email: `${id}@private.example`,
      createdAt: "2026-09-10T00:00:00Z", expiresAt: "2026-09-18T00:00:00Z",
    }])) as Record<string, import("../auth/magic-link.js").AuthSessionRecord>;
    sessions.organiser = { ...sessions.A, sessionId: "organiser", subject: "organiser" };
    const playerClaim = await repository.validatePlayerClaimMail(proof, "account-A");
    sessions.continued = { ...sessions.A, sessionId: "continued", playerClaim };
    const mailRecipients: string[] = [];
    const handler = () => createLambdaCoreHandler({ repository: activeRepository,
      magicLinkService: {
        async getSession(id) { return sessions[id] ?? null; }, async revokeSession() {},
        async readPlayerClaimMail(token) {
          assert.equal(token, "previous-mail-token");
          return { email: "player@example.com", playerClaim };
        },
        async start(email, options) {
          assert.deepEqual(options?.playerClaim, playerClaim);
          mailRecipients.push(email);
          return { email, expiresAt: playerClaim.expiresAt, messageId: null };
        },
        async complete() { throw new Error("No auth completion in proof route tests"); },
      }, magicLinkRateLimiter: { async consumeMagicLinkStart() { return { allowed: true }; } },
      sessionCookieName: "threefc_session", sessionCookieSecure: true,
      corsAllowedOrigins: ["https://qa.3fc.football"], appBaseUrl: "https://qa.3fc.football",
    });
    async function request(path: string, body: object, account = "A", method = "POST", origin = "https://qa.3fc.football") {
      const separator = path.indexOf("?");
      const rawQueryString = separator < 0 ? "" : path.slice(separator + 1);
      const route = separator < 0 ? path : path.slice(0, separator);
      if (adapter === "lambda") {
        const result = await handler()({ rawPath: route, rawQueryString, body: JSON.stringify(body),
          headers: { cookie: `threefc_session=${account}`, ...(origin ? { origin } : {}) },
          requestContext: { requestId: "proof-test", http: { method, path: route } },
        });
        return { status: result.statusCode, body: JSON.parse(result.body), headers: result.headers };
      }
      const result = { status: 0, body: {} as Record<string, any>, headers: {} as Record<string, string> };
      const response = { writeHead(status: number, headers: Record<string, string>) { result.status = status; result.headers = headers; },
        end(value: string) { result.body = JSON.parse(value); } } as unknown as ServerResponse;
      const incoming = { headers: { origin: "https://qa.3fc.football" },
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } } as unknown as IncomingMessage;
      if (route === "/v1/auth/session") await handleGetAuthSession(incoming, response, sessions[account]);
      else await handleLocalPlayerProofRoute({ request: incoming, response, method, route, rawQueryString,
        session: sessions[account] ?? null, playerRepository: activeRepository });
      return result;
    }
    const credentials = { proofId: proof.proofId, secret: proof.secret };
    const reference = { proofId: proof.proofId };
    if (adapter === "lambda") {
      const resend = "/v1/auth/magic/resend-player-claim";
      assert.equal((await request(resend, { token: "previous-mail-token" }, "missing", "POST", "")).status, 403);
      assert.equal((await request(resend, { token: "previous-mail-token", email: "elsewhere@example.com" }, "missing")).status, 400);
      assert.deepEqual(mailRecipients, []);
      const sent = await request(resend, { token: "previous-mail-token" }, "missing");
      assert.equal(sent.status, 202);
      assert.deepEqual(sent.body, { status: "sent" });
      assert.deepEqual(mailRecipients, ["player@example.com"]);
    }
    const sessionResponse = await request("/v1/auth/session", {}, "continued", "GET");
    assert.equal(sessionResponse.status, 200);
    assert.equal(sessionResponse.body.session.subject, "account-A");
    assert.equal("playerClaim" in sessionResponse.body.session, false);
    assert.equal((await request("/v1/player-proofs/preview", reference)).status, 403);
    assert.equal((await request("/v1/player-proofs/preview", { ...reference, verifier: proof.verifier }, "continued")).status, 400);
    const continued = await request("/v1/player-proofs/preview", reference, "continued");
    assert.equal(continued.status, 200);
    assert.equal(continued.body.preview.player.playerId, "self");
    const continuationClaim = { proof: { ...reference, confirmation: continued.body.preview.confirmation } };
    assert.equal((await request("/v1/player-proofs/claim?playerId=self", continuationClaim, "B")).status, 403);
    assert.equal((await request("/v1/player-proofs/claim?playerId=self", continuationClaim, "A")).status, 403);
    for (const invalid of ["%ZZ", "%E0%A4"]) {
      for (const [gameId, playerId] of [[invalid, "self"], [game.gameId, invalid]]) {
        const path = `/v1/games/${gameId}/players/${playerId}/profile-invitation`;
        for (const [method, suffix] of [["GET", ""], ["POST", ""], ["POST", "/revoke"]]) {
          assert.equal((await request(path + suffix, {}, "organiser", method)).status, 400);
          assert.equal((await request(path + suffix, {}, "missing", method)).status, 401);
        }
      }
      assert.equal((await request(`/v1/players/${invalid}/claim`, {})).status, 400);
    }
    assert.equal((await request("/v1/players/self/claim", {})).status, 403);
    assert.equal((await request("/v1/player-proofs/preview", credentials, "missing")).status, 401);
    const unknown = newClaimProof();
    assert.equal((await request("/v1/player-proofs/preview", { proofId: unknown.proofId, secret: unknown.secret })).status, 404);
    assert.equal((await request("/v1/player-proofs/preview", { proofId: unknown.proofId }, "continued")).status, 403);
    assert.equal((await request("/v1/player-proofs/preview", { ...credentials, secret: unknown.secret })).status, 404);
    const preview = await request("/v1/player-proofs/preview", credentials);
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.account, { id: "account-A", email: "A@private.example" });
    assert.equal(preview.headers?.["cache-control"] ?? preview.headers?.["Cache-Control"], "no-store");
    const body = { proof: { ...credentials, confirmation: preview.body.preview.confirmation } };
    const malformedSecret = await request("/v1/player-proofs/preview", { ...credentials, secret: "B".repeat(43) });
    assert.equal(malformedSecret.status, 400);
    assert.equal(malformedSecret.body.error, "bad_request");
    assert.equal(malformedSecret.body.code, "invalid_claim_proof");
    const wrongPlayer = await request("/v1/players/another-player/claim", body);
    assert.equal(wrongPlayer.status, 400);
    assert.equal(wrongPlayer.body.error, "bad_request");
    assert.equal(wrongPlayer.body.code, "invalid_claim_proof");
    activeRepository = new ThreeFcRepository(client, "proof-test", clock, "disabled");
    const unavailable = await request("/v1/players/self/claim", body);
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.body.error, "unavailable");
    assert.equal(unavailable.body.code, "claims_unavailable");
    assert.equal((await repository.getPlayer("self"))?.claimedByUserId, null);
    activeRepository = repository;
    const missingContext = await request(`/v1/games/${game.gameId}/players/missing/profile-invitation`,
      { proofId: unknown.proofId, verifier: unknown.verifier }, "organiser");
    assert.equal(missingContext.status, 404);
    assert.equal(missingContext.body.error, "not_found");
    assert.equal((await request("/v1/players/self/claim", body, "B")).status, 409);
    assert.equal((await repository.getPlayer("self"))?.claimedByUserId, null);
    const accepted = await request("/v1/player-proofs/claim?playerId=self", continuationClaim, "continued");
    assert.equal(accepted.status, 200);
    assert.equal((await request("/v1/players/self/claim", body)).status, 200);
    assert.ok(!JSON.stringify(accepted.body).includes("private.example"));
    assert.ok(!JSON.stringify(preview.body).includes(proof.secret));
    assert.equal((await repository.getPlayer("self"))?.claimedByUserId, "account-A");
    for (const playerId of ["opaque/player", "opaque%2Fplayer", "opaque\\player", "opaque+ space", ".", "control\r\nplayer"]) {
      await repository.createAndLinkGamePlayer({ gameId: game.gameId, playerId, nickname: "Opaque player" });
      const query = `gameId=${encodeURIComponent(game.gameId)}&playerId=${encodeURIComponent(playerId)}`;
      const path = `/v1/player-proofs/invitation?${query}`;
      const revokePath = `/v1/player-proofs/invitation/revoke?${query}`;
      const issued = newClaimProof(); const issueBody = { proofId: issued.proofId, verifier: issued.verifier };
      for (const [target, method, payload] of [[path, "GET", {}], [path, "POST", issueBody], [revokePath, "POST", { proofId: issued.proofId }]] as const) {
        assert.equal((await request(target, payload, "missing", method)).status, 401);
        assert.equal((await request(target, payload, "A", method)).status, 403);
      }
      assert.equal((await request(path, {}, "organiser", "GET")).body.invitation, null);
      assert.equal((await request(path, issueBody, "organiser")).status, 201);
      assert.equal((await request(path, {}, "organiser", "GET")).body.invitation.proofId, issued.proofId);
      assert.equal((await request(revokePath, { proofId: issued.proofId }, "organiser")).status, 200);
      const replacement = newClaimProof();
      assert.equal((await request(path, { proofId: replacement.proofId, verifier: replacement.verifier, replacesProofId: issued.proofId }, "organiser")).status, 201);
      const credential = { proofId: replacement.proofId, secret: replacement.secret };
      const viewed = await request("/v1/player-proofs/preview", credential);
      assert.equal(viewed.status, 200); assert.equal(viewed.body.preview.player.playerId, playerId);
      const claimPath = `/v1/player-proofs/claim?playerId=${encodeURIComponent(playerId)}`;
      const claimBody = { proof: { ...credential, confirmation: viewed.body.preview.confirmation } };
      assert.equal((await request(claimPath, claimBody, "missing")).status, 401);
      assert.equal((await request(claimPath, claimBody, "B")).status, 409);
      assert.equal((await repository.getPlayer(playerId))?.claimedByUserId, null);
      assert.equal((await request(claimPath, claimBody)).body.player.playerId, playerId);
      assert.equal((await request(claimPath, claimBody)).status, 200);
      assert.equal((await repository.getPlayer(playerId))?.claimedByUserId, "account-A");
    }
    for (const query of ["", "playerId=", "playerId=%ZZ", "playerId=%E0%A4", "playerId=a&playerId=b", "playerId=a&extra=b", `playerId=${"x".repeat(2042)}`]) {
      assert.equal((await request(`/v1/player-proofs/claim?${query}`, {})).status, 400);
      for (const [method, suffix] of [["GET", ""], ["POST", ""], ["POST", "/revoke"]]) {
        assert.equal((await request(`/v1/player-proofs/invitation${suffix}?gameId=${game.gameId}&${query}`, {}, "organiser", method)).status, 400);
      }
    }
    for (const badGame of ["%ZZ", "%E0%A4", "", "x".repeat(2044)]) {
      assert.equal((await request(`/v1/player-proofs/invitation?gameId=${badGame}&playerId=self`, {}, "organiser", "GET")).status, 400);
    }
  }
});

for (const adapter of ["local", "lambda"]) {
  test(`directed player invite reserves delivery and binds the exact email through ${adapter}`, async () => {
    const { repository, game } = await proofHarness();
    await repository.createAndLinkGamePlayer({ gameId: game.gameId, playerId: "invited-player", nickname: "Xavier" });
    const playerId = "invited-player";
    const route = "/v1/player-proofs/invitation";
    const rawQueryString = `gameId=${game.gameId}&playerId=${playerId}`;
    const email = "player@example.com";
    const subject = magicLinkSubjectForEmail(email);
    const organiser = { sessionId: "organiser", subject: "organiser", email: "organiser@example.com", createdAt: "", expiresAt: "" };
    const visitor = { ...organiser, subject: "visitor" };
    const sent: Array<{ email: string; options?: MagicLinkStartOptions }> = [];
    let deliveryStarted!: () => void;
    let finishDelivery!: () => void;
    const started = new Promise<void>(resolve => { deliveryStarted = resolve; });
    const delivery = new Promise<void>(resolve => { finishDelivery = resolve; });
    const magic = {
      async revokeSession() {},
      async getSession(id: string) { return id === "organiser" ? organiser : visitor; },
      async start(recipient: string, options?: MagicLinkStartOptions) {
        sent.push({ email: recipient, options });
        if (sent.length === 1) {
          deliveryStarted();
          await delivery;
          throw new Error("simulated delivery response loss");
        }
        return { email: recipient, expiresAt: "", messageId: null };
      },
      async complete(): Promise<never> { throw new Error("Unexpected auth completion"); },
    };
    const limiter = { async consumeMagicLinkStart() { return { allowed: true as const }; } };
    const handler = createLambdaCoreHandler({ repository, magicLinkService: magic, magicLinkRateLimiter: limiter,
      sessionCookieName: "threefc_session", sessionCookieSecure: true, appBaseUrl: "https://qa.3fc.football",
      corsAllowedOrigins: ["https://qa.3fc.football"] });
    async function request(body: object, who = organiser, origin = "https://qa.3fc.football") {
      const headers = { ...(origin ? { origin } : {}), cookie: `threefc_session=${who.sessionId}` };
      if (adapter === "lambda") {
        const response = await handler({ rawPath: route, rawQueryString, body: JSON.stringify(body), headers,
          requestContext: { http: { method: "POST", path: route, sourceIp: "127.0.0.1" } } });
        return { status: response.statusCode, payload: JSON.parse(response.body), headers: response.headers };
      }
      const result = { status: 0, payload: {} as any, headers: {} as Record<string, string> };
      const incoming = { headers, socket: { remoteAddress: "127.0.0.1" },
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } } as unknown as IncomingMessage;
      const response = { setHeader(name: string, value: string) { result.headers[name] = value; },
        writeHead(status: number, values: Record<string, string>) { result.status = status; Object.assign(result.headers, values); },
        end(value: string) { result.payload = JSON.parse(value); } } as unknown as ServerResponse;
      await handleLocalPlayerProofRoute({ method: "POST", route, rawQueryString, session: who,
        request: incoming, response, playerRepository: repository, emailServices: { repository, magic, limiter } });
      return result;
    }
    const initial = { email: "Player@example.com", requestId: randomUUID(), replacesProofId: null };
    assert.equal((await request(initial, organiser, "")).status, 403);
    assert.equal((await request(initial, { ...visitor, sessionId: "visitor" })).status, 403);
    assert.equal(sent.length, 0);
    const pending = request(initial);
    await Promise.race([started, pending.then(() => { throw new Error("Delivery did not start"); })]);
    try {
      const concurrent = await request({ ...initial, email });
      assert.equal(concurrent.status, 409);
      assert.equal(concurrent.payload.error, "idempotency_in_progress");
      assert.equal(sent.length, 1);
    } finally { finishDelivery(); }
    const first = await pending;
    assert.equal(first.status, 202);
    assert.equal(first.payload.delivery, "unknown");
    assert.equal(first.payload.invitation.mode, "email");
    assert.equal(first.headers["cache-control"], "no-store");
    const proofId: string = first.payload.invitation.proofId;
    assert.deepEqual((await request({ ...initial, email })).payload, first.payload);
    assert.equal((await request({ ...initial, email: "new@example.com" })).status, 409);
    assert.equal((await request({ email: "new@example.com", requestId: randomUUID(), resendProofId: proofId })).payload.code, "player_claim_email_changed");
    assert.equal(sent.length, 1);
    const resent = await request({ email, requestId: randomUUID(), resendProofId: proofId });
    assert.equal(resent.status, 200);
    assert.deepEqual(resent.payload.invitation, first.payload.invitation);
    assert.deepEqual(sent.map(message => message.email), [email, email]);
    const continuation = sent[1].options?.playerClaim;
    assert(continuation);
    assert.equal(JSON.stringify(resent.payload).includes(continuation.verifier), false);
    assert.equal(JSON.stringify(resent.payload).includes(email), false);
    await assert.rejects(repository.previewPlayerProof({ ...continuation, userId: "organiser", sessionId: "other" }), PlayerProofError);
    const context = { ...continuation, userId: subject, sessionId: "signed-in-recipient" };
    const preview = await repository.previewPlayerProof(context);
    assert.equal(preview.player.playerId, playerId);
    assert.equal((await repository.getPlayer(playerId))?.claimedByUserId, null);
    await repository.claimPlayer({ playerId, userId: subject, sessionId: context.sessionId,
      proof: { ...continuation, confirmation: preview.confirmation } });
    assert.equal((await repository.getPlayer(playerId))?.claimedByUserId, subject);
  });
}

test("repository complete roster reads follow scoped continuation through empty pages without changing ordinary reads", async () => {
  const stamp = "2026-09-08T10:00:00.000Z";
  for (const prefix of ["PLAYER#", "ROSTER#"] as const) {
    const observed: Array<{ cursor: string | undefined; consistent: boolean | undefined }> = [];
    const makeItem = (id: string): Item => ({
      pk: { S: "GAME#game-one" }, sk: { S: prefix + id },
      entityType: { S: prefix === "PLAYER#" ? "gamePlayer" : "roster" },
      createdAt: { S: stamp }, updatedAt: { S: stamp },
      data: { S: JSON.stringify({ gameId: "game-one", playerId: id, ...(prefix === "ROSTER#" ? { teamId: "red" } : {}) }) },
    });
    const client = { async send(command: unknown) {
      assert(command instanceof QueryCommand);
      assert.equal(command.input.ExpressionAttributeValues?.[":pk"].S, "GAME#game-one");
      assert.equal(command.input.ExpressionAttributeValues?.[":skPrefix"].S, prefix);
      const cursor = command.input.ExclusiveStartKey?.sk?.S;
      observed.push({ cursor, consistent: command.input.ConsistentRead });
      if (!cursor) return { Items: [makeItem("one")], LastEvaluatedKey: { pk: { S: "GAME#game-one" }, sk: { S: prefix + "one" } } };
      if (cursor === prefix + "one") return { Items: [], LastEvaluatedKey: { pk: { S: "GAME#game-one" }, sk: { S: prefix + "two" } } };
      return { Items: [makeItem("three")] };
    } };
    const repository = new ThreeFcRepository(client, "test", new IncrementingClock());
    const read = prefix === "PLAYER#" ? repository.listGamePlayers.bind(repository) : repository.listGameRoster.bind(repository);
    assert.deepEqual((await read("game-one")).map((entry) => entry.playerId), ["one"]);
    assert.equal(observed.length, 1);
    observed.length = 0;
    assert.deepEqual((await read("game-one", { complete: true, consistentRead: true })).map((entry) => entry.playerId), ["one", "three"]);
    assert.deepEqual(observed, [undefined, prefix + "one", prefix + "two"].map((cursor) => ({ cursor, consistent: true })));
  }
});

test("repository complete roster continuation fails closed on errors or repeated cursors", async () => {
  for (const failure of ["repeated", "failed"] as const) {
    let calls = 0;
    const repository = new ThreeFcRepository({ async send(command: unknown) {
      assert(command instanceof QueryCommand); calls += 1;
      if (calls === 2 && failure === "failed") throw new Error("read failed");
      return { Items: [], LastEvaluatedKey: { pk: { S: "GAME#game-one" }, sk: { S: "PLAYER#same" } } };
    } }, "test", new IncrementingClock());
    await assert.rejects(repository.listGamePlayers("game-one", { complete: true }), failure === "failed" ? /read failed/ : /continuation/);
    assert.equal(calls, 2);
  }
});

test("repository join context membership and profile use exact strongly consistent identity reads", async () => {
  const { repository, client } = createRepositoryHarness();
  const game = await repository.createGame({ gameId: "game-context", leagueId: "league", seasonId: "season", sessionId: "session", gameStartTs: "2026-09-08T10:00:00Z" });
  const id = "player/opaque\\identity";
  const joined = await repository.joinGameByCode({ joinCode: game.joinCode, playerId: id, nickname: "Ari" });
  assert(joined);
  client.getItemRequests.length = 0;
  assert.deepEqual(await repository.getGamePlayer(game.gameId, id), joined.link);
  assert.equal((await repository.getPlayer(id, { consistentRead: true }))?.playerId, id);
  assert.deepEqual(client.getItemRequests, [
    { pk: "GAME#game-context", sk: `PLAYER#${id}`, consistentRead: true },
    { pk: `PLAYER#${id}`, sk: "PROFILE", consistentRead: true },
  ]);
  assert.equal(await repository.getGamePlayer("other-game", id), null);
  const stored = client.readItem("GAME#game-context", `PLAYER#${id}`); assert(stored);
  stored.data = { S: JSON.stringify({ gameId: "other-game", playerId: id }) };
  assert.equal(await repository.getGamePlayer(game.gameId, id), null);
});

function markStoredGameFinished(client: InMemoryDynamoClient, gameId: string): void {
  const item = client.readItem(`GAME#${gameId}`, "METADATA");
  assert.ok(item);
  const rawData = item.data?.S;
  if (typeof rawData !== "string") {
    throw new Error("Stored game metadata is missing JSON data.");
  }
  const data = JSON.parse(rawData) as Record<string, unknown>;
  item.data = {
    S: JSON.stringify({
      ...data,
      status: "finished",
      finishedAt: "2026-02-23T00:00:59.000Z",
    }),
  };
  item.updatedAt = { S: "2026-02-23T00:00:59.000Z" };
  client.seedItem(item);
}

function seedStoredGameTeam(
  client: InMemoryDynamoClient,
  input: {
    gameId: string;
    teamId: TeamId;
    name: string;
    color: string | null;
    scored: number;
    conceded: number;
    createdAt: string;
    updatedAt: string;
  },
): void {
  client.seedItem({
    pk: { S: `GAME#${input.gameId}` },
    sk: { S: `TEAM#${input.teamId}` },
    entityType: { S: "gameTeam" },
    createdAt: { S: input.createdAt },
    updatedAt: { S: input.updatedAt },
    data: {
      S: JSON.stringify({
        gameId: input.gameId,
        teamId: input.teamId,
        name: input.name,
        color: input.color,
        scored: input.scored,
        conceded: input.conceded,
      }),
    },
  });
}

function seedStoredSeasonTeam(
  client: InMemoryDynamoClient,
  input: {
    leagueId?: string;
    seasonId: string;
    teamId: TeamId;
    name: string;
    color: string | null;
    createdAt: string;
    updatedAt: string;
  },
): void {
  client.seedItem({
    pk: { S: `SEASON#${input.seasonId}` },
    sk: { S: `TEAM#${input.teamId}` },
    entityType: { S: "team" },
    createdAt: { S: input.createdAt },
    updatedAt: { S: input.updatedAt },
    data: {
      S: JSON.stringify({
        ...(input.leagueId ? { leagueId: input.leagueId } : {}),
        seasonId: input.seasonId,
        teamId: input.teamId,
        name: input.name,
        color: input.color,
      }),
    },
  });
}

function seedStoredSessionGame(
  client: InMemoryDynamoClient,
  input: {
    sessionId: string;
    gameId: string;
    gameStartTs: string;
    leagueId: string;
    seasonId: string;
    createdAt: string;
    updatedAt: string;
  },
): void {
  client.seedItem({
    pk: { S: `SESSION#${input.sessionId}` },
    sk: { S: `GAME#${input.gameStartTs}#${input.gameId}` },
    entityType: { S: "sessionGame" },
    createdAt: { S: input.createdAt },
    updatedAt: { S: input.updatedAt },
    data: {
      S: JSON.stringify({
        sessionId: input.sessionId,
        gameId: input.gameId,
        gameStartTs: input.gameStartTs,
        leagueId: input.leagueId,
        seasonId: input.seasonId,
      }),
    },
  });
}

function touchStoredLeagueSeason(
  client: InMemoryDynamoClient,
  input: {
    leagueId: string;
    seasonId: string;
    updatedAt: string;
  },
): void {
  const item = client.readItem(`LEAGUE#${input.leagueId}`, `SEASON#${input.seasonId}`);
  assert.ok(item);
  item.updatedAt = { S: input.updatedAt };
  client.seedItem(item);
}

function touchStoredScopedSession(
  client: InMemoryDynamoClient,
  input: {
    leagueId: string;
    seasonId: string;
    sessionId: string;
    updatedAt: string;
  },
): void {
  const item = client.readItem(
    `LEAGUE#${input.leagueId}`,
    `SEASON#${input.seasonId}#SESSION#${input.sessionId}`,
  );
  assert.ok(item);
  item.updatedAt = { S: input.updatedAt };
  client.seedItem(item);
}

test("repository supports round-trip create/read for core entities", async () => {
  const repository = createRepository();

  const league = await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    slug: "three-fc",
    createdByUserId: "user-admin",
  });
  const readLeague = await repository.getLeague("league-1");
  assert.deepEqual(readLeague, league);

  const season = await repository.createSeason({
    leagueId: "league-1",
    seasonId: "2026",
    name: "2026 Season",
    slug: "2026",
  });
  assert.deepEqual(await repository.getSeason("2026"), season);
  assert.deepEqual(await repository.listSeasonsForLeague("league-1"), [season]);

  const team = await repository.createTeam({
    seasonId: "2026",
    teamId: "red",
    name: "Red",
    color: "#ff0000",
  });
  assert.deepEqual(await repository.listTeamsForSeason("2026"), [team]);

  const session = await repository.createSession({
    seasonId: "2026",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });
  assert.deepEqual(await repository.getSession("20260222"), session);
  assert.deepEqual(await repository.listSessionsForSeason("2026"), [session]);

  const game = await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "2026",
    sessionId: "20260222",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  assert.deepEqual(await repository.getGame("game-1"), game);
  assert.match(game.joinCode, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  assert.deepEqual(await repository.getGameByJoinCode(game.joinCode), game);
  assert.deepEqual(await repository.getGameByJoinCode(game.joinCode.toLowerCase()), game);

  const gameTeam = await repository.createGameTeamOverride({
    gameId: "game-1",
    teamId: "red",
    name: "Game Red",
    color: "#d83b36",
  });
  assert.deepEqual(await repository.listTeamsForGame("game-1"), [gameTeam]);

  const player = await repository.createPlayer({
    playerId: "player-1",
    nickname: "AJ",
  });
  assert.deepEqual(await repository.getPlayer("player-1"), player);
  assert.deepEqual(await repository.listPlayers({ search: "aj" }), [player]);

  const gamePlayer = await repository.linkGamePlayer({
    gameId: "game-1",
    playerId: "player-1",
  });
  assert.deepEqual(await repository.listGamePlayers("game-1"), [gamePlayer]);

  const joinResult = await repository.joinGameByCode({
    joinCode: game.joinCode.toLowerCase(),
    playerId: "player-join",
    nickname: "Nia",
  });
  assert.ok(joinResult);
  assert.equal(joinResult.game.gameId, "game-1");
  assert.deepEqual(await repository.getPlayer("player-join"), joinResult.player);
  assert.deepEqual(await repository.listGamePlayers("game-1"), [gamePlayer, joinResult.link]);

  const accessGrant = await repository.grantLeagueAccess({
    leagueId: "league-1",
    userId: "user-scorekeeper",
    role: "scorekeeper",
    grantedByUserId: "user-admin",
  });
  const leagueAccess = await repository.listLeagueAccess("league-1");
  assert.equal(leagueAccess.length, 2);
  assert.equal(leagueAccess[0].userId, "user-admin");
  assert.equal(leagueAccess[0].role, "admin");
  assert.equal(leagueAccess[1].userId, "user-scorekeeper");
  assert.deepEqual(leagueAccess[1], accessGrant);
  assert.deepEqual(await repository.getLeagueAccess("league-1", "user-admin"), leagueAccess[0]);

  const rosterAssignment = await repository.assignRosterPlayer({
    gameId: "game-1",
    teamId: "red",
    playerId: "player-1",
  });
  assert.deepEqual(await repository.listGameRoster("game-1"), [rosterAssignment]);
  assert.equal((await repository.listGamePlayers("game-1")).length, 2);

  const reassignedRoster = await repository.assignRosterPlayer({
    gameId: "game-1",
    teamId: "blue",
    playerId: "player-1",
  });
  assert.deepEqual(await repository.listGameRoster("game-1"), [reassignedRoster]);
  assert.equal(reassignedRoster.teamId, "blue");
});

test("repository reads owned legacy season team templates for scoped season teams", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  const legacyTemplate = await repository.createTeam({
    seasonId: "season-1",
    teamId: "blue",
    name: "Legacy Blue",
    color: "#0000ff",
  });
  assert.equal(legacyTemplate.leagueId, "league-1");

  assert.deepEqual(await repository.listTeamsForSeason("season-1", { leagueId: "league-1" }), [
    legacyTemplate,
  ]);
  assert.deepEqual(client.transactGetRequests.at(-1), [
    { pk: "LEAGUE#league-1", sk: "SEASON#season-1" },
    { pk: "SEASON#season-1", sk: "TEAM#red" },
    { pk: "SEASON#season-1", sk: "TEAM#blue" },
    { pk: "SEASON#season-1", sk: "TEAM#yellow" },
  ]);
  assert.equal(
    client.readQueries().some((query) => query.pk === "SEASON#season-1" && query.skPrefix === "TEAM#"),
    false,
  );
  assert.deepEqual(await repository.listTeamsForSeason("season-1", { leagueId: "league-2" }), []);
});

test("repository prefers newer owned legacy season team templates over older scoped defaults", async () => {
  const clock = new MutableClock("2026-02-22T10:00:00.000Z");
  const repository = new ThreeFcRepository(new InMemoryDynamoClient(), "threefc_test", clock);

  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  clock.set("2026-02-22T10:01:00.000Z");
  await repository.createTeam({
    leagueId: "league-1",
    seasonId: "season-1",
    teamId: "red",
    name: "Default Red",
    color: "#ff0000",
  });
  clock.set("2026-02-22T10:02:00.000Z");
  const updatedLegacyTemplate = await repository.createTeam({
    seasonId: "season-1",
    teamId: "red",
    name: "Custom Red",
    color: "#aa0000",
  });

  assert.deepEqual(await repository.listTeamsForSeason("season-1", { leagueId: "league-1" }), [
    updatedLegacyTemplate,
  ]);
});

test("repository rejects legacy season team writes when the season is deleted before commit", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "League One Season",
  });
  client.runBeforeNextPut(() => {
    client.deleteItem("LEAGUE#league-1", "SEASON#season-1");
    client.deleteItem("SEASON#season-1", "METADATA");
  });

  await assert.rejects(
    repository.createTeam({
      seasonId: "season-1",
      teamId: "red",
      name: "Late Red",
      color: "#ff0000",
    }),
    /Season season-1 changed before the team could be created/,
  );
  assert.equal(client.readItem("SEASON#season-1", "TEAM#red"), undefined);
});

test("repository does not treat another league's legacy templates as owned after mirror replacement", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "League One Season",
  });
  const leagueOneTemplate = await repository.createTeam({
    seasonId: "season-1",
    teamId: "red",
    name: "League One Red",
    color: "#ff0000",
  });
  await repository.createLeague({
    leagueId: "league-2",
    name: "League Two",
    createdByUserId: "other@example.com",
  });
  await repository.createSeason({
    leagueId: "league-2",
    seasonId: "season-1",
    name: "League Two Season",
  });

  assert.deepEqual(await repository.listTeamsForSeason("season-1", { leagueId: "league-2" }), []);
  assert.equal(await repository.deleteSeason("season-1", { leagueId: "league-2" }), true);
  assert.deepEqual(await repository.listTeamsForSeason("season-1", { leagueId: "league-1" }), [
    leagueOneTemplate,
  ]);
  assert.deepEqual(
    JSON.parse(client.readItem("SEASON#season-1", "TEAM#red")?.data?.S ?? "{}"),
    {
      leagueId: "league-1",
      seasonId: leagueOneTemplate.seasonId,
      teamId: leagueOneTemplate.teamId,
      name: leagueOneTemplate.name,
      color: leagueOneTemplate.color,
    },
  );
});

test("repository preserves legacy same-owner retries but rejects proofless ownership acquisition", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createPlayer({
    playerId: "player-claim",
    nickname: "Claim Me",
    claimedByUserId: "delegate@example.com",
  });

  const claimed = await repository.claimPlayer({
    playerId: "player-claim",
    userId: "delegate@example.com",
  });
  assert.equal(claimed?.claimedByUserId, "delegate@example.com");
  assert.equal(client.readItem("USER#other@example.com", "PLAYER#player-claim"), undefined);

  const replayed = await repository.claimPlayer({
    playerId: "player-claim",
    userId: "delegate@example.com",
  });
  assert.deepEqual(replayed, claimed);

  await assert.rejects(
    repository.claimPlayer({
      playerId: "player-claim",
      userId: "other@example.com",
    }),
    (error: unknown) =>
      error instanceof PlayerProofError &&
      error.code === "claim_proof_required" &&
      error.statusCode === 403,
  );
});

test("repository grants league access monotonically without downgrading admins", async () => {
  const { repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "league-1", name: "League", createdByUserId: "admin-subject" });

  const scorerGrant = await repository.grantLeagueAccess({
    leagueId: "league-1",
    userId: "delegate-subject",
    role: "scorekeeper",
    grantedByUserId: "admin-subject",
  });
  assert.equal(scorerGrant.role, "scorekeeper");

  const adminGrant = await repository.grantLeagueAccess({
    leagueId: "league-1",
    userId: "delegate-subject",
    role: "admin",
    grantedByUserId: "admin-subject",
  });
  assert.equal(adminGrant.role, "admin");

  const staleScorerGrant = await repository.grantLeagueAccess({
    leagueId: "league-1",
    userId: "delegate-subject",
    role: "scorekeeper",
    grantedByUserId: "admin-subject",
  });
  assert.equal(staleScorerGrant.role, "admin");

  const storedAccess = await repository.getLeagueAccess("league-1", "delegate-subject");
  assert.equal(storedAccess?.role, "admin");
});

test("league deletion resumes partial multi-page cleanup only for its initiator and keeps a completion receipt", async () => {
  const client = new InMemoryDynamoClient();
  let failCleanup = true, loseResponse = false;
  const repository = new ThreeFcRepository({ async send(command: unknown) {
    const cleanup = command instanceof TransactWriteItemsCommand && command.input.TransactItems?.some(action => action.Put?.Item?.sk?.S === "DELETION") &&
      !command.input.TransactItems?.some(action => action.Delete?.Key?.sk?.S === "METADATA");
    if (cleanup && failCleanup) { failCleanup = false; throw new Error("cleanup network failure"); }
    const result = await client.send(command);
    if (cleanup && loseResponse) { loseResponse = false; throw new Error("cleanup response lost"); }
    return result;
  } }, "threefc_test");
  await repository.createLeague({ leagueId: "cleanup", name: "Cleanup", createdByUserId: "owner" });
  await repository.createLeague({ leagueId: "other", name: "Other", createdByUserId: "other-owner" });
  const now = "2026-09-11T00:00:00Z";
  for (let index = 0; index < 110; index += 1) {
    client.seedItem(identityItem("LEAGUE#cleanup", `ACL#USER#member-${index}`, "acl", { leagueId: "cleanup", userId: `member-${index}`, role: "admin", grantedByUserId: "owner" }, now));
    client.seedItem(identityItem(`LEAGUE_INVITE#cleanup-${index}`, "METADATA", "leagueInvite", { leagueId: "cleanup", inviteCode: `cleanup-${index}`, email: "private@example.com" }, now));
    client.seedItem(homeLeagueLookupPut("threefc_test", { leagueId: "cleanup", userId: `member-${index}`, role: "admin", grantedByUserId: "owner", createdAt: now, updatedAt: now }).Put!.Item!);
  }
  const other = identityItem("LEAGUE_INVITE#other", "METADATA", "leagueInvite", { leagueId: "other", inviteCode: "other", email: "other@example.com" }, now);
  client.seedItem(other);
  await assert.rejects(repository.deleteLeague("cleanup", ["owner"]), /cleanup network failure/);
  assert.equal(await repository.getLeague("cleanup"), null);
  assert.equal(await repository.canResumeLeagueDeletion("cleanup", ["owner"]), true);
  assert.equal(await repository.canResumeLeagueDeletion("cleanup", ["member-1"]), false);
  await assert.rejects(repository.deleteLeague("cleanup", ["member-1"]), (error: unknown) => error instanceof PlayerIdentityError && error.status === 403);
  const before = client.readItem("LEAGUE#cleanup", "DELETION")!.data.S!;
  loseResponse = true;
  await assert.rejects(repository.deleteLeague("cleanup", ["owner"]), /cleanup response lost/);
  assert.notEqual(client.readItem("LEAGUE#cleanup", "DELETION")!.data.S!, before, "confirmed cleanup and checkpoint are atomic even when response is lost");
  client.deleteItem("LEAGUE#cleanup", "ACL#USER#owner");
  let complete = false, attempts = 0;
  while (!complete && attempts++ < 30) {
    try { complete = await repository.deleteLeague("cleanup", ["owner"]); }
    catch (error) { assert(error instanceof PlayerIdentityError && error.code === "league_cleanup_pending"); }
  }
  assert.equal(complete, true); assert(attempts > 1, "bounded pages require resumable progress for large cleanup");
  for (let index = 0; index < 110; index += 1) {
    assert.equal(client.readItem("LEAGUE#cleanup", `ACL#USER#member-${index}`), undefined);
    assert.equal(client.readItem(`LEAGUE_INVITE#cleanup-${index}`, "METADATA"), undefined);
    assert.equal(client.readItem(homeAccountPk(`member-${index}`), homeLeagueSk("cleanup")), undefined);
  }
  assert.deepEqual(client.readItem("LEAGUE_INVITE#other", "METADATA"), other);
  assert.equal(await repository.deleteLeague("cleanup", ["owner"]), true, "lost final response remains recoverable after all ACLs disappear");
  assert.equal(await repository.getLeagueAccess("cleanup", "owner"), null, "receipt never grants league access");
  const completed = client.readItem("LEAGUE#cleanup", "DELETION")!;
  const legacy = JSON.parse(completed.data.S!); delete legacy.cleanupVersion;
  client.seedItem({ ...completed, data: { S: JSON.stringify(legacy) } });
  client.seedItem(identityItem("PLAYER#legacy-pointer", "CLAIM_INVITATION", "playerProofPointer",
    { proofId: "expired-proof-identifier-01", leagueId: "cleanup" }, now));
  let upgraded = false;
  for (let retry = 0; retry < 20 && !upgraded; retry++) {
    try { upgraded = await repository.deleteLeague("cleanup", ["owner"]); }
    catch (error) { assert(error instanceof PlayerIdentityError && error.code === "league_cleanup_pending"); }
  }
  assert(upgraded); assert.equal(client.readItem("PLAYER#legacy-pointer", "CLAIM_INVITATION"), undefined);
  assert.equal(JSON.parse(client.readItem("LEAGUE#cleanup", "DELETION")!.data.S!).cleanupVersion, 2);
  await assert.rejects(repository.createLeague({ leagueId: "cleanup", name: "Replacement", createdByUserId: "owner" }), /no longer available/);
});

for (const corruption of ["key", "type", "json"] as const) test(`league cleanup fails closed on ${corruption} invitation corruption without advancing its checkpoint`, async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "cleanup-corrupt", name: "Cleanup", createdByUserId: "owner" });
  const record = identityItem("LEAGUE_INVITE#private", "METADATA", corruption === "type" ? "unknown" : "leagueInvite",
    { leagueId: "cleanup-corrupt", inviteCode: corruption === "key" ? "different" : "private" }, "2026-09-11T00:00:00Z");
  if (corruption === "json") record.data = { S: "{" };
  client.seedItem(record);
  await assert.rejects(repository.deleteLeague("cleanup-corrupt", ["owner"]),
    (error: unknown) => error instanceof PlayerIdentityError && error.code === "league_cleanup_unavailable");
  assert.deepEqual(client.readItem("LEAGUE_INVITE#private", "METADATA"), record);
  const receipt = JSON.parse(client.readItem("LEAGUE#cleanup-corrupt", "DELETION")!.data.S!);
  assert.equal(receipt.phase, "invites");
  assert.equal(receipt.cursor, null);
  assert(await repository.getLeagueAccess("cleanup-corrupt", "owner"));
});

test("league deletion checks initiating admin authority again at metadata commit", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "cleanup-race", name: "Cleanup", createdByUserId: "owner" });
  client.runBeforeNextPut(() => client.deleteItem("LEAGUE#cleanup-race", "ACL#USER#owner"));
  await assert.rejects(repository.deleteLeague("cleanup-race", ["owner"]), /Conditional/);
  assert(await repository.getLeague("cleanup-race"));
  assert.equal(client.readItem("LEAGUE#cleanup-race", "DELETION"), undefined);
});

for (const operation of ["grant", "email", "share", "accept"] as const) test(`league deletion fences an in-flight ${operation} authority write`, async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "cleanup-race", name: "Cleanup", createdByUserId: "owner" });
  const invite = operation === "accept" ? await repository.createLeagueOrganiserInvite({ leagueId: "cleanup-race", kind: "email", email: "joining@example.com", createdByUserId: "owner" }) : null;
  client.runBeforeNextPut(() => client.deleteItem("LEAGUE#cleanup-race", "METADATA"));
  await assert.rejects(operation === "grant"
    ? repository.grantLeagueAccess({ leagueId: "cleanup-race", userId: "joining", role: "admin", grantedByUserId: "owner" })
    : operation === "accept"
      ? repository.acceptLeagueOrganiserInvite({ inviteCode: invite!.inviteCode, userId: "joining", email: "joining@example.com" })
      : repository.createLeagueOrganiserInvite({ leagueId: "cleanup-race", kind: operation, email: operation === "email" ? "joining@example.com" : null, createdByUserId: "owner" }));
  assert.equal(client.readItem("LEAGUE#cleanup-race", "ACL#USER#joining"), undefined);
  assert.equal(client.readItem("LEAGUE#cleanup-race", "INVITE#ORGANISER_SHARE"), undefined);
  const items = (await client.send(new ScanCommand({ TableName: "threefc_test" }))) as { Items: Item[] };
  assert.equal(items.Items.filter(item => item.entityType?.S === "leagueInvite").length, operation === "accept" ? 1 : 0);
});

test("repository ensures reusable league organiser share invites", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-invite",
    name: "League Invite",
    createdByUserId: "owner-subject",
  });

  const invite = await repository.createLeagueOrganiserInvite({
    leagueId: "league-invite",
    createdByUserId: "owner-subject",
    kind: "share",
  });
  const repeatedInvite = await repository.createLeagueOrganiserInvite({
    leagueId: "league-invite",
    createdByUserId: "owner-subject",
    kind: "share",
  });

  assert.match(invite.inviteCode, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  assert.equal(repeatedInvite.inviteCode, invite.inviteCode);
  assert.equal(invite.kind, "share");
  assert.equal(invite.role, "admin");
  assert.equal(invite.email, null);
  assert.equal(invite.acceptedByUserId, null);
  assert.equal(client.readItem(`LEAGUE_INVITE#${invite.inviteCode}`, "METADATA")?.entityType?.S, "leagueInvite");
  assert.equal(client.readItem("LEAGUE#league-invite", "INVITE#ORGANISER_SHARE")?.entityType?.S, "leagueInvitePointer");

  const accepted = await repository.acceptLeagueOrganiserInvite({
    inviteCode: invite.inviteCode.toLowerCase(),
    userId: "co-organiser-subject",
    email: "Co@Example.COM",
  });
  assert(accepted);
  assert.equal(accepted.invite.kind, "share");
  assert.equal(accepted.invite.acceptedByUserId, null);
  assert.equal(accepted.access.leagueId, "league-invite");
  assert.equal(accepted.access.userId, "co-organiser-subject");
  assert.equal(accepted.access.role, "admin");
  assert.deepEqual(
    await repository.getLeagueAccess("league-invite", "co-organiser-subject"),
    accepted.access,
  );

  const replayed = await repository.acceptLeagueOrganiserInvite({
    inviteCode: invite.inviteCode,
    userId: "co-organiser-subject",
    email: "co@example.com",
  });
  assert.deepEqual(replayed, accepted);

  const otherAccepted = await repository.acceptLeagueOrganiserInvite({
    inviteCode: invite.inviteCode,
    userId: "other-subject",
    email: "other@example.com",
  });
  assert(otherAccepted);
  assert.equal(otherAccepted.invite.acceptedByUserId, null);
  assert.equal(otherAccepted.access.userId, "other-subject");
  assert.equal(otherAccepted.access.role, "admin");
});

test("repository restricts email organiser invites to the invited email", async () => {
  const { repository } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-email-invite",
    name: "League Email Invite",
    createdByUserId: "owner-subject",
  });

  const invite = await repository.createLeagueOrganiserInvite({
    leagueId: "league-email-invite",
    email: "Coach@Example.COM",
    createdByUserId: "owner-subject",
    kind: "email",
  });
  assert.equal(invite.kind, "email");
  assert.equal(invite.email, "coach@example.com");

  await assert.rejects(
    repository.acceptLeagueOrganiserInvite({
      inviteCode: invite.inviteCode,
      userId: "other-subject",
      email: "other@example.com",
    }),
    (error: unknown) =>
      error instanceof LeagueInviteError &&
      error.code === "invite_email_mismatch" &&
      error.statusCode === 403,
  );
  assert.equal(await repository.getLeagueAccess("league-email-invite", "other-subject"), null);

  const accepted = await repository.acceptLeagueOrganiserInvite({
    inviteCode: invite.inviteCode,
    userId: "coach-subject",
    email: "coach@example.com",
  });
  assert(accepted);
  assert.equal(accepted.invite.acceptedByUserId, "coach-subject");
  assert.equal(accepted.access.role, "admin");

  await assert.rejects(
    repository.acceptLeagueOrganiserInvite({
      inviteCode: invite.inviteCode,
      userId: "other-coach-subject",
      email: "coach@example.com",
    }),
    (error: unknown) =>
      error instanceof LeagueInviteError &&
      error.code === "invite_already_accepted" &&
      error.statusCode === 409,
  );
});

test("repository revokes organiser invites when deleting a league", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-delete-invites",
    name: "Delete Invite League",
    createdByUserId: "owner-subject",
  });

  const shareInvite = await repository.createLeagueOrganiserInvite({
    leagueId: "league-delete-invites",
    createdByUserId: "owner-subject",
    kind: "share",
  });
  const emailInvite = await repository.createLeagueOrganiserInvite({
    leagueId: "league-delete-invites",
    email: "Coach@Example.COM",
    createdByUserId: "owner-subject",
    kind: "email",
  });

  assert.equal(
    client.readItem("LEAGUE#league-delete-invites", "INVITE#ORGANISER_SHARE")?.entityType?.S,
    "leagueInvitePointer",
  );

  assert.equal(await repository.deleteLeague("league-delete-invites"), true);
  assert.equal(await repository.getLeagueOrganiserInvite(shareInvite.inviteCode), null);
  assert.equal(await repository.getLeagueOrganiserInvite(emailInvite.inviteCode), null);
  assert.equal(client.readItem("LEAGUE#league-delete-invites", "INVITE#ORGANISER_SHARE"), undefined);

  await assert.rejects(repository.createLeague({
    leagueId: "league-delete-invites",
    name: "Replacement League",
    createdByUserId: "replacement-owner-subject",
  }), /no longer available/, "deleted league IDs cannot retarget retained identity references");

  assert.equal(
    await repository.acceptLeagueOrganiserInvite({
      inviteCode: shareInvite.inviteCode,
      userId: "old-share-holder-subject",
      email: "share@example.com",
    }),
    null,
  );
  assert.equal(
    await repository.acceptLeagueOrganiserInvite({
      inviteCode: emailInvite.inviteCode,
      userId: "old-email-holder-subject",
      email: "coach@example.com",
    }),
    null,
  );
  assert.equal(
    await repository.getLeagueAccess("league-delete-invites", "old-share-holder-subject"),
    null,
  );
  assert.equal(
    await repository.getLeagueAccess("league-delete-invites", "old-email-holder-subject"),
    null,
  );
});

test("repository rejects creating games directly as finished", async () => {
  const repository = createRepository();

  await assert.rejects(
    repository.createGame({
      gameId: "game-finished",
      leagueId: "league-1",
      seasonId: "season-1",
      sessionId: "session-1",
      status: "finished",
      gameStartTs: "2026-02-22T10:00:00Z",
    }),
    (error: unknown) =>
      error instanceof GameTimerTransitionError &&
      error.code === "invalid_status_transition" &&
      /cannot be created directly as finished/.test(error.message),
  );
});

test("repository rejects duplicate join code lookup records", async () => {
  const repository = createRepository();

  await repository.createGame({
    gameId: "game-join-a",
    joinCode: "SHARED23",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
  });

  await assert.rejects(
    repository.createGame({
      gameId: "game-join-b",
      joinCode: "SHARED23",
      leagueId: "league-1",
      seasonId: "season-1",
      sessionId: "session-1",
      gameStartTs: "2026-02-22T11:00:00Z",
    }),
    GameJoinCodeCollisionError,
  );
  assert.equal(await repository.getGame("game-join-b"), null);
});

test("repository rejects custom join codes that do not match the public contract", async () => {
  const repository = createRepository();

  await assert.rejects(
    repository.createGame({
      gameId: "game-invalid-join-code",
      joinCode: "STRONG01",
      leagueId: "league-1",
      seasonId: "season-1",
      sessionId: "session-1",
      gameStartTs: "2026-02-22T10:00:00Z",
    }),
    /joinCode must be 8 uppercase non-ambiguous letters or digits/,
  );
  assert.equal(await repository.getGame("game-invalid-join-code"), null);
});

test("repository distinguishes duplicate game IDs from join-code collisions", async () => {
  const repository = createRepository();

  await repository.createGame({
    gameId: "game-existing",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
  });

  await assert.rejects(
    repository.createGame({
      gameId: "game-existing",
      leagueId: "league-1",
      seasonId: "season-1",
      sessionId: "session-1",
      gameStartTs: "2026-02-22T11:00:00Z",
    }),
    GameAlreadyExistsError,
  );
});

test("repository rethrows non-conditional transaction cancellation when creating games", async () => {
  const { repository, client } = createRepositoryHarness();

  client.runBeforeNextPut(() => {
    const error = new Error("Create game transaction validation failed.");
    (
      error as Error & {
        name: string;
        CancellationReasons: Array<{ Code: string }>;
      }
    ).name = "TransactionCanceledException";
    (
      error as Error & {
        name: string;
        CancellationReasons: Array<{ Code: string }>;
      }
    ).CancellationReasons = [{ Code: "ValidationError" }];
    throw error;
  });

  await assert.rejects(
    repository.createGame({
      gameId: "game-create-cancelled",
      leagueId: "league-1",
      seasonId: "season-1",
      sessionId: "session-1",
      gameStartTs: "2026-02-22T11:00:00Z",
    }),
    /Create game transaction validation failed/,
  );
  assert.equal(await repository.getGame("game-create-cancelled"), null);
});

test("repository strongly reads game join-code lookups", async () => {
  const { repository, client } = createRepositoryHarness();

  const game = await repository.createGame({
    gameId: "game-join-strong",
    joinCode: "STRNG234",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  client.getItemRequests.length = 0;

  assert.deepEqual(await repository.getGameByJoinCode("strng234"), game);
  assert.deepEqual(
    client.getItemRequests.map((request) => request.consistentRead),
    [true, true],
  );
});

test("repository links scoped sessions atomically when creating games", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    sessionDate: "2026-02-22",
  });

  const game = await repository.createGame({
    gameId: "game-1",
    joinCode: "ABCD2345",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
    linkSession: true,
  });

  assert.equal(game.gameId, "game-1");
  assert.ok(client.readItem("GAME#game-1", "METADATA"));
  assert.ok(client.readItem("JOIN_CODE#ABCD2345", "METADATA"));
  assert.ok(client.readItem("SESSION#session-1", "GAME#2026-02-22T10:00:00Z#game-1"));
});

test("repository rolls back scoped game creation when session linking loses a race", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    sessionDate: "2026-02-22",
  });
  client.runBeforeNextPut(() => {
    touchStoredScopedSession(client, {
      leagueId: "league-1",
      seasonId: "season-1",
      sessionId: "session-1",
      updatedAt: "2026-02-22T10:03:00.000Z",
    });
  });

  await assert.rejects(
    repository.createGame({
      gameId: "game-1",
      joinCode: "ABCD2345",
      leagueId: "league-1",
      seasonId: "season-1",
      sessionId: "session-1",
      gameStartTs: "2026-02-22T10:00:00Z",
      linkSession: true,
    }),
    /Session session-1 changed before the game could be created/,
  );
  assert.equal(client.readItem("GAME#game-1", "METADATA"), undefined);
  assert.equal(client.readItem("JOIN_CODE#ABCD2345", "METADATA"), undefined);
  assert.equal(client.readItem("SESSION#session-1", "GAME#2026-02-22T10:00:00Z#game-1"), undefined);
});

test("repository query supports deterministic session->games ordering", async () => {
  const repository = createRepository();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "2026",
    name: "2026 Season",
  });
  await repository.createSession({
    seasonId: "2026",
    sessionId: "session-a",
    sessionDate: "2026-02-22",
  });
  await repository.createSessionGame({
    sessionId: "session-a",
    gameId: "game-late",
    gameStartTs: "2026-02-22T12:00:00Z",
    leagueId: "league-1",
    seasonId: "2026",
  });
  await repository.createSessionGame({
    sessionId: "session-a",
    gameId: "game-early",
    gameStartTs: "2026-02-22T09:00:00Z",
    leagueId: "league-1",
    seasonId: "2026",
  });

  const games = await repository.listGamesForSession("session-a");
  assert.equal(games.length, 2);
  assert.equal(games[0].gameId, "game-early");
  assert.equal(games[1].gameId, "game-late");
});

test("repository query supports deterministic game timeline ordering", async () => {
  const { repository, client } = createRepositoryHarness();

  for (const goal of [
    {
      eventId: "goal-3",
      sk: "GOAL#2#0030#0000550#goal-3",
      third: 2,
      thirdMinute: 10,
      gameMinute: 30,
      elapsedSeconds: 550,
      displayTime: "09:10",
      scoringTeamId: "yellow",
      concedingTeamId: "blue",
      scorerPlayerId: "player-3",
      assistPlayerIds: [],
      ownGoal: false,
    },
    {
      eventId: "goal-1",
      sk: "GOAL#1#0002#0000070#goal-1",
      third: 1,
      thirdMinute: 2,
      gameMinute: 2,
      elapsedSeconds: 70,
      displayTime: "01:10",
      scoringTeamId: "red",
      concedingTeamId: "yellow",
      scorerPlayerId: "player-1",
      assistPlayerIds: [],
      ownGoal: false,
    },
    {
      eventId: "goal-2",
      sk: "GOAL#1#0008#0000430#goal-2",
      third: 1,
      thirdMinute: 8,
      gameMinute: 8,
      elapsedSeconds: 430,
      displayTime: "07:10",
      scoringTeamId: "blue",
      concedingTeamId: "red",
      scorerPlayerId: "player-2",
      assistPlayerIds: ["player-4"],
      ownGoal: false,
    },
  ] as const) {
    client.seedItem({
      pk: { S: "GAME#game-1" },
      sk: { S: goal.sk },
      entityType: { S: "goal" },
      createdAt: { S: "2026-02-22T00:00:00.000Z" },
      updatedAt: { S: "2026-02-22T00:00:00.000Z" },
      data: {
        S: JSON.stringify({
          gameId: "game-1",
          eventId: goal.eventId,
          third: goal.third,
          thirdMinute: goal.thirdMinute,
          gameMinute: goal.gameMinute,
          elapsedSeconds: goal.elapsedSeconds,
          stoppageMinute: null,
          displayTime: goal.displayTime,
          scoringTeamId: goal.scoringTeamId,
          concedingTeamId: goal.concedingTeamId,
          scorerPlayerId: goal.scorerPlayerId,
          assistPlayerIds: goal.assistPlayerIds,
          ownGoal: goal.ownGoal,
        }),
      },
    });
  }

  const timeline = await repository.listGoalEvents("game-1");
  assert.equal(timeline.length, 3);
  assert.deepEqual(
    timeline.map((goal) => goal.eventId),
    ["goal-1", "goal-2", "goal-3"],
  );
});

test("repository orders stoppage goals by elapsed time before event ID", async () => {
  const { repository, client } = createRepositoryHarness();

  for (const goal of [
    {
      eventId: "goal-z-later",
      sk: "GOAL#1#0020#0001265#goal-z-later",
      elapsedSeconds: 1265,
      stoppageMinute: 2,
      displayTime: "20+02",
    },
    {
      eventId: "goal-a-earlier",
      sk: "GOAL#1#0020#0001205#goal-a-earlier",
      elapsedSeconds: 1205,
      stoppageMinute: 1,
      displayTime: "20+01",
    },
  ] as const) {
    client.seedItem({
      pk: { S: "GAME#game-1" },
      sk: { S: goal.sk },
      entityType: { S: "goal" },
      createdAt: { S: "2026-02-22T00:00:00.000Z" },
      updatedAt: { S: "2026-02-22T00:00:00.000Z" },
      data: {
        S: JSON.stringify({
          gameId: "game-1",
          eventId: goal.eventId,
          third: 1,
          thirdMinute: 20,
          gameMinute: 20,
          elapsedSeconds: goal.elapsedSeconds,
          stoppageMinute: goal.stoppageMinute,
          displayTime: goal.displayTime,
          scoringTeamId: "red",
          concedingTeamId: "blue",
          scorerPlayerId: "player-red",
          assistPlayerIds: [],
          ownGoal: false,
        }),
      },
    });
  }

  const timeline = await repository.listGoalEvents("game-1");
  assert.deepEqual(
    timeline.map((goal) => goal.eventId),
    ["goal-a-earlier", "goal-z-later"],
  );
});

test("repository uses creation order to break same-second goal ties", async () => {
  const clock = new MutableClock("2026-02-22T00:00:00.000Z");
  const repository = new ThreeFcRepository(
    new InMemoryDynamoClient(),
    "threefc_test",
    clock,
  );
  await setupScoringGame(repository);
  clock.set("2026-02-22T00:00:00.000Z");
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  clock.set("2026-02-22T00:00:10.100Z");
  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-z-earlier",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });
  clock.set("2026-02-22T00:00:10.900Z");
  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-a-later",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "yellow",
    concedingTeamId: "red",
    scorerPlayerId: "player-yellow",
    assistPlayerIds: [],
    ownGoal: false,
  });

  assert.deepEqual((await repository.listGoalEvents("game-1")).map((goal) => goal.eventId), [
    "goal-z-earlier",
    "goal-a-later",
  ]);
  await assert.rejects(
    repository.undoLastGoal({
      gameId: "game-1",
      actorUserId: "scorekeeper@example.com",
      expectedEventId: "goal-z-earlier",
    }),
    /Latest goal changed/,
  );

  const result = await repository.undoLastGoal({
    gameId: "game-1",
    actorUserId: "scorekeeper@example.com",
    expectedEventId: "goal-a-later",
  });

  assert.ok(result);
  assert.equal(result.deletedGoal.eventId, "goal-a-later");
  assert.deepEqual(result.timeline.map((goal) => goal.eventId), ["goal-z-earlier"]);
});

test("repository normalizes partial legacy goal records to documented response bounds", async () => {
  const { repository, client } = createRepositoryHarness();

  client.seedItem({
    pk: { S: "GAME#game-1" },
    sk: { S: "GOAL#1#0000#0000000#goal-legacy" },
    entityType: { S: "goal" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-1",
        eventId: "goal-legacy",
        third: 9,
        elapsedSeconds: 0,
        stoppageMinute: 0,
        scoringTeamId: "green",
        concedingTeamId: "orange",
        scorerPlayerId: "player-red",
        assistPlayerIds: [],
        ownGoal: false,
      }),
    },
  });

  const [goal] = await repository.listGoalEvents("game-1");
  assert.equal(goal.third, 1);
  assert.equal(goal.thirdMinute, 1);
  assert.equal(goal.gameMinute, 1);
  assert.equal(goal.stoppageMinute, null);
  assert.equal(goal.scoringTeamId, null);
  assert.equal(goal.concedingTeamId, "red");
});

test("repository normalizes malformed game team records to documented response bounds", async () => {
  const { repository, client } = createRepositoryHarness();

  client.seedItem({
    pk: { S: "GAME#game-legacy" },
    sk: { S: "TEAM#green" },
    entityType: { S: "gameTeam" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-legacy",
        teamId: "green",
        name: 42,
        color: 99,
        scored: -1,
        conceded: -2,
      }),
    },
  });

  const [team] = await repository.listTeamsForGame("game-legacy");
  assert.equal(team.teamId, "red");
  assert.equal(team.name, "");
  assert.equal(team.color, null);
  assert.equal(team.scored, 0);
  assert.equal(team.conceded, 0);
});

test("repository supports league discovery by user ACL", async () => {
  const repository = createRepository();

  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    slug: "league-one",
    createdByUserId: "admin@example.com",
  });
  await repository.createLeague({
    leagueId: "league-2",
    name: "League Two",
    slug: "league-two",
    createdByUserId: "other@example.com",
  });
  await repository.grantLeagueAccess({
    leagueId: "league-2",
    userId: "admin@example.com",
    role: "scorekeeper",
    grantedByUserId: "other@example.com",
  });

  const leagues = await repository.listLeaguesForUser("admin@example.com");
  assert.equal(leagues.length, 2);
  assert.deepEqual(
    leagues.map((league) => league.leagueId),
    ["league-1", "league-2"],
  );
});

test("repository league discovery ignores non-entity auth records in table scans", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    slug: "league-one",
    createdByUserId: "admin@example.com",
  });

  client.seedItem({
    pk: { S: "AUTH_SESSION#session-1" },
    sk: { S: "METADATA" },
    entityType: { S: "session" },
    email: { S: "admin@example.com" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    expiresAtEpoch: { N: "1770000000" },
  });

  const leagues = await repository.listLeaguesForUser("admin@example.com");
  assert.equal(leagues.length, 1);
  assert.equal(leagues[0].leagueId, "league-1");
});

test("repository league discovery follows empty scan pages and preserves ACL filtering, dedupe and sort", async () => {
  const { repository, client } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "later-beta", name: "Beta", createdByUserId: "someone-else" });
  await repository.createLeague({ leagueId: "later-alpha", name: "Alpha", createdByUserId: "someone-else" });
  const first = { pk: { S: "PAGE#1" }, sk: { S: "END" } }, second = { pk: { S: "PAGE#2" }, sk: { S: "END" } };
  const acl = (leagueId: string, userId = "organiser") => ({ entityType: { S: "acl" }, data: { S: JSON.stringify({ leagueId, userId }) } });
  const pages = [
    { Items: [], LastEvaluatedKey: first },
    { Items: [acl("later-beta"), acl("later-beta"), { entityType: { S: "acl" } },
      { entityType: { S: "acl" }, data: { S: "broken-json" } }], LastEvaluatedKey: second },
    { Items: [acl("later-alpha"), acl("missing-league"), acl("private", "different-user"),
      { entityType: { S: "session" }, data: { S: JSON.stringify({ leagueId: "private", userId: "organiser" }) } }], LastEvaluatedKey: {} },
  ];
  const original = client.send.bind(client); let scans = 0;
  client.send = async command => {
    if (!(command instanceof ScanCommand)) return original(command);
    assert.equal(command.input.TableName, "threefc_test");
    assert.deepEqual(command.input.ExclusiveStartKey, [undefined, first, second][scans]);
    assert(scans < pages.length, "No scan beyond the final empty cursor");
    return pages[scans++];
  };
  const leagues = await repository.listLeaguesForUser("organiser");
  assert.equal(scans, 3);
  assert.deepEqual(leagues.map(league => league.leagueId), ["later-alpha", "later-beta"]);
});

test("repository league discovery rejects repeating physical scan cursors instead of hanging or returning partial results", async () => {
  for (const cycle of [false, true]) {
    const { repository, client } = createRepositoryHarness();
    const cursors = [
      { pk: { S: "PAGE#1" }, sk: { S: "END" } },
      ...(cycle ? [{ pk: { S: "PAGE#2" }, sk: { S: "END" } }] : []),
      { sk: { S: "END" }, pk: { S: "PAGE#1" } }, // Same key, different property order.
    ];
    const original = client.send.bind(client); let scans = 0;
    client.send = async command => {
      if (!(command instanceof ScanCommand)) return original(command);
      assert(scans < cursors.length, "Test guard prevents an unbounded scan loop");
      return { Items: [], LastEvaluatedKey: cursors[scans++] };
    };
    await assert.rejects(repository.listLeaguesForUser("organiser"), /^Error: League discovery cursor did not advance\.$/);
    assert.equal(scans, cycle ? 3 : 2);
  }
});

test("repository league discovery rejects malformed nonempty scan cursors before another request", async () => {
  const cursors: Item[] = [
    { sk: { S: "END" } },
    { pk: { S: "PAGE#1" } },
    { pk: { N: "1" }, sk: { S: "END" } },
    { pk: { S: "PAGE#1" }, sk: { N: "1" } },
    { pk: { S: "" }, sk: { S: "END" } },
    { pk: { S: "PAGE#1" }, sk: { S: "" } },
  ];
  for (const cursor of cursors) {
    const { repository, client } = createRepositoryHarness();
    let scans = 0;
    client.send = async command => {
      assert(command instanceof ScanCommand);
      assert.equal(++scans, 1, "Malformed cursor must never drive a second scan");
      return { Items: [], LastEvaluatedKey: cursor };
    };
    await assert.rejects(repository.listLeaguesForUser("organiser"), /^Error: League discovery returned an invalid cursor\.$/);
    assert.equal(scans, 1);
  }
});

test("repository supports update and delete of games", async () => {
  const repository = createRepository();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createSession({
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });
  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  await repository.createSessionGame({
    sessionId: "20260222",
    gameId: "game-1",
    gameStartTs: "2026-02-22T10:00:00Z",
    leagueId: "league-1",
    seasonId: "season-1",
  });

  const updated = await repository.updateGame({
    gameId: "game-1",
    status: "live",
    gameStartTs: "2026-02-22T11:00:00Z",
  });
  assert.equal(updated?.status, "live");
  assert.equal(updated?.gameStartTs, "2026-02-22T11:00:00Z");

  const listed = await repository.listGamesForSeason("season-1");
  assert.equal(listed.length, 1);
  assert.equal(listed[0].gameStartTs, "2026-02-22T11:00:00Z");

  const deleted = await repository.deleteGame("game-1");
  assert.equal(deleted, true);
  assert.equal(await repository.getGame("game-1"), null);
  assert.deepEqual(await repository.listSessionsForSeason("season-1"), []);
});

test("repository strongly reads session-game index before scoped game cleanup", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });
  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  await repository.createSessionGame({
    sessionId: "20260222",
    gameId: "game-1",
    gameStartTs: "2026-02-22T10:00:00Z",
    leagueId: "league-1",
    seasonId: "season-1",
  });

  const deleted = await repository.deleteGame("game-1");

  assert.equal(deleted, true);
  assert.equal(client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#20260222"), undefined);
  assert.ok(
    client
      .readQueries()
      .some(
        (query) =>
          query.pk === "SESSION#20260222" &&
          query.skPrefix === "GAME#" &&
          query.consistentRead === true,
      ),
  );
});

test("repository keeps scoped session when concurrent game linking wins cleanup race", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });
  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  await repository.createSessionGame({
    sessionId: "20260222",
    gameId: "game-1",
    gameStartTs: "2026-02-22T10:00:00Z",
    leagueId: "league-1",
    seasonId: "season-1",
  });

  client.runAfterNextQuery(() => {
    touchStoredScopedSession(client, {
      leagueId: "league-1",
      seasonId: "season-1",
      sessionId: "20260222",
      updatedAt: "2026-02-22T10:05:00.000Z",
    });
    client.seedItem({
      pk: { S: "SESSION#20260222" },
      sk: { S: "GAME#2026-02-22T10:05:00Z#game-2" },
      entityType: { S: "sessionGame" },
      createdAt: { S: "2026-02-22T10:05:00.000Z" },
      updatedAt: { S: "2026-02-22T10:05:00.000Z" },
      data: {
        S: JSON.stringify({
          sessionId: "20260222",
          gameId: "game-2",
          gameStartTs: "2026-02-22T10:05:00Z",
          leagueId: "league-1",
          seasonId: "season-1",
        }),
      },
    });
  });

  const deleted = await repository.deleteGame("game-1");

  assert.equal(deleted, true);
  assert.ok(client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#20260222"));
  assert.ok(client.readItem("SESSION#20260222", "GAME#2026-02-22T10:05:00Z#game-2"));
});

test("repository scoped game cleanup leaves unowned legacy sessions untouched", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "League One Season",
  });
  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });
  await repository.createGame({
    gameId: "game-1",
    joinCode: "ABCD2345",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00Z",
    linkSession: true,
  });
  await repository.createLeague({
    leagueId: "league-2",
    name: "League Two",
    createdByUserId: "other@example.com",
  });
  await repository.createSeason({
    leagueId: "league-2",
    seasonId: "season-1",
    name: "League Two Season",
  });
  // Reproduce a pre-hardening global mirror replacement explicitly. New
  // creation preserves the first owner and cannot manufacture this old state.
  const oldMirror = client.readItem("LEAGUE#league-2", "SEASON#season-1")!;
  client.seedItem({ ...oldMirror, pk: { S: "SEASON#season-1" }, sk: { S: "METADATA" } });
  await repository.createSession({
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });

  const deleted = await repository.deleteGame("game-1");

  assert.equal(deleted, true);
  assert.equal(client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#20260222"), undefined);
  assert.ok(client.readItem("SEASON#season-1", "SESSION#20260222"));
  assert.ok(client.readItem("SESSION#20260222", "METADATA"));
});

test("repository scoped game cleanup deletes row-attributed legacy sessions after mirror replacement", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "League One Season",
  });
  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });
  await repository.createGame({
    gameId: "game-1",
    joinCode: "ABCD2345",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00Z",
    linkSession: true,
  });
  await repository.createLeague({
    leagueId: "league-2",
    name: "League Two",
    createdByUserId: "other@example.com",
  });
  await repository.createSeason({
    leagueId: "league-2",
    seasonId: "season-1",
    name: "League Two Season",
  });

  const deleted = await repository.deleteGame("game-1");

  assert.equal(deleted, true);
  assert.equal(client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#20260222"), undefined);
  assert.equal(client.readItem("SEASON#season-1", "SESSION#20260222"), undefined);
  assert.equal(client.readItem("SESSION#20260222", "METADATA"), undefined);
});

test("repository scoped game cleanup deletes owned legacy sessions despite foreign games", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "League One Season",
  });
  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });
  await repository.createGame({
    gameId: "game-1",
    joinCode: "ABCD2345",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00Z",
    linkSession: true,
  });
  await repository.createLeague({
    leagueId: "league-2",
    name: "League Two",
    createdByUserId: "other@example.com",
  });
  await repository.createSeason({
    leagueId: "league-2",
    seasonId: "season-1",
    name: "League Two Season",
  });
  await repository.createSession({
    leagueId: "league-2",
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });
  await repository.createGame({
    gameId: "game-2",
    joinCode: "WXYZ6789",
    leagueId: "league-2",
    seasonId: "season-1",
    sessionId: "20260222",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:05:00Z",
    linkSession: true,
  });

  const deleted = await repository.deleteGame("game-1");

  assert.equal(deleted, true);
  assert.equal(client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#20260222"), undefined);
  assert.equal(client.readItem("SEASON#season-1", "SESSION#20260222"), undefined);
  assert.equal(client.readItem("SESSION#20260222", "METADATA"), undefined);
  assert.ok(client.readItem("LEAGUE#league-2", "SEASON#season-1#SESSION#20260222"));
  assert.ok(client.readItem("SESSION#20260222", "GAME#2026-02-22T10:05:00Z#game-2"));
});

test("repository scoped season game listings include owned provenance-less legacy sessions", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  client.seedItem({
    pk: { S: "SEASON#season-1" },
    sk: { S: "SESSION#20260222" },
    entityType: { S: "session" },
    createdAt: { S: "2026-02-22T10:00:00.000Z" },
    updatedAt: { S: "2026-02-22T10:00:00.000Z" },
    data: {
      S: JSON.stringify({
        seasonId: "season-1",
        sessionId: "20260222",
        sessionDate: "2026-02-22",
      }),
    },
  });
  await repository.createGame({
    gameId: "game-visible",
    joinCode: "ABCD2345",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  seedStoredSessionGame(client, {
    sessionId: "20260222",
    gameId: "game-visible",
    gameStartTs: "2026-02-22T10:00:00Z",
    leagueId: "league-1",
    seasonId: "season-1",
    createdAt: "2026-02-22T10:00:00.000Z",
    updatedAt: "2026-02-22T10:00:00.000Z",
  });

  const listed = await repository.listGamesForSeason("season-1", { leagueId: "league-1" });

  assert.deepEqual(
    listed.map((game) => game.gameId),
    ["game-visible"],
  );
});

test("repository scopes season game listings by league when session indexes collide", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createSession({
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });
  await repository.createGame({
    gameId: "game-visible",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  seedStoredSessionGame(client, {
    sessionId: "20260222",
    gameId: "game-visible",
    gameStartTs: "2026-02-22T10:00:00Z",
    leagueId: "league-1",
    seasonId: "season-1",
    createdAt: "2026-02-22T10:00:00.000Z",
    updatedAt: "2026-02-22T10:00:00.000Z",
  });
  await repository.createGame({
    gameId: "game-other-league",
    leagueId: "league-2",
    seasonId: "season-1",
    sessionId: "20260222",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:05:00Z",
  });
  seedStoredSessionGame(client, {
    sessionId: "20260222",
    gameId: "game-other-league",
    gameStartTs: "2026-02-22T10:05:00Z",
    leagueId: "league-2",
    seasonId: "season-1",
    createdAt: "2026-02-22T10:05:00.000Z",
    updatedAt: "2026-02-22T10:05:00.000Z",
  });

  const listed = await repository.listGamesForSeason("season-1", { leagueId: "league-1" });

  assert.deepEqual(
    listed.map((game) => game.gameId),
    ["game-visible"],
  );
});

test("repository does not delete a game if it finishes before the delete transaction commits", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    status: "live",
    gameStartTs: "2026-02-22T10:00:00Z",
  });

  client.runBeforeNextPut(() => markStoredGameFinished(client, "game-1"));

  assert.equal(await repository.deleteGame("game-1"), false);
  assert.equal((await repository.getGame("game-1"))?.status, "finished");
});

test("repository rejects roster assignment if the game finalizes before the write commits", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    status: "live",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  await repository.createPlayer({
    playerId: "player-red",
    nickname: "Red Player",
  });

  client.runBeforeNextPut(() => markStoredGameFinished(client, "game-1"));

  await assert.rejects(
    repository.assignRosterPlayer({
      gameId: "game-1",
      teamId: "red",
      playerId: "player-red",
    }),
    (error) =>
      error instanceof GameMutationStateError &&
      error.code === "game_state_changed",
  );
  assert.deepEqual(await repository.listGameRoster("game-1"), []);
  assert.equal((await repository.getGame("game-1"))?.status, "finished");
});

test("repository rejects team overrides if the game finalizes before the write commits", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    status: "live",
    gameStartTs: "2026-02-22T10:00:00Z",
  });

  client.runBeforeNextPut(() => markStoredGameFinished(client, "game-1"));

  await assert.rejects(
    repository.createGameTeamOverride({
      gameId: "game-1",
      teamId: "red",
      name: "Renamed Red",
      color: "#cc0000",
    }),
    (error) =>
      error instanceof GameMutationStateError &&
      error.code === "game_state_changed",
  );
  assert.deepEqual(await repository.listTeamsForGame("game-1"), []);
  assert.equal((await repository.getGame("game-1"))?.status, "finished");
});

test("repository create-only team overrides preserve existing score state", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    status: "live",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  seedStoredGameTeam(client, {
    gameId: "game-1",
    teamId: "red",
    name: "Live Red",
    color: "#d83b36",
    scored: 3,
    conceded: 1,
    createdAt: "2026-02-22T10:01:00.000Z",
    updatedAt: "2026-02-22T10:02:00.000Z",
  });

  const preserved = await repository.createGameTeamOverride({
    gameId: "game-1",
    teamId: "red",
    name: "Default Red",
    color: "#ff0000",
    createOnly: true,
  });

  assert.deepEqual(preserved, {
    gameId: "game-1",
    teamId: "red",
    name: "Live Red",
    color: "#d83b36",
    scored: 3,
    conceded: 1,
    createdAt: "2026-02-22T10:01:00.000Z",
    updatedAt: "2026-02-22T10:02:00.000Z",
  });
  assert.deepEqual(await repository.listTeamsForGame("game-1"), [preserved]);
});

test("repository create-only season teams preserve existing configuration", async () => {
  const { repository, client } = createRepositoryHarness();
  seedStoredSeasonTeam(client, {
    seasonId: "season-1",
    teamId: "red",
    name: "Custom Red",
    color: "#aa0000",
    createdAt: "2026-02-22T10:01:00.000Z",
    updatedAt: "2026-02-22T10:02:00.000Z",
  });

  const preserved = await repository.createTeam({
    seasonId: "season-1",
    teamId: "red",
    name: "Default Red",
    color: "#ff0000",
    createOnly: true,
  });

  assert.deepEqual(preserved, {
    seasonId: "season-1",
    teamId: "red",
    name: "Custom Red",
    color: "#aa0000",
    createdAt: "2026-02-22T10:01:00.000Z",
    updatedAt: "2026-02-22T10:02:00.000Z",
  });
  assert.deepEqual(await repository.listTeamsForSeason("season-1"), [preserved]);
});

test("repository create-only season teams do not replace concurrent teams", async () => {
  const { repository, client } = createRepositoryHarness();
  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "League One Season",
  });
  client.runBeforeNextPut(() => {
    seedStoredSeasonTeam(client, {
      leagueId: "league-1",
      seasonId: "season-1",
      teamId: "red",
      name: "Concurrent Red",
      color: "#bb0000",
      createdAt: "2026-02-22T10:01:00.000Z",
      updatedAt: "2026-02-22T10:03:00.000Z",
    });
  });

  const concurrent = await repository.createTeam({
    seasonId: "season-1",
    teamId: "red",
    name: "Default Red",
    color: "#ff0000",
    createOnly: true,
  });

  assert.deepEqual(concurrent, {
    leagueId: "league-1",
    seasonId: "season-1",
    teamId: "red",
    name: "Concurrent Red",
    color: "#bb0000",
    createdAt: "2026-02-22T10:01:00.000Z",
    updatedAt: "2026-02-22T10:03:00.000Z",
  });
  assert.deepEqual(await repository.listTeamsForSeason("season-1"), [concurrent]);
});

test("repository create-only team overrides do not replace concurrent teams", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    status: "live",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  client.runBeforeNextPut(() => {
    seedStoredGameTeam(client, {
      gameId: "game-1",
      teamId: "red",
      name: "Concurrent Red",
      color: "#d83b36",
      scored: 2,
      conceded: 4,
      createdAt: "2026-02-22T10:01:00.000Z",
      updatedAt: "2026-02-22T10:03:00.000Z",
    });
  });

  const concurrent = await repository.createGameTeamOverride({
    gameId: "game-1",
    teamId: "red",
    name: "Default Red",
    color: "#ff0000",
    createOnly: true,
  });

  assert.deepEqual(concurrent, {
    gameId: "game-1",
    teamId: "red",
    name: "Concurrent Red",
    color: "#d83b36",
    scored: 2,
    conceded: 4,
    createdAt: "2026-02-22T10:01:00.000Z",
    updatedAt: "2026-02-22T10:03:00.000Z",
  });
  assert.deepEqual(await repository.listTeamsForGame("game-1"), [concurrent]);
});

test("repository rejects game player links if the game finalizes before the write commits", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    status: "live",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  await repository.createPlayer({
    playerId: "player-late",
    nickname: "Late",
  });

  client.runBeforeNextPut(() => markStoredGameFinished(client, "game-1"));

  await assert.rejects(
    repository.linkGamePlayer({
      gameId: "game-1",
      playerId: "player-late",
    }),
    (error) =>
      error instanceof GameMutationStateError &&
      error.code === "game_state_changed",
  );
  assert.deepEqual(await repository.listGamePlayers("game-1"), []);
  assert.equal((await repository.getGame("game-1"))?.status, "finished");
});

test("repository rejects quick player creation if the game finalizes before the write commits", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    status: "live",
    gameStartTs: "2026-02-22T10:00:00Z",
  });

  client.runBeforeNextPut(() => markStoredGameFinished(client, "game-1"));

  await assert.rejects(
    repository.createAndLinkGamePlayer({
      gameId: "game-1",
      playerId: "player-late",
      nickname: "Late",
    }),
    (error) =>
      error instanceof GameMutationStateError &&
      error.code === "game_state_changed",
  );
  assert.equal(await repository.getPlayer("player-late"), null);
  assert.deepEqual(await repository.listGamePlayers("game-1"), []);
  assert.equal((await repository.getGame("game-1"))?.status, "finished");
});

test("repository quick player creation preserves existing player claims", async () => {
  const repository = createRepository();

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    status: "live",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  await repository.createPlayer({
    playerId: "player-claimed",
    nickname: "Claimed",
    claimedByUserId: "delegate@example.com",
  });

  const linked = await repository.createAndLinkGamePlayer({
    gameId: "game-1",
    playerId: "player-claimed",
    nickname: "Replacement",
  });

  assert.equal(linked.nickname, "Claimed");
  assert.equal(linked.claimedByUserId, "delegate@example.com");
  const registrations = await repository.listGamePlayers("game-1");
  assert.match(registrations[0]?.registrationRevision ?? "", /^[0-9a-f-]{36}$/);
  assert.deepEqual(registrations.map(({ registrationRevision: _revision, ...entry }) => entry), [{
    gameId: "game-1", playerId: "player-claimed",
    createdAt: "2026-02-22T00:00:02.000Z", updatedAt: "2026-02-22T00:00:02.000Z",
  }]);
  assert.deepEqual(await repository.getPlayer("player-claimed"), {
    playerId: "player-claimed",
    nickname: "Claimed",
    claimedByUserId: "delegate@example.com",
    createdAt: "2026-02-22T00:00:01.000Z",
    updatedAt: "2026-02-22T00:00:01.000Z",
  });
});

test("repository gives legacy games default timer state without repairing join codes by default", async () => {
  const { repository, client } = createRepositoryHarness();

  client.seedItem({
    pk: { S: "GAME#game-legacy" },
    sk: { S: "METADATA" },
    entityType: { S: "game" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-legacy",
        leagueId: "league-1",
        seasonId: "season-1",
        sessionId: "session-1",
        status: "scheduled",
        gameStartTs: "2026-02-22T10:00:00.000Z",
      }),
    },
  });

  const game = await repository.getGame("game-legacy");
  assert.equal(game?.thirdLengthMinutes, DEFAULT_THIRD_LENGTH_MINUTES);
  assert.deepEqual(game?.thirds, createDefaultThirdTimerSegments());
  assert.equal(game?.joinCode, buildJoinCodeForGameId("game-legacy"));
  const lookupItem = client.readItem(`JOIN_CODE#${buildJoinCodeForGameId("game-legacy")}`, "METADATA");
  assert.equal(lookupItem ?? null, null);
});

test("repository repairs legacy game join codes with a random usable lookup when requested", async () => {
  const { repository, client } = createRepositoryHarness();

  client.seedItem({
    pk: { S: "GAME#game-legacy" },
    sk: { S: "METADATA" },
    entityType: { S: "game" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-legacy",
        leagueId: "league-1",
        seasonId: "season-1",
        sessionId: "session-1",
        status: "scheduled",
        gameStartTs: "2026-02-22T10:00:00.000Z",
      }),
    },
  });

  const game = await repository.getGame("game-legacy", { repairLegacyJoinCode: true });
  assert.ok(game);
  assert.match(game.joinCode, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  assert.notEqual(game.joinCode, buildJoinCodeForGameId("game-legacy"));
  assert.deepEqual(await repository.getGameByJoinCode(game.joinCode), game);
  const lookupItem = client.readItem(`JOIN_CODE#${game.joinCode}`, "METADATA");
  assert.equal(lookupItem?.entityType?.S, "gameJoinCode");
  assert.deepEqual(JSON.parse(lookupItem?.data?.S ?? "{}"), {
    joinCode: game.joinCode,
    gameId: "game-legacy",
  });
});

test("repository skips legacy game join-code repair when expected scope does not match", async () => {
  const { repository, client } = createRepositoryHarness();
  const fallbackJoinCode = buildJoinCodeForGameId("game-legacy");

  client.seedItem({
    pk: { S: "GAME#game-legacy" },
    sk: { S: "METADATA" },
    entityType: { S: "game" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-legacy",
        leagueId: "league-2",
        seasonId: "season-1",
        sessionId: "session-1",
        status: "scheduled",
        gameStartTs: "2026-02-22T10:00:00.000Z",
      }),
    },
  });

  const game = await repository.getGame("game-legacy", {
    repairLegacyJoinCode: true,
    expectedLeagueId: "league-1",
    expectedSeasonId: "season-1",
  });

  assert.ok(game);
  assert.equal(game.leagueId, "league-2");
  assert.equal(game.joinCode, fallbackJoinCode);
  assert.equal(client.readItem(`JOIN_CODE#${fallbackJoinCode}`, "METADATA") ?? null, null);
  assert.equal(
    JSON.parse(client.readItem("GAME#game-legacy", "METADATA")?.data?.S ?? "{}").joinCode,
    undefined,
  );
});

test("repository repairs legacy game join-code collisions with a usable fallback", async () => {
  const { repository, client } = createRepositoryHarness();
  const claimedJoinCode = buildJoinCodeForGameId("game-legacy");
  const currentGame = await repository.createGame({
    gameId: "game-current",
    joinCode: claimedJoinCode,
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-current",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00.000Z",
  });

  client.seedItem({
    pk: { S: "GAME#game-legacy" },
    sk: { S: "METADATA" },
    entityType: { S: "game" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-legacy",
        leagueId: "league-1",
        seasonId: "season-1",
        sessionId: "session-legacy",
        status: "scheduled",
        gameStartTs: "2026-02-22T11:00:00.000Z",
      }),
    },
  });

  const repairedGame = await repository.getGame("game-legacy", { repairLegacyJoinCode: true });
  assert.ok(repairedGame);
  assert.notEqual(repairedGame.joinCode, claimedJoinCode);
  assert.deepEqual(await repository.getGameByJoinCode(claimedJoinCode), currentGame);
  assert.deepEqual(await repository.getGameByJoinCode(repairedGame.joinCode), repairedGame);

  const storedGame = client.readItem("GAME#game-legacy", "METADATA");
  assert.equal(JSON.parse(storedGame?.data?.S ?? "{}").joinCode, repairedGame.joinCode);
  const repairedLookup = client.readItem(`JOIN_CODE#${repairedGame.joinCode}`, "METADATA");
  assert.deepEqual(JSON.parse(repairedLookup?.data?.S ?? "{}"), {
    joinCode: repairedGame.joinCode,
    gameId: "game-legacy",
  });
});

test("repository repairs missing legacy join codes before game metadata mutations", async () => {
  const { repository, client } = createRepositoryHarness();

  client.seedItem({
    pk: { S: "GAME#game-legacy" },
    sk: { S: "METADATA" },
    entityType: { S: "game" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-legacy",
        leagueId: "league-1",
        seasonId: "season-1",
        sessionId: "session-legacy",
        status: "scheduled",
        gameStartTs: "2026-02-22T10:00:00.000Z",
      }),
    },
  });

  const updatedGame = await repository.updateGame({
    gameId: "game-legacy",
    gameStartTs: "2026-02-22T10:15:00.000Z",
  });
  assert.ok(updatedGame);
  assert.match(updatedGame.joinCode, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  assert.notEqual(updatedGame.joinCode, buildJoinCodeForGameId("game-legacy"));

  const storedGame = client.readItem("GAME#game-legacy", "METADATA");
  assert.equal(JSON.parse(storedGame?.data?.S ?? "{}").joinCode, updatedGame.joinCode);
  const lookupItem = client.readItem(`JOIN_CODE#${updatedGame.joinCode}`, "METADATA");
  assert.deepEqual(JSON.parse(lookupItem?.data?.S ?? "{}"), {
    joinCode: updatedGame.joinCode,
    gameId: "game-legacy",
  });
  assert.deepEqual(await repository.getGameByJoinCode(updatedGame.joinCode), updatedGame);
});

test("repository repairs stored join codes that are missing lookup ownership", async () => {
  const { repository, client } = createRepositoryHarness();

  client.seedItem({
    pk: { S: "GAME#game-legacy" },
    sk: { S: "METADATA" },
    entityType: { S: "game" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-legacy",
        joinCode: "LEGACY23",
        leagueId: "league-1",
        seasonId: "season-1",
        sessionId: "session-legacy",
        status: "scheduled",
        gameStartTs: "2026-02-22T10:00:00.000Z",
      }),
    },
  });

  const repairedGame = await repository.getGame("game-legacy", { repairLegacyJoinCode: true });
  assert.ok(repairedGame);
  assert.equal(repairedGame.joinCode, "LEGACY23");
  const lookupItem = client.readItem("JOIN_CODE#LEGACY23", "METADATA");
  assert.deepEqual(JSON.parse(lookupItem?.data?.S ?? "{}"), {
    joinCode: "LEGACY23",
    gameId: "game-legacy",
  });
  assert.deepEqual(await repository.getGameByJoinCode("LEGACY23"), repairedGame);
});

test("repository does not delete another game's join-code lookup for legacy games", async () => {
  const { repository, client } = createRepositoryHarness();
  const claimedJoinCode = buildJoinCodeForGameId("game-legacy");
  const currentGame = await repository.createGame({
    gameId: "game-current",
    joinCode: claimedJoinCode,
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-current",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00.000Z",
  });

  client.seedItem({
    pk: { S: "GAME#game-legacy" },
    sk: { S: "METADATA" },
    entityType: { S: "game" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-legacy",
        leagueId: "league-1",
        seasonId: "season-1",
        sessionId: "session-legacy",
        status: "scheduled",
        gameStartTs: "2026-02-22T11:00:00.000Z",
      }),
    },
  });

  assert.equal(await repository.deleteGame("game-legacy"), true);
  assert.equal(await repository.getGame("game-legacy"), null);
  assert.deepEqual(await repository.getGameByJoinCode(claimedJoinCode), currentGame);
});

test("repository leaves game and join-code lookup intact if delete sees a join-code race", async () => {
  const { repository, client } = createRepositoryHarness();
  const game = await repository.createGame({
    gameId: "game-delete-race",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    status: "scheduled",
    gameStartTs: "2026-02-22T10:00:00.000Z",
  });

  client.runBeforeNextPut(() => {
    const item = client.readItem(`JOIN_CODE#${game.joinCode}`, "METADATA");
    if (!item?.data?.S) {
      throw new Error("Expected join code lookup item.");
    }

    const data = JSON.parse(item.data.S) as {
      gameId: string;
      joinCode: string;
    };
    item.data.S = JSON.stringify({
      ...data,
      gameId: "game-other",
    });
    item.updatedAt = { S: "2026-02-22T00:01:39.000Z" };
    client.seedItem(item);
  });

  assert.equal(await repository.deleteGame("game-delete-race"), false);
  assert.deepEqual(await repository.getGame("game-delete-race"), game);
  assert.equal(
    JSON.parse(client.readItem(`JOIN_CODE#${game.joinCode}`, "METADATA")?.data?.S ?? "{}").gameId,
    "game-other",
  );
});

test("repository allows join registration for finished games so players can claim profiles", async () => {
  const { repository, client } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "league-1", name: "League", createdByUserId: "admin" });
  const proof = newClaimProof();
  const game = await repository.createGame({
    gameId: "game-finished-join",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  markStoredGameFinished(client, "game-finished-join");

  const joinResult = await repository.joinGameByCode({
    joinCode: game.joinCode,
    playerId: "player-late",
    nickname: "Late",
    claimProof: proof,
  });

  assert(joinResult);
  assert.equal(joinResult.game.status, "finished");
  assert.equal(joinResult.player.playerId, "player-late");
  assert.equal(joinResult.player.claimedByUserId, null);
  const registrations = await repository.listGamePlayers(game.gameId);
  assert.equal(registrations[0]?.registrationRevision, joinResult.link.registrationRevision);
  assert.deepEqual(registrations.map(({ registrationRevision: _revision, ...entry }) => entry), [{
    gameId: game.gameId, playerId: "player-late",
    createdAt: joinResult.link.createdAt, updatedAt: joinResult.link.updatedAt,
  }]);

  const preview = await repository.previewPlayerProof({ ...proof, userId: "late-subject", sessionId: "late-session" });
  const claimed = await repository.claimPlayer({
    playerId: "player-late",
    userId: "late-subject",
    sessionId: "late-session",
    proof: { ...proof, confirmation: preview.confirmation },
  });
  assert.equal(claimed?.claimedByUserId, "late-subject");
});

test("repository rejects join registration if join code lookup changes before write", async () => {
  const { repository, client } = createRepositoryHarness();
  const game = await repository.createGame({
    gameId: "game-join-code-race",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
  });

  client.runBeforeNextPut(() => {
    const item = client.readItem(`JOIN_CODE#${game.joinCode}`, "METADATA");
    if (!item?.data?.S) {
      throw new Error("Expected join code lookup item.");
    }

    const data = JSON.parse(item.data.S) as {
      gameId: string;
    };
    data.gameId = "game-rotated-join-code";
    item.data.S = JSON.stringify(data);
    item.updatedAt = { S: "2026-02-22T00:01:39.000Z" };
    client.seedItem(item);
  });

  await assert.rejects(
    repository.joinGameByCode({
      joinCode: game.joinCode,
      playerId: "player-racy-join",
      nickname: "Racy Join",
    }),
    (error) =>
      error instanceof GameJoinRegistrationError &&
      error.code === "join_state_changed" &&
      error.statusCode === 409,
  );
  assert.equal(await repository.getPlayer("player-racy-join"), null);
  assert.deepEqual(await repository.listGamePlayers(game.gameId), []);
});

test("repository replays existing public join registration after idempotency recording failures", async () => {
  const repository = createRepository();
  const game = await repository.createGame({
    gameId: "game-join-replay",
    joinCode: "REPLAY23",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    status: "live",
    gameStartTs: "2026-02-22T10:00:00.000Z",
  });

  const firstJoin = await repository.joinGameByCode({
    joinCode: game.joinCode,
    playerId: "player-join-replay",
    nickname: "Nia",
  });
  assert.ok(firstJoin);

  const replayedJoin = await repository.joinGameByCode({
    joinCode: game.joinCode,
    playerId: "player-join-replay",
    nickname: "Nia",
  });
  assert.deepEqual(replayedJoin, firstJoin);

  await assert.rejects(
    repository.joinGameByCode({
      joinCode: game.joinCode,
      playerId: "player-join-replay",
      nickname: "Mia",
    }),
    (error) =>
      error instanceof GameJoinRegistrationError &&
      error.code === "join_state_changed",
  );
});

test("repository rethrows non-conditional transaction cancellation when joining by code", async () => {
  const { repository, client } = createRepositoryHarness();
  const game = await repository.createGame({
    gameId: "game-join-cancelled",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
  });

  client.runBeforeNextPut(() => {
    const error = new Error("Join transaction validation failed.");
    (
      error as Error & {
        name: string;
        CancellationReasons: Array<{ Code: string }>;
      }
    ).name = "TransactionCanceledException";
    (
      error as Error & {
        name: string;
        CancellationReasons: Array<{ Code: string }>;
      }
    ).CancellationReasons = [{ Code: "ValidationError" }];
    throw error;
  });

  await assert.rejects(
    repository.joinGameByCode({
      joinCode: game.joinCode,
      playerId: "player-join-cancelled",
      nickname: "Join Cancelled",
    }),
    /Join transaction validation failed/,
  );
  assert.equal(await repository.getPlayer("player-join-cancelled"), null);
  assert.deepEqual(await repository.listGamePlayers(game.gameId), []);
});

test("clock excludes holds, rejects old commands and fences delayed goals across transitions", async () => {
  const stamp = (seconds: number) => new Date(Date.UTC(2026, 1, 22, 0, 0, seconds)).toISOString();
  const clock = new MutableClock(stamp(0));
  const repo = new ThreeFcRepository(new InMemoryDynamoClient(), "threefc_test", clock);
  await setupScoringGame(repo);
  const input = { gameId: "game-1", third: 1 as const };
  const change = (action: "pause" | "resume" | "finish", expectedVersion: number) =>
    repo.changeRunningThird({ ...input, expectedVersion }, action);
  const goal = (eventId: string, version?: number) => repo.createGoal({
    gameId: input.gameId, eventId, actorUserId: "admin", scoringTeamId: "red", concedingTeamId: "blue",
    ownGoal: false, scorerPlayerId: "player-red", assistPlayerIds: [],
    clock: version === undefined ? undefined : { third: 1, version },
  });
  await assert.rejects(change("pause", 0), /before it is started/);
  await repo.startGameThird(input);
  clock.set(stamp(1190));
  assert.equal((await goal("before", 0))?.goal.elapsedSeconds, 1190);
  const paused = (await change("pause", 0))!.thirds[0];
  assert.equal(clockVersion(paused), 1);
  clock.set(stamp(1280));
  assert.equal(activeSeconds(paused, clock.now()), 1190);
  await assert.rejects(goal("held"), /clock changed/);
  await assert.rejects(goal("held-new", 1), /clock changed/);
  await assert.rejects(change("pause", 0), /Timer state changed/);
  const resumed = (await change("resume", 1))!.thirds[0];
  assert.equal(clockVersion(resumed), 2);
  await assert.rejects(change("resume", 1), /Timer state changed/);
  await assert.rejects(change("pause", 0), /Timer state changed/);
  await assert.rejects(repo.finishGameThird(input), /Timer state changed/);
  await assert.rejects(goal("stale", 0), /clock changed/);
  await assert.rejects(goal("legacy"), /clock changed/);
  clock.set(stamp(1290));
  assert.equal((await goal("after", 2))?.goal.displayTime, "20:00");
  clock.set(stamp(1291));
  assert.equal((await goal("extra", 2))?.goal.elapsedSeconds, 1201);
  await change("pause", 2);
  clock.set(stamp(1300));
  const ended = (await change("finish", 3))!.thirds[0];
  assert.equal(ended.holds?.[1].resumedAt, ended.finishedAt);
  assert.equal(activeSeconds(ended, stamp(1300)), 1201);
  assert.equal(activeSeconds(ended, stamp(1100)), 1100);
  assert.equal(validClockHolds(ended), true);
  assert.equal(validClockHolds({ ...ended, holds: ended.holds!.slice().reverse() }), false);
  await repo.startGameThird({ ...input, third: 2 });
  await assert.rejects(goal("late", 2), /clock changed/);
});

test("repository enforces third timer transitions in order", async () => {
  const repository = createRepository();

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
    thirdLengthMinutes: 25,
  });

  await assert.rejects(
    repository.finishGameThird({ gameId: "game-1", third: 1 }),
    /cannot be finished before it is started/,
  );

  const startedFirst = await repository.startGameThird({ gameId: "game-1", third: 1 });
  assert.equal(startedFirst?.status, "live");
  assert.equal(startedFirst?.thirdLengthMinutes, 25);
  assert.equal(startedFirst?.thirds[0].startedAt, "2026-02-22T00:00:01.000Z");
  assert.equal(startedFirst?.thirds[0].finishedAt, null);

  await assert.rejects(
    repository.startGameThird({ gameId: "game-1", third: 1 }),
    /already been started/,
  );
  await assert.rejects(
    repository.startGameThird({ gameId: "game-1", third: 2 }),
    /Third 1 must be finished before another third can start/,
  );

  const finishedFirst = await repository.finishGameThird({ gameId: "game-1", third: 1 });
  assert.equal(finishedFirst?.thirds[0].finishedAt, "2026-02-22T00:00:02.000Z");

  const startedSecond = await repository.startGameThird({ gameId: "game-1", third: 2 });
  assert.equal(startedSecond?.thirds[1].startedAt, "2026-02-22T00:00:03.000Z");
});

test("repository rejects stale timer transition writes without overwriting newer state", async () => {
  const client = new InMemoryDynamoClient();
  const clock = new MutableClock("2026-02-22T00:00:00.000Z");
  const repository = new ThreeFcRepository(client, "threefc_test", clock);

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
  });

  client.runBeforeNextPut(() => {
    const item = client.readItem("GAME#game-1", "METADATA");
    if (!item?.data?.S) {
      throw new Error("Expected seeded game item.");
    }
    const data = JSON.parse(item.data.S) as {
      status: "scheduled" | "live" | "finished";
      thirds: Array<{ third: number; startedAt: string | null; finishedAt: string | null }>;
    };
    data.status = "live";
    data.thirds[0].startedAt = "2026-02-22T00:01:29.000Z";
    item.data.S = JSON.stringify(data);
    item.updatedAt = { S: "2026-02-22T00:01:39.000Z" };
    client.seedItem(item);
  });

  await assert.rejects(
    repository.startGameThird({ gameId: "game-1", third: 1 }),
    /Timer state changed while applying this transition/,
  );
  clock.set("2026-02-22T00:02:30.000Z"); // after the other scorer started, before the racing finish
  const externallyStarted = await repository.getGame("game-1");
  assert.equal(externallyStarted?.thirds[0].startedAt, "2026-02-22T00:01:29.000Z");

  client.runBeforeNextPut(() => {
    const item = client.readItem("GAME#game-1", "METADATA");
    if (!item?.data?.S) {
      throw new Error("Expected seeded game item.");
    }
    const data = JSON.parse(item.data.S) as {
      thirds: Array<{ third: number; startedAt: string | null; finishedAt: string | null }>;
    };
    data.thirds[0].finishedAt = "2026-02-22T00:02:39.000Z";
    item.data.S = JSON.stringify(data);
    item.updatedAt = { S: "2026-02-22T00:02:39.000Z" };
    client.seedItem(item);
  });

  await assert.rejects(
    repository.finishGameThird({ gameId: "game-1", third: 1 }),
    /Timer state changed while applying this transition/,
  );
  const externallyFinished = await repository.getGame("game-1");
  assert.equal(externallyFinished?.thirds[0].finishedAt, "2026-02-22T00:02:39.000Z");
});

test("timer display formatting switches to stoppage after nominal length", () => {
  assert.deepEqual(formatThirdDisplayTime(1199, 20), {
    displayTime: "19:59",
    phase: "regulation",
    elapsedSeconds: 1199,
    stoppageSeconds: 0,
    stoppageMinute: null,
  });
  assert.deepEqual(formatThirdDisplayTime(1200, 20), {
    displayTime: "20:00",
    phase: "regulation",
    elapsedSeconds: 1200,
    stoppageSeconds: 0,
    stoppageMinute: null,
  });
  assert.deepEqual(formatThirdDisplayTime(1201, 20), {
    displayTime: "20+01",
    phase: "stoppage",
    elapsedSeconds: 1201,
    stoppageSeconds: 1,
    stoppageMinute: 1,
  });
  assert.deepEqual(formatThirdDisplayTime(1260, 20), {
    displayTime: "20+02",
    phase: "stoppage",
    elapsedSeconds: 1260,
    stoppageSeconds: 60,
    stoppageMinute: 2,
  });
});

test("repository locks third length after timer starts and rejects finished games", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
  });

  const rescheduled = await repository.updateGame({
    gameId: "game-1",
    thirdLengthMinutes: 30,
  });
  assert.equal(rescheduled?.thirdLengthMinutes, 30);

  await repository.startGameThird({ gameId: "game-1", third: 1 });
  await assert.rejects(
    repository.updateGame({
      gameId: "game-1",
      status: "scheduled",
    }),
    /Game status cannot be set back to scheduled after a third has started/,
  );
  await assert.rejects(
    repository.updateGame({
      gameId: "game-1",
      thirdLengthMinutes: 20,
    }),
    /Third length cannot be changed after a third has started/,
  );

  await assert.rejects(
    repository.updateGame({
      gameId: "game-1",
      status: "finished",
    }),
    /Use POST \/v1\/games\/\{gameId\}\/finish/,
  );

  await repository.createGame({
    gameId: "game-finished",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T11:00:00Z",
  });
  markStoredGameFinished(client, "game-finished");
  await assert.rejects(
    repository.finishGameThird({ gameId: "game-finished", third: 1 }),
    /Cannot finish a third after the game is finished/,
  );
});

test("repository rejects third length changes on finished games even before timer starts", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  markStoredGameFinished(client, "game-1");

  await assert.rejects(
    repository.updateGame({
      gameId: "game-1",
      thirdLengthMinutes: 30,
    }),
    /Third length cannot be changed after the game is finished/,
  );
});

test("repository blocks deleting season or league while descendants exist", async () => {
  const repository = createRepository();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createSession({
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });

  await assert.rejects(
    repository.deleteSeason("season-1"),
    /Cannot delete season with existing games/,
  );

  await assert.rejects(
    repository.deleteLeague("league-1"),
    /Cannot delete league with existing seasons/,
  );
});

test("repository scoped season delete blocks owned legacy sessions without games", async () => {
  const repository = createRepository();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createSession({
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });

  await assert.rejects(
    repository.deleteSeason("season-1", { leagueId: "league-1" }),
    /Cannot delete season with existing games/,
  );
});

test("repository scoped season delete blocks owned provenance-less legacy sessions without games", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  client.seedItem({
    pk: { S: "SEASON#season-1" },
    sk: { S: "SESSION#20260222" },
    entityType: { S: "session" },
    createdAt: { S: "2026-02-22T10:00:00.000Z" },
    updatedAt: { S: "2026-02-22T10:00:00.000Z" },
    data: {
      S: JSON.stringify({
        seasonId: "season-1",
        sessionId: "20260222",
        sessionDate: "2026-02-22",
      }),
    },
  });
  client.seedItem({
    pk: { S: "SESSION#20260222" },
    sk: { S: "METADATA" },
    entityType: { S: "session" },
    createdAt: { S: "2026-02-22T10:00:00.000Z" },
    updatedAt: { S: "2026-02-22T10:00:00.000Z" },
    data: {
      S: JSON.stringify({
        seasonId: "season-1",
        sessionId: "20260222",
        sessionDate: "2026-02-22",
      }),
    },
  });

  await assert.rejects(
    repository.deleteSeason("season-1", { leagueId: "league-1" }),
    /Cannot delete season with existing games/,
  );
  assert.ok(client.readItem("LEAGUE#league-1", "SEASON#season-1"));
  assert.ok(client.readItem("SEASON#season-1", "SESSION#20260222"));
  assert.ok(client.readItem("SESSION#20260222", "METADATA"));
});

test("repository scoped session creation touches season metadata to serialize deletion", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  const before = client.readItem("LEAGUE#league-1", "SEASON#season-1");
  assert.ok(before);

  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });

  const after = client.readItem("LEAGUE#league-1", "SEASON#season-1");
  assert.ok(after);
  assert.notEqual(after.updatedAt?.S, before.updatedAt?.S);
  assert.ok(client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#20260222"));
  assert.equal(
    JSON.parse(client.readItem("SEASON#season-1", "SESSION#20260222")?.data?.S ?? "{}").leagueId,
    "league-1",
  );
  assert.equal(
    JSON.parse(client.readItem("SESSION#20260222", "METADATA")?.data?.S ?? "{}").leagueId,
    "league-1",
  );
});

test("repository scoped session creation skips legacy compatibility rows when global mirror belongs to another league", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "League One Season",
  });
  await repository.createLeague({
    leagueId: "league-2",
    name: "League Two",
    createdByUserId: "other@example.com",
  });
  await repository.createSeason({
    leagueId: "league-2",
    seasonId: "season-1",
    name: "League Two Season",
  });
  // Reproduce a pre-hardening global mirror replacement explicitly. New
  // creation preserves the first owner and cannot manufacture this old state.
  const oldMirror = client.readItem("LEAGUE#league-2", "SEASON#season-1")!;
  client.seedItem({ ...oldMirror, pk: { S: "SEASON#season-1" }, sk: { S: "METADATA" } });

  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });

  assert.ok(client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#20260222"));
  assert.equal(client.readItem("SEASON#season-1", "SESSION#20260222"), undefined);
  assert.equal(client.readItem("SESSION#20260222", "METADATA"), undefined);
});

test("repository scoped session creation aborts compatibility writes if global mirror changes", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "League One Season",
  });
  client.runBeforeNextPut(() => {
    const globalSeason = client.readItem("SEASON#season-1", "METADATA");
    assert.ok(globalSeason);
    globalSeason.updatedAt = { S: "2026-02-23T00:00:00.000Z" };
    globalSeason.data = {
      S: JSON.stringify({
        leagueId: "league-2",
        seasonId: "season-1",
        name: "League Two Season",
        slug: null,
        startsOn: null,
        endsOn: null,
      }),
    };
    client.seedItem(globalSeason);
  });

  await assert.rejects(
    repository.createSession({
      leagueId: "league-1",
      seasonId: "season-1",
      sessionId: "20260222",
      sessionDate: "2026-02-22",
    }),
    /Season season-1 changed before the session could be created/,
  );
  assert.equal(client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#20260222"), undefined);
  assert.equal(client.readItem("SEASON#season-1", "SESSION#20260222"), undefined);
  assert.equal(client.readItem("SESSION#20260222", "METADATA"), undefined);
});

test("repository scoped session creation leaves foreign legacy session compatibility rows untouched", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "League One Season",
  });
  await repository.createLeague({
    leagueId: "league-2",
    name: "League Two",
    createdByUserId: "other@example.com",
  });
  await repository.createSeason({
    leagueId: "league-2",
    seasonId: "season-1",
    name: "League Two Season",
  });
  // Reproduce a pre-hardening global mirror replacement explicitly. New
  // creation preserves the first owner and cannot manufacture this old state.
  const oldMirror = client.readItem("LEAGUE#league-2", "SEASON#season-1")!;
  client.seedItem({ ...oldMirror, pk: { S: "SEASON#season-1" }, sk: { S: "METADATA" } });
  await repository.createSession({
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-23",
  });

  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });

  assert.equal(
    JSON.parse(client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#20260222")?.data?.S ?? "{}").leagueId,
    "league-1",
  );
  assert.deepEqual(
    JSON.parse(client.readItem("SEASON#season-1", "SESSION#20260222")?.data?.S ?? "{}"),
    {
      leagueId: "league-2",
      seasonId: "season-1",
      sessionId: "20260222",
      sessionDate: "2026-02-23",
    },
  );
  assert.deepEqual(
    JSON.parse(client.readItem("SESSION#20260222", "METADATA")?.data?.S ?? "{}"),
    {
      leagueId: "league-2",
      seasonId: "season-1",
      sessionId: "20260222",
      sessionDate: "2026-02-23",
    },
  );
});

test("repository scoped session-game linking touches session metadata to serialize cleanup", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });
  const before = client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#20260222");
  assert.ok(before);

  await repository.createSessionGame({
    sessionId: "20260222",
    gameId: "game-1",
    gameStartTs: "2026-02-22T10:00:00Z",
    leagueId: "league-1",
    seasonId: "season-1",
  });

  const after = client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#20260222");
  assert.ok(after);
  assert.notEqual(after.updatedAt?.S, before.updatedAt?.S);
});

test("repository recovery session linking rejects games deleted before commit", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createSession({
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    sessionDate: "2026-02-22",
  });
  await repository.createGame({
    gameId: "game-1",
    joinCode: "ABCD2345",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "20260222",
    gameStartTs: "2026-02-22T10:00:00Z",
    linkSession: false,
  });
  client.runBeforeNextPut(() => {
    client.deleteItem("GAME#game-1", "METADATA");
  });

  await assert.rejects(
    repository.createSessionGame({
      sessionId: "20260222",
      gameId: "game-1",
      gameStartTs: "2026-02-22T10:00:00Z",
      leagueId: "league-1",
      seasonId: "season-1",
      requireExistingGame: true,
    }),
    /Game game-1 changed before the session could be linked/,
  );
  assert.equal(client.readItem("SESSION#20260222", "GAME#2026-02-22T10:00:00Z#game-1"), undefined);
});

test("repository scoped season delete rejects sessions created after descendant checks", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  client.runBeforeNextPut(() => {
    touchStoredLeagueSeason(client, {
      leagueId: "league-1",
      seasonId: "season-1",
      updatedAt: "2026-02-22T10:03:00.000Z",
    });
    client.seedItem({
      pk: { S: "LEAGUE#league-1" },
      sk: { S: "SEASON#season-1#SESSION#late-session" },
      entityType: { S: "session" },
      createdAt: { S: "2026-02-22T10:03:00.000Z" },
      updatedAt: { S: "2026-02-22T10:03:00.000Z" },
      data: {
        S: JSON.stringify({
          leagueId: "league-1",
          seasonId: "season-1",
          sessionId: "late-session",
          sessionDate: "2026-02-22",
        }),
      },
    });
  });

  await assert.rejects(
    repository.deleteSeason("season-1", { leagueId: "league-1" }),
    /Cannot delete season with existing games/,
  );
  assert.ok(client.readItem("LEAGUE#league-1", "SEASON#season-1"));
  assert.ok(client.readItem("LEAGUE#league-1", "SEASON#season-1#SESSION#late-session"));
});

test("repository scoped season delete uses consistent descendant reads", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });

  const deleted = await repository.deleteSeason("season-1", { leagueId: "league-1" });

  assert.equal(deleted, true);
  assert.ok(
    client
      .readQueries()
      .some(
        (query) =>
          query.pk === "LEAGUE#league-1" &&
          query.skPrefix === "SEASON#season-1#SESSION#" &&
          query.consistentRead === true,
      ),
  );
  assert.ok(
    client
      .readQueries()
      .some(
        (query) =>
          query.pk === "SEASON#season-1" &&
          query.skPrefix === "SESSION#" &&
          query.consistentRead === true,
      ),
  );
  assert.ok(
    client.getItemRequests.some(
      (request) =>
        request.pk === "LEAGUE#league-1" &&
        request.sk === "SEASON#season-1" &&
        request.consistentRead === true,
    ),
  );
});

test("repository scoped season delete conditionally preserves a replaced global mirror", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createTeam({
    seasonId: "season-1",
    teamId: "red",
    name: "Legacy Red",
    color: "#ff0000",
  });

  client.runBeforeNextPut(() => {
    const item = client.readItem("SEASON#season-1", "METADATA");
    assert.ok(item);
    const data = JSON.parse(item.data?.S ?? "{}") as Record<string, unknown>;
    item.updatedAt = { S: "2026-02-22T10:05:00.000Z" };
    item.data = {
      S: JSON.stringify({
        ...data,
        leagueId: "league-2",
      }),
    };
    client.seedItem(item);
  });

  await assert.rejects(
    repository.deleteSeason("season-1", { leagueId: "league-1" }),
    /Cannot delete season with existing games/,
  );
  assert.ok(client.readItem("LEAGUE#league-1", "SEASON#season-1"));
  assert.equal(
    JSON.parse(client.readItem("SEASON#season-1", "METADATA")?.data?.S ?? "{}").leagueId,
    "league-2",
  );
  assert.ok(client.readItem("SEASON#season-1", "TEAM#red"));
});

test("repository scoped season delete removes scoped season teams", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createTeam({
    leagueId: "league-1",
    seasonId: "season-1",
    teamId: "red",
    name: "Red",
    color: "#ff0000",
  });
  await repository.createTeam({
    leagueId: "league-1",
    seasonId: "season-1",
    teamId: "blue",
    name: "Blue",
    color: "#0000ff",
  });

  const deleted = await repository.deleteSeason("season-1", { leagueId: "league-1" });

  assert.equal(deleted, true);
  assert.equal(client.readItem("LEAGUE#league-1", "SEASON#season-1#TEAM#red"), undefined);
  assert.equal(client.readItem("LEAGUE#league-1", "SEASON#season-1#TEAM#blue"), undefined);
});

test("repository scoped season delete removes owned legacy season team templates", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "Three FC",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "Season One",
  });
  await repository.createTeam({
    seasonId: "season-1",
    teamId: "red",
    name: "Legacy Red",
    color: "#ff0000",
  });
  await repository.createTeam({
    seasonId: "season-1",
    teamId: "blue",
    name: "Legacy Blue",
    color: "#0000ff",
  });

  const deleted = await repository.deleteSeason("season-1", { leagueId: "league-1" });

  assert.equal(deleted, true);
  assert.equal(client.readItem("SEASON#season-1", "TEAM#red"), undefined);
  assert.equal(client.readItem("SEASON#season-1", "TEAM#blue"), undefined);
});

test("repository scoped season delete removes row-attributed legacy templates after mirror replacement", async () => {
  const { repository, client } = createRepositoryHarness();

  await repository.createLeague({
    leagueId: "league-1",
    name: "League One",
    createdByUserId: "admin@example.com",
  });
  await repository.createSeason({
    leagueId: "league-1",
    seasonId: "season-1",
    name: "League One Season",
  });
  await repository.createTeam({
    seasonId: "season-1",
    teamId: "red",
    name: "Legacy Red",
    color: "#ff0000",
  });
  await repository.createTeam({
    seasonId: "season-1",
    teamId: "blue",
    name: "Legacy Blue",
    color: "#0000ff",
  });
  await repository.createLeague({
    leagueId: "league-2",
    name: "League Two",
    createdByUserId: "other@example.com",
  });
  await repository.createSeason({
    leagueId: "league-2",
    seasonId: "season-1",
    name: "League Two Season",
  });
  // Reproduce a pre-hardening global mirror replacement explicitly. New
  // creation preserves the first owner and cannot manufacture this old state.
  const oldMirror = client.readItem("LEAGUE#league-2", "SEASON#season-1")!;
  client.seedItem({ ...oldMirror, pk: { S: "SEASON#season-1" }, sk: { S: "METADATA" } });

  const deleted = await repository.deleteSeason("season-1", { leagueId: "league-1" });

  assert.equal(deleted, true);
  assert.equal(client.readItem("LEAGUE#league-1", "SEASON#season-1"), undefined);
  assert.equal(client.readItem("SEASON#season-1", "TEAM#red"), undefined);
  assert.equal(client.readItem("SEASON#season-1", "TEAM#blue"), undefined);
  assert.equal(
    JSON.parse(client.readItem("SEASON#season-1", "METADATA")?.data?.S ?? "{}").leagueId,
    "league-2",
  );
});

test("repository supports idempotency record create/get semantics", async () => {
  const { repository, client } = createRepositoryHarness();

  const created = await repository.createIdempotencyRecord({
    scope: "admin@example.com:POST:/v1/leagues",
    key: "create-league-1",
    requestHash: "hash-1",
    responseStatusCode: 201,
    responseBody: JSON.stringify({ leagueId: "league-1" }),
  });

  const duplicate = await repository.createIdempotencyRecord({
    scope: "admin@example.com:POST:/v1/leagues",
    key: "create-league-1",
    requestHash: "hash-1",
    responseStatusCode: 201,
    responseBody: JSON.stringify({ leagueId: "league-1" }),
  });

  client.getItemRequests.length = 0;
  const record = await repository.getIdempotencyRecord(
    "admin@example.com:POST:/v1/leagues",
    "create-league-1",
  );

  assert.equal(created, true);
  assert.equal(duplicate, false);
  assert.equal(record?.requestHash, "hash-1");
  assert.equal(record?.responseStatusCode, 201);
  assert.equal(record?.responseBody, JSON.stringify({ leagueId: "league-1" }));
  assert.deepEqual(
    client.getItemRequests.map((request) => request.consistentRead),
    [true],
  );
});

test("repository completes an existing idempotency reservation", async () => {
  const { repository } = createRepositoryHarness();
  const pendingBody = JSON.stringify({ idempotencyState: "pending" });

  const reserved = await repository.createIdempotencyRecord({
    scope: "admin@example.com:POST:/v1/leagues/league-1/organiser-invites",
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 202,
    responseBody: pendingBody,
  });

  const completed = await repository.completeIdempotencyRecord({
    scope: "admin@example.com:POST:/v1/leagues/league-1/organiser-invites",
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 201,
    responseBody: JSON.stringify({ inviteCode: "ABCD2345" }),
    expectedResponseStatusCode: 202,
    expectedResponseBody: pendingBody,
  });

  const mismatched = await repository.completeIdempotencyRecord({
    scope: "admin@example.com:POST:/v1/leagues/league-1/organiser-invites",
    key: "invite-email-1",
    requestHash: "different-hash",
    responseStatusCode: 201,
    responseBody: JSON.stringify({ inviteCode: "EFGH2345" }),
    expectedResponseStatusCode: 202,
    expectedResponseBody: pendingBody,
  });

  const record = await repository.getIdempotencyRecord(
    "admin@example.com:POST:/v1/leagues/league-1/organiser-invites",
    "invite-email-1",
  );

  assert.equal(reserved, true);
  assert.equal(completed, true);
  assert.equal(mismatched, false);
  assert.equal(record?.requestHash, "hash-1");
  assert.equal(record?.responseStatusCode, 201);
  assert.equal(record?.responseBody, JSON.stringify({ inviteCode: "ABCD2345" }));
});

test("repository deletes an existing idempotency reservation by matching request hash", async () => {
  const { repository } = createRepositoryHarness();
  const pendingBody = JSON.stringify({ idempotencyState: "pending" });

  const reserved = await repository.createIdempotencyRecord({
    scope: "admin@example.com:POST:/v1/leagues/league-1/organiser-invites",
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 202,
    responseBody: pendingBody,
  });

  const mismatched = await repository.deleteIdempotencyRecord({
    scope: "admin@example.com:POST:/v1/leagues/league-1/organiser-invites",
    key: "invite-email-1",
    requestHash: "different-hash",
    responseStatusCode: 202,
    responseBody: pendingBody,
  });

  const deleted = await repository.deleteIdempotencyRecord({
    scope: "admin@example.com:POST:/v1/leagues/league-1/organiser-invites",
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 202,
    responseBody: pendingBody,
  });

  const missing = await repository.deleteIdempotencyRecord({
    scope: "admin@example.com:POST:/v1/leagues/league-1/organiser-invites",
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 202,
    responseBody: pendingBody,
  });

  const record = await repository.getIdempotencyRecord(
    "admin@example.com:POST:/v1/leagues/league-1/organiser-invites",
    "invite-email-1",
  );

  assert.equal(reserved, true);
  assert.equal(mismatched, false);
  assert.equal(deleted, true);
  assert.equal(missing, false);
  assert.equal(record, null);
});

test("repository does not delete an idempotency record that changed after it was read", async () => {
  const { repository } = createRepositoryHarness();
  const scope = "admin@example.com:POST:/v1/leagues/league-1/organiser-invites";
  const pendingBody = JSON.stringify({ idempotencyState: "pending" });
  const completedBody = JSON.stringify({ inviteCode: "ABCD2345" });

  const reserved = await repository.createIdempotencyRecord({
    scope,
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 202,
    responseBody: pendingBody,
  });
  const pendingRecord = await repository.getIdempotencyRecord(scope, "invite-email-1");
  const completed = await repository.completeIdempotencyRecord({
    scope,
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 201,
    responseBody: completedBody,
    expectedResponseStatusCode: 202,
    expectedResponseBody: pendingBody,
  });

  const deleted = await repository.deleteIdempotencyRecord({
    scope,
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 202,
    responseBody: pendingBody,
    updatedAt: pendingRecord?.updatedAt,
  });
  const record = await repository.getIdempotencyRecord(scope, "invite-email-1");

  assert.equal(reserved, true);
  assert(pendingRecord);
  assert.equal(completed, true);
  assert.equal(deleted, false);
  assert.equal(record?.responseStatusCode, 201);
  assert.equal(record?.responseBody, completedBody);
});

test("repository does not complete an idempotency reservation that changed after it was read", async () => {
  const { repository } = createRepositoryHarness();
  const scope = "admin@example.com:POST:/v1/leagues/league-1/organiser-invites";
  const firstPendingBody = JSON.stringify({
    idempotencyState: "pending",
    reservationId: "reservation-a",
  });
  const replacementPendingBody = JSON.stringify({
    idempotencyState: "pending",
    reservationId: "reservation-b",
  });

  const firstReserved = await repository.createIdempotencyRecord({
    scope,
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 202,
    responseBody: firstPendingBody,
  });
  const firstDeleted = await repository.deleteIdempotencyRecord({
    scope,
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 202,
    responseBody: firstPendingBody,
  });
  const replacementReserved = await repository.createIdempotencyRecord({
    scope,
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 202,
    responseBody: replacementPendingBody,
  });

  const staleCompleted = await repository.completeIdempotencyRecord({
    scope,
    key: "invite-email-1",
    requestHash: "hash-1",
    responseStatusCode: 201,
    responseBody: JSON.stringify({ inviteCode: "ABCD2345" }),
    expectedResponseStatusCode: 202,
    expectedResponseBody: firstPendingBody,
  });
  const record = await repository.getIdempotencyRecord(scope, "invite-email-1");

  assert.equal(firstReserved, true);
  assert.equal(firstDeleted, true);
  assert.equal(replacementReserved, true);
  assert.equal(staleCompleted, false);
  assert.equal(record?.responseStatusCode, 202);
  assert.equal(record?.responseBody, replacementPendingBody);
});

async function setupScoringGame(repository: ThreeFcRepository): Promise<void> {
  await repository.createGame({
    gameId: "game-1",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00Z",
  });
  for (const team of [
    { teamId: "red" as const, name: "Red" },
    { teamId: "blue" as const, name: "Blue" },
    { teamId: "yellow" as const, name: "Yellow" },
  ]) {
    await repository.createGameTeamOverride({
      gameId: "game-1",
      teamId: team.teamId,
      name: team.name,
      color: null,
    });
  }
  for (const player of [
    { playerId: "player-red", nickname: "Red Player", teamId: "red" as const },
    { playerId: "player-blue", nickname: "Blue Player", teamId: "blue" as const },
    { playerId: "player-yellow", nickname: "Yellow Player", teamId: "yellow" as const },
  ]) {
    await repository.createPlayer({
      playerId: player.playerId,
      nickname: player.nickname,
    });
    await repository.assignRosterPlayer({
      gameId: "game-1",
      teamId: player.teamId,
      playerId: player.playerId,
    });
  }
}

async function completeAllThirds(repository: ThreeFcRepository, input: { firstThirdStarted?: boolean } = {}): Promise<void> {
  for (const third of [1, 2, 3] as const) {
    if (!(input.firstThirdStarted && third === 1)) {
      await repository.startGameThird({ gameId: "game-1", third });
    }
    await repository.finishGameThird({ gameId: "game-1", third });
  }
}

test("canonical scoring selections map to original registrations and preserve correction and undo targets", async () => {
  const { client, repository } = createRepositoryHarness();
  await setupScoringGame(repository);
  const now = "2026-09-11T00:00:00Z";
  for (const colour of ["red", "blue"]) {
    const original = `player-${colour}`, retained = `retained-${colour}`;
    await repository.createPlayer({ playerId: retained, nickname: `Retained ${colour}` });
    const base = { identityVersion: 1, writeVersion: "combined", displayName: `Retained ${colour}`, formerNames: [] };
    client.seedItem(identityItem(`PLAYER#${original}`, "IDENTITY", "playerIdentity",
      { ...base, playerId: original, rootId: retained, members: [] }, now));
    client.seedItem(identityItem(`PLAYER#${retained}`, "IDENTITY", "playerIdentity",
      { ...base, playerId: retained, rootId: retained, members: [retained, original] }, now));
  }
  const rosterBefore = await repository.listGameRoster("game-1");
  await repository.startGameThird({ gameId: "game-1", third: 1 });
  const goal = await repository.createGoal({ gameId: "game-1", eventId: "canonical-goal", actorUserId: "organiser",
    scoringTeamId: "red", concedingTeamId: "blue", ownGoal: false,
    scorerPlayerId: "retained-red", assistPlayerIds: ["retained-blue"] });
  assert.equal(goal?.goal.scorerPlayerId, "player-red");
  assert.deepEqual(goal?.goal.assistPlayerIds, ["player-blue"]);
  await assert.rejects(repository.createGoal({ gameId: "game-1", eventId: "duplicate-alias-assist", actorUserId: "organiser",
    scoringTeamId: "red", concedingTeamId: "blue", ownGoal: false,
    scorerPlayerId: "retained-red", assistPlayerIds: ["retained-blue", "player-blue"] }), /unique/);
  const request = { gameId: "game-1", eventId: "canonical-goal", actorUserId: "organiser",
    scoringTeamId: null, concedingTeamId: "red" as const, ownGoal: true,
    scorerPlayerId: "retained-red", assistPlayerIds: [], operationId: "canonical-correction", operationRequestHash: "original-request" };
  const corrected = await repository.updateGoal(request);
  assert.equal(corrected?.goal.scorerPlayerId, "player-red");
  assert.equal(corrected?.goal.scoringTeamId, null);
  assert.equal(corrected?.scoreboard.teams.find(team => team.teamId === "red")?.scored, 0);
  assert.equal(corrected?.scoreboard.teams.find(team => team.teamId === "red")?.conceded, 1);
  assert.deepEqual(await repository.updateGoal(request), corrected);
  await repository.undoLastGoal({ gameId: "game-1", actorUserId: "organiser", expectedEventId: "canonical-goal" });
  assert.deepEqual(await repository.listGoalEvents("game-1"), []);
  assert.deepEqual(await repository.listGameRoster("game-1"), rosterBefore);
});

test("goal correction fences every selected game registration against concurrent removal", async () => {
  const { client, repository } = createRepositoryHarness();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });
  await repository.createGoal({ gameId: "game-1", eventId: "registration-race", actorUserId: "organiser",
    scoringTeamId: "red", concedingTeamId: "blue", ownGoal: false,
    scorerPlayerId: "player-red", assistPlayerIds: [] });
  client.runBeforeNextPut(() => client.deleteItem("GAME#game-1", "PLAYER#player-red"));
  await assert.rejects(repository.updateGoal({ gameId: "game-1", eventId: "registration-race", actorUserId: "organiser",
    scoringTeamId: null, concedingTeamId: "red", ownGoal: true,
    scorerPlayerId: "player-red", assistPlayerIds: [], operationId: "registration-race-correction",
    operationRequestHash: "registration-race-correction-hash" }),
  (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "goal_state_changed"));
  const [goal] = await repository.listGoalEvents("game-1");
  assert(goal);
  assert.equal(goal.scoringTeamId, "red");
  assert.equal(goal.concedingTeamId, "blue");
});

test("goal creation fences selected registrations without partial score or audit writes", async () => {
  const { client, repository } = createRepositoryHarness();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });
  const teamsBefore = await repository.listTeamsForGame("game-1");
  client.runBeforeNextPut(() => client.deleteItem("GAME#game-1", "PLAYER#player-red"));
  await assert.rejects(repository.createGoal({ gameId: "game-1", eventId: "creation-registration-race", actorUserId: "organiser",
    scoringTeamId: "red", concedingTeamId: "blue", ownGoal: false,
    scorerPlayerId: "player-red", assistPlayerIds: ["player-yellow"] }),
  (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "scoreboard_state_changed"));
  assert.deepEqual(await repository.listGoalEvents("game-1"), []);
  assert.deepEqual(await repository.listGoalAuditEntries("game-1"), []);
  assert.deepEqual(await repository.listTeamsForGame("game-1"), teamsBefore);
});

test("repository finishes a game with deterministic clear-winner result", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-finish-1",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });
  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-finish-2",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "yellow",
    concedingTeamId: "blue",
    scorerPlayerId: "player-yellow",
    assistPlayerIds: [],
    ownGoal: false,
  });
  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-finish-3",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "yellow",
    concedingTeamId: "red",
    scorerPlayerId: "player-yellow",
    assistPlayerIds: [],
    ownGoal: false,
  });
  await completeAllThirds(repository, { firstThirdStarted: true });

  const finished = await repository.finishGame({ gameId: "game-1" });

  assert.ok(finished);
  assert.equal(finished.status, "finished");
  assert.match(finished.finishedAt ?? "", /^2026-02-22T00:00:\d{2}\.000Z$/);
  assert.equal(finished.result?.winnerTeamId, "yellow");
  assert.equal(finished.result?.outcome, "win");
  assert.equal(finished.result?.comparator, "fewest_conceded_then_most_scored");
  assert.deepEqual(
    finished.result?.teams.map((team) => ({
      teamId: team.teamId,
      scored: team.scored,
      conceded: team.conceded,
      rank: team.rank,
      outcome: team.outcome,
    })),
    [
      { teamId: "yellow", scored: 2, conceded: 0, rank: 1, outcome: "win" },
      { teamId: "red", scored: 1, conceded: 1, rank: 2, outcome: "loss" },
      { teamId: "blue", scored: 0, conceded: 2, rank: 3, outcome: "loss" },
    ],
  );
  assert.deepEqual(await repository.finishGame({ gameId: "game-1" }), finished);
});

test("repository finishes a game with full draw result", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await completeAllThirds(repository);

  const finished = await repository.finishGame({ gameId: "game-1" });

  assert.ok(finished);
  assert.equal(finished.status, "finished");
  assert.equal(finished.result?.winnerTeamId, null);
  assert.equal(finished.result?.outcome, "draw");
  assert.deepEqual(
    finished.result?.teams.map((team) => ({
      teamId: team.teamId,
      scored: team.scored,
      conceded: team.conceded,
      rank: team.rank,
      outcome: team.outcome,
    })),
    [
      { teamId: "red", scored: 0, conceded: 0, rank: 1, outcome: "draw" },
      { teamId: "blue", scored: 0, conceded: 0, rank: 1, outcome: "draw" },
      { teamId: "yellow", scored: 0, conceded: 0, rank: 1, outcome: "draw" },
    ],
  );
});

test("repository normalizes persisted game results to contract-safe values", async () => {
  const { repository, client } = createRepositoryHarness();
  await repository.createGame({
    gameId: "game-result-normalize",
    leagueId: "league-1",
    seasonId: "season-1",
    sessionId: "session-1",
    gameStartTs: "2026-02-22T10:00:00.000Z",
  });

  const item = client.readItem("GAME#game-result-normalize", "METADATA");
  if (!item?.data?.S) {
    throw new Error("Expected seeded game item.");
  }

  const data = JSON.parse(item.data.S) as {
    status: "scheduled" | "live" | "finished";
    finishedAt: string | null;
    result: unknown;
  };
  data.status = "finished";
  data.finishedAt = "not-a-date";
  data.result = {
    winnerTeamId: "red",
    outcome: "draw",
    comparator: "fewest_conceded_then_most_scored",
    computedAt: "2026-02-22T00:01:39.000Z",
    teams: [
      {
        teamId: "red",
        name: "Red",
        color: "#d83b36",
        scored: 1,
        conceded: 0,
        rank: 0,
        outcome: "draw",
      },
      {
        teamId: "blue",
        name: "Blue",
        color: "#2364d2",
        scored: 0,
        conceded: 1,
        rank: 2,
        outcome: "loss",
      },
      {
        teamId: "yellow",
        name: "Yellow",
        color: "#e0a612",
        scored: 0,
        conceded: 0,
        rank: 2,
        outcome: "loss",
      },
    ],
  };
  const validResultPayload = data.result as Record<string, unknown>;
  item.data.S = JSON.stringify(data);
  item.updatedAt = { S: "2026-02-22T00:01:39.000Z" };
  client.seedItem(item);

  const normalized = await repository.getGame("game-result-normalize");
  assert.equal(normalized?.finishedAt, null);
  assert.equal(normalized?.result?.outcome, "win");
  assert.equal(normalized?.result?.teams[0]?.rank, 1);

  data.result = {
    ...validResultPayload,
    teams: [
      {
        teamId: "red",
        name: "Red",
        color: "#d83b36",
        scored: 0,
        conceded: 0,
        rank: 1,
        outcome: "draw",
      },
    ],
  };
  item.data.S = JSON.stringify(data);
  client.seedItem(item);

  const incompleteResult = await repository.getGame("game-result-normalize");
  assert.equal(incompleteResult?.result, null);

  data.result = {
    ...validResultPayload,
    computedAt: "not-a-date",
  };
  item.data.S = JSON.stringify(data);
  client.seedItem(item);

  const invalidResult = await repository.getGame("game-result-normalize");
  assert.equal(invalidResult?.result, null);
});

test("repository rejects finish until all thirds are completed", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);

  await assert.rejects(
    repository.finishGame({ gameId: "game-1" }),
    /All three thirds must be started and finished/,
  );

  await repository.startGameThird({ gameId: "game-1", third: 1 });
  await repository.finishGameThird({ gameId: "game-1", third: 1 });

  await assert.rejects(
    repository.finishGame({ gameId: "game-1" }),
    /All three thirds must be started and finished/,
  );
});

test("repository backfills legacy finished games without completed thirds", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  const item = client.readItem("GAME#game-1", "METADATA");
  assert.ok(item);
  const rawData = item.data?.S;
  if (typeof rawData !== "string") {
    throw new Error("Stored game metadata is missing JSON data.");
  }
  const data = JSON.parse(rawData) as Record<string, unknown>;
  item.data = {
    S: JSON.stringify({
      ...data,
      status: "finished",
      finishedAt: null,
      result: null,
    }),
  };
  item.updatedAt = { S: "2026-02-23T00:00:59.000Z" };
  client.seedItem(item);

  const repaired = await repository.finishGame({ gameId: "game-1" });

  assert.equal(repaired?.status, "finished");
  assert.ok(repaired?.finishedAt);
  assert.equal(repaired?.result?.outcome, "draw");
  assert.equal(repaired?.result?.teams.length, 3);
  const stored = await repository.getGame("game-1");
  assert.equal(stored?.finishedAt, repaired?.finishedAt);
  assert.deepEqual(stored?.result, repaired?.result);
});

test("repository rejects manual finished status changes through updateGame", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);

  await assert.rejects(
    repository.updateGame({ gameId: "game-1", status: "finished" }),
    /Use POST \/v1\/games\/\{gameId\}\/finish/,
  );

  await completeAllThirds(repository);
  const finished = await repository.finishGame({ gameId: "game-1" });
  assert.equal(finished?.status, "finished");

  await assert.rejects(
    repository.updateGame({ gameId: "game-1", status: "live" }),
    /Finished games cannot be moved back to scheduled or live/,
  );
});

test("repository recomputes finished game result after team corrections", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });
  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-team-result-correction",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });
  await completeAllThirds(repository, { firstThirdStarted: true });
  const finishedBeforeCorrection = await repository.finishGame({ gameId: "game-1" });
  assert.equal(finishedBeforeCorrection?.result?.teams[0]?.name, "Red");

  const updatedTeam = await repository.createGameTeamOverride({
    gameId: "game-1",
    teamId: "red",
    name: "Ruby",
    color: "#aa0000",
    allowFinished: true,
  });

  assert.equal(updatedTeam.name, "Ruby");
  const finishedAfterCorrection = await repository.getGame("game-1");
  assert.equal(finishedAfterCorrection?.status, "finished");
  assert.equal(finishedAfterCorrection?.result?.winnerTeamId, "red");
  assert.equal(finishedAfterCorrection?.result?.teams[0]?.teamId, "red");
  assert.equal(finishedAfterCorrection?.result?.teams[0]?.name, "Ruby");
  assert.equal(finishedAfterCorrection?.result?.teams[0]?.color, "#aa0000");
});

test("repository create-only team overrides repair missing finished-game teams", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  await completeAllThirds(repository);
  const finishedBeforeRepair = await repository.finishGame({ gameId: "game-1" });
  assert.equal(finishedBeforeRepair?.status, "finished");

  await client.send(
    new DeleteItemCommand({
      TableName: "threefc_test",
      Key: {
        pk: { S: "GAME#game-1" },
        sk: { S: "TEAM#yellow" },
      },
    }),
  );

  const repairedTeam = await repository.createGameTeamOverride({
    gameId: "game-1",
    teamId: "yellow",
    name: "Yellow",
    color: "#e0a612",
    allowFinished: true,
    createOnly: true,
  });

  assert.deepEqual(
    {
      teamId: repairedTeam.teamId,
      name: repairedTeam.name,
      color: repairedTeam.color,
      scored: repairedTeam.scored,
      conceded: repairedTeam.conceded,
    },
    {
      teamId: "yellow",
      name: "Yellow",
      color: "#e0a612",
      scored: 0,
      conceded: 0,
    },
  );
  const finishedAfterRepair = await repository.getGame("game-1");
  assert.equal(finishedAfterRepair?.status, "finished");
  assert.equal(
    finishedAfterRepair?.result?.teams.some((team) => team.teamId === "yellow"),
    true,
  );
  assert.deepEqual(
    (await repository.listTeamsForGame("game-1")).map((team) => team.teamId),
    ["red", "blue", "yellow"],
  );
});

test("repository create-only team repair waits for all teams before completing finished results", async () => {
  const { repository, client } = createRepositoryHarness();

  client.seedItem({
    pk: { S: "GAME#game-legacy-finished" },
    sk: { S: "METADATA" },
    entityType: { S: "game" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-legacy-finished",
        leagueId: "league-1",
        seasonId: "season-1",
        sessionId: "session-1",
        status: "finished",
        gameStartTs: "2026-02-22T10:00:00.000Z",
        finishedAt: null,
        result: null,
      }),
    },
  });
  client.seedItem({
    pk: { S: "GAME#game-legacy-finished" },
    sk: { S: "TEAM#red" },
    entityType: { S: "gameTeam" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-legacy-finished",
        teamId: "red",
        name: "Red",
        color: "#d83b36",
        scored: 0,
        conceded: 0,
      }),
    },
  });

  await repository.createGameTeamOverride({
    gameId: "game-legacy-finished",
    teamId: "yellow",
    name: "Yellow",
    color: "#e0a612",
    allowFinished: true,
    createOnly: true,
  });

  const stillIncomplete = await repository.getGame("game-legacy-finished");
  assert.equal(stillIncomplete?.status, "finished");
  assert.equal(stillIncomplete?.finishedAt, null);
  assert.equal(stillIncomplete?.result, null);

  await repository.createGameTeamOverride({
    gameId: "game-legacy-finished",
    teamId: "blue",
    name: "Blue",
    color: "#2f6fed",
    allowFinished: true,
    createOnly: true,
  });

  const complete = await repository.getGame("game-legacy-finished");
  assert.equal(complete?.status, "finished");
  assert.ok(complete?.finishedAt);
  assert.deepEqual(
    complete.result?.teams.map((team) => team.teamId).sort(),
    ["blue", "red", "yellow"],
  );
});

test("repository recomputes partial finished results once all teams exist", async () => {
  const { repository, client } = createRepositoryHarness();

  client.seedItem({
    pk: { S: "GAME#game-legacy-partial-result" },
    sk: { S: "METADATA" },
    entityType: { S: "game" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        gameId: "game-legacy-partial-result",
        leagueId: "league-1",
        seasonId: "season-1",
        sessionId: "session-1",
        status: "finished",
        gameStartTs: "2026-02-22T10:00:00.000Z",
        finishedAt: "2026-02-22T11:00:00.000Z",
        result: {
          winnerTeamId: null,
          outcome: "draw",
          comparator: "fewest_conceded_then_most_scored",
          computedAt: "2026-02-22T11:00:00.000Z",
          teams: [
            {
              teamId: "red",
              name: "Red",
              color: "#d83b36",
              scored: 0,
              conceded: 0,
              rank: 1,
              outcome: "draw",
            },
          ],
        },
      }),
    },
  });

  for (const team of [
    { teamId: "red", name: "Red", color: "#d83b36" },
    { teamId: "yellow", name: "Yellow", color: "#e0a612" },
    { teamId: "blue", name: "Blue", color: "#2f6fed" },
  ] as const) {
    client.seedItem({
      pk: { S: "GAME#game-legacy-partial-result" },
      sk: { S: `TEAM#${team.teamId}` },
      entityType: { S: "gameTeam" },
      createdAt: { S: "2026-02-22T00:00:00.000Z" },
      updatedAt: { S: "2026-02-22T00:00:00.000Z" },
      data: {
        S: JSON.stringify({
          gameId: "game-legacy-partial-result",
          teamId: team.teamId,
          name: team.name,
          color: team.color,
          scored: 0,
          conceded: 0,
        }),
      },
    });
  }

  const repaired = await repository.finishGame({ gameId: "game-legacy-partial-result" });

  assert.deepEqual(
    repaired?.result?.teams.map((team) => team.teamId).sort(),
    ["blue", "red", "yellow"],
  );
});

test("repository recomputes finished game result after goal corrections", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-finished-correction",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });
  await completeAllThirds(repository, { firstThirdStarted: true });
  const finishedBeforeCorrection = await repository.finishGame({ gameId: "game-1" });
  assert.equal(finishedBeforeCorrection?.result?.winnerTeamId, "red");

  await repository.updateGoal({
    gameId: "game-1",
    eventId: "goal-finished-correction",
    actorUserId: "admin@example.com",
    allowFinished: true,
    scoringTeamId: "blue",
    concedingTeamId: "red",
    scorerPlayerId: "player-blue",
    assistPlayerIds: [],
    ownGoal: false,
  });

  const finishedAfterCorrection = await repository.getGame("game-1");
  assert.equal(finishedAfterCorrection?.status, "finished");
  assert.equal(finishedAfterCorrection?.result?.winnerTeamId, "blue");
  assert.deepEqual(
    finishedAfterCorrection?.result?.teams.map((team) => ({
      teamId: team.teamId,
      scored: team.scored,
      conceded: team.conceded,
      rank: team.rank,
      outcome: team.outcome,
    })),
    [
      { teamId: "blue", scored: 1, conceded: 0, rank: 1, outcome: "win" },
      { teamId: "yellow", scored: 0, conceded: 0, rank: 2, outcome: "loss" },
      { teamId: "red", scored: 0, conceded: 1, rank: 3, outcome: "loss" },
    ],
  );
});

test("repository creates finished-game goal corrections and recomputes result", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await completeAllThirds(repository);
  const finishedBeforeCorrection = await repository.finishGame({ gameId: "game-1" });
  assert.equal(finishedBeforeCorrection?.status, "finished");
  assert.equal(finishedBeforeCorrection?.result?.winnerTeamId, null);

  const result = await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-created-after-finish",
    actorUserId: "admin@example.com",
    allowFinished: true,
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });

  assert.ok(result);
  assert.equal(result.goal.third, 3);
  assert.equal(result.goal.thirdMinute, 20);
  assert.equal(result.goal.gameMinute, 60);
  assert.equal(result.goal.displayTime, "20:00");
  assert.deepEqual(
    result.scoreboard.teams.map((team) => ({
      teamId: team.teamId,
      scored: team.scored,
      conceded: team.conceded,
    })),
    [
      { teamId: "red", scored: 1, conceded: 0 },
      { teamId: "blue", scored: 0, conceded: 1 },
      { teamId: "yellow", scored: 0, conceded: 0 },
    ],
  );

  const finishedAfterCorrection = await repository.getGame("game-1");
  assert.equal(finishedAfterCorrection?.status, "finished");
  assert.equal(finishedAfterCorrection?.result?.winnerTeamId, "red");
});

test("repository creates finished-game goal corrections for legacy games without completed thirds", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  markStoredGameFinished(client, "game-1");

  const legacyFinished = await repository.getGame("game-1");
  assert.equal(legacyFinished?.status, "finished");
  assert.deepEqual(
    legacyFinished?.thirds.map((third) => third.finishedAt),
    [null, null, null],
  );

  const result = await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-created-after-legacy-finish",
    actorUserId: "admin@example.com",
    allowFinished: true,
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });

  assert.ok(result);
  assert.equal(result.goal.third, 3);
  assert.equal(result.goal.thirdMinute, DEFAULT_THIRD_LENGTH_MINUTES);
  assert.equal(result.goal.gameMinute, DEFAULT_THIRD_LENGTH_MINUTES * 3);
  assert.equal(result.goal.displayTime, `${DEFAULT_THIRD_LENGTH_MINUTES}:00`);
  assert.equal(result.goal.elapsedSeconds, DEFAULT_THIRD_LENGTH_MINUTES * 60);

  const finishedAfterCorrection = await repository.getGame("game-1");
  assert.equal(finishedAfterCorrection?.status, "finished");
  assert.equal(finishedAfterCorrection?.result?.winnerTeamId, "red");
});

test("repository requires finished-game authority for goal corrections", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-finished-authority",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });
  await completeAllThirds(repository, { firstThirdStarted: true });
  const finished = await repository.finishGame({ gameId: "game-1" });
  assert.equal(finished?.status, "finished");

  await assert.rejects(
    repository.updateGoal({
      gameId: "game-1",
      eventId: "goal-finished-authority",
      actorUserId: "scorekeeper@example.com",
      scoringTeamId: "blue",
      concedingTeamId: "red",
      scorerPlayerId: "player-blue",
      assistPlayerIds: [],
      ownGoal: false,
    }),
    /Admin role is required to mutate finished games/,
  );

  await assert.rejects(
    repository.deleteGoal({
      gameId: "game-1",
      eventId: "goal-finished-authority",
      actorUserId: "scorekeeper@example.com",
    }),
    /Admin role is required to mutate finished games/,
  );

  const [goal] = await repository.listGoalEvents("game-1");
  assert.equal(goal?.scoringTeamId, "red");
});

test("repository creates standard goals with timer stamping, mixed-team assists, and persisted tallies", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  const result = await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-1",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: ["player-blue", "player-yellow"],
    ownGoal: false,
  });

  assert.ok(result);
  assert.equal(result.goal.third, 1);
  assert.equal(result.goal.thirdMinute, 1);
  assert.equal(result.goal.gameMinute, 1);
  assert.equal(result.goal.displayTime, "00:01");
  assert.equal(result.goal.stoppageMinute, null);
  assert.deepEqual(result.goal.assistPlayerIds, ["player-blue", "player-yellow"]);
  assert.deepEqual(
    result.scoreboard.teams.map((team) => ({
      teamId: team.teamId,
      scored: team.scored,
      conceded: team.conceded,
    })),
    [
      { teamId: "red", scored: 1, conceded: 0 },
      { teamId: "blue", scored: 0, conceded: 1 },
      { teamId: "yellow", scored: 0, conceded: 0 },
    ],
  );
  assert.deepEqual(
    (await repository.listTeamsForGame("game-1")).map((team) => ({
      teamId: team.teamId,
      scored: team.scored,
      conceded: team.conceded,
    })),
    [
      { teamId: "red", scored: 1, conceded: 0 },
      { teamId: "blue", scored: 0, conceded: 1 },
      { teamId: "yellow", scored: 0, conceded: 0 },
    ],
  );
  assert.deepEqual(result.timeline.map((goal) => goal.eventId), ["goal-1"]);
  assert.deepEqual(
    client
      .readQueries()
      .filter((query) => query.pk === "GAME#game-1" && query.skPrefix === "GOAL#")
      .map((query) => query.consistentRead),
    [true],
  );
});

test("repository stamps regulation-boundary goals at the final regulation minute", async () => {
  const clock = new MutableClock("2026-02-22T00:00:00.000Z");
  const repository = new ThreeFcRepository(
    new InMemoryDynamoClient(),
    "threefc_test",
    clock,
  );
  await setupScoringGame(repository);
  clock.set("2026-02-22T00:00:00.000Z");
  await repository.startGameThird({ gameId: "game-1", third: 1 });
  clock.set("2026-02-22T00:20:00.000Z");

  const result = await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-boundary",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });

  assert.ok(result);
  assert.equal(result.goal.thirdMinute, 20);
  assert.equal(result.goal.gameMinute, 20);
  assert.equal(result.goal.displayTime, "20:00");
  assert.equal(result.goal.stoppageMinute, null);
});

test("repository rejects duplicate goal event IDs without double-counting tallies", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-idem-duplicate",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });

  await assert.rejects(
    repository.createGoal({
      gameId: "game-1",
      eventId: "goal-idem-duplicate",
      scoringTeamId: "red",
      concedingTeamId: "blue",
      scorerPlayerId: "player-red",
      assistPlayerIds: [],
      ownGoal: false,
      actorUserId: "scorekeeper@example.com",
    }),
    /Goal event has already been created/,
  );

  assert.deepEqual(
    (await repository.listTeamsForGame("game-1")).map((team) => ({
      teamId: team.teamId,
      scored: team.scored,
      conceded: team.conceded,
    })),
    [
      { teamId: "red", scored: 1, conceded: 0 },
      { teamId: "blue", scored: 0, conceded: 1 },
      { teamId: "yellow", scored: 0, conceded: 0 },
    ],
  );
  assert.deepEqual((await repository.listGoalEvents("game-1")).map((goal) => goal.eventId), [
    "goal-idem-duplicate",
  ]);
});

test("repository updates goals, recomputes tallies, and records audit entries", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-correct-own",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: null,
    concedingTeamId: "blue",
    scorerPlayerId: "player-blue",
    assistPlayerIds: [],
    ownGoal: true,
  });

  const result = await repository.updateGoal({
    gameId: "game-1",
    eventId: "goal-correct-own",
    actorUserId: "admin@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: ["player-yellow"],
    ownGoal: false,
  });

  assert.ok(result);
  assert.equal(result.goal.eventId, "goal-correct-own");
  assert.equal(result.goal.displayTime, result.previousGoal.displayTime);
  assert.equal(result.goal.scoringTeamId, "red");
  assert.equal(result.goal.ownGoal, false);
  assert.deepEqual(result.goal.assistPlayerIds, ["player-yellow"]);
  assert.deepEqual(
    result.scoreboard.teams.map((team) => ({
      teamId: team.teamId,
      scored: team.scored,
      conceded: team.conceded,
    })),
    [
      { teamId: "red", scored: 1, conceded: 0 },
      { teamId: "blue", scored: 0, conceded: 1 },
      { teamId: "yellow", scored: 0, conceded: 0 },
    ],
  );
  assert.equal(result.audit.action, "goal_updated");
  assert.equal(result.audit.actorUserId, "admin@example.com");
  assert.equal(result.audit.before?.ownGoal, true);
  assert.equal(result.audit.after?.scoringTeamId, "red");
  assert.deepEqual(result.timeline, [result.goal]);
  assert.deepEqual(
    (await repository.listGoalAuditEntries("game-1")).map((entry) => entry.action),
    ["goal_created", "goal_updated"],
  );
});

test("repository allows goal corrections to preserve the original scorer after reassignment", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-historical-scorer",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });
  await repository.assignRosterPlayer({
    gameId: "game-1",
    teamId: "blue",
    playerId: "player-red",
  });

  const preserved = await repository.updateGoal({
    gameId: "game-1",
    eventId: "goal-historical-scorer",
    actorUserId: "admin@example.com",
    assistPlayerIds: ["player-yellow"],
  });
  assert.equal(preserved?.goal.scorerPlayerId, "player-red");
  assert.equal(preserved?.goal.scoringTeamId, "red");
  assert.deepEqual(preserved?.goal.assistPlayerIds, ["player-yellow"]);

  await assert.rejects(
    repository.updateGoal({
      gameId: "game-1",
      eventId: "goal-historical-scorer",
      actorUserId: "admin@example.com",
      concedingTeamId: "yellow",
      scorerPlayerId: "player-red",
      assistPlayerIds: [],
      ownGoal: false,
    }),
    /Scorer must be rostered on the scoring team/,
  );
});

test("repository normalizes malformed goal audit snapshots to documented response bounds", async () => {
  const { repository, client } = createRepositoryHarness();

  client.seedItem({
    pk: { S: "GAME#game-1" },
    sk: { S: "AUDIT#GOAL#2026-02-22T00:00:00.000Z#audit-legacy" },
    entityType: { S: "goalAudit" },
    createdAt: { S: "2026-02-22T00:00:00.000Z" },
    updatedAt: { S: "2026-02-22T00:00:00.000Z" },
    data: {
      S: JSON.stringify({
        auditId: "audit-legacy",
        gameId: "game-1",
        eventId: "goal-legacy",
        actorUserId: "admin@example.com",
        action: "legacy_unknown",
        before: {
          eventId: "goal-legacy",
          third: 7,
          thirdMinute: 0,
          gameMinute: 0,
          elapsedSeconds: -1,
          stoppageMinute: 0,
          scoringTeamId: "green",
          concedingTeamId: "orange",
          scorerPlayerId: "player-red",
          assistPlayerIds: [123, "player-blue"],
          ownGoal: "false",
        },
        after: null,
      }),
    },
  });

  const [audit] = await repository.listGoalAuditEntries("game-1");
  assert.equal(audit.action, "goal_updated");
  assert.equal(audit.before?.third, 1);
  assert.equal(audit.before?.thirdMinute, 1);
  assert.equal(audit.before?.gameMinute, 1);
  assert.equal(audit.before?.elapsedSeconds, 0);
  assert.equal(audit.before?.stoppageMinute, null);
  assert.equal(audit.before?.displayTime, "1");
  assert.equal(audit.before?.scoringTeamId, null);
  assert.equal(audit.before?.concedingTeamId, "red");
  assert.deepEqual(audit.before?.assistPlayerIds, ["player-blue"]);
  assert.equal(audit.before?.ownGoal, false);
});

test("repository replays duplicate correction operation IDs without duplicate PATCH side effects", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-op-replay",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });

  const first = await repository.updateGoal({
    gameId: "game-1",
    eventId: "goal-op-replay",
    actorUserId: "scorekeeper@example.com",
    operationId: "correction-op-1",
    operationRequestHash: "hash-1",
    assistPlayerIds: ["player-yellow"],
  });
  const operationItem = client.readItem("GAME#game-1", "GOAL_CORRECTION#correction-op-1");
  assert.ok(operationItem);
  const operationJson = operationItem.data.S;
  if (typeof operationJson !== "string") {
    throw new Error("Expected correction operation data to be stored as JSON.");
  }
  const operationData = JSON.parse(operationJson) as Record<string, unknown>;
  operationItem.data = { S: JSON.stringify({ ...operationData, action: "legacy_unknown" }) };
  client.seedItem(operationItem);

  const storedOperation = await (
    repository as unknown as {
      getGoalCorrectionOperation(
        gameId: string,
        operationId: string,
      ): Promise<{ action: string } | null>;
    }
  ).getGoalCorrectionOperation("game-1", "correction-op-1");
  assert.equal(storedOperation?.action, "goal_updated");

  const second = await repository.updateGoal({
    gameId: "game-1",
    eventId: "goal-op-replay",
    actorUserId: "scorekeeper@example.com",
    operationId: "correction-op-1",
    operationRequestHash: "hash-1",
    assistPlayerIds: ["player-yellow"],
  });

  assert.deepEqual(second, first);
  assert.deepEqual(
    (await repository.listGoalAuditEntries("game-1")).map((entry) => entry.action),
    ["goal_created", "goal_updated"],
  );
  assert.deepEqual((await repository.listGoalEvents("game-1"))[0]?.assistPlayerIds, ["player-yellow"]);

  await assert.rejects(
    repository.updateGoal({
      gameId: "game-1",
      eventId: "goal-op-replay",
      actorUserId: "scorekeeper@example.com",
      operationId: "correction-op-1",
      operationRequestHash: "different-hash",
      assistPlayerIds: [],
    }),
    /different request payload/,
  );
});

test("repository rejects live goal updates when game metadata changes before write", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-live-race-update",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });

  client.runBeforeNextPut(() => markStoredGameFinished(client, "game-1"));

  await assert.rejects(
    repository.updateGoal({
      gameId: "game-1",
      eventId: "goal-live-race-update",
      actorUserId: "scorekeeper@example.com",
      scoringTeamId: "blue",
      concedingTeamId: "red",
      scorerPlayerId: "player-blue",
      assistPlayerIds: [],
      ownGoal: false,
    }),
    /Goal or scoreboard state changed while updating this goal/,
  );

  const [goal] = await repository.listGoalEvents("game-1");
  assert.equal(goal?.scoringTeamId, "red");
});

test("repository rejects live goal deletes when game metadata changes before write", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-live-race-delete",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });

  client.runBeforeNextPut(() => markStoredGameFinished(client, "game-1"));

  await assert.rejects(
    repository.deleteGoal({
      gameId: "game-1",
      eventId: "goal-live-race-delete",
      actorUserId: "scorekeeper@example.com",
    }),
    /Goal or scoreboard state changed while deleting this goal/,
  );

  assert.equal((await repository.listGoalEvents("game-1")).length, 1);
});

test("repository deletes goals and recomputes tallies from remaining timeline", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-delete-1",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });
  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-delete-2",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "yellow",
    concedingTeamId: "red",
    scorerPlayerId: "player-yellow",
    assistPlayerIds: [],
    ownGoal: false,
  });

  const result = await repository.deleteGoal({
    gameId: "game-1",
    eventId: "goal-delete-1",
    actorUserId: "scorekeeper@example.com",
  });

  assert.ok(result);
  assert.equal(result.deletedGoal.eventId, "goal-delete-1");
  assert.deepEqual(result.timeline.map((goal) => goal.eventId), ["goal-delete-2"]);
  assert.deepEqual(
    result.scoreboard.teams.map((team) => ({
      teamId: team.teamId,
      scored: team.scored,
      conceded: team.conceded,
    })),
    [
      { teamId: "red", scored: 0, conceded: 1 },
      { teamId: "blue", scored: 0, conceded: 0 },
      { teamId: "yellow", scored: 1, conceded: 0 },
    ],
  );
  assert.equal(result.audit.action, "goal_deleted");
  assert.equal(result.audit.before?.eventId, "goal-delete-1");
  assert.equal(result.audit.after, null);
});

test("repository undo-last deletes only the current latest goal and rejects stale expectations", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-undo-1",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });
  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-undo-2",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "yellow",
    concedingTeamId: "red",
    scorerPlayerId: "player-yellow",
    assistPlayerIds: [],
    ownGoal: false,
  });

  await assert.rejects(
    repository.undoLastGoal({
      gameId: "game-1",
      actorUserId: "scorekeeper@example.com",
      expectedEventId: "",
    }),
    /expectedEventId must be a non-empty string/,
  );

  await assert.rejects(
    repository.undoLastGoal({
      gameId: "game-1",
      actorUserId: "scorekeeper@example.com",
      expectedEventId: "goal-undo-1",
    }),
    /Latest goal changed/,
  );
  assert.deepEqual((await repository.listGoalEvents("game-1")).map((goal) => goal.eventId), [
    "goal-undo-1",
    "goal-undo-2",
  ]);

  const result = await repository.undoLastGoal({
    gameId: "game-1",
    actorUserId: "scorekeeper@example.com",
    expectedEventId: "goal-undo-2",
  });

  assert.ok(result);
  assert.equal(result.deletedGoal.eventId, "goal-undo-2");
  assert.deepEqual(result.timeline.map((goal) => goal.eventId), ["goal-undo-1"]);
  assert.equal(result.audit.action, "goal_undo_last");
  assert.deepEqual(
    result.scoreboard.teams.map((team) => ({
      teamId: team.teamId,
      scored: team.scored,
      conceded: team.conceded,
    })),
    [
      { teamId: "red", scored: 1, conceded: 0 },
      { teamId: "blue", scored: 0, conceded: 1 },
      { teamId: "yellow", scored: 0, conceded: 0 },
    ],
  );
});

test("repository undo-last backfills missing legacy goal state", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);

  for (const goal of [
    {
      eventId: "goal-legacy-1",
      sk: "GOAL#1#0001#0000060#goal-legacy-1",
      elapsedSeconds: 60,
      scoringTeamId: "red",
      concedingTeamId: "blue",
      scorerPlayerId: "player-red",
    },
    {
      eventId: "goal-legacy-2",
      sk: "GOAL#1#0002#0000120#goal-legacy-2",
      elapsedSeconds: 120,
      scoringTeamId: "yellow",
      concedingTeamId: "red",
      scorerPlayerId: "player-yellow",
    },
  ] as const) {
    client.seedItem({
      pk: { S: "GAME#game-1" },
      sk: { S: goal.sk },
      entityType: { S: "goal" },
      createdAt: { S: "2026-02-22T00:00:00.000Z" },
      updatedAt: { S: "2026-02-22T00:00:00.000Z" },
      data: {
        S: JSON.stringify({
          gameId: "game-1",
          eventId: goal.eventId,
          third: 1,
          thirdMinute: Math.floor(goal.elapsedSeconds / 60) + 1,
          gameMinute: Math.floor(goal.elapsedSeconds / 60) + 1,
          elapsedSeconds: goal.elapsedSeconds,
          stoppageMinute: null,
          displayTime: `${String(Math.floor(goal.elapsedSeconds / 60)).padStart(2, "0")}:00`,
          scoringTeamId: goal.scoringTeamId,
          concedingTeamId: goal.concedingTeamId,
          scorerPlayerId: goal.scorerPlayerId,
          assistPlayerIds: [],
          ownGoal: false,
        }),
      },
    });
  }

  const result = await repository.undoLastGoal({
    gameId: "game-1",
    actorUserId: "scorekeeper@example.com",
    expectedEventId: "goal-legacy-2",
  });

  assert.ok(result);
  assert.equal(result.deletedGoal.eventId, "goal-legacy-2");
  assert.deepEqual(result.timeline.map((goal) => goal.eventId), ["goal-legacy-1"]);
  const stateItem = client.readItem("GAME#game-1", "GOAL_STATE");
  assert.ok(stateItem?.data?.S);
  assert.equal(
    (JSON.parse(stateItem.data.S) as { latestEventId: string | null }).latestEventId,
    "goal-legacy-1",
  );
});

test("repository undo-last rejects when strongly read goal-state latest is stale", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-state-1",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "red",
    concedingTeamId: "blue",
    scorerPlayerId: "player-red",
    assistPlayerIds: [],
    ownGoal: false,
  });
  await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-state-2",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: "yellow",
    concedingTeamId: "red",
    scorerPlayerId: "player-yellow",
    assistPlayerIds: [],
    ownGoal: false,
  });

  const stateItem = client.readItem("GAME#game-1", "GOAL_STATE");
  assert.ok(stateItem?.data?.S);
  const statePayload = JSON.parse(stateItem.data.S) as {
    latestEventId: string | null;
  };
  statePayload.latestEventId = "goal-state-1";
  stateItem.data.S = JSON.stringify(statePayload);
  client.seedItem(stateItem);

  await assert.rejects(
    repository.undoLastGoal({
      gameId: "game-1",
      actorUserId: "scorekeeper@example.com",
      expectedEventId: "goal-state-2",
    }),
    /Latest goal changed/,
  );
  assert.deepEqual((await repository.listGoalEvents("game-1")).map((goal) => goal.eventId), [
    "goal-state-1",
    "goal-state-2",
  ]);
});

test("a full pause history still permits resume and end of third", async () => {
  const { repository, client } = createRepositoryHarness();
  const input = { gameId: "game-1", third: 1 as const };
  await setupScoringGame(repository);
  await repository.startGameThird(input);
  const item = client.readItem("GAME#game-1", "METADATA")!;
  const game = JSON.parse(item.data!.S!);
  const first = game.thirds[0];
  first.holds = Array.from({ length: MAX_CLOCK_HOLDS }, (_, index) => ({
    pausedAt: first.startedAt, resumedAt: index === MAX_CLOCK_HOLDS - 1 ? null : first.startedAt,
  }));
  client.seedItem({ ...item, data: { S: JSON.stringify(game) } });
  const limit = { ...input, expectedVersion: MAX_CLOCK_HOLDS * 2 };
  await repository.changeRunningThird({ ...input, expectedVersion: limit.expectedVersion - 1 }, "resume");
  await assert.rejects(repository.changeRunningThird(limit, "pause"), /pause limit/);
  const ended = await repository.finishGameThird(limit);
  assert.ok(ended?.thirds[0].finishedAt);
  assert.equal(ended.thirds[0].holds?.length, MAX_CLOCK_HOLDS);
});

test("explicit clock and live goal contention retries the fenced command without duplicating writes", async () => {
  const { repository, client } = createRepositoryHarness();
  const gameId = "game-1", third = 1;
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId, third });
  const conflict = () => { throw Object.assign(new Error("busy"), { name: "TransactionConflictException" }); };
  client.runBeforeNextPut(conflict);
  await repository.createGoal({
    gameId, eventId: "one", actorUserId: "scorer", scoringTeamId: "red", concedingTeamId: "blue",
    ownGoal: false, scorerPlayerId: "player-red", assistPlayerIds: [], clock: { third, version: 0 },
  });
  assert.equal((await repository.listGoalEvents(gameId)).length, 1);
  client.runBeforeNextPut(conflict);
  const result = await repository.changeRunningThird({ gameId, third, expectedVersion: 0 }, "pause");
  assert.equal(clockVersion(result!.thirds[0]), 1);
  client.runBeforeNextPut(() => { throw new Error("delivery unknown"); });
  await assert.rejects(repository.changeRunningThird({ gameId, third, expectedVersion: 1 }, "resume"), /delivery unknown/);
});

test("pause racing a goal leaves no event and a definite clock conflict", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  const gameId = "game-1";
  const started = await repository.startGameThird({ gameId, third: 1 });
  client.runBeforeNextPut(() => {
    const item = client.readItem("GAME#game-1", "METADATA")!;
    const game = JSON.parse(item.data!.S!);
    game.thirds[0].holds = [{ pausedAt: started!.thirds[0].startedAt, resumedAt: null }];
    item.data = { S: JSON.stringify(game) }; // Even a same-millisecond update must win.
    client.seedItem(item);
  });
  await assert.rejects(repository.createGoal({
    gameId, eventId: "goal-during-hold", actorUserId: "scorer",
    scoringTeamId: "red", concedingTeamId: "blue", ownGoal: false,
    scorerPlayerId: "player-red", assistPlayerIds: [], clock: { third: 1, version: 0 },
  }), (error: unknown) => error instanceof GoalCreationError && error.code === "game_state_changed");
  assert.equal((await repository.listGoalEvents(gameId)).length, 0);
});

test("repository rejects stale scoreboard writes without creating the goal", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  client.runBeforeNextPut(() => {
    const item = client.readItem("GAME#game-1", "TEAM#blue");
    if (!item?.data?.S) {
      throw new Error("Expected blue team item.");
    }

    const data = JSON.parse(item.data.S) as {
      conceded: number;
    };
    data.conceded = 7;
    item.data.S = JSON.stringify(data);
    item.updatedAt = { S: "2026-02-22T00:01:39.000Z" };
    client.seedItem(item);
  });

  await assert.rejects(
    repository.createGoal({
      gameId: "game-1",
      eventId: "goal-stale",
      scoringTeamId: "red",
      concedingTeamId: "blue",
      scorerPlayerId: "player-red",
      assistPlayerIds: [],
      ownGoal: false,
      actorUserId: "scorekeeper@example.com",
    }),
    /Scoreboard changed while creating this goal/,
  );

  assert.deepEqual(await repository.listGoalEvents("game-1"), []);
  assert.equal((await repository.listTeamsForGame("game-1")).find((team) => team.teamId === "blue")?.conceded, 7);
});

test("repository rejects goal creation if game finishes before the goal transaction commits", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  client.runBeforeNextPut(() => {
    const item = client.readItem("GAME#game-1", "METADATA");
    if (!item?.data?.S) {
      throw new Error("Expected game metadata item.");
    }

    const data = JSON.parse(item.data.S) as {
      status: string;
      finishedAt?: string | null;
      result?: unknown;
    };
    data.status = "finished";
    data.finishedAt = "2026-02-22T00:01:39.000Z";
    data.result = {
      winnerTeamId: null,
      outcome: "draw",
      comparator: "fewest_conceded_then_most_scored",
      computedAt: "2026-02-22T00:01:39.000Z",
      teams: [],
    };
    item.data.S = JSON.stringify(data);
    item.updatedAt = { S: "2026-02-22T00:01:39.000Z" };
    client.seedItem(item);
  });

  await assert.rejects(
    repository.createGoal({
      gameId: "game-1",
      eventId: "goal-finish-race",
      scoringTeamId: "red",
      concedingTeamId: "blue",
      scorerPlayerId: "player-red",
      assistPlayerIds: [],
      ownGoal: false,
      actorUserId: "scorekeeper@example.com",
    }),
    (error: unknown) => error instanceof GoalCreationError && error.code === "game_state_changed",
  );

  assert.deepEqual(await repository.listGoalEvents("game-1"), []);
  assert.equal((await repository.getGame("game-1"))?.status, "finished");
});

test("repository rethrows non-conditional transaction cancellation when creating goals", async () => {
  const { repository, client } = createRepositoryHarness();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  client.runBeforeNextPut(() => {
    const error = new Error("Transaction validation failed.");
    (
      error as Error & {
        name: string;
        CancellationReasons: Array<{ Code: string }>;
      }
    ).name = "TransactionCanceledException";
    (
      error as Error & {
        name: string;
        CancellationReasons: Array<{ Code: string }>;
      }
    ).CancellationReasons = [{ Code: "ValidationError" }];
    throw error;
  });

  await assert.rejects(
    repository.createGoal({
      gameId: "game-1",
      eventId: "goal-transaction-cancelled",
      scoringTeamId: "red",
      concedingTeamId: "blue",
      scorerPlayerId: "player-red",
      assistPlayerIds: [],
      ownGoal: false,
      actorUserId: "scorekeeper@example.com",
    }),
    /Transaction validation failed/,
  );

  assert.deepEqual(await repository.listGoalEvents("game-1"), []);
});

test("repository own goals increment conceding only and require scorer on conceding team", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  const result = await repository.createGoal({
    gameId: "game-1",
    eventId: "goal-own",
    actorUserId: "scorekeeper@example.com",
    scoringTeamId: null,
    concedingTeamId: "blue",
    scorerPlayerId: "player-blue",
    assistPlayerIds: [],
    ownGoal: true,
  });

  assert.ok(result);
  assert.equal(result.goal.scoringTeamId, null);
  assert.equal(result.goal.ownGoal, true);
  assert.deepEqual(
    result.scoreboard.teams.map((team) => ({
      teamId: team.teamId,
      scored: team.scored,
      conceded: team.conceded,
    })),
    [
      { teamId: "red", scored: 0, conceded: 0 },
      { teamId: "blue", scored: 0, conceded: 1 },
      { teamId: "yellow", scored: 0, conceded: 0 },
    ],
  );

  await assert.rejects(
    repository.createGoal({
      gameId: "game-1",
      eventId: "goal-own-invalid",
      actorUserId: "scorekeeper@example.com",
      scoringTeamId: null,
      concedingTeamId: "blue",
      scorerPlayerId: "player-red",
      assistPlayerIds: [],
      ownGoal: true,
    }),
    /Own-goal scorer must be rostered on the conceding team/,
  );
});

test("repository rejects goal creation unless a third is running", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);

  await assert.rejects(
    repository.createGoal({
      gameId: "game-1",
      eventId: "goal-no-timer",
      actorUserId: "scorekeeper@example.com",
      scoringTeamId: "red",
      concedingTeamId: "blue",
      scorerPlayerId: "player-red",
      assistPlayerIds: [],
      ownGoal: false,
    }),
    /only be created while a third is running/,
  );
});

test("repository validates goal roster and team rules", async () => {
  const repository = createRepository();
  await setupScoringGame(repository);
  await repository.startGameThird({ gameId: "game-1", third: 1 });

  await assert.rejects(
    repository.createGoal({
      gameId: "game-1",
      eventId: "goal-unrostered-scorer",
      actorUserId: "scorekeeper@example.com",
      scoringTeamId: "red",
      concedingTeamId: "blue",
      scorerPlayerId: "player-missing",
      assistPlayerIds: [],
      ownGoal: false,
    }),
    /Scorer must be rostered/,
  );

  await assert.rejects(
    repository.createGoal({
      gameId: "game-1",
      eventId: "goal-wrong-team",
      actorUserId: "scorekeeper@example.com",
      scoringTeamId: "red",
      concedingTeamId: "blue",
      scorerPlayerId: "player-blue",
      assistPlayerIds: [],
      ownGoal: false,
    }),
    /Scorer must be rostered on the scoring team/,
  );

  await assert.rejects(
    repository.createGoal({
      gameId: "game-1",
      eventId: "goal-unrostered-assist",
      actorUserId: "scorekeeper@example.com",
      scoringTeamId: "red",
      concedingTeamId: "blue",
      scorerPlayerId: "player-red",
      assistPlayerIds: ["player-missing"],
      ownGoal: false,
    }),
    /Assist players must be rostered/,
  );
});

test("repository rejects missing partition-key inputs", async () => {
  const repository = createRepository();

  await assert.rejects(
    repository.createLeague({
      leagueId: "",
      name: "Bad League",
      createdByUserId: "user-admin",
    }),
    /leagueId must be a non-empty string/,
  );

  await assert.rejects(
    repository.listGamesForSession(""),
    /sessionId must be a non-empty string/,
  );
});

test("repository enforces goal validation rules", async () => {
  const repository = createRepository();

  await assert.rejects(
    repository.createGoal({
      gameId: "game-1",
      eventId: "goal-invalid",
      actorUserId: "scorekeeper@example.com",
      scoringTeamId: "red",
      concedingTeamId: "blue",
      scorerPlayerId: "player-1",
      assistPlayerIds: ["player-1"],
      ownGoal: false,
    }),
    /Scorer cannot be listed as an assister/,
  );

  await assert.rejects(
    repository.createGoal({
      gameId: "game-1",
      eventId: "goal-own",
      actorUserId: "scorekeeper@example.com",
      scoringTeamId: "red",
      concedingTeamId: "blue",
      scorerPlayerId: "player-1",
      assistPlayerIds: [],
      ownGoal: true,
    }),
    /ownGoal=true requires scoringTeamId to be null/,
  );
});

test("league discovery identifies management from existing ACL roles without treating viewers as managers", async () => {
  const { repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "managed", name: "Managed", createdByUserId: "organiser" });
  await repository.grantLeagueAccess({ leagueId: "managed", userId: "scorer", role: "scorekeeper", grantedByUserId: "organiser" });
  await repository.grantLeagueAccess({ leagueId: "managed", userId: "reader", role: "viewer", grantedByUserId: "organiser" });
  assert.equal((await repository.listLeaguesForUser("organiser"))[0].hasManagementAccess, true);
  assert.equal((await repository.listLeaguesForUser("scorer"))[0].hasManagementAccess, true);
  assert.equal((await repository.listLeaguesForUser("reader"))[0].hasManagementAccess, false);
  assert.deepEqual(await repository.listLeaguesForUser("participant"), []);
});


test("home lookup maintenance repairs exact league, unchanged grant and accepted invite retries without changing authority", async () => {
  const { client, repository } = createRepositoryHarness();
  const input = { leagueId: "lookup", name: "Lookup", createdByUserId: "owner@example.com" };
  const league = await repository.createLeague(input);
  const lookup = (user: string) => client.readItem(homeAccountPk(user), homeLeagueSk(input.leagueId));
  assert.deepEqual(JSON.parse(lookup(input.createdByUserId)!.data!.S!), { leagueId: "lookup", version: 1 });
  assert.ok(!JSON.stringify(lookup(input.createdByUserId)).includes(input.createdByUserId), "account identifier is not copied into pointer");
  client.deleteItem(homeAccountPk(input.createdByUserId), homeLeagueSk(input.leagueId));
  assert.deepEqual(await repository.createLeague(input), league);
  assert.ok(lookup(input.createdByUserId));
  const grant = { leagueId: "lookup", userId: "delegate", role: "admin" as const, grantedByUserId: input.createdByUserId };
  const original = await repository.grantLeagueAccess(grant);
  client.deleteItem(homeAccountPk(grant.userId), homeLeagueSk(input.leagueId));
  assert.deepEqual(await repository.grantLeagueAccess({ ...grant, role: "scorekeeper" }), original);
  assert.ok(lookup(grant.userId));
  const invite = await repository.createLeagueOrganiserInvite({ leagueId: "lookup", createdByUserId: input.createdByUserId, kind: "email", email: "guest@example.com" });
  const acceptance = { inviteCode: invite.inviteCode, userId: "guest", email: "guest@example.com" };
  await repository.grantLeagueAccess({ leagueId: "lookup", userId: "guest", role: "admin", grantedByUserId: input.createdByUserId });
  client.deleteItem(homeAccountPk("guest"), homeLeagueSk(input.leagueId));
  const accepted = await repository.acceptLeagueOrganiserInvite(acceptance);
  assert.ok(accepted);
  assert.ok(lookup("guest"), "first acceptance repairs pointer even when ACL is unchanged");
  assert.equal(accepted.access.role, "admin");
  client.deleteItem(homeAccountPk("guest"), homeLeagueSk(input.leagueId));
  assert.deepEqual(await repository.acceptLeagueOrganiserInvite(acceptance), accepted);
  assert.ok(lookup("guest"));
  await repository.deleteLeague("lookup", [input.createdByUserId]);
  for (const user of [input.createdByUserId, "delegate", "guest"]) assert.equal(lookup(user), undefined);
});

test("home lookup repair cannot recreate a revoked creator ACL or commit after league deletion races", async () => {
  const { client, repository } = createRepositoryHarness();
  const input = { leagueId: "race-lookup", name: "Lookup", createdByUserId: "owner" };
  await repository.createLeague(input);
  client.deleteItem(homeAccountPk("owner"), homeLeagueSk(input.leagueId));
  client.runBeforeNextPut(() => client.deleteItem("LEAGUE#race-lookup", "ACL#USER#owner"));
  await assert.rejects(repository.createLeague(input));
  assert.equal(client.readItem(homeAccountPk("owner"), homeLeagueSk(input.leagueId)), undefined);
  await repository.grantLeagueAccess({ leagueId: input.leagueId, userId: "delegate", role: "admin", grantedByUserId: "owner" });
  client.deleteItem(homeAccountPk("delegate"), homeLeagueSk(input.leagueId));
  client.runBeforeNextPut(() => client.deleteItem("LEAGUE#race-lookup", "METADATA"));
  await assert.rejects(repository.grantLeagueAccess({ leagueId: input.leagueId, userId: "delegate", role: "admin", grantedByUserId: "owner" }), /no longer available/);
  assert.equal(client.readItem(homeAccountPk("delegate"), homeLeagueSk(input.leagueId)), undefined);
});


function homeCoverageHarness(client: InMemoryDynamoClient) {
  const manifest = { migrationId: "home-lookup-test", accountId: "123456789012", region: "ap-southeast-2", tableName: "threefc_test",
    tableArn: "arn:aws:dynamodb:ap-southeast-2:123456789012:table/threefc_test", writerSha: "a".repeat(40), writerVersion: 1 as const,
    reviewedPlan: "https://github.com/ajfisher/3fc/pull/233", drainedAt: "2026-10-08T00:00:00Z" };
  return new HomeLeagueCoverageRunner(client, manifest, () => "2026-10-08T00:01:00Z");
}

test("home lookup coverage repairs bounded pages, verifies separately and safely replays a lost page response", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "coverage", name: "Coverage", createdByUserId: "owner" });
  for (let i = 0; i < 30; i++) {
    await repository.grantLeagueAccess({ leagueId: "coverage", userId: `member-${i}`, role: "viewer", grantedByUserId: "owner" });
    client.deleteItem(homeAccountPk(`member-${i}`), homeLeagueSk("coverage"));
  }
  let lost = true, maxActions = 0, scans = 0;
  const base = homeCoverageHarness(client);
  const runner = new HomeLeagueCoverageRunner({ async send(command: unknown) {
    if (command instanceof ScanCommand) { assert.equal(command.input.Limit, 1000); assert.equal(command.input.ConsistentRead, true); assert.match(command.input.FilterExpression!, /:aclPrefix/); scans++; }
    if (command instanceof TransactWriteItemsCommand) maxActions = Math.max(maxActions, command.input.TransactItems!.length);
    const result = await client.send(command);
    if (command instanceof TransactWriteItemsCommand && command.input.TransactItems!.length > 1 && lost) { lost = false; throw new Error("lost response"); }
    return result;
  } }, base.manifest);
  await runner.begin();
  await assert.rejects(runner.step(), /lost response/);
  assert.equal((await runner.status())!.pages, 0, "lost chunk response leaves the physical checkpoint unchanged");
  let seenVerification = false;
  for (let n = 0; n < 30; n++) {
    const state = await runner.status();
    if (state!.phase === "verification") seenVerification = true;
    if (state!.phase === "ready") break;
    await runner.step();
  }
  const ready = (await runner.status())!;
  assert.equal(ready.phase, "ready"); assert.ok(seenVerification); assert.equal(scans, 3); assert.ok(maxActions <= 76);
  assert.equal(ready.repaired, 31); assert.equal(ready.verified, 31);
  for (let i = 0; i < 30; i++) assert.ok(client.readItem(homeAccountPk(`member-${i}`), homeLeagueSk("coverage")));
  await assert.rejects(runner.begin(), /Disable/);
  assert.equal((await runner.disable())!.phase, "disabled");
  assert.notEqual((await runner.begin()).epoch, ready.epoch);
});

test("home lookup coverage cannot checkpoint a raced ACL page or repair discovery for a deleted league", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "coverage-race", name: "Race", createdByUserId: "owner" });
  client.deleteItem(homeAccountPk("owner"), homeLeagueSk("coverage-race"));
  const runner = homeCoverageHarness(client); const before = await runner.begin();
  const acl = client.readItem("LEAGUE#coverage-race", "ACL#USER#owner")!;
  client.runBeforeNextPut(() => client.seedItem({ ...acl, data: { S: JSON.stringify({ ...JSON.parse(acl.data!.S!), role: "viewer" }) } }));
  await assert.rejects(runner.step());
  assert.deepEqual(await runner.status(), before, "changed ACL prevents page repair and checkpoint advancement");
  assert.equal(client.readItem(homeAccountPk("owner"), homeLeagueSk("coverage-race")), undefined);
  client.runBeforeNextPut(() => client.deleteItem("LEAGUE#coverage-race", "METADATA"));
  await assert.rejects(runner.step());
  assert.deepEqual(await runner.status(), before);
  assert.equal(client.readItem(homeAccountPk("owner"), homeLeagueSk("coverage-race")), undefined);
  assert.equal((await runner.step()).phase, "verification");
  assert.equal((await runner.step()).phase, "ready");
  assert.equal((await runner.status())!.verified, 0, "orphan ACL cannot discover a deleted league");
});

test("home lookup verification refuses missing pointer and malformed reserved ACL without advancing readiness", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "coverage-invalid", name: "Invalid", createdByUserId: "owner" });
  const runner = homeCoverageHarness(client); await runner.begin();
  assert.equal((await runner.step()).phase, "verification");
  const before = await runner.status();
  client.deleteItem(homeAccountPk("owner"), homeLeagueSk("coverage-invalid"));
  await assert.rejects(runner.step(), /reconciliation/); assert.deepEqual(await runner.status(), before);
  await runner.disable(); await runner.begin();
  const malformed = client.readItem("LEAGUE#coverage-invalid", "ACL#USER#owner")!;
  client.seedItem({ ...malformed, data: { S: JSON.stringify({ leagueId: "coverage-invalid", userId: "other", role: "admin" }) } });
  const corruptBefore = await runner.status();
  await assert.rejects(runner.step(), /reconciliation/); assert.deepEqual(await runner.status(), corruptBefore);
});

test("home lookup reconciliation rejects a different manifest and repeating scan checkpoint", async () => {
  const client = new InMemoryDynamoClient(), runner = homeCoverageHarness(client); await runner.begin();
  const changed = new HomeLeagueCoverageRunner(client, { ...runner.manifest, writerSha: "b".repeat(40) });
  await assert.rejects(changed.step(), /reconciliation/);
  let cursor: Item | undefined;
  const repeating = new HomeLeagueCoverageRunner({ async send(command: unknown) {
    if (command instanceof ScanCommand) {
      cursor ??= { pk: { S: "fake" }, sk: { S: "key" } }; return { Items: [], LastEvaluatedKey: cursor };
    }
    return client.send(command);
  } }, runner.manifest);
  await repeating.step(); const before = await repeating.status();
  await assert.rejects(repeating.step(), /reconciliation/); assert.deepEqual(await repeating.status(), before);
});


async function readyHomeCoverage(client: InMemoryDynamoClient) {
  const runner = homeCoverageHarness(client); await runner.begin();
  for (let n = 0; n < 100; n++) {
    if ((await runner.status())!.phase === "ready") return runner;
    await runner.step();
  }
  throw new Error("fixture coverage did not complete");
}

test("home paged read bounds work across unrelated table growth and uses both verified identifiers", async () => {
  const { client, repository } = createRepositoryHarness();
  for (let i = 0; i < 12; i++) {
    await repository.createLeague({ leagueId: `home-${i}`, name: `League ${i}`, createdByUserId: "other" });
    await repository.grantLeagueAccess({ leagueId: `home-${i}`, userId: i % 2 ? "subject" : "email@example.test", role: "viewer", grantedByUserId: "other" });
  }
  await repository.grantLeagueAccess({ leagueId: "home-0", userId: "subject", role: "admin", grantedByUserId: "other" });
  const coverage = await readyHomeCoverage(client);
  assert.equal(await repository.listHomeLeagues({ userIds: ["subject", "email@example.test"] }), null, "ready does not enable reader");
  await setHomeLeagueReader(client, coverage.manifest, true);
  let calls = 0, scans = 0;
  const reader = new HomeLeagueRead({ async send(command: unknown) { calls++; if (command instanceof ScanCommand) scans++; return client.send(command); } }, "threefc_test", "a".repeat(40));
  const before = await reader.list({ userIds: ["subject", "email@example.test"] });
  assert.equal(before!.complete, true); assert.equal(before!.leagues.length, 12); assert.equal(before!.hasManagementAccess, true);
  assert.equal(calls, 4); assert.equal(scans, 0);
  for (let i = 0; i < 1000; i++) client.seedItem(identityItem(`GAME#unrelated-${i}`, "METADATA", "game", { gameId: `unrelated-${i}` }, "2026-10-08T00:00:00Z"));
  calls = 0; assert.deepEqual(await reader.list({ userIds: ["subject", "email@example.test"] }), before);
  assert.equal(calls, 4); assert.equal(scans, 0);
  assert.ok(before!.leagues.every(row => !Object.hasOwn(row, "createdByUserId")), "screen response excludes private creator identifiers");
});

test("home pagination never claims no management before completion and rejects account or epoch cursor reuse", async () => {
  const { client, repository } = createRepositoryHarness();
  for (let i = 0; i < 15; i++) await repository.createLeague({ leagueId: `page-${i}`, name: `Page ${i}`, createdByUserId: "other" });
  const sorted = Array.from({ length: 15 }, (_, i) => `page-${i}`).sort((a, b) => homeLeagueSk(a).localeCompare(homeLeagueSk(b)));
  for (const id of sorted) await repository.grantLeagueAccess({ leagueId: id, userId: "viewer", role: id === sorted.at(-1) ? "admin" : "viewer", grantedByUserId: "other" });
  const coverage = await readyHomeCoverage(client); await setHomeLeagueReader(client, coverage.manifest, true);
  const page = await repository.listHomeLeagues({ userIds: ["viewer"] });
  assert.equal(page!.leagues.length, 10); assert.equal(page!.complete, false); assert.equal(page!.hasManagementAccess, null);
  const last = await repository.listHomeLeagues({ userIds: ["viewer"], cursor: page!.cursor! });
  assert.equal(last!.leagues.length, 5); assert.equal(last!.complete, true); assert.equal(last!.hasManagementAccess, true);
  await assert.rejects(repository.listHomeLeagues({ userIds: ["other"], cursor: page!.cursor! }), (error: unknown) => error instanceof PlayerIdentityError && error.code === "home_cursor_invalid");
  await coverage.disable(); await coverage.begin();
  for (let n = 0; n < 100 && (await coverage.status())!.phase !== "ready"; n++) await coverage.step();
  await setHomeLeagueReader(client, coverage.manifest, true);
  await assert.rejects(repository.listHomeLeagues({ userIds: ["viewer"], cursor: page!.cursor! }), (error: unknown) => error instanceof PlayerIdentityError && error.code === "home_cursor_invalid");
});

test("home read ignores stale candidates under atomic ACL/deletion snapshots and rolls back explicitly", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "home-stale", name: "Stale", createdByUserId: "owner" });
  const coverage = await readyHomeCoverage(client); await setHomeLeagueReader(client, coverage.manifest, true);
  client.deleteItem("LEAGUE#home-stale", "ACL#USER#owner");
  const revoked = await repository.listHomeLeagues({ userIds: ["owner"] });
  assert.deepEqual(revoked, { leagues: [], complete: true, cursor: null, hasManagementAccess: false });
  await repository.grantLeagueAccess({ leagueId: "home-stale", userId: "owner", role: "admin", grantedByUserId: "owner" });
  client.seedItem(identityItem("LEAGUE#home-stale", "DELETION", "leagueDeletion", {}, "2026-10-08T00:00:00Z"));
  assert.equal((await repository.listHomeLeagues({ userIds: ["owner"] }))!.leagues.length, 0);
  await coverage.disable();
  await assert.rejects(repository.listHomeLeagues({ userIds: ["owner"] }), (error: unknown) => error instanceof PlayerIdentityError && error.status === 503);
  await setHomeLeagueReader(client, coverage.manifest, false);
  assert.equal(await repository.listHomeLeagues({ userIds: ["owner"] }), null, "disabled reader selects retained legacy access path");
  await assert.rejects(setHomeLeagueReader(client, coverage.manifest, true), /temporarily unavailable/);
});

test("home paged shared route validates query and response and binds identities only to session", async () => {
  const session = { sessionId: "session", email: "verified@example.test", subject: "subject", createdAt: "2026-10-08T00:00:00Z", expiresAt: "2026-10-09T00:00:00Z" };
  const input = { session, repository: { async listHomeLeagues(value: { userIds: readonly string[] }) {
    assert.deepEqual(value.userIds, ["subject", "verified@example.test"]);
    return { leagues: [], hasManagementAccess: false, cursor: null, complete: true };
  } } };
  assert.equal((await handleHomeLeaguePage({ ...input, rawQueryString: "page=1" }))!.statusCode, 200);
  assert.equal(await handleHomeLeaguePage({ ...input, rawQueryString: "" }), null);
  for (const query of ["page=1&page=1", "page=1&userId=attacker", "page=1&cursor=", "page=1&cursor=%XX", "page=2"])
    assert.equal((await handleHomeLeaguePage({ ...input, rawQueryString: query }))!.statusCode, 400);
  assert.equal((await handleHomeLeaguePage({ ...input, session: null, rawQueryString: "page=1" }))!.statusCode, 401);
  assert.equal((await handleHomeLeaguePage({ ...input, rawQueryString: "page=1", repository: { listHomeLeagues: async () => ({ leagues: [], complete: false, cursor: "next", hasManagementAccess: false }) } }))!.statusCode, 503);
});


test("home paged Lambda route serves the same bounded contract with no-store", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "lambda-home", name: "Lambda Home", createdByUserId: "owner" });
  const coverage = await readyHomeCoverage(client); await setHomeLeagueReader(client, coverage.manifest, true);
  const unused = async (): Promise<never> => { throw new Error("unused dependency"); };
  const handler = createLambdaCoreHandler({ repository, magicLinkRateLimiter: { consumeMagicLinkStart: unused },
    magicLinkService: { getSession: async () => ({ sessionId: "session", email: "owner", createdAt: "2026-10-08T00:00:00Z", expiresAt: "2026-10-09T00:00:00Z" }), start: unused, complete: unused, revokeSession: unused },
    sessionCookieName: "session", sessionCookieSecure: true, corsAllowedOrigins: [], appBaseUrl: "https://3fc.football" });
  const result = await handler({ rawPath: "/v1/leagues", rawQueryString: "page=1", cookies: ["session=session"], requestContext: { http: { method: "GET" } } });
  assert.equal(result.statusCode, 200); assert.equal(result.headers!["Cache-Control"], "no-store");
  assert.deepEqual(JSON.parse(result.body!), { leagues: [{ leagueId: "lambda-home", name: "Lambda Home", slug: null }], hasManagementAccess: true, complete: true, cursor: null });
});


test("home reader activation retains coverage across compatible commits and rejects different maintenance contracts", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "writer-fence", name: "Writer Fence", createdByUserId: "owner" });
  const coverage = await readyHomeCoverage(client);
  const original = await coverage.status();
  const compatible = { ...coverage.manifest, writerSha: "b".repeat(40), drainedAt: "2026-10-10T00:00:00Z", reviewedPlan: "https://github.com/ajfisher/3fc/pull/999" };
  await setHomeLeagueReader(client, compatible, true);
  assert.deepEqual(await coverage.status(), original, "activation keeps original backfill provenance immutable");
  assert.equal((await new HomeLeagueRead(client, "threefc_test", compatible.writerSha).list({ userIds: ["owner"] }))!.leagues.length, 1);
  for (const writer of ["", "malformed"]) await assert.rejects(new HomeLeagueRead(client, "threefc_test", writer).list({ userIds: ["owner"] }), /temporarily unavailable/);
  for (const writerVersion of [2, 0, undefined]) {
    client.seedItem(identityItem("HOME_LOOKUP", "CONTROL", "homeLeagueCoverage", { ...original, manifest: { ...coverage.manifest, writerVersion } }, "2026-10-10T00:00:00Z"));
    await assert.rejects(new HomeLeagueRead(client, "threefc_test", compatible.writerSha).list({ userIds: ["owner"] }), /temporarily unavailable/);
  }
  client.seedItem(identityItem("HOME_LOOKUP", "CONTROL", "homeLeagueCoverage", original, "2026-10-10T00:00:00Z"));
  let writes = 0;
  const tracked = { async send(command: unknown) { if (command instanceof TransactWriteItemsCommand) writes++; return client.send(command); } };
  await assert.rejects(setHomeLeagueReader(tracked, { ...compatible, writerVersion: 2 }, true), /reconciliation/);
  assert.equal(writes, 0);
  await setHomeLeagueReader(client, compatible, false);
  assert.equal(await new HomeLeagueRead(client, "threefc_test", compatible.writerSha).list({ userIds: ["owner"] }), null);
  await setHomeLeagueReader(client, compatible, true);
  assert.equal((await new HomeLeagueRead(client, "threefc_test", compatible.writerSha).list({ userIds: ["owner"] }))!.leagues.length, 1);
});


test("home coverage advances empty filtered physical pages without declaring readiness", async () => {
  const client = new InMemoryDynamoClient();
  for (let i = 0; i < 2500; i++) client.seedItem(identityItem(`GAME#noise-${String(i).padStart(4, "0")}`, "METADATA", "game", { gameId: `noise-${i}` }, "2026-10-10T00:00:00Z"));
  const runner = homeCoverageHarness(client); await runner.begin();
  const first = await runner.step();
  assert.equal(first.phase, "backfill"); assert.ok(first.cursor); assert.equal(first.repaired, 0);
  const second = await runner.step();
  assert.equal(second.phase, "backfill"); assert.ok(second.cursor); assert.notDeepEqual(second.cursor, first.cursor);
  const third = await runner.step();
  assert.equal(third.phase, "verification"); assert.equal(third.cursor, null);
  await runner.step(); await runner.step();
  const ready = await runner.step();
  assert.equal(ready.phase, "ready"); assert.equal(ready.pages, 6); assert.equal(ready.verified, 0);
});

test("home coverage rechecks operator evidence before each chunk and final checkpoint", async () => {
  for (const failAt of [2, 3]) {
    const { client, repository } = createRepositoryHarness();
    await repository.createLeague({ leagueId: "chunks", name: "Chunks", createdByUserId: "owner" });
    for (let i = 0; i < 30; i++) {
      const user = `member-${String(i).padStart(2, "0")}`;
      await repository.grantLeagueAccess({ leagueId: "chunks", userId: user, role: "viewer", grantedByUserId: "owner" });
      client.deleteItem(homeAccountPk(user), homeLeagueSk("chunks"));
    }
    const runner = homeCoverageHarness(client); const before = await runner.begin();
    let checks = 0;
    await assert.rejects(runner.step(() => { if (++checks === failAt) throw new Error("deployment changed"); }), /deployment changed/);
    assert.equal(checks, failAt); assert.deepEqual(await runner.status(), before, "partial writes never checkpoint an unverified page");
    assert.ok(client.readItem(homeAccountPk("member-00"), homeLeagueSk("chunks")), "first chunk completed before the evidence changed");
    assert.equal(Boolean(client.readItem(homeAccountPk("owner"), homeLeagueSk("chunks"))), true);
    assert.equal((await runner.step()).repaired, 31, "replay counts a physical page once");
    assert.equal((await runner.step()).verified, 31);
  }
});

test("home coverage disable between completed chunks fences remaining writes and readiness", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "disabled-chunks", name: "Chunks", createdByUserId: "owner" });
  for (let i = 0; i < 30; i++) await repository.grantLeagueAccess({ leagueId: "disabled-chunks", userId: `member-${i}`, role: "viewer", grantedByUserId: "owner" });
  const runner = homeCoverageHarness(client); await runner.begin();
  let checks = 0;
  await assert.rejects(runner.step(async () => { if (++checks === 2) await runner.disable(); }));
  assert.equal((await runner.status())!.phase, "disabled"); assert.equal((await runner.status())!.pages, 0);
});

test("home coverage lost final checkpoint response resumes from its committed physical page", async () => {
  const client = new InMemoryDynamoClient(); const base = homeCoverageHarness(client);
  let lose = false;
  const runner = new HomeLeagueCoverageRunner({ async send(command: unknown) {
    const result = await client.send(command);
    if (lose && command instanceof TransactWriteItemsCommand) { lose = false; throw new Error("lost checkpoint response"); }
    return result;
  } }, base.manifest);
  await runner.begin(); lose = true;
  await assert.rejects(runner.step(), /lost checkpoint response/);
  assert.equal((await runner.status())!.phase, "verification"); assert.equal((await runner.status())!.pages, 1);
  assert.equal((await runner.step()).phase, "ready"); assert.equal((await runner.status())!.pages, 2);
});


test("home coverage bounds dense ACL page work and resumes beyond completed physical checkpoints", async () => {
  const { client, repository } = createRepositoryHarness();
  await repository.createLeague({ leagueId: "dense", name: "Dense", createdByUserId: "owner" });
  for (let i = 0; i < 120; i++) {
    await repository.grantLeagueAccess({ leagueId: "dense", userId: `member-${String(i).padStart(3, "0")}`, role: "viewer", grantedByUserId: "owner" });
    client.deleteItem(homeAccountPk(`member-${String(i).padStart(3, "0")}`), homeLeagueSk("dense"));
  }
  const base = homeCoverageHarness(client); const limits: number[] = [];
  const runner = new HomeLeagueCoverageRunner({ async send(command: unknown) {
    if (command instanceof ScanCommand) limits.push(command.input.Limit!);
    return client.send(command);
  } }, base.manifest);
  await runner.begin(); let prior = (await runner.status())!;
  for (let n = 0; n < 20 && prior.phase !== "ready"; n++) {
    let guards = 0;
    const next = await runner.step(() => { if (++guards > 3) throw new Error("dense page exceeded bounded mutation work"); });
    assert.ok(guards <= 3); assert.ok(next.repaired - prior.repaired <= 50); assert.ok(next.verified - prior.verified <= 50);
    if (next.phase === prior.phase && next.cursor) assert.notDeepEqual(next.cursor, prior.cursor);
    prior = next;
  }
  assert.equal(prior.phase, "ready"); assert.equal(prior.repaired, 121); assert.equal(prior.verified, 121);
  assert.ok(limits.includes(50), "dense scan rereads the same physical start with a smaller limit");
  assert.equal(limits[0], 1000); assert.equal(limits[1], 50);
});
