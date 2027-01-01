#!/usr/bin/env node
// Deployed-worker acceptance in an isolated, manifest-owned QA league.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { DynamoDBClient, GetItemCommand, QueryCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { applyAppearance, emptyAccumulator } from '../../api/dist/achievements/evaluate.js';
import { compareMatchOrder, matchOrderKey } from '../../api/dist/achievements/facts.js';
import { joinCodePk } from '../../api/dist/data/keys.js';
import { PlayerHistoryStore } from '../../api/dist/data/player-history-store.js';
import { buildJoinCodeForGameId, ThreeFcRepository } from '../../api/dist/data/repository.js';
import { readHistorySnapshot, verifyHistoryManifest } from '../deploy/verify-player-history.mjs';

const QA = { profile: '3fc-agent', region: 'ap-southeast-2', accountId: '301691475109', tableName: '3fc-qa-app' };
const teams = ['red', 'blue', 'yellow'];
const archiveQueue = 'PLAYER_HISTORY#ARCHIVE_RETIREMENT';
const archiveEntity = 'playerHistoryArchiveRetirement';
const stagingTypes = new Set(['playerHistoryCollectionRaw', 'playerHistoryCollectionResolved', 'playerHistoryCollectionCanonical']);
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const key = (pk, sk) => ({ pk: { S: pk }, sk: { S: sk } });
const historyPk = (leagueId, playerId) => `PLAYER_HISTORY#${hash(leagueId, playerId)}`;
const generationPrefix = generation => `GEN#${hash(generation)}#`;
const item = (pk, sk, type, data, at) => ({ ...key(pk, sk), entityType: { S: type }, data: { S: JSON.stringify(data) },
  ...(at ? { createdAt: { S: at }, updatedAt: { S: at } } : {}) });
const verify = (condition, code) => { if (!condition) throw new Error(code); };
const iso = timestamp => new Date(timestamp).toISOString();
const progress = (phase, detail = {}) => process.stderr.write(`${JSON.stringify({ phase, ...detail })}\n`);

function argumentsFor(args) {
  const options = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index], value = args[index + 1];
    verify(['--head', '--run-id', '--manifest'].includes(option) && value && !options.has(option), 'invalid_arguments');
    options.set(option, value);
  }
  const head = options.get('--head'), runId = options.get('--run-id'), manifestPath = options.get('--manifest');
  verify(/^[a-f0-9]{40}$/.test(head ?? '') && /^[1-9][0-9]*$/.test(runId ?? '') && manifestPath, 'missing_deployment_evidence');
  return { head, runId, manifestPath };
}
function deployment({ head, runId, manifestPath }) {
  verify(!process.env.AWS_PROFILE || process.env.AWS_PROFILE === QA.profile, 'wrong_aws_profile');
  process.env.AWS_PROFILE = QA.profile;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  verify(manifest.accountId === QA.accountId && manifest.region === QA.region && manifest.tableName === QA.tableName &&
    manifest.processingEnabled === 'true' && manifest.compactRebuildsEnabled === 'true', 'wrong_qa_manifest_scope_or_processing');
  verifyHistoryManifest(manifest, manifest.snapshot, 'qa', head);
  const execJson = (command, args) => JSON.parse(execFileSync(command, args, {
    encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe']
  }));
  const run = execJson('gh', ['api', `repos/ajfisher/3fc/actions/runs/${runId}`]);
  verify(run.repository?.full_name === 'ajfisher/3fc' && run.name === 'Deploy QA' && run.head_sha === head &&
    run.status === 'completed' && run.conclusion === 'success', 'wrong_or_incomplete_qa_run');
  const caller = execJson('aws', ['sts', 'get-caller-identity', '--profile', QA.profile, '--region', QA.region, '--output', 'json']);
  verify(caller.Account === QA.accountId, 'wrong_qa_account');
  return {
    recheck: () => {
      verifyHistoryManifest(manifest, readHistorySnapshot(manifest), 'qa', head);
      const enabled = execJson('aws', ['lambda', 'get-function-configuration', '--function-name', manifest.snapshot.functions.worker.functionArn,
        '--query', 'Environment.Variables.{incremental:HISTORY_INCREMENTAL_FINISH_ENABLED,compact:HISTORY_COMPACT_REBUILDS_ENABLED}',
        '--profile', QA.profile, '--region', QA.region, '--output', 'json']);
      verify(enabled.incremental === 'true' && enabled.compact === 'true', 'qa_incremental_or_compact_history_not_enabled');
    },
    replay: references => {
      const directory = mkdtempSync(join(tmpdir(), '3fc-qa-history-retry-'));
      try {
        const output = join(directory, 'worker.json');
        const event = { Records: references.map(reference => ({
          eventSource: 'aws:sqs', messageId: randomUUID(), body: JSON.stringify(reference)
        })) };
        const response = execJson('aws', ['lambda', 'invoke', '--function-name', manifest.snapshot.functions.worker.functionArn,
          '--cli-binary-format', 'raw-in-base64-out', '--payload', JSON.stringify(event), '--profile', QA.profile,
          '--region', QA.region, '--output', 'json', output]);
        verify(response.StatusCode === 200 && !response.FunctionError, 'duplicate_worker_invocation_failed');
        verify(isDeepStrictEqual(JSON.parse(readFileSync(output, 'utf8')), { batchItemFailures: [] }), 'duplicate_worker_delivery_failed');
      } finally { rmSync(directory, { recursive: true, force: true }); }
    }
  };
}
function parse(row, type) {
  verify(row?.entityType?.S === type && typeof row.data?.S === 'string', `missing_or_unexpected_${type}`);
  return JSON.parse(row.data.S);
}
const ifAbsent = { ConditionExpression: 'attribute_not_exists(pk)' };
const sameData = row => ({ ConditionExpression: '#data = :data AND #type = :type',
  ExpressionAttributeNames: { '#data': 'data', '#type': 'entityType' },
  ExpressionAttributeValues: { ':data': row.data, ':type': row.entityType } });
