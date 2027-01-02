import { randomUUID } from "node:crypto";
import { GetItemCommand, QueryCommand, TransactWriteItemsCommand, type GetItemCommandOutput,
  type QueryCommandOutput, type TransactWriteItem } from "@aws-sdk/client-dynamodb";
import { TEAM_IDS } from "@3fc/contracts";
import { gamePk, gamePlayerSk, idempotencyPk, leaguePk, playerPk, rosterSk } from "./keys.js";
import { boundedIdentityTransaction, identityCondition, identityDirectorySk, identityLeagueSk, identityPut,
  identitySeasonKey, PlayerIdentityError, PlayerIdentityPlanner, retiredPlayerSk, validateIdentity, validateRetiredPlayer,
  type IdentitySnapshot } from "./player-identity.js";
import { historyComparisonRevisionKey, historyJobKey } from "./player-history-coordinator.js";
import { historyHash, historyKey, historyPartition, type HistoryClient, type HistoryItem } from "./player-history-model.js";
import { historyRetirementPhase, historyRetirementSeal, historyStagingRow } from "./player-history-retirement-policy.js";
import { sendHistoryTransaction } from "./player-history-work.js";

export interface LeaguePlayerDeletionInput { leagueId: string; playerId: string }
type Snapshot = IdentitySnapshot<null>;
type Data = Record<string, unknown>;
const tombstonePk = "PLAYER_IDENTITY_TOMBSTONE";
const digestPattern = /^[a-f0-9]{64}$/;
const emptyPublicationSk = "PUBLISHED";
const snap = (pk: string, sk: string, item: HistoryItem | null = null): Snapshot => ({ pk, sk, item, value: null });
const object = (value: unknown): value is Data => value !== null && typeof value === "object" && !Array.isArray(value);
function eligible(condition: unknown, message: string): asserts condition {
  if (!condition) throw new PlayerIdentityError("profile_deletion_blocked", 409, message);
}
const historyHeld = "Player history is still being checked or cleaned up. Try again later.";
const proofMissing = "Only unused players created in a scheduled game and removed while unassigned can be deleted here.";
const changed = () => new PlayerIdentityError("profile_deletion_changed", 409, "The player changed. Open a new preview before deleting.");

function data(row: Snapshot | undefined, type: string): Data {
  eligible(row?.item?.entityType?.S === type && row.item.data?.S, "The player’s records could not be verified.");
  const value: unknown = JSON.parse(row.item.data.S);
  eligible(object(value), "The player’s records could not be verified.");
  return value;
}

function emptyHistory(history: Snapshot[], job: Snapshot, scope: LeaguePlayerDeletionInput, historyPk: string): void {
  if (!job.item) {
    eligible(history.length === 0, historyHeld);
    return;
  }
  const value = data(job, "playerHistoryJob");
  eligible(value.status === "done" && value.spec === null &&
    value.leagueId === scope.leagueId && value.playerId === scope.playerId, historyHeld);
  const pointer = history.find(row => row.sk === emptyPublicationSk);
  const publication = data(pointer, "playerHistoryPublication");
  eligible(publication.leagueId === scope.leagueId && publication.playerId === scope.playerId &&
    typeof publication.generation === "string" && publication.latest === null &&
    Array.isArray(publication.seasons) && publication.seasons.length === 0 &&
    publication.previousGeneration === null && publication.projectionGeneration === undefined, historyHeld);
  const target = { ...scope, generation: publication.generation };
  const suffix = historyHash(target.generation);
  const prefix = "GEN#" + suffix + "#";
  const audit = history.find(row => row.sk === "PUBLICATION#" + suffix);
  eligible(audit?.item?.entityType?.S === "playerHistoryPublicationAudit" &&
    audit.item.data?.S === pointer?.item?.data?.S, historyHeld);
  const meta = history.find(row => row.sk === prefix + "META");
  eligible(meta?.item && historyRetirementPhase(meta.item, target) === "published", historyHeld);
  const keys = data(meta, "playerHistoryGeneration").summaryKeys;
  eligible(object(keys) && typeof keys.CAREER === "string" && Object.values(keys).every(key =>
    history.some(row => row.sk === key && row.item?.entityType?.S === "playerHistorySummary")), historyHeld);
  for (const row of history) {
    if (row === pointer || row === audit || row === meta) continue;
    eligible(row.pk === historyPk && row.sk.startsWith(prefix) && row.item, historyHeld);
    const type = row.item.entityType?.S;
    if (type === "playerHistorySummary") {
      const { state } = data(row, type);
      const totals = object(state) ? state.totals : null;
      eligible(object(totals) && totals.played === 0 && totals.goals === 0 && totals.assists === 0, historyHeld);
    } else if (type === "playerHistoryStagingSeal") {
      historyRetirementSeal(row.item, target);
    } else if (type === "playerHistoryFact" || type === "playerHistoryFactIdentity") {
      const { facts } = data(row, type);
      eligible(object(facts) && facts.leagueId === scope.leagueId && Array.isArray(facts.roster) &&
        Array.isArray(facts.goals) && !JSON.stringify(facts).includes(JSON.stringify(scope.playerId)), historyHeld);
    } else {
      eligible(historyStagingRow(row.item, target), historyHeld);
    }
  }
}

