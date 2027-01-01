import { createHash, randomUUID } from "node:crypto";
import { GetItemCommand, QueryCommand, ScanCommand, TransactWriteItemsCommand, type GetItemCommandOutput,
  type QueryCommandOutput, type ScanCommandOutput, type TransactWriteItem } from "@aws-sdk/client-dynamodb";
import { gamePk, gamePlayerSk, idempotencyPk, leaguePk, playerPk, rosterSk, seasonSk } from "./keys.js";
import { validateFinishedCorrectionScope } from "./finished-registration-correction.js";
import { boundedIdentityTransaction, identityCondition, identityDirectorySk, identityGameSk, identityLeagueSk, identityPut,
  identitySeasonKey, PlayerIdentityPlanner, retiredPlayerSk, validateRetiredPlayer, validateIdentity,
  type IdentitySnapshot } from "./player-identity.js";
import { historyHash, historyPartition, historySourceVersion, type HistoryClient, type HistoryItem } from "./player-history-model.js";
import { historyPublicationCurrent, readHistoryCoverage } from "./player-history-coverage.js";
import { HISTORY_READINESS_KEY } from "./player-history-readiness.js";
import { historyComparisonRevisionKey } from "./player-history-coordinator.js";
import { historyArchiveRetirementPartition, historyAwardRetirementPartition, historyControlRetirementPartition,
  historyResultRetirementPartition, historyRetiredOutputRetirementPartition, historyRetirementPartition } from "./player-history-retirement.js";
import { planCorrectedProfileArchive } from "./corrected-profile-archive.js";

type Mode = "archive" | "profile";
type Scope = ReturnType<typeof validateFinishedCorrectionScope> & { playerId: string };
type Rows = ReadonlyMap<string, HistoryItem>;
type Key = { pk: string; sk: string };
type Change = Key & { action: "delete" | "update" | "create" };
type RowData = Record<string, unknown>;
type Plan = { stage: string; actions: TransactWriteItem[]; changes: Change[] };
const correctionSk = "FINISHED_REGISTRATION_CORRECTION";
const tombstonePk = "PLAYER_IDENTITY_TOMBSTONE";
// Producers precede consumers so a scheduled pass moving a ticket between
// partitions cannot make the same continuously live ticket disappear.
const queues = [historyRetirementPartition, historyResultRetirementPartition, historyAwardRetirementPartition,
  historyRetiredOutputRetirementPartition, historyArchiveRetirementPartition, historyControlRetirementPartition];
const digestPattern = /^[0-9a-f]{64}$/;

export class CorrectedProfileRetirementError extends Error {
  constructor(readonly code: string) { super(code); }
}
function requireState(condition: unknown, code: string): asserts condition {
  if (!condition) throw new CorrectedProfileRetirementError(code);
}
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const object = (value: unknown): value is RowData => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && Boolean(value.trim());
const id = (pk: string, sk: string) => JSON.stringify([pk, sk]);
const rowId = (row: HistoryItem) => id(row.pk!.S!, row.sk!.S!);
const itemKey = (row: HistoryItem): Key => ({ pk: row.pk!.S!, sk: row.sk!.S! });
const scopeHash = (scope: Scope) => digest([scope.leagueId, scope.seasonId, scope.gameId, scope.gameStartTs, scope.playerIds]);
const retirementScopeHash = (scope: Scope) => digest([scopeHash(scope), scope.playerId]);
const rowAt = (rows: Rows, pk: string, sk: string) => rows.get(id(pk, sk)) ?? null;
const snapshot = (pk: string, sk: string, item: HistoryItem | null): IdentitySnapshot<null> => ({ pk, sk, item, value: null });

export function validateCorrectedProfileScope(stage: unknown, value: unknown): Scope {
  requireState(object(value), "invalid_scope");
  const scope = validateFinishedCorrectionScope(stage, value);
  requireState(typeof value.playerId === "string" && scope.playerIds.includes(value.playerId), "invalid_scope");
  return { ...scope, playerId: value.playerId };
}

function data(item: HistoryItem | null | undefined, type: string): RowData {
  requireState(item?.entityType?.S === type && item.data?.S, "retirement_evidence_missing");
  let value: unknown;
  try { value = JSON.parse(item.data.S); } catch { throw new CorrectedProfileRetirementError("retirement_evidence_invalid"); }
  requireState(object(value), "retirement_evidence_invalid");
  return value;
}

