#!/usr/bin/env node
// Deployed-worker acceptance in an isolated, manifest-owned QA league.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { DynamoDBClient, GetItemCommand, QueryCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { readHistorySnapshot, verifyHistoryManifest } from '../deploy/verify-player-history.mjs';

const QA = { profile: '3fc-agent', region: 'ap-southeast-2', accountId: '301691475109', tableName: '3fc-qa-app' };
const teams = ['red', 'blue', 'yellow'];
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
    manifest.processingEnabled === 'true', 'wrong_qa_manifest_scope_or_processing');
  verifyHistoryManifest(manifest, manifest.snapshot, 'qa', head);
  const execJson = (command, args) => JSON.parse(execFileSync(command, args, {
    encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe']
  }));
  const run = execJson('gh', ['api', `repos/ajfisher/3fc/actions/runs/${runId}`]);
  verify(run.repository?.full_name === 'ajfisher/3fc' && run.name === 'Deploy QA' && run.head_sha === head &&
    run.status === 'completed' && run.conclusion === 'success', 'wrong_or_incomplete_qa_run');
  const caller = execJson('aws', ['sts', 'get-caller-identity', '--profile', QA.profile, '--region', QA.region, '--output', 'json']);
  verify(caller.Account === QA.accountId, 'wrong_qa_account');
  return () => verifyHistoryManifest(manifest, readHistorySnapshot(manifest), 'qa', head);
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
  const participant = `played-${id}`, unassigned = `unassigned-${id}`, newcomer = `newcomer-${id}`;
  const independent = `independent-${id}`, league = `LEAGUE#${leagueId}`, game = `GAME#${gameId}`, now = Date.now(), at = iso(now);
  const kickoff = now - 2 * 60 * 60_000, gameStartTs = iso(kickoff), finishedAt = iso(kickoff + 60 * 60_000);
  const scope = { leagueId, gameId, seasonId, gameStartTs };
  const otherScope = { leagueId, gameId: otherGameId, seasonId, gameStartTs: iso(kickoff - 2 * 60 * 60_000) };
  const rows = [item(league, 'METADATA', 'league', { leagueId, name: `QA History ${id}`, slug: leagueId,
    acceptance: { id, head, runId } }, at),
  item(league, `SEASON#${seasonId}`, 'season', { leagueId, seasonId, name: 'QA season', startsOn: gameStartTs.slice(0, 10) }, at)];
  const totals = teams.map(teamId => ({ teamId, scored: Number(teamId === 'red'), conceded: Number(teamId === 'blue'),
    outcome: teamId === 'red' ? 'win' : 'loss' }));
  rows.push(item(game, 'METADATA', 'game', { ...scope, status: 'finished', finishedAt, thirdLengthMinutes: 20,
    thirds: [1, 2, 3].map(third => ({ third, startedAt: iso(kickoff + (third - 1) * 20 * 60_000), finishedAt: iso(kickoff + third * 20 * 60_000),
      ...(third === 1 ? { holds: [{ pausedAt: iso(kickoff + 15_000), resumedAt: iso(kickoff + 45_000) }] } : {}) })),
    result: { winnerTeamId: 'red', outcome: 'win', comparator: 'fewest_conceded_then_most_scored', teams: totals } }, at));
  for (const team of totals) rows.push(item(game, `TEAM#${team.teamId}`, 'gameTeam', { gameId, ...team }, at));
  const goal = { gameId, eventId: `goal-${id}`, scorerPlayerId: participant, assistPlayerIds: [], scoringTeamId: 'red',
    concedingTeamId: 'blue', ownGoal: false, third: 1, elapsedSeconds: 60, gameMinute: 2, thirdMinute: 2,
    timingProvenance: { version: 1, kind: 'live' } };
  const goalAt = iso(kickoff + 90_000);
  rows.push(item(game, `GOAL#1#0002#000060#${goal.eventId}`, 'goal', goal, goalAt),
    item(game, `AUDIT#GOAL#${goalAt}#${id}`, 'goalAudit', { auditId: id, gameId, eventId: goal.eventId, action: 'goal_created', after: goal }, goalAt),
    item(game, `ROSTER#red#${participant}`, 'roster', { gameId, playerId: participant, teamId: 'red' }, at));
  const otherGame = `GAME#${otherGameId}`, drawTotals = teams.map(teamId => ({ teamId, scored: 0, conceded: 0, outcome: 'draw' }));
  rows.push(item(otherGame, 'METADATA', 'game', { ...otherScope, status: 'finished', finishedAt: iso(kickoff - 60 * 60_000),
    thirdLengthMinutes: 20, result: { winnerTeamId: null, outcome: 'draw', comparator: 'fewest_conceded_then_most_scored', teams: drawTotals } }, at),
  ...drawTotals.map(team => item(otherGame, `TEAM#${team.teamId}`, 'gameTeam', { gameId: otherGameId, ...team }, at)),
  item(otherGame, `ROSTER#red#${independent}`, 'roster', { gameId: otherGameId, playerId: independent, teamId: 'red' }, at),
  item(otherGame, `ROSTER#blue#${participant}`, 'roster', { gameId: otherGameId, playerId: participant, teamId: 'blue' }, at),
  item(otherGame, `PLAYER#${participant}`, 'gamePlayer', { gameId: otherGameId, playerId: participant }, at),
  item(`PLAYER#${participant}`, `GAME#${hash(otherGameId)}`, 'playerGameMembership', { ...otherScope, playerId: participant }, at));
  function playerRows(playerId, registered, match = scope) {
    const pk = `PLAYER#${playerId}`, nickname = `QA ${playerId.split('-')[0]}`;
    const player = [item(pk, 'PROFILE', 'player', { playerId, nickname, claimedByUserId: null }, at),
      item(pk, 'IDENTITY', 'playerIdentity', { playerId, rootId: playerId, members: [playerId], identityVersion: 1,
        writeVersion: randomUUID(), displayName: nickname, formerNames: [] }, at),
      item(pk, `LEAGUE#${hash(leagueId)}`, 'playerLeagueMembership', { leagueId, playerId }, at),
      item(league, `PLAYER#${hash(playerId)}`, 'leaguePlayer', { playerId, nickname, formerNames: [], active: true,
        seasonIds: registered ? [seasonId] : [], hasMoreSeasons: false }, at)];
    if (registered) player.push(item(`GAME#${match.gameId}`, `PLAYER#${playerId}`, 'gamePlayer', { gameId: match.gameId, playerId }, at),
      item(pk, `GAME#${hash(match.gameId)}`, 'playerGameMembership', { ...match, playerId }, at),
      item(pk, `SEASON#${hash(leagueId, seasonId)}`, 'playerSeasonMembership', { leagueId, seasonId, playerId }, at));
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
  return { id, leagueId, gameId, otherGameId, seasonId, league, game, at, participant, unassigned, newcomer, independent,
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

async function accept(client, options, recheck) {
  const send = command => client.send(command, { abortSignal: AbortSignal.timeout(10_000) });
  const get = async (pk, sk) => (await send(new GetItemCommand({ TableName: QA.tableName, ConsistentRead: true, Key: key(pk, sk) }))).Item;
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
    return { generation: value.generation, appearances, goals, matchStagingRows: stages, collectionReceipts: receipts };
  }
  async function sharedEvidence(changedRevision, changedPlayers, unrelatedRevision) {
    const result = await send(new QueryCommand({ TableName: QA.tableName, ConsistentRead: true, Limit: 4,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': { S: f.league }, ':prefix': { S: 'HISTORY_GAME_FACT#' } } }));
    const rows = result.Items ?? [];
    verify(!result.LastEvaluatedKey && rows.length === 2, 'unexpected_shared_game_fact_count');
    const expected = [
      { gameId: f.gameId, revision: changedRevision, players: changedPlayers, goals: 1 },
      { gameId: f.otherGameId, revision: unrelatedRevision, players: [f.independent, f.participant], goals: 0 }
    ];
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

  const changed = f.historyMutation('roster-changed', original.revision);
  const correctedDirectory = f.directory();
  const assignment = item(f.game, `ROSTER#yellow#${f.unassigned}`, 'roster', { gameId: f.gameId, playerId: f.unassigned, teamId: 'yellow' }, f.at);
  await transact([insert(assignment), replace(changed.source, original.source), insert(changed.marker), insert(changed.scope),
    replace(correctedDirectory, newDirectory), unchanged(baseline)]);
  const corrected = await poll('finished-roster-correction', async () => {
    if (!await workAcknowledged(changed.revision) || !await directoryAcknowledged(correctedDirectory)) return null;
    return currentPlayers(changed.revision, [f.participant, f.unassigned]);
  });
  const afterCorrection = await Promise.all([
    publishedEvidence(f.participant, corrected[0], 2, 1), publishedEvidence(f.unassigned, corrected[1], 1, 0)
  ]);
  verify(afterCorrection.every((result, index) => result.generation !== before[index].generation), 'correction_did_not_supersede_publication');
  const [cache, untouchedCache] = await sharedEvidence(changed.revision, [f.participant, f.unassigned], original.revision);
  verify(cache.data.S !== initialFacts[0].data.S && untouchedCache.data.S === initialFacts[1].data.S, 'scoped_cache_replacement_mismatch');
  const covered = parse(await get(f.league, 'HISTORY_COVERAGE'), 'playerHistoryCoverage');
  const impacted = [f.participant, f.unassigned].map(id => hash(id)).sort();
  verify(covered.leagueId === f.leagueId && covered.sourceRevision === changed.revision &&
    covered.readinessRevision === fence.readinessRevision && JSON.stringify(covered.revisions) === JSON.stringify([original.revision, changed.revision]) &&
    JSON.stringify(Object.keys(covered.targets).sort()) === JSON.stringify(impacted) && impacted.every(id => covered.targets[id] === 1) &&
    Object.keys(covered.games).length === 1 && covered.games[hash(f.gameId)] === 1,
  'scope_coverage_contains_unrelated_players');
  const [independentAfter, newcomerAfter] = await Promise.all([publication(f.independent), publication(f.newcomer)]);
  verify(independentAfter?.data?.S === afterJoin[2].data.S && newcomerAfter?.data?.S === afterJoin[3].data.S,
    'scoped_correction_republished_unrelated_players');
  recheck();
  const current = await controls();
  verify(current.history.data.S === fence.history.data.S && current.identity.data.S === fence.identity.data.S, 'qa_control_changed');
  return { environment: 'qa', tableName: QA.tableName, head: options.head, runId: options.runId, fixture: f.id,
    before: { participant: before[0], unassigned: before[1], unrelatedParticipant: before[2] },
    directory: { existingPublicationsPreserved: true, newcomer },
    afterCorrection: { participant: afterCorrection[0], previouslyUnassigned: afterCorrection[1], unrelatedPublicationsPreserved: true },
    scopedCoverage: { revisions: covered.revisions.length, affectedPlayers: Object.keys(covered.targets).length },
    sharedFacts: { gameRecords: 2, correctedGameCacheReplaced: true, unrelatedGameCachePreserved: true },
    cleanupTarget: { leagueId: f.leagueId, playerId: f.participant, generation: before[0].generation,
      partition: historyPk(f.leagueId, f.participant), generationHash: hash(before[0].generation) } };
}

try {
  const options = argumentsFor(process.argv.slice(2));
  const recheck = deployment(options);
  recheck();
  progress('verified-qa-deployment', { runId: options.runId, head: options.head });
  const client = new DynamoDBClient({ region: QA.region, profile: QA.profile, maxAttempts: 2 });
  try { console.log(JSON.stringify(await accept(client, options, recheck), null, 2)); }
  finally { client.destroy(); }
} catch (error) {
  const code = /^[a-z][a-z_0-9]+$/.test(error?.message ?? '') ? error.message : error?.name;
  progress('qa-acceptance-failed', { code });
  process.exitCode = 1;
}