export class LeaguePlayerDeletion {
  private readonly identities: PlayerIdentityPlanner;
  constructor(private readonly client: HistoryClient, private readonly tableName: string) {
    this.identities = new PlayerIdentityPlanner(client, tableName);
  }

  private async get(pk: string, sk: string): Promise<Snapshot> {
    const result = await this.client.send(new GetItemCommand({
      TableName: this.tableName, Key: historyKey(pk, sk), ConsistentRead: true,
    })) as GetItemCommandOutput;
    return snap(pk, sk, result.Item);
  }

  private async partition(pk: string, limit: number): Promise<Snapshot[]> {
    const result = await this.client.send(new QueryCommand({
      TableName: this.tableName, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": { S: pk } },
      ConsistentRead: true, Limit: limit + 1,
    })) as QueryCommandOutput;
    const rows = result.Items ?? [];
    eligible(rows.length <= limit && !Object.keys(result.LastEvaluatedKey ?? {}).length &&
      rows.every(row => row.pk?.S === pk && row.sk?.S) && new Set(rows.map(row => row.sk.S)).size === rows.length,
    "This player has other records that must be kept.");
    return rows.map(row => snap(pk, row.sk.S!, row));
  }

  private async commit(actions: TransactWriteItem[]) {
    await sendHistoryTransaction(this.client, new TransactWriteItemsCommand({ TransactItems: boundedIdentityTransaction(actions) }));
  }

  private async plan(input: LeaguePlayerDeletionInput, authority: TransactWriteItem[]) {
    const { leagueId, playerId } = input;
    const league = leaguePk(leagueId), pk = playerPk(playerId);
    const [directory, marker] = await Promise.all([
      this.get(league, identityDirectorySk(playerId)), this.get(tombstonePk, retiredPlayerSk(playerId)),
    ]);
    if (!directory.item || marker.item) throw new PlayerIdentityError("profile_unavailable", 404, "This profile is no longer available in this league.");
    const entry = data(directory, "leaguePlayer");
    eligible(entry.playerId === playerId && entry.active === true, proofMissing);
    const [control, playerRows, revision, job, comparison] = await Promise.all([
      this.identities.readControl(), this.partition(pk, 8), this.get(league, "PLAYER_DIRECTORY"),
      this.get(league, historyJobKey(playerId)), this.get(league, historyComparisonRevisionKey(playerId)),
    ]);
    this.identities.requireCoverage(control);
    eligible(!comparison.item, "This player has a history comparison that must be kept.");
    const find = (sk: string) => playerRows.find(row => row.sk === sk);
    const profile = data(find("PROFILE"), "player");
    eligible(profile.playerId === playerId && profile.claimedByUserId === null &&
      typeof profile.nickname === "string" && !profile.portrait && !profile.avatarUrl,
    "This profile is linked to an account or has profile information that must be kept.");
    eligible(!find("CLAIM_INVITATION"), "This player has a profile invitation that must be kept.");
    const identity = validateIdentity(data(find("IDENTITY"), "playerIdentity"), playerId);
    const origin = identity.unusedGameProfile;
    eligible(identity.rootId === playerId && identity.members.length === 1 && identity.identityVersion === 0 &&
      origin?.state === "removed" && origin.leagueId === leagueId && origin.writeVersion === identity.writeVersion, proofMissing);
    const member = data(find(identityLeagueSk(leagueId)), "playerLeagueMembership");
    const season = data(find(identitySeasonKey(leagueId, origin.seasonId)), "playerSeasonMembership");
    eligible(playerRows.length === 4 && member.leagueId === leagueId && member.playerId === playerId &&
      season.leagueId === leagueId && season.playerId === playerId && season.seasonId === origin.seasonId,
    "This player has other registrations or profile records that must be kept.");
    eligible(typeof data(revision, "playerDirectoryRevision").revision === "string", "The player list is temporarily unavailable.");

    const historyPk = historyPartition(leagueId, playerId);
    const game = gamePk(origin.gameId);
    const [receipt, slots, history, live] = await Promise.all([
      this.get(origin.receiptPk, "METADATA"),
      Promise.all([gamePlayerSk(playerId), ...TEAM_IDS.map(team => rosterSk(team, playerId))]
        .filter(sk => Buffer.byteLength(sk) <= 1024).map(sk => this.get(game, sk))),
      this.partition(historyPk, 25),
      this.identities.liveScope("league", [leagueId]),
    ]);
    eligible(slots.every(row => !row.item), "This player is still registered in a game.");
    eligible(receipt.item, "The original player creation is still being checked. Try again later.");
    const saved = data(receipt, "idempotency");
    eligible(typeof saved.scope === "string" && saved.scope.endsWith(":POST:/v1/games/" + encodeURIComponent(origin.gameId) + "/players") &&
      typeof saved.key === "string" && idempotencyPk(saved.scope, saved.key) === receipt.pk &&
      typeof saved.requestHash === "string" && digestPattern.test(saved.requestHash) &&
      saved.responseStatusCode === 201 && typeof saved.responseBody === "string" && !receipt.item.ttlEpoch && !receipt.item.ttl,
    "The original player creation could not be verified.");
    const response: unknown = JSON.parse(saved.responseBody);
    eligible(object(response) && response.playerId === playerId, "The original player creation could not be verified.");
    emptyHistory(history, job, input, historyPk);
    const check = (row: Snapshot) => identityCondition(this.tableName, row);
    const removed = [...playerRows, directory, ...history, ...(job.item ? [job] : [])];
    const checks = [...authority, this.identities.writableControl(control), live, check(comparison),
      ...slots.map(check), ...(!job.item ? [check(job), check(snap(historyPk, emptyPublicationSk))] : [])];
    const observed = [...removed, receipt, revision, marker].map(check);
    const approval = historyHash("organiser-profile-deletion-preview-v1", this.tableName, leagueId, playerId,
      JSON.stringify(checks), JSON.stringify(observed));
    return { removed, checks, approval, receipt, saved, revision, marker, nickname: profile.nickname, observed };
  }