function indexed(rows: HistoryItem[]): Map<string, HistoryItem> {
  requireState(rows.every(row => row.pk?.S && row.sk?.S), "inventory_changed");
  const keys = rows.map(row => [rowId(row), row] as const);
  keys.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const map = new Map(keys);
  requireState(map.size === rows.length, "inventory_changed");
  return map;
}

function references(item: HistoryItem, tokens: readonly string[]) {
  const value = JSON.stringify(item);
  return tokens.some(token => value.includes(token));
}

function scopesFor(scope: Scope) {
  const pk = playerPk(scope.playerId), league = leaguePk(scope.leagueId), game = gamePk(scope.gameId);
  const directories = [
    [pk, "PROFILE", "player"],
    [pk, "IDENTITY", "playerIdentity"],
    [pk, identityLeagueSk(scope.leagueId), "playerLeagueMembership"],
    [pk, identitySeasonKey(scope.leagueId, scope.seasonId), "playerSeasonMembership"],
    [league, identityDirectorySk(scope.playerId), "leaguePlayer"],
  ] as const;
  const absent = [
    snapshot(pk, identityGameSk(scope.gameId), null), snapshot(pk, "CLAIM_INVITATION", null),
    snapshot(game, gamePlayerSk(scope.playerId), null),
    ...["red", "blue", "yellow"].map(team => snapshot(game, rosterSk(team, scope.playerId), null)),
  ];
  const jobSk = "HISTORY_JOB#" + historyHash(scope.playerId);
  return { pk, league, game, directories, absent, jobSk, history: historyPartition(scope.leagueId, scope.playerId) };
}

export class CorrectedProfileRetirement {
  private readonly identities: PlayerIdentityPlanner;

  constructor(private readonly client: HistoryClient, private readonly tableName: string, private readonly name: string) {
    this.identities = new PlayerIdentityPlanner(client, tableName);
  }

  private async get(pk: string, sk: string) {
    const output = await this.client.send(new GetItemCommand({
      TableName: this.tableName, Key: { pk: { S: pk }, sk: { S: sk } }, ConsistentRead: true,
    })) as GetItemCommandOutput;
    return output.Item ?? null;
  }