const insert = row => ({ Put: { TableName: QA.tableName, Item: row, ...ifAbsent } });
const replace = (row, expected) => ({ Put: { TableName: QA.tableName, Item: row, ...sameData(expected) } });
const unchanged = row => ({ ConditionCheck: { TableName: QA.tableName, Key: { pk: row.pk, sk: row.sk }, ...sameData(row) } });
function fixture({ head, runId }) {
  const id = randomUUID(), leagueId = `qa-history-${id}`, gameId = `game-${id}`, otherGameId = `other-game-${id}`, seasonId = `season-${id}`;
  const earlierSeasonId = `earlier-season-${id}`;
  const nextGameId = `next-game-${id}`, nextGame = `GAME#${nextGameId}`;
  const participant = `played-${id}`, unassigned = `unassigned-${id}`, newcomer = `newcomer-${id}`;
  const independent = `independent-${id}`, league = `LEAGUE#${leagueId}`, game = `GAME#${gameId}`, now = Date.now(), at = iso(now);
  const kickoff = now - 2 * 60 * 60_000, gameStartTs = iso(kickoff), finishedAt = iso(kickoff + 60 * 60_000);
  const scope = { leagueId, gameId, seasonId, gameStartTs };
  const otherScope = { leagueId, gameId: otherGameId, seasonId: earlierSeasonId, gameStartTs: iso(kickoff - 25 * 60 * 60_000) };
  const nextKickoff = kickoff + 60 * 60_000, nextScope = { leagueId, gameId: nextGameId, seasonId, gameStartTs: iso(nextKickoff) };
  const rows = [item(league, 'METADATA', 'league', { leagueId, name: `QA History ${id}`, slug: leagueId,
    acceptance: { id, head, runId } }, at),
  item(league, `SEASON#${seasonId}`, 'season', { leagueId, seasonId, name: 'QA season', startsOn: gameStartTs.slice(0, 10) }, at),
  item(league, `SEASON#${earlierSeasonId}`, 'season', { leagueId, seasonId: earlierSeasonId, name: 'Earlier QA season',
    startsOn: otherScope.gameStartTs.slice(0, 10) }, at)];
  const totals = teams.map(teamId => ({ teamId, scored: Number(teamId === 'red'), conceded: Number(teamId === 'blue'),
    outcome: teamId === 'red' ? 'win' : 'loss', rank: teamId === 'red' ? 1 : teamId === 'yellow' ? 2 : 3 }));
  rows.push(item(game, 'METADATA', 'game', { ...scope, status: 'finished', finishedAt, thirdLengthMinutes: 20,
    thirds: [1, 2, 3].map(third => ({ third, startedAt: iso(kickoff + (third - 1) * 20 * 60_000), finishedAt: iso(kickoff + third * 20 * 60_000),
      ...(third === 1 ? { holds: [{ pausedAt: iso(kickoff + 15_000), resumedAt: iso(kickoff + 45_000) }] } : {}) })),
    result: { winnerTeamId: 'red', outcome: 'win', comparator: 'fewest_conceded_then_most_scored', computedAt: finishedAt, teams: totals } }, at));
  for (const team of totals) rows.push(item(game, `TEAM#${team.teamId}`, 'gameTeam', { gameId, ...team }, at));
  const goal = { gameId, eventId: `goal-${id}`, scorerPlayerId: participant, assistPlayerIds: [], scoringTeamId: 'red',
    concedingTeamId: 'blue', ownGoal: false, third: 1, elapsedSeconds: 60, gameMinute: 2, thirdMinute: 2,
    timingProvenance: { version: 1, kind: 'live' } };
  const goalAt = iso(kickoff + 90_000);
  rows.push(item(game, `GOAL#1#0002#000060#${goal.eventId}`, 'goal', goal, goalAt),
    item(game, `AUDIT#GOAL#${goalAt}#${id}`, 'goalAudit', { auditId: id, gameId, eventId: goal.eventId, action: 'goal_created', after: goal }, goalAt),
    item(game, `ROSTER#red#${participant}`, 'roster', { gameId, playerId: participant, teamId: 'red' }, at));
  const otherGame = `GAME#${otherGameId}`, drawTotals = teams.map(teamId => ({ teamId, scored: 0, conceded: 0, outcome: 'draw' }));
  rows.push(item(otherGame, 'METADATA', 'game', { ...otherScope, status: 'finished', finishedAt: iso(Date.parse(otherScope.gameStartTs) + 60 * 60_000),
    thirdLengthMinutes: 20, result: { winnerTeamId: null, outcome: 'draw', comparator: 'fewest_conceded_then_most_scored', teams: drawTotals } }, at),
  ...drawTotals.map(team => item(otherGame, `TEAM#${team.teamId}`, 'gameTeam', { gameId: otherGameId, ...team }, at)),
  item(otherGame, `ROSTER#red#${independent}`, 'roster', { gameId: otherGameId, playerId: independent, teamId: 'red' }, at),
  item(otherGame, `ROSTER#blue#${participant}`, 'roster', { gameId: otherGameId, playerId: participant, teamId: 'blue' }, at),
  item(otherGame, `PLAYER#${participant}`, 'gamePlayer', { gameId: otherGameId, playerId: participant }, at),
  item(`PLAYER#${participant}`, `GAME#${hash(otherGameId)}`, 'playerGameMembership', { ...otherScope, playerId: participant }, at));
  const joinCode = buildJoinCodeForGameId(nextGameId);
  const nextRows = [item(nextGame, 'METADATA', 'game', { ...nextScope, joinCode, status: 'live', finishedAt: null, result: null,
    thirdLengthMinutes: 20, thirds: [1, 2, 3].map(third => ({ third, startedAt: iso(nextKickoff + (third - 1) * 20 * 60_000),
      finishedAt: iso(nextKickoff + third * 20 * 60_000) })) }, at),
  item(joinCodePk(joinCode), 'METADATA', 'gameJoinCode', { gameId: nextGameId, joinCode }, at),
  ...drawTotals.map(team => item(nextGame, `TEAM#${team.teamId}`, 'gameTeam', { gameId: nextGameId, ...team }, at))];
  function playerRows(playerId, registered, match = scope) {
    const pk = `PLAYER#${playerId}`, nickname = `QA ${playerId.split('-')[0]}`;
    const seasonIds = !registered ? [] : playerId === participant ? [seasonId, earlierSeasonId] : [match.seasonId];
    const player = [item(pk, 'PROFILE', 'player', { playerId, nickname, claimedByUserId: null }, at),
      item(pk, 'IDENTITY', 'playerIdentity', { playerId, rootId: playerId, members: [playerId], identityVersion: 1,
        writeVersion: randomUUID(), displayName: nickname, formerNames: [] }, at),
      item(pk, `LEAGUE#${hash(leagueId)}`, 'playerLeagueMembership', { leagueId, playerId }, at),
      item(league, `PLAYER#${hash(playerId)}`, 'leaguePlayer', { playerId, nickname, formerNames: [], active: true,
        seasonIds, hasMoreSeasons: false }, at)];
    if (registered) player.push(item(`GAME#${match.gameId}`, `PLAYER#${playerId}`, 'gamePlayer', { gameId: match.gameId, playerId }, at),
      item(pk, `GAME#${hash(match.gameId)}`, 'playerGameMembership', { ...match, playerId }, at),
      ...seasonIds.map(seasonId => item(pk, `SEASON#${hash(leagueId, seasonId)}`, 'playerSeasonMembership', { leagueId, seasonId, playerId }, at)));
    else player.push(item(pk, 'LEAGUE_CREATION', 'leaguePlayerCreation', { leagueId, playerId, nickname, actor: `synthetic-${id}` }, at));
    return player;
  }
  function directory() { return item(league, 'PLAYER_DIRECTORY', 'playerDirectoryRevision', { revision: randomUUID() }, at); }
  function historyMutation(reason, previousRevision) {
    const revision = randomUUID();
    return { revision, source: item(league, 'HISTORY_SOURCE', 'playerHistorySource', { leagueId, version: 1, revision }),
      marker: item(league, `HISTORY_WORK#${revision}`, 'playerHistoryWork', { leagueId, version: 1, revision, reason, gameId, seasonId,
        ...(reason === 'roster-changed' ? { playerId: unassigned } : {}), createdAt: iso(Date.now()) }),
      scope: previousRevision ? item(league, `HISTORY_GAME_SCOPE#${revision}`, 'playerHistoryGameScope',
        { version: 1, leagueId, gameId, revision, previousRevision }) : null };
  }
  return { id, leagueId, gameId, otherGameId, nextGameId, nextGame, nextRows, seasonId, earlierSeasonId, league, game, at, participant, unassigned, newcomer, independent,
    rows: [...rows, ...playerRows(participant, true), ...playerRows(unassigned, true), ...playerRows(independent, true, otherScope)],
    playerRows, directory, historyMutation };
}
async function poll(phase, check) {
  const start = Date.now();
  let reportAt = start;
  while (Date.now() - start < 180_000) {
    const result = await check();
    if (result) return result;
    if (Date.now() >= reportAt) { progress(phase, { seconds: Math.floor((Date.now() - start) / 1_000) }); reportAt += 10_000; }
    await delay(2_000);
  }
  throw new Error(`timeout_${phase}`);
}