  async preview(input: LeaguePlayerDeletionInput, authority: TransactWriteItem[]) {
    const plan = await this.plan(input, authority);
    // The preview uses the same conditions as confirmation, without writing.
    await this.commit([...plan.checks, ...plan.observed]);
    return { status: "eligible" as const, player: { playerId: input.playerId, nickname: plan.nickname }, approval: plan.approval };
  }

  private async replay(input: LeaguePlayerDeletionInput & { approval: string }, authority: TransactWriteItem[]) {
    const marker = await this.get(tombstonePk, retiredPlayerSk(input.playerId));
    if (!marker.item) return false;
    const value = validateRetiredPlayer(data(marker, "playerIdentityTombstone"), historyHash(input.playerId));
    if (value.leagueId !== input.leagueId || value.scopeHash !== this.scope(input) || value.fingerprint !== input.approval) throw changed();
    await this.commit([...authority, identityCondition(this.tableName, marker)]);
    return true;
  }

  private scope(input: LeaguePlayerDeletionInput) {
    return historyHash("organiser-profile-deletion", input.leagueId, input.playerId);
  }

  async confirm(input: LeaguePlayerDeletionInput & { approval: string }, authority: TransactWriteItem[], now: string) {
    if (!digestPattern.test(input.approval)) throw changed();
    const result = { status: "deleted" as const, playerId: input.playerId };
    if (await this.replay(input, authority)) return result;
    try {
      const plan = await this.plan(input, authority);
      if (plan.approval !== input.approval) throw changed();
      await this.commit([
        ...plan.checks,
        ...plan.removed.map(row => ({ Delete: identityCondition(this.tableName, row).ConditionCheck! })),
        identityPut(this.tableName, plan.revision, "playerDirectoryRevision", { revision: randomUUID() }, now),
        identityPut(this.tableName, plan.receipt, "idempotency", { ...plan.saved, responseStatusCode: 410,
          responseBody: JSON.stringify({ error: "gone", code: "player_deleted", message: "This player profile was deleted." }) }, now),
        identityPut(this.tableName, plan.marker, "playerIdentityTombstone", { kind: "player", ids: [input.playerId],
          leagueId: input.leagueId, retiredAt: now, scopeHash: this.scope(input), fingerprint: input.approval,
          historyJobKey: historyJobKey(input.playerId) }, now),
      ]);
    } catch (error) {
      if (!await this.replay(input, authority)) throw error;
    }
    return result;
  }
}