  private async query(pk: string) {
    const rows: HistoryItem[] = [];
    let cursor: HistoryItem | undefined;
    do {
      const page = await this.client.send(new QueryCommand({ TableName: this.tableName, ConsistentRead: true,
        KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": { S: pk } },
        Limit: 150, ExclusiveStartKey: cursor })) as QueryCommandOutput;
      const items = page.Items ?? [];
      requireState(items.every(item => item.pk?.S === pk) && (!page.LastEvaluatedKey || items.length > 0), "inventory_changed");
      rows.push(...items);
      requireState(rows.length <= 3000, "inventory_limit");
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return rows;
  }

  private async externalReferences(scope: Scope): Promise<Rows> {
    // Search explicit IDs and their known hashes without loading unrelated rows.
    // League metadata lets us separately check opaque partitions in other leagues.
    const tokens = [scope.playerId, historyHash(scope.playerId),
      createHash("sha256").update(scope.playerId).digest("hex"), historyHash(scope.leagueId, scope.playerId)];
    const values = { ":league": { S: "league" }, ...Object.fromEntries(tokens.map((token, index) => [`:p${index}`, { S: token }])) };
    const filters = tokens.flatMap((_, index) => ["#pk", "#sk", "#data"].map(field => `contains(${field}, :p${index})`));
    const rows: HistoryItem[] = [];
    let cursor: HistoryItem | undefined;
    let pages = 0, scanned = 0;
    do {
      const page = await this.client.send(new ScanCommand({ TableName: this.tableName, ConsistentRead: true,
        FilterExpression: ["#type = :league", ...filters].join(" OR "),
        ExpressionAttributeNames: { "#type": "entityType", "#pk": "pk", "#sk": "sk", "#data": "data" },
        ExpressionAttributeValues: values, Limit: 400, ExclusiveStartKey: cursor })) as ScanCommandOutput;
      rows.push(...(page.Items ?? []));
      scanned += page.ScannedCount ?? Infinity;
      requireState(++pages <= 450 && scanned <= 120_000 && rows.length <= 5000, "inventory_limit");
      cursor = page.LastEvaluatedKey;
    } while (cursor);

    const leagues = rows.filter(row => row.entityType?.S === "league" && row.pk?.S?.startsWith("LEAGUE#") &&
      row.sk?.S === "METADATA").map(row => row.pk!.S!.slice("LEAGUE#".length)).filter(league => league !== scope.leagueId);
    requireState(leagues.length <= 300, "inventory_limit");
    for (let offset = 0; offset < leagues.length; offset += 8) {
      const foreign = await Promise.all(leagues.slice(offset, offset + 8).map(league => this.client.send(new QueryCommand({
        TableName: this.tableName, ConsistentRead: true, KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": { S: historyPartition(league, scope.playerId) } }, Limit: 1,
      })) as Promise<QueryCommandOutput>));
      requireState(foreign.every(page => !page.Items?.length && !page.LastEvaluatedKey), "profile_has_external_references");
    }
    return indexed(rows);
  }

  private async loadArchive(scope: Scope): Promise<Rows> {
    const rows = await this.archiveContext(scope);
    for (const queue of queues) {
      for (const row of await this.query(queue)) rows.set(rowId(row), row);
    }
    return rows;
  }

  private async archiveContext(scope: Scope) {
    const { pk, league, game, history, absent } = scopesFor(scope);
    const groups = await Promise.all([pk, league, history].map(key => this.query(key)));
    const shared = await Promise.all([
      this.get(game, "METADATA"), this.get(game, correctionSk), this.get("PLAYER_IDENTITY", "CONTROL"),
      this.get(HISTORY_READINESS_KEY.pk, HISTORY_READINESS_KEY.sk),
      ...absent.filter(row => row.pk === game).map(row => this.get(row.pk, row.sk)),
    ]);
    return indexed([...groups.flat(), ...shared.filter((item): item is HistoryItem => item !== null)]);
  }

  private async readReceipt(scope: Scope) {
    const key = { pk: tombstonePk, sk: retiredPlayerSk(scope.playerId) };
    const item = await this.get(key.pk, key.sk);
    if (!item) return null;
    const marker = validateRetiredPlayer(data(item, "playerIdentityTombstone"), historyHash(scope.playerId));
    requireState(marker.leagueId === scope.leagueId && marker.scopeHash === retirementScopeHash(scope), "receipt_conflict");
    return { status: "already_applied" as const, fingerprint: marker.fingerprint, stage: "profile", changes: [] };
  }

  private async plan(scope: Scope, mode: Mode, now: string) {
    const { pk, league, game, history, directories, absent, jobSk } = scopesFor(scope);
    const comparisonKey = historyComparisonRevisionKey(scope.playerId);
    const comparisonRevision = await this.get(league, comparisonKey);
    const rows = await this.loadArchive(scope);
    const get = (p: string, s: string) => rowAt(rows, p, s);
    requireState(comparisonRevision?.data?.S === get(league, comparisonKey)?.data?.S, "stale_preview");
    if (comparisonRevision) {
      const value = data(comparisonRevision, "playerHistoryComparisonRevision");
      requireState(value.leagueId === scope.leagueId && value.playerId === scope.playerId && text(value.revision),
        "retirement_evidence_invalid");
    }
    const correction = get(game, correctionSk), gameRow = get(game, "METADATA");
    const corrected = data(correction, "finishedRegistrationCorrection"), match = data(gameRow, "game");
    requireState(corrected.version === 1 && corrected.scopeHash === scopeHash(scope) &&
      (typeof corrected.fingerprint === "string" && digestPattern.test(corrected.fingerprint)) &&
      match.status === "finished" && match.gameId === scope.gameId && match.gameStartTs === scope.gameStartTs &&
      match.seasonId === scope.seasonId && match.leagueId === scope.leagueId && object(match.result), "finish_correction_required");
    const control = await this.identities.readControl();
    this.identities.requireCoverage(control);
    requireState(control.item?.data?.S === get(control.pk, control.sk)?.data?.S, "stale_preview");
    for (const key of absent) requireState(!get(key.pk, key.sk), "profile_has_registration_or_invitation");
    const anchorRows = directories.map(([p, s, type]) => {
      const item = get(p, s);
      requireState(data(item, type).playerId === scope.playerId && item, "profile_unavailable");
      return item;
    });
    const [profile, identityRow, leagueMembership, seasonMembership, directory] = anchorRows as [HistoryItem, HistoryItem, HistoryItem, HistoryItem, HistoryItem];
    requireState(text(corrected.appliedAt) && identityRow.updatedAt?.S === corrected.appliedAt, "profile_changed_after_correction");
    const identity = validateIdentity(data(identityRow, "playerIdentity"), scope.playerId);
    const value = data(profile, "player");
    const entry = data(directory, "leaguePlayer");
    const playerPartition = [...rows.values()].filter(item => item.pk!.S === pk);
    requireState(playerPartition.length === 4 && value.claimedByUserId === null && !value.portrait && !value.avatarUrl &&
      identity.rootId === scope.playerId && identity.members.length === 1 && entry.active === true &&
      data(leagueMembership, "playerLeagueMembership").leagueId === scope.leagueId &&
      data(seasonMembership, "playerSeasonMembership").leagueId === scope.leagueId &&
      data(seasonMembership, "playerSeasonMembership").seasonId === scope.seasonId, "profile_has_live_dependencies");
    const leagueRow = get(league, "METADATA"), season = get(league, seasonSk(scope.seasonId));
    requireState(data(leagueRow, "league").leagueId === scope.leagueId &&
      data(season, "season").leagueId === scope.leagueId && data(season, "season").seasonId === scope.seasonId, "profile_unavailable");
    const directoryRevision = get(league, "PLAYER_DIRECTORY");
    requireState(text(data(directoryRevision, "playerDirectoryRevision").revision), "profile_unavailable");
    const jobRow = get(league, jobSk);
    const job = data(jobRow, "playerHistoryJob");
    requireState(job.playerId === scope.playerId && job.leagueId === scope.leagueId && job.status === "done" && job.spec === null,
      "profile_has_open_job");
    const tokens = [scope.playerId, historyHash(scope.playerId),
      createHash("sha256").update(scope.playerId).digest("hex"), historyHash(scope.leagueId, scope.playerId)];
    const targetHistory = [...rows.values()].filter(row => row.pk!.S === history);
    requireState(![...rows.values()].some(row => (queues.includes(row.pk!.S!) || row.sk?.S?.startsWith("HISTORY_COMPARE#")) &&
      references(row, tokens)), "profile_has_retirement_or_comparison");
    const [liveLeague, liveSeason, liveGame] = await Promise.all([
      this.identities.liveScope("league", [scope.leagueId]), this.identities.liveScope("season", [scope.leagueId, scope.seasonId]),
      this.identities.liveScope("game", [scope.gameId]),
    ]);
    const matches = (item: HistoryItem | null) => {
      requireState(item, "retirement_evidence_missing");
      return identityCondition(this.tableName, { ...itemKey(item), item, value: null });
    };
    const markerKey = snapshot(tombstonePk, retiredPlayerSk(scope.playerId), null);
    const shared = [this.identities.writableControl(control), liveLeague, liveSeason, liveGame,
      ...[correction, gameRow, leagueRow, season].map(matches),
      ...[...absent, markerKey].map(key => identityCondition(this.tableName, key))];
    const comparisonFence = identityCondition(this.tableName, snapshot(league, comparisonKey, comparisonRevision));
    const archive = planCorrectedProfileArchive(this.tableName, {
      leagueId: scope.leagueId, playerId: scope.playerId,
    }, targetHistory, rows, now);
    if (mode === "archive") {
      const actions = archive.stage === "drained" ? [] : boundedIdentityTransaction([...shared, comparisonFence, ...anchorRows.map(matches), ...archive.actions]);
      return { stage: archive.stage, actions, changes: archive.affected };
    }
    if (archive.stage !== "drained") return { stage: "history_remaining", actions: [], changes: [] };
    if (comparisonRevision) anchorRows.push(comparisonRevision);
    else shared.push(comparisonFence);
    const referenceRows = await this.externalReferences(scope);
    return this.finalPlan(scope, rows, referenceRows, targetHistory, anchorRows, jobRow!, directoryRevision!, shared, now);
  }

  private finalPlan(scope: Scope, rows: Rows, referencesByKey: Rows, currentHistory: HistoryItem[], anchors: HistoryItem[],
    job: HistoryItem, directoryRevision: HistoryItem, shared: TransactWriteItem[], now: string): Plan {
    const { league, history } = scopesFor(scope);
    const existing = (row: HistoryItem) => ({ ...itemKey(row), item: row, value: null });
    const sourceRow = rowAt(rows, league, "HISTORY_SOURCE");
    const source = data(sourceRow, "playerHistorySource");
    const coverageRow = rowAt(rows, league, "HISTORY_COVERAGE");
    const coverage = readHistoryCoverage(coverageRow, scope.leagueId);
    const readinessRow = rowAt(rows, HISTORY_READINESS_KEY.pk, HISTORY_READINESS_KEY.sk);
    const readiness = data(readinessRow, "playerHistoryReadiness");
    const publication = rowAt(rows, history, "PUBLISHED");
    const published = data(publication, "playerHistoryPublication");
    requireState(source.leagueId === scope.leagueId && source.version === historySourceVersion && text(source.revision) &&
      readiness.enabled === true && text(readiness.revision) && object(readiness.manifest) && readiness.manifest.tableName === this.name &&
      published.playerId === scope.playerId && published.leagueId === scope.leagueId && text(published.generation) &&
      published.latest === null && Array.isArray(published.seasons) && published.seasons.length === 0 &&
      published.projectionGeneration === undefined, "current_history_not_empty");
    requireState(historyPublicationCurrent(published as unknown as Parameters<typeof historyPublicationCurrent>[0], {
      sourceRevision: source.revision, readinessRevision: readiness.revision,
      leagueId: scope.leagueId, playerId: scope.playerId, coverage,
    }), "current_history_not_ready");
    const suffix = historyHash(published.generation);
    const audit = rowAt(rows, history, "PUBLICATION#" + suffix);
    requireState(publication?.data?.S === audit?.data?.S && audit?.entityType?.S === "playerHistoryPublicationAudit", "current_history_not_ready");
    // Only complete, bounded zero-result generations are eligible. Archived rows
    // must have gone through their own retirement checks while this evidence exists.
    requireState(currentHistory.length <= 25 && currentHistory.every(item => this.emptyHistoryRow(scope, item, suffix)),
      "current_history_not_empty");

    const tokens = [scope.playerId, historyHash(scope.playerId), createHash("sha256").update(scope.playerId).digest("hex"),
      historyHash(scope.leagueId, scope.playerId)];
    const owned = [...anchors, ...currentHistory, job];
    for (const row of owned) {
      const observed = referencesByKey.get(rowId(row));
      requireState(observed?.data?.S === row.data?.S && observed?.updatedAt?.S === row.updatedAt?.S, "stale_preview");
    }
    const allow = new Set(owned.map(rowId));
    const outside = [...referencesByKey.values()].filter(row => !allow.has(rowId(row)) && references(row, tokens));
    requireState(outside.length === 1, "profile_has_external_references");
    const replay = outside[0]!;
    const record = data(replay, "idempotency");
    requireState(text(record.scope) && record.scope.endsWith(":POST:/v1/games/" + scope.gameId + "/players") &&
      text(record.key) && typeof record.requestHash === "string" && digestPattern.test(record.requestHash) &&
      replay.pk!.S === idempotencyPk(record.scope, record.key) && replay.sk!.S === "METADATA" &&
      record.responseStatusCode === 201 && text(record.responseBody) && !replay.ttl?.N && !replay.ttlEpoch?.N,
      "create_receipt_unavailable");
    let response: unknown;
    try { response = JSON.parse(record.responseBody); } catch { throw new CorrectedProfileRetirementError("create_receipt_unavailable"); }
    requireState(object(response) && response.playerId === scope.playerId, "create_receipt_unavailable");
    const removed = [...anchors, ...currentHistory, job];
    const retained = [sourceRow, coverageRow, readinessRow].filter((row): row is HistoryItem => row !== null);
    const actions: TransactWriteItem[] = [
      ...shared.filter(action => action.ConditionCheck?.Key?.pk?.S !== tombstonePk ||
        action.ConditionCheck.Key?.sk?.S !== retiredPlayerSk(scope.playerId)),
      ...retained.map(row => identityCondition(this.tableName, existing(row))),
      ...removed.map(row => ({ Delete: identityCondition(this.tableName, existing(row)).ConditionCheck! })),
      identityPut(this.tableName, existing(directoryRevision), "playerDirectoryRevision", { revision: randomUUID() }, now),
      identityPut(this.tableName, existing(replay), "idempotency", { ...record, responseStatusCode: 410,
        responseBody: JSON.stringify({ error: "gone", code: "player_deleted", message: "This player profile was deleted." }) }, now),
    ];
    const changes: Change[] = [...removed.map(row => ({ ...itemKey(row), action: "delete" as const })),
      { ...itemKey(directoryRevision), action: "update" }, { ...itemKey(replay), action: "update" },
      { pk: tombstonePk, sk: retiredPlayerSk(scope.playerId), action: "create" }];
    return { stage: "profile", actions: boundedIdentityTransaction(actions), changes };
  }

  private emptyHistoryRow(scope: Scope, item: HistoryItem, suffix: string): boolean {
    const sk = item.sk!.S!;
    if (sk === "PUBLISHED" || sk === "PUBLICATION#" + suffix) return true;
    if (!sk.startsWith("GEN#" + suffix + "#")) return false;
    if (item.entityType?.S === "playerHistoryGeneration") {
      const meta = data(item, "playerHistoryGeneration");
      return sk === "GEN#" + suffix + "#META" && meta.phase === "published" && object(meta.spec) &&
        object(meta.spec.context) && meta.spec.context.playerId === scope.playerId && meta.spec.context.leagueId === scope.leagueId;
    }
    if (item.entityType?.S === "playerHistorySummary") {
      const summary = data(item, "playerHistorySummary");
      const totals = object(summary.state) ? summary.state.totals : null;
      return object(totals) && totals.played === 0 && totals.goals === 0 && totals.assists === 0;
    }
    if (item.entityType?.S === "playerHistoryStagingSeal") return data(item, "playerHistoryStagingSeal").playerId === scope.playerId;
    if (item.entityType?.S === "playerHistoryFact" || item.entityType?.S === "playerHistoryFactIdentity") {
      const facts = data(item, item.entityType.S).facts;
      return object(facts) && facts.leagueId === scope.leagueId && Array.isArray(facts.roster) && Array.isArray(facts.goals) &&
        !JSON.stringify(facts).includes(JSON.stringify(scope.playerId));
    }
    return false;
  }

  private fingerprint(scope: Scope, mode: Mode, plan: Plan) {
    const evidence = plan.actions.map(({ Put, Delete, ConditionCheck }) => Put
      ? [itemKey(Put.Item!), Put.ConditionExpression, Put.ExpressionAttributeValues] : Delete ?? ConditionCheck);
    return digest([1, this.tableName, retirementScopeHash(scope), mode, plan.stage, plan.changes, evidence]);
  }

  async preview(scope: Scope, mode: Mode) {
    const receipt = await this.readReceipt(scope);
    if (receipt) return receipt;
    const plan = await this.plan(scope, mode, new Date().toISOString());
    const status = plan.stage === "drained" || plan.stage === "history_remaining" ? plan.stage : "eligible";
    return { status, stage: plan.stage, fingerprint: this.fingerprint(scope, mode, plan), changes: plan.changes };
  }

  async apply(scope: Scope, mode: Mode, expected: string) {
    requireState(digestPattern.test(expected), "invalid_approval");
    const replay = (receipt: Awaited<ReturnType<CorrectedProfileRetirement["readReceipt"]>>) => {
      requireState(receipt && mode === "profile" && receipt.fingerprint === expected, "receipt_conflict");
      return receipt;
    };
    const prior = await this.readReceipt(scope);
    if (prior) return replay(prior);
    const now = new Date().toISOString();
    try {
      const plan = await this.plan(scope, mode, now);
      requireState(plan.actions.length > 0 && this.fingerprint(scope, mode, plan) === expected, "stale_preview");
      const actions = [...plan.actions];
      if (mode === "profile") {
        const marker = { kind: "player", ids: [scope.playerId], leagueId: scope.leagueId, retiredAt: now,
          scopeHash: retirementScopeHash(scope), fingerprint: expected, historyJobKey: scopesFor(scope).jobSk };
        actions.push(identityPut(this.tableName, snapshot(tombstonePk, retiredPlayerSk(scope.playerId), null),
          "playerIdentityTombstone", marker, now));
      }
      await this.client.send(new TransactWriteItemsCommand({ TransactItems: boundedIdentityTransaction(actions) }));
      return { status: "applied", stage: plan.stage, fingerprint: expected, changes: plan.changes };
    } catch (error) {
      const concurrent = await this.readReceipt(scope);
      if (concurrent) return replay(concurrent);
      throw error;
    }
  }
}