async function accept(client, options, { recheck, replay }) {
  const send = command => client.send(command, { abortSignal: AbortSignal.timeout(10_000) });
  const get = async (pk, sk) => (await send(new GetItemCommand({ TableName: QA.tableName, ConsistentRead: true, Key: key(pk, sk) }))).Item;
  const repository = new ThreeFcRepository({ send }, QA.tableName);
  const store = new PlayerHistoryStore({ send }, QA.tableName);
  async function rowsUnder(pk, prefix) {
    const rows = [];
    let cursor;
    for (let page = 0; page < 8; page++) {
      const result = await send(new QueryCommand({ TableName: QA.tableName, ConsistentRead: true, Limit: 25, ExclusiveStartKey: cursor,
        KeyConditionExpression: prefix ? 'pk = :pk AND begins_with(sk, :prefix)' : 'pk = :pk',
        ExpressionAttributeValues: { ':pk': { S: pk }, ...(prefix ? { ':prefix': { S: prefix } } : {}) } }));
      rows.push(...(result.Items ?? []));
      cursor = result.LastEvaluatedKey;
      if (!cursor) return rows;
    }
    throw new Error('qa_partition_exceeds_fixture_budget');
  }
  async function controls() {
    const [history, identity] = await Promise.all([get('PLAYER_HISTORY', 'CONTROL'), get('PLAYER_IDENTITY', 'CONTROL')]);
    const readiness = parse(history, 'playerHistoryReadiness'), coverage = parse(identity, 'playerIdentityControl');
    verify(readiness.enabled === true && readiness.version === 1 && readiness.ruleVersion === 1 && typeof readiness.revision === 'string' &&
      readiness.manifest?.writerVersion === 1 && readiness.manifest.tableName === QA.tableName && readiness.manifest.accountId === QA.accountId &&
      readiness.manifest.region === QA.region, 'qa_history_not_ready');
    verify(coverage.mode === 'fenced' && coverage.coverage === 'verified' && coverage.writerVersion === 1, 'qa_identity_not_verified');
    return { history, identity, readinessRevision: readiness.revision };
  }
  const fence = await controls();
  const transact = actions => send(new TransactWriteItemsCommand({ ClientRequestToken: randomUUID(),
    TransactItems: [unchanged(fence.history), unchanged(fence.identity), ...actions] }));
  const f = fixture(options);
  const original = f.historyMutation('game-finished');
  const originalDirectory = f.directory();
  const publication = playerId => get(historyPk(f.leagueId, playerId), 'PUBLISHED');
  const workAcknowledged = revision => get(f.league, `HISTORY_ACK#${revision}`);
  async function currentPlayers(revision, players) {
    const published = await Promise.all(players.map(publication));
    return published.every((row, index) => {
      if (!row) return false;
      const value = parse(row, 'playerHistoryPublication');
      verify(value.leagueId === f.leagueId && value.playerId === players[index], 'publication_scope_mismatch');
      return value.sourceRevision === revision && value.readinessRevision === fence.readinessRevision;
    }) ? published : null;
  }
  async function jobsDone(players) {
    const jobs = await Promise.all(players.map(playerId => get(f.league, `HISTORY_JOB#${hash(playerId)}`)));
    return jobs.every((row, index) => {
      if (!row) return false;
      const job = parse(row, 'playerHistoryJob');
      return job.playerId === players[index] && job.status === 'done' && job.spec === null;
    });
  }
  async function directoryAcknowledged(directory) {
    const row = await get(f.league, 'HISTORY_DIRECTORY');
    if (!row) return false;
    const receipt = parse(row, 'playerHistoryDirectoryReceipt');
    return receipt.directoryData === directory.data.S && receipt.readinessRevision === fence.readinessRevision &&
      /^HISTORY_WORK#[a-f0-9-]{36}$/.test(receipt.workKey) && await workAcknowledged(receipt.workKey.slice('HISTORY_WORK#'.length));
  }
  async function publishedEvidence(playerId, row, appearances, goals, expectedGameId = f.gameId) {
    const value = parse(row, 'playerHistoryPublication'), pk = historyPk(f.leagueId, playerId), prefix = generationPrefix(value.generation);
    const meta = parse(await get(pk, `${prefix}META`), 'playerHistoryGeneration');
    verify(meta.phase === 'published' && meta.collected === appearances, 'generation_did_not_match_expected_appearance_count');
    verify(typeof meta.summaryKeys?.CAREER === 'string' && meta.summaryKeys.CAREER.startsWith(`${prefix}STATE#`), 'invalid_summary_pointer');
    const summary = parse(await get(pk, meta.summaryKeys.CAREER), 'playerHistorySummary');
    verify(summary.state?.totals?.played === appearances && summary.state.totals.goals === goals &&
      (appearances ? value.latest?.gameId === expectedGameId : value.latest === null), 'history_totals_or_coverage_mismatch');
    const generation = await rowsUnder(pk, prefix);
    const facts = generation.filter(row => row.sk.S.startsWith(`${prefix}FACT#`));
    const guards = generation.filter(row => row.sk.S.startsWith(`${prefix}GAME#`));
    const states = generation.filter(row => row.sk.S.startsWith(`${prefix}STATE#`));
    const finalKeys = Object.values(meta.summaryKeys).sort();
    const ordinal = String(meta.collected).padStart(16, '0');
    verify(meta.storageVersion === 2 && facts.length === appearances && guards.length === facts.length &&
      isDeepStrictEqual(states.map(row => row.sk.S).sort(), finalKeys) &&
      finalKeys.every(key => key.startsWith(`${prefix}STATE#${ordinal}#`)), 'qa_rebuild_persisted_unbounded_accumulators_or_missing_facts');
    let guardBytes = 0, factBytes = 0;
    for (const row of facts) {
      const fact = parse(row, 'playerHistoryFact');
      const expectedOrder = matchOrderKey(fact.facts);
      const guard = guards.find(candidate => candidate.sk.S === `${prefix}GAME#${hash(fact.facts.gameId)}`);
      const body = parse(guard, 'playerHistoryFactIdentity');
      verify(row.sk.S === `${prefix}FACT#${expectedOrder}` && isDeepStrictEqual(body, {
        version: 2, gameId: fact.facts.gameId, orderKey: expectedOrder,
        factDigest: hash(row.data.S), collectionVersion: fact.collectionVersion
      }) && Buffer.byteLength(guard.data.S) < Buffer.byteLength(row.data.S), 'qa_duplicate_game_fact_not_replaced_with_fingerprint');
      guardBytes += Buffer.byteLength(guard.data.S);
      factBytes += Buffer.byteLength(row.data.S);
    }
    let cursor, stages = 0, receipts = 0;
    for (let page = 0; page < 8; page++) {
      const result = await send(new QueryCommand({ TableName: QA.tableName, ConsistentRead: true, Limit: 25, ExclusiveStartKey: cursor,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: { ':pk': { S: pk }, ':prefix': { S: `${prefix}COLLECT#` } } }));
      for (const item of result.Items ?? []) {
        if (stagingTypes.has(item.entityType?.S)) stages++;
        else {
          verify(item.entityType?.S === 'playerHistoryCollectionReceipt', 'unknown_staging_row');
          receipts++;
        }
      }
      cursor = result.LastEvaluatedKey;
      if (!cursor) break;
    }
    verify(!cursor && stages === 0 && receipts > 0, 'match_staging_expectation_failed');
    return { generation: value.generation, appearances, goals, matchStagingRows: stages, collectionReceipts: receipts,
      compactRebuild: { storageVersion: meta.storageVersion, orderedFacts: facts.length, gameGuards: guards.length, guardBytes,
        factBytes, stateRows: states.length, liveScopes: finalKeys.length } };
  }
  async function sharedEvidence(changedRevision, changedPlayers, unrelatedRevision, nextRevision) {
    const rows = await rowsUnder(f.league, 'HISTORY_GAME_FACT#');
    const expected = [{ gameId: f.gameId, revision: changedRevision, players: changedPlayers, goals: 1 },
      { gameId: f.otherGameId, revision: unrelatedRevision, players: [f.independent, f.participant], goals: 0 },
      ...(nextRevision ? [{ gameId: f.nextGameId, revision: nextRevision, players: [f.participant, f.independent], goals: 0 }] : [])];
    verify(rows.length === expected.length, 'unexpected_shared_game_fact_count');
    return expected.map(({ gameId, revision, players, goals }) => {
      const row = rows.find(value => value.sk.S === `HISTORY_GAME_FACT#${hash(gameId)}`);
      const cache = parse(row, 'playerHistoryGameFacts');
      verify(cache.version === 1 && cache.readinessRevision === fence.readinessRevision && cache.facts.leagueId === f.leagueId &&
        cache.facts.gameId === gameId && cache.facts.sourceRevision === revision && cache.facts.goals.length === goals &&
        JSON.stringify(cache.facts.roster.map(entry => entry.playerId).sort()) === JSON.stringify([...players].sort()),
      'shared_game_facts_mismatch');
      if (goals) verify(cache.facts.goals[0].timing === 'live' && cache.facts.goals[0].elapsedSeconds === 60 &&
        cache.facts.thirdEndsSeconds[0] === 1170, 'shared_game_clock_hold_timing_mismatch');
      return row;
    });
  }
  const scopes = [{ scope: 'career', seasonId: null }, ...[f.seasonId, f.earlierSeasonId].map(seasonId => ({ scope: 'season', seasonId }))];
  const historyInput = (playerId, seasonId) => ({ leagueId: f.leagueId, playerId, seasonId, limit: 1 });
  const evidenceOnly = ({ sourceRevision, calculatedAt, ...award }) => award;
  const ordered = rows => [...rows].sort((a, b) => a.id.localeCompare(b.id));
  async function readAllPages(read) {
    let cursor;
    const all = [];
    for (let index = 0; index < 64; index++) {
      const page = await read(cursor);
      verify(page && page.items.length <= 1, 'invalid_qa_history_page');
      all.push(...page.items);
      cursor = page.cursor;
      if (!cursor) return all;
    }
    throw new Error('qa_history_page_limit');
  }
  async function replayEvidence(playerId, factRows) {
    const matches = factRows.map(row => parse(row, 'playerHistoryGameFacts').facts)
      .filter(facts => facts.roster.some(entry => entry.playerId === playerId)).sort(compareMatchOrder);
    for (const scope of scopes) {
      let expected = emptyAccumulator();
      const awards = [], appearances = [];
      for (const match of matches.filter(match => !scope.seasonId || match.seasonId === scope.seasonId)) {
        const entry = applyAppearance(expected, match, playerId, scope.scope);
        expected = entry.state;
        awards.push(...entry.unlocks.map(evidenceOnly));
        appearances.unshift(entry.appearance);
      }
      const summary = await store.getSummary(f.leagueId, playerId, scope);
      const semantic = ({ cursor, first, highest, ...rest }) => ({ ...rest,
        cursor: cursor && { gameId: cursor.gameId, kickoffAt: cursor.kickoffAt },
        first: first && ordered(Object.values(first).map(evidenceOnly)), highest: ordered(Object.values(highest).map(evidenceOnly)) });
      verify(summary && isDeepStrictEqual(semantic(summary.state), semantic(expected)), 'ordered_history_summary_parity_failed');
      const actualMatches = await readAllPages(cursor => store.pageMatches({ ...historyInput(playerId, scope.seasonId ?? undefined), cursor }));
      verify(isDeepStrictEqual(actualMatches, appearances), 'ordered_history_appearance_parity_failed');
      const actualAwards = await readAllPages(cursor => store.pageAwards({ ...historyInput(playerId), scope, cursor }));
      verify(isDeepStrictEqual(ordered(actualAwards.map(evidenceOnly)), ordered(awards)), 'ordered_history_award_parity_failed');
    }
  }

  progress('seed-qa-fixture', { fixture: f.id, runId: options.runId, head: options.head });
  await transact([...f.rows, originalDirectory, original.source, original.marker].map(insert));
  const initial = await poll('initial-publications', async () => {
    if (!await workAcknowledged(original.revision) || !await directoryAcknowledged(originalDirectory)) return null;
    return currentPlayers(original.revision, [f.participant, f.unassigned, f.independent]);
  });
  const before = await Promise.all([
    publishedEvidence(f.participant, initial[0], 2, 1), publishedEvidence(f.unassigned, initial[1], 0, 0),
    publishedEvidence(f.independent, initial[2], 1, 0, f.otherGameId)
  ]);
  const initialFacts = await sharedEvidence(original.revision, [f.participant], original.revision);
  const newDirectory = f.directory();
  await transact([...f.playerRows(f.newcomer, false).map(insert), replace(newDirectory, originalDirectory), unchanged(original.source),
    ...initial.map(unchanged)]);
  const afterJoin = await poll('directory-reconciliation', async () => {
    const source = await get(f.league, 'HISTORY_SOURCE');
    verify(source?.data?.S === original.source.data.S, 'directory_update_invalidated_existing_history');
    if (!await directoryAcknowledged(newDirectory)) return null;
    return currentPlayers(original.revision, [f.participant, f.unassigned, f.independent, f.newcomer]);
  });
  verify(initial.every((row, index) => row.data.S === afterJoin[index].data.S), 'directory_update_republished_existing_players');
  const newcomer = await publishedEvidence(f.newcomer, afterJoin[3], 0, 0);
  const baseline = await get(f.league, 'HISTORY_COVERAGE');
  const baselineProof = parse(baseline, 'playerHistoryCoverage');
  verify(baselineProof.leagueId === f.leagueId && baselineProof.sourceRevision === original.revision &&
    baselineProof.readinessRevision === fence.readinessRevision && baselineProof.revisions.length === 1 &&
    baselineProof.revisions[0] === original.revision && Object.keys(baselineProof.targets).length === 0,
  'invalid_initial_scope_coverage');

  progress('register-returning-players');
  await transact([...f.nextRows.map(insert), unchanged(original.source)]);
  await repository.assignRosterPlayer({ gameId: f.nextGameId, playerId: f.participant, teamId: 'red' });
  await repository.assignRosterPlayer({ gameId: f.nextGameId, playerId: f.independent, teamId: 'blue' });
  await repository.linkGamePlayer({ gameId: f.nextGameId, playerId: f.unassigned });
  const registeredDirectory = await get(f.league, 'PLAYER_DIRECTORY');
  const registered = await poll('returning-player-directory', async () => {
    if (!await directoryAcknowledged(registeredDirectory)) return null;
    return currentPlayers(original.revision, [f.participant, f.unassigned, f.independent, f.newcomer]);
  });
  verify(isDeepStrictEqual(registered, afterJoin), 'registration_republished_existing_players');

  const rostered = [f.participant, f.independent], unaffected = [f.unassigned, f.newcomer];
  const historyRows = playerId => rowsUnder(historyPk(f.leagueId, playerId));
  const priorRows = await Promise.all(rostered.map(historyRows));
  const unaffectedRows = await Promise.all(unaffected.map(historyRows));
  const olderGameIds = [f.gameId, f.otherGameId];
  const olderSource = await Promise.all(olderGameIds.map(gameId => rowsUnder(`GAME#${gameId}`)));
  const oldPage = await store.pageMatches(historyInput(f.participant));
  verify(oldPage?.cursor, 'qa_prior_history_needs_a_cursor');
  const beforeFinishWork = await rowsUnder(f.league, 'HISTORY_WORK#');
  const finished = await repository.finishGame({ gameId: f.nextGameId });
  verify(finished?.status === 'finished' && finished.result?.outcome === 'draw', 'qa_next_game_finish_failed');
  const finishSource = await get(f.league, 'HISTORY_SOURCE');
  const finishRevision = parse(finishSource, 'playerHistorySource').revision;
  const finishWorkKey = `HISTORY_WORK#${finishRevision}`;
  const finishWork = parse(await get(f.league, finishWorkKey), 'playerHistoryWork');
  const finishScope = parse(await get(f.league, `HISTORY_GAME_SCOPE#${finishRevision}`), 'playerHistoryGameScope');
  verify(finishRevision !== original.revision && finishWork.reason === 'game-finished' && finishWork.gameId === f.nextGameId &&
    finishScope.gameId === f.nextGameId && finishScope.previousRevision === original.revision, 'qa_finish_missing_scoped_work');
  const appended = await poll('incremental-finish', async () => {
    if (!await workAcknowledged(finishRevision)) return null;
    return currentPlayers(finishRevision, rostered);
  });
  const appendedRows = await Promise.all(rostered.map(historyRows));
  const expectedAppendRequests = new Map();
  const incremental = appended.map((row, index) => {
    const base = parse(registered[index === 0 ? 0 : 2], 'playerHistoryPublication');
    const current = parse(row, 'playerHistoryPublication');
    verify(current.generation !== base.generation && current.previousGeneration === base.generation &&
      current.projectionGeneration === base.generation && current.latest?.gameId === f.nextGameId, 'qa_finish_did_not_append_to_published_projection');
    const original = new Map(priorRows[index].map(value => [value.sk.S, value]));
    const currentRows = new Map(appendedRows[index].map(value => [value.sk.S, value]));
    for (const [sk, previous] of original) {
      if (sk !== 'PUBLISHED') verify(isDeepStrictEqual(currentRows.get(sk), previous), 'qa_incremental_finish_rewrote_prior_history');
    }
    const added = appendedRows[index].filter(value => !original.has(value.sk.S));
    const types = Object.groupBy(added, value => value.entityType.S);
    verify(types.playerHistoryAppearance?.length === 1 && types.playerHistorySeasonAppearance?.length === 1 &&
      types.playerHistorySummary?.length === 2 && types.playerHistoryGeneration?.length === 1 &&
      types.playerHistoryPublicationAudit?.length === 1 &&
      added.length === 6 + (types.playerHistoryAward?.length ?? 0), 'qa_incremental_finish_unexpected_writes');
    const appearance = parse(types.playerHistoryAppearance[0], 'playerHistoryAppearance');
    verify(appearance.gameId === f.nextGameId && types.playerHistorySeasonAppearance[0].data.S.length <
      types.playerHistoryAppearance[0].data.S.length, 'qa_incremental_appearance_or_season_index_wrong');
    verify(types.playerHistoryPublicationAudit[0].data.S === row.data.S, 'qa_incremental_publication_audit_mismatch');
    const beforeMeta = parse(original.get(generationPrefix(base.generation) + 'META'), 'playerHistoryGeneration');
    const nextMeta = parse(types.playerHistoryGeneration[0], 'playerHistoryGeneration');
    const inheritedScope = `SEASON#${hash(f.earlierSeasonId)}`;
    const inheritedSummaryKey = beforeMeta.summaryKeys[inheritedScope];
    verify(inheritedSummaryKey && nextMeta.summaryKeys[inheritedScope] === inheritedSummaryKey &&
      nextMeta.summaryKeys.CAREER !== beforeMeta.summaryKeys.CAREER, 'qa_incremental_did_not_inherit_untouched_season');
    const liveKeys = new Set(Object.values(nextMeta.summaryKeys));
    const supersededSummaryKeys = Object.values(beforeMeta.summaryKeys).filter(key => !liveKeys.has(key)).sort();
    verify(supersededSummaryKeys.length > 0 && !supersededSummaryKeys.includes(inheritedSummaryKey), 'qa_no_superseded_summary_keys');
    const retirementTarget = { leagueId: f.leagueId, playerId: rostered[index], generation: base.generation };
    expectedAppendRequests.set(hash(f.leagueId, rostered[index], base.generation, 'final-summary'), { retirementTarget, supersededSummaryKeys });
    return { generation: current.generation, historicalRowsPreserved: priorRows[index].length - 1,
      appearanceRows: 1, seasonIndexRows: 1, accumulatorRows: 2, awardRows: types.playerHistoryAward?.length ?? 0,
      inheritedSummaryKey, supersededSummaryKeys };
  });
  async function appendRequests() {
    const rows = (await rowsUnder(archiveQueue, 'DUE#')).filter(row => expectedAppendRequests.has(row.sk.S.split('#').at(-1)));
    verify(rows.length === expectedAppendRequests.size, 'qa_append_summary_retirement_not_scheduled_once');
    for (const row of rows) {
      const id = row.sk.S.split('#').at(-1);
      const { retirementTarget, supersededSummaryKeys } = expectedAppendRequests.get(id);
      const request = parse(row, archiveEntity);
      verify(request.version === 1 && isDeepStrictEqual(request.target, retirementTarget) &&
        isDeepStrictEqual(request.progress, { family: 'final-summary', after: null }) &&
        isDeepStrictEqual(request.summaryKeys, supersededSummaryKeys) && row.sk.S === `DUE#${request.dueAt}#${id}` &&
        Date.parse(request.dueAt) > Date.now() && Date.parse(request.dueAt) <= Date.now() + 60 * 60_000,
      'qa_invalid_append_summary_retirement_request');
    }
    return rows;
  }
  const summaryRetirement = await appendRequests();
  verify(isDeepStrictEqual(unaffectedRows, await Promise.all(unaffected.map(historyRows))), 'qa_incremental_finish_rebuilt_unrostered_player');
  verify(isDeepStrictEqual(olderSource, await Promise.all(olderGameIds.map(gameId => rowsUnder(`GAME#${gameId}`)))),
    'qa_incremental_finish_rewrote_prior_game');
  const incrementalFacts = await sharedEvidence(original.revision, [f.participant], original.revision, finishRevision);
  verify(isDeepStrictEqual(incrementalFacts.slice(0, 2), initialFacts), 'qa_incremental_finish_replaced_prior_game_facts');
  await Promise.all(rostered.map(playerId => replayEvidence(playerId, incrementalFacts)));
  let invalidOldCursor = false;
  try { await store.pageMatches({ ...historyInput(f.participant), cursor: oldPage.cursor }); }
  catch (error) { if (error.code !== 'invalid_cursor') throw error; invalidOldCursor = true; }
  verify(invalidOldCursor, 'qa_old_history_cursor_survived_publication');

  const afterFinishWork = await rowsUnder(f.league, 'HISTORY_WORK#');
  const nextSourceRows = await rowsUnder(f.nextGame);
  verify(afterFinishWork.length === beforeFinishWork.length + 1, 'qa_finish_created_more_than_one_work_record');
  verify(isDeepStrictEqual(await repository.finishGame({ gameId: f.nextGameId }), finished), 'qa_duplicate_finish_returned_different_result');
  replay([{ version: 1, kind: 'work', leagueId: f.leagueId, key: finishWorkKey },
    ...rostered.map(playerId => ({ version: 1, kind: 'player', leagueId: f.leagueId, key: `HISTORY_JOB#${hash(playerId)}` }))]);
  verify(isDeepStrictEqual(finishSource, await get(f.league, 'HISTORY_SOURCE')) &&
    isDeepStrictEqual(afterFinishWork, await rowsUnder(f.league, 'HISTORY_WORK#')) &&
    isDeepStrictEqual(nextSourceRows, await rowsUnder(f.nextGame)) &&
    isDeepStrictEqual(summaryRetirement, await appendRequests()) &&
    isDeepStrictEqual(appendedRows, await Promise.all(rostered.map(historyRows))), 'qa_duplicate_finish_changed_rows');

  progress('correct-older-game');
  await repository.assignRosterPlayer({ gameId: f.gameId, playerId: f.unassigned, teamId: 'yellow', allowFinished: true });
  const changedRevision = parse(await get(f.league, 'HISTORY_SOURCE'), 'playerHistorySource').revision;
  const correctionScope = parse(await get(f.league, `HISTORY_GAME_SCOPE#${changedRevision}`), 'playerHistoryGameScope');
  const correctedDirectory = await get(f.league, 'PLAYER_DIRECTORY');
  verify(correctionScope.previousRevision === finishRevision && correctionScope.gameId === f.gameId, 'qa_correction_scope_mismatch');
  const corrected = await poll('finished-roster-correction', async () => {
    if (!await workAcknowledged(changedRevision) || !await directoryAcknowledged(correctedDirectory) ||
      !await jobsDone([f.participant, f.unassigned, f.independent])) return null;
    return currentPlayers(changedRevision, [f.participant, f.unassigned]);
  });
  const afterCorrection = await Promise.all([
    publishedEvidence(f.participant, corrected[0], 3, 1, f.nextGameId), publishedEvidence(f.unassigned, corrected[1], 1, 0)
  ]);
  verify(corrected.every(row => !parse(row, 'playerHistoryPublication').projectionGeneration) &&
    afterCorrection[0].generation !== incremental[0].generation && afterCorrection[1].generation !== before[1].generation,
  'correction_did_not_build_fresh_projection');
  const correctedFacts = await sharedEvidence(changedRevision, [f.participant, f.unassigned], original.revision, finishRevision);
  verify(correctedFacts[0].data.S !== initialFacts[0].data.S && isDeepStrictEqual(correctedFacts.slice(1), incrementalFacts.slice(1)),
    'scoped_cache_replacement_mismatch');
  await Promise.all([f.participant, f.unassigned].map(playerId => replayEvidence(playerId, correctedFacts)));
  verify(isDeepStrictEqual(nextSourceRows, await rowsUnder(f.nextGame)) && isDeepStrictEqual(olderSource[1], await rowsUnder(`GAME#${f.otherGameId}`)),
    'qa_correction_rewrote_unrelated_game');
  const covered = parse(await get(f.league, 'HISTORY_COVERAGE'), 'playerHistoryCoverage');
  verify(covered.leagueId === f.leagueId && covered.sourceRevision === changedRevision &&
    covered.readinessRevision === fence.readinessRevision && isDeepStrictEqual(covered.revisions, [original.revision, finishRevision, changedRevision]) &&
    isDeepStrictEqual(covered.targets, { [hash(f.participant)]: 2, [hash(f.unassigned)]: 2, [hash(f.independent)]: 1 }) &&
    isDeepStrictEqual(covered.games, { [hash(f.gameId)]: 2, [hash(f.nextGameId)]: 1 }),
  'scope_coverage_contains_unrelated_players');
  const [independentAfter, newcomerAfter] = await Promise.all([publication(f.independent), publication(f.newcomer)]);
  verify(independentAfter?.data?.S === appended[1].data.S && newcomerAfter?.data?.S === afterJoin[3].data.S,
    'scoped_correction_republished_unrelated_players');
  recheck();
  const current = await controls();
  verify(current.history.data.S === fence.history.data.S && current.identity.data.S === fence.identity.data.S, 'qa_control_changed');
  return { environment: 'qa', tableName: QA.tableName, head: options.head, runId: options.runId, fixture: f.id,
    before: { participant: before[0], unassigned: before[1], unrelatedParticipant: before[2] },
    directory: { existingPublicationsPreserved: true, newcomer },
    incremental: { players: incremental, newSeasonId: f.seasonId, inheritedSeasonId: f.earlierSeasonId,
      summaryRetirementScheduledOnce: true,
      earlierGamesPreserved: olderGameIds.length, unrosteredPreserved: unaffected.length,
      earlierGameFactsPreserved: initialFacts.length, duplicateFinishAndWorkerDeliveryPreservedRows: true,
      priorCursorInvalidated: true, orderedReplayParity: true },
    afterCorrection: { participant: afterCorrection[0], previouslyUnassigned: afterCorrection[1], unrelatedPublicationsPreserved: true },
    scopedCoverage: { revisions: covered.revisions.length, affectedPlayers: Object.keys(covered.targets).length },
    sharedFacts: { gameRecords: 3, correctedGameCacheReplaced: true, unrelatedGameCachesPreserved: 2 },
    cleanupTarget: { leagueId: f.leagueId, playerId: f.participant, generation: before[0].generation,
      partition: historyPk(f.leagueId, f.participant), generationHash: hash(before[0].generation) } };
}

try {
  const options = argumentsFor(process.argv.slice(2));
  const verified = deployment(options);
  verified.recheck();
  progress('verified-qa-deployment', { runId: options.runId, head: options.head });
  const client = new DynamoDBClient({ region: QA.region, profile: QA.profile, maxAttempts: 2 });
  try { console.log(JSON.stringify(await accept(client, options, verified), null, 2)); }
  finally { client.destroy(); }
} catch (error) {
  const code = /^[a-z][a-z_0-9]+$/.test(error?.message ?? '') ? error.message : error?.name;
  progress('qa-acceptance-failed', { code });
  process.exitCode = 1;
}
