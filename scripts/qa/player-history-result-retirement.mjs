#!/usr/bin/env node
// The live cleaner has a single global drain. Write only manifest-owned QA fixtures.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DynamoDBClient, GetItemCommand, QueryCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { publicUnlock, stableUnlockId } from '../../api/dist/achievements/evaluate.js';
import { matchOrderKey } from '../../api/dist/achievements/facts.js';
import { historyHash, historyKey, historyPartition, historyRow } from '../../api/dist/data/player-history-model.js';
import { PlayerHistoryStore } from '../../api/dist/data/player-history-store.js';
import { verifyHistoryManifest, readHistorySnapshot } from '../deploy/verify-player-history.mjs';
import { verifyCleanupSnapshot, readCleanupSnapshot } from '../deploy/verify-player-history-cleanup.mjs';

const table = '3fc-qa-app', account = '301691475109', region = 'ap-southeast-2';
const cleanupArn = 'arn:aws:lambda:ap-southeast-2:301691475109:function:3fc-qa-player-history-cleanup';
const workerArn = 'arn:aws:lambda:ap-southeast-2:301691475109:function:3fc-qa-player-history-worker';
const scratchQueue = 'PLAYER_HISTORY#RETIREMENT';
const resultQueue = { partition: 'PLAYER_HISTORY#OUTPUT_RETIREMENT', entity: 'playerHistoryResultRetirement', family: 'summary' };
const awardQueue = { partition: 'PLAYER_HISTORY#AWARD_RETIREMENT', entity: 'playerHistoryAwardRetirement', family: 'award' };
const appearanceQueue = {
  partition: 'PLAYER_HISTORY#RETIRED_OUTPUT_RETIREMENT',
  entity: 'playerHistoryRetiredOutputRetirement',
  family: 'career-appearance'
};
const retiredOutputQueue = { ...appearanceQueue, family: 'retired-output' };
const publicationQueues = [resultQueue, awardQueue, appearanceQueue];
const finalSummaryQueue = { partition: 'PLAYER_HISTORY#ARCHIVE_RETIREMENT', entity: 'playerHistoryArchiveRetirement', family: 'final-summary' };
const orderedFactQueue = { ...finalSummaryQueue, family: 'ordered-fact' };
const queuePartitions = [...new Set([scratchQueue, ...publicationQueues.map(queue => queue.partition), finalSummaryQueue.partition])];
const awardType = 'playerHistoryAward';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const prefix = generation => 'GEN#' + historyHash(generation) + '#';
const auditKey = generation => 'PUBLICATION#' + historyHash(generation);
const rowKey = row => historyKey(row.pk.S, row.sk.S);
const now = () => new Date();
const keyOf = (target, queue) => historyHash(target.leagueId, target.playerId, target.generation,
  ...(queue.partition === finalSummaryQueue.partition ? [queue.family] : []));
const sortKeyOf = (request, queue) => 'DUE#' + request.dueAt + '#' + keyOf(request.target, queue);
const progress = (phase, detail = {}) => console.error(JSON.stringify({ phase, ...detail }));
function requireProof(condition, message) {
  if (!condition) throw new Error(message);
}
function parse(row, entity) {
  requireProof(row?.entityType?.S === entity && typeof row.data?.S === 'string', 'unexpected_qa_evidence_row');
  return JSON.parse(row.data.S);
}
function argumentsFor(args) {
  const keys = ['--history-manifest', '--cleanup-manifest', '--pipeline-proof'];
  const options = new Map();
  for (let at = 0; at < args.length; at += 2) {
    const [key, value] = args.slice(at, at + 2);
    requireProof(keys.includes(key) && !options.has(key) && value && isAbsolute(value), 'invalid_qa_arguments');
    options.set(key, JSON.parse(readFileSync(value, 'utf8')));
  }
  requireProof(options.size === keys.length, 'missing_qa_manifests_or_pipeline_proof');
  const [history, cleanup, pipeline] = keys.map(key => options.get(key));
  return { history, cleanup, pipeline, head: pipeline.head, runId: pipeline.runId };
}
const cli = (command, args, timeout = 20000) => JSON.parse(execFileSync(command, args,
  { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] }));
const cloud = (...args) => cli('aws', [...args, '--profile', '3fc-agent', '--region', region, '--output', 'json', '--no-cli-pager'], 45000);

function binding({ history, cleanup, pipeline, head, runId }) {
  requireProof(/^[0-9a-f]{40}$/.test(head) && /^[1-9][0-9]*$/.test(runId) && uuid.test(pipeline.fixture),
    'invalid_qa_pipeline_proof');
  requireProof(pipeline.environment === 'qa' && pipeline.tableName === table &&
    pipeline.incremental?.duplicateFinishAndWorkerDeliveryPreservedRows === true && pipeline.incremental?.orderedReplayParity === true &&
    pipeline.incremental?.summaryRetirementScheduledOnce === true &&
    pipeline.afterCorrection?.participant?.compactRebuild?.storageVersion === 2 &&
    pipeline.afterCorrection?.unrelatedPublicationsPreserved === true, 'incomplete_qa_pipeline_proof');
  const local = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim();
  requireProof(local === head, 'wrong_local_qa_commit');
  for (const manifest of [history, cleanup]) {
    requireProof(manifest.env === 'qa' && manifest.accountId === account && manifest.region === region &&
      manifest.tableName === table && manifest.gitCommit === head, 'wrong_qa_manifest_scope');
  }
  requireProof(history.processingEnabled === 'true' && history.compactRebuildsEnabled === 'true' && cleanup.enabled === 'true',
    'qa_history_compaction_or_cleanup_disabled');
  const run = cli('gh', ['api', 'repos/ajfisher/3fc/actions/runs/' + runId]);
  requireProof(run.repository?.full_name === 'ajfisher/3fc' && run.name === 'Deploy QA' && run.head_sha === head &&
    run.status === 'completed' && run.conclusion === 'success', 'wrong_or_incomplete_qa_run');
  requireProof(cloud('sts', 'get-caller-identity', '--query', 'Account') === account, 'wrong_qa_account');
  const recheck = () => {
    verifyHistoryManifest(history, readHistorySnapshot(history), 'qa', head);
    const snapshot = readCleanupSnapshot(cleanup);
    verifyCleanupSnapshot(cleanup, snapshot, 'qa', head);
    assert.deepEqual(snapshot, cleanup.snapshot);
    requireProof(history.snapshot.functions.worker.functionArn === workerArn && snapshot.function.arn === cleanupArn,
      'wrong_qa_lambda');
  };
  recheck();
  return recheck;
}

const insert = Item => ({ Put: { TableName: table, Item, ConditionExpression: 'attribute_not_exists(pk)' } });
const check = row => ({ TableName: table, Key: rowKey(row), ConditionExpression: '#body = :body AND #kind = :kind',
  ExpressionAttributeNames: { '#body': 'data', '#kind': 'entityType' },
  ExpressionAttributeValues: { ':body': row.data, ':kind': row.entityType } });
const replace = (item, previous) => {
  const { Key: unused, ...condition } = check(previous);
  requireProof(item.pk.S === previous.pk.S && item.sk.S === previous.sk.S, 'wrong_qa_replacement_key');
  return { Put: { ...condition, Item: item } };
};
const request = (queue, target, dueAt) => ({ version: 1, target, dueAt, progress: { family: queue.family, after: null } });
const requestRow = (queue, payload) => historyRow(queue.partition, sortKeyOf(payload, queue), queue.entity, payload);

function expectAutomatic(work, queue, summaryKeys) {
  requireProof(work && Date.parse(work.body.dueAt) > Date.now() && Date.parse(work.body.dueAt) <= Date.now() + 60 * 60_000 &&
    work.body.progress.family === queue.family && work.body.progress.after === null, 'qa_retirement_was_not_scheduled');
  assert.deepEqual(work.body.summaryKeys, summaryKeys);
}

function createSynthetic({ originalRows, target, activeRow, archive, seasonId }) {
  const playerId = 'result-retirement-proof-' + randomUUID();
  const pk = historyPartition(target.leagueId, playerId);
  const retired = randomUUID(), appended = randomUUID(), current = randomUUID();
  const archivedPrefix = prefix(retired), samplePrefix = prefix(target.generation);
  const sampleMeta = parse(originalRows.find(row => row.sk.S === samplePrefix + 'META'), 'playerHistoryGeneration');
  const sampleState = parse(originalRows.find(row => row.sk.S === sampleMeta.summaryKeys.CAREER), 'playerHistorySummary');
  const season = 'SEASON#' + historyHash(seasonId);
  const seasonState = parse(originalRows.find(row => row.sk.S === sampleMeta.summaryKeys[season]), 'playerHistorySummary');
  const appearances = originalRows.filter(row => row.sk.S.startsWith(samplePrefix + 'MATCH#') &&
    parse(row, 'playerHistoryAppearance').seasonId === seasonId);
  const seasonAppearances = originalRows.filter(row => row.sk.S.startsWith(samplePrefix + season + '#MATCH#'));
  const sampleAward = originalRows.filter(row => row.sk.S.startsWith(samplePrefix + 'AWARD#'))
    .map(row => parse(row, awardType)).find(award => award.achievementId === 'lockdown');
  requireProof(appearances.length >= 2 && seasonAppearances.length === appearances.length && sampleAward,
    'qa_fixture_missing_expected_history');

  const base = { ...archive, playerId, seasons: archive.seasons.filter(season => season.seasonId === seasonId) };
  const calculatedAt = now().toISOString();
  const activeRevision = parse(activeRow, 'playerHistoryPublication').sourceRevision;
  const oldPublication = { ...base, generation: retired, previousGeneration: null };
  const appendPublication = { ...base, generation: appended, projectionGeneration: retired, previousGeneration: retired,
    sourceRevision: activeRevision, calculatedAt };
  const fullPublication = { ...base, generation: current, previousGeneration: appended, sourceRevision: activeRevision, calculatedAt };

  const stateKey = (generation, value, scope) => prefix(generation) + 'STATE#' + String(value).padStart(16, '0') + '#' + scope;
  function saved(publication, count, previous, inherited) {
    const generation = publication.generation;
    const careerKey = stateKey(generation, count, 'CAREER');
    const seasonKey = inherited ?? stateKey(generation, count, season);
    const stateRows = [historyRow(pk, careerKey, 'playerHistorySummary', sampleState)];
    if (!inherited) stateRows.push(historyRow(pk, seasonKey, 'playerHistorySummary', seasonState));
    const metadata = { ...sampleMeta, phase: 'published', collected: count, evaluated: count, evaluationCursor: null,
      latest: publication.latest, seasons: publication.seasons, previousPublication: previous ? JSON.stringify(previous) : null,
      spec: { ...sampleMeta.spec, generation, calculatedAt: publication.calculatedAt,
        context: { ...sampleMeta.spec.context, playerId, members: [playerId], checks: [], sourceRevision: publication.sourceRevision } },
      summaryKeys: { CAREER: careerKey, [season]: seasonKey } };
    return [...stateRows, historyRow(pk, prefix(generation) + 'META', 'playerHistoryGeneration', metadata),
      historyRow(pk, auditKey(generation), 'playerHistoryPublicationAudit', publication)];
  }
  const count = 30;
  const expected = Array.from({ length: count }, (_, ordinal) =>
    historyRow(pk, stateKey(retired, ordinal, 'CAREER'), 'playerHistorySummary', sampleState));
  const awardCopies = generation => ['career', 'season'].flatMap(scope => {
    const context = { scope, seasonId: scope === 'career' ? null : seasonId };
    const awardScope = scope === 'career' ? 'CAREER' : season;
    return Array.from({ length: count / 2 }, (_, index) => {
      const ordinal = index + 1;
      const id = stableUnlockId(playerId, target.leagueId, context, sampleAward.achievementId, ordinal);
      const earnedAt = new Date(Date.parse(sampleAward.earnedAt) + index * 60_000).toISOString();
      const award = { ...sampleAward, ...context, ordinal, threshold: ordinal, id, earnedAt };
      return historyRow(pk, prefix(generation) + 'AWARD#' + awardScope + '#' + earnedAt + '#' + id, awardType, award);
    });
  });
  const expectedAwards = awardCopies(retired);
  const copyAppearances = generation => [...appearances, ...seasonAppearances].map(row =>
    ({ ...row, pk: { S: pk }, sk: { S: prefix(generation) + row.sk.S.slice(samplePrefix.length) } }));
  const live = historyRow(pk, 'PUBLISHED', 'playerHistoryPublication', appendPublication);
  const detached = historyRow(pk, 'PUBLISHED', 'playerHistoryPublication', fullPublication);
  return {
    pk, seasonId, target: { leagueId: target.leagueId, playerId, generation: retired },
    live, detached, expected, expectedAwards, inheritedKey: archivedPrefix + 'STATE#' + String(count).padStart(16, '0') + '#' + season,
    rows: [...expected, ...saved(oldPublication, count, null), ...saved(appendPublication, count + 1, oldPublication,
      stateKey(retired, count, season)), ...copyAppearances(retired), ...expectedAwards, live],
    afterDetach: [...saved(fullPublication, count + 1, appendPublication), ...copyAppearances(current), ...awardCopies(current)]
  };
}

function createSealedUnpublished(originalRows, target) {
  const retired = { ...target, generation: randomUUID() };
  const archivedPrefix = prefix(target.generation), retiredPrefix = prefix(retired.generation);
  const pk = historyPartition(retired.leagueId, retired.playerId);
  const underArchive = originalRows.filter(row => row.sk.S.startsWith(archivedPrefix));
  const sampleMeta = parse(underArchive.find(row => row.sk.S === archivedPrefix + 'META'), 'playerHistoryGeneration');
  const orders = new Set(underArchive.filter(row => row.entityType.S === 'playerHistoryFact')
    .map(row => row.sk.S.slice((archivedPrefix + 'FACT#').length)));
  const move = key => {
    requireProof(key.startsWith(archivedPrefix), 'unexpected_qa_retired_fixture_scope');
    return retiredPrefix + key.slice(archivedPrefix.length);
  };
  const familyTypes = ['playerHistoryFact', 'playerHistoryFactIdentity', 'playerHistorySummary'];
  const expected = underArchive.filter(row => {
    const type = row.entityType.S;
    if (familyTypes.includes(type)) return true;
    if (type === awardType) return parse(row, awardType).sourceRevision === sampleMeta.spec.context.sourceRevision;
    if (type === 'playerHistoryAppearance') return orders.has(row.sk.S.split('MATCH#').at(-1));
    return false;
  }).map(row => ({ ...row, sk: { S: move(row.sk.S) } }));
  assert.deepEqual(new Set(expected.map(row => row.entityType.S)),
    new Set([...familyTypes, awardType, 'playerHistoryAppearance']));
  const sealedAt = now().toISOString();
  const metadata = historyRow(pk, retiredPrefix + 'META', 'playerHistoryGeneration', {
    ...sampleMeta, phase: 'retired', retiredAt: sealedAt, spec: { ...sampleMeta.spec, generation: retired.generation },
    evaluationCursor: sampleMeta.evaluationCursor ? move(sampleMeta.evaluationCursor) : null,
    summaryKeys: Object.fromEntries(Object.entries(sampleMeta.summaryKeys).map(([scope, key]) => [scope, move(key)]))
  });
  const seal = historyRow(pk, retiredPrefix + 'COLLECT_SEAL', 'playerHistoryStagingSeal', { ...retired, version: 1, sealedAt });
  return { retired, rows: [metadata, seal, ...expected], metadata, seal, expected };
}

async function prove(client, options, recheck) {
  const { pipeline } = options, { fixture } = pipeline;
  const leagueId = 'qa-history-' + fixture, league = 'LEAGUE#' + leagueId, playerId = 'played-' + fixture;
  const target = { leagueId, playerId, generation: pipeline.cleanupTarget?.generation };
  const pk = historyPartition(leagueId, playerId);
  requireProof(uuid.test(target.generation) && pipeline.cleanupTarget.leagueId === leagueId &&
    pipeline.cleanupTarget.playerId === playerId && pipeline.cleanupTarget.partition === pk &&
    pipeline.cleanupTarget.generationHash === historyHash(target.generation), 'invalid_qa_cleanup_target');
  const send = command => client.send(command, { abortSignal: AbortSignal.timeout(12000) });
  const store = new PlayerHistoryStore({ send }, table);
  const get = async (partition, sk) => (await send(new GetItemCommand({ TableName: table,
    Key: historyKey(partition, sk), ConsistentRead: true }))).Item;
  async function readRows(partition, clause = '', values = {}, pages = 10) {
    const rows = [];
    let cursor;
    for (let page = 0; page < pages; page++) {
      const result = await send(new QueryCommand({ TableName: table, ConsistentRead: true, Limit: 25, ExclusiveStartKey: cursor,
        KeyConditionExpression: 'pk = :pk' + clause, ExpressionAttributeValues: { ':pk': { S: partition }, ...values } }));
      const found = result.Items ?? [];
      requireProof(result.Count === found.length && result.ScannedCount === found.length &&
        found.every(row => row.pk.S === partition), 'unexpected_qa_query_page');
      rows.push(...found);
      cursor = result.LastEvaluatedKey;
      if (!cursor) return rows;
      requireProof(cursor.pk.S === partition && cursor.sk.S === rows.at(-1)?.sk.S, 'invalid_qa_query_cursor');
    }
    throw new Error('qa_query_bound_exceeded');
  }
  async function workFor(scope, queue) {
    const rows = await readRows(queue.partition, ' AND begins_with(sk, :due)', { ':due': { S: 'DUE#' } });
    const matching = rows.filter(row => row.sk.S.endsWith('#' + keyOf(scope, queue)));
    requireProof(matching.length <= 1, 'duplicate_qa_cleanup_request');
    const row = matching[0];
    if (row) {
      const body = parse(row, queue.entity);
      assert.deepEqual(body.target, scope);
      requireProof(body.version === 1 && row.sk.S === sortKeyOf(body, queue), 'wrong_qa_cleanup_request_key');
      return { row, body };
    }
  }
  async function assertInvokeScope(scope, queue) {
    const horizon = new Date(Date.now() + 60_000).toISOString();
    const due = { ':start': { S: 'DUE#' }, ':end': { S: 'DUE#' + horizon + '#~' } };
    const [scratch, ...outputs] = await Promise.all(queuePartitions
      .map(partition => readRows(partition, ' AND sk BETWEEN :start AND :end', due)));
    const unrelated = outputs.flat().filter(row => row.pk.S !== queue.partition || !row.sk.S.endsWith('#' + keyOf(scope, queue)));
    if (scratch.length || unrelated.length) {
      progress('qa-cleanup-scope-blocked', { scratchDue: scratch.length, unrelatedResultDue: unrelated.length });
      throw new Error('unrelated_qa_cleanup_due');
    }
  }
  async function invoke(arn, payload) {
    requireProof(arn === cleanupArn || arn === workerArn, 'wrong_qa_invocation_target');
    const directory = mkdtempSync(join(tmpdir(), '3fc-qa-result-cleanup-'));
    try {
      const file = join(directory, 'output.json');
      const response = cloud('lambda', 'invoke', '--function-name', arn, '--cli-binary-format', 'raw-in-base64-out',
        '--payload', JSON.stringify(payload), file);
      requireProof(response.StatusCode === 200 && !response.FunctionError, 'qa_lambda_invocation_failed');
      return JSON.parse(readFileSync(file, 'utf8'));
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }
  const allowedWrites = new Set();
  const allow = row => allowedWrites.add(JSON.stringify(rowKey(row)));
  async function write(actions) {
    requireProof(actions.every(action => {
      const op = action.Put ?? action.Delete;
      return op?.TableName === table && allowedWrites.has(JSON.stringify(op.Key ?? rowKey(op.Item)));
    }), 'wrong_qa_write_target');
    await send(new TransactWriteItemsCommand({ ClientRequestToken: randomUUID(), TransactItems: actions }));
  }
  async function makeDue(work, scope, queue, actions = []) {
    await assertInvokeScope(scope, queue);
    const next = requestRow(queue, { ...work.body, dueAt: new Date(Date.now() - 5000).toISOString() });
    [work.row, next].forEach(allow);
    await write([...actions, { Delete: check(work.row) }, insert(next)]);
  }

  async function pages(reader) {
    const rows = [];
    let cursor;
    for (let page = 0; page < 25; page++) {
      const result = await reader(cursor);
      requireProof(result?.items?.length <= 1, 'unexpected_qa_published_result');
      rows.push(...result.items);
      if (!result.cursor) return rows;
      requireProof(result.cursor !== cursor, 'stalled_qa_public_cursor');
      cursor = result.cursor;
    }
    throw new Error('qa_public_read_bound_exceeded');
  }
  async function publishedView(owner, seasonIds) {
    const scope = { leagueId, playerId: owner };
    const output = { publication: await store.getPublication(leagueId, owner), views: [] };
    for (const season of [null, ...[].concat(seasonIds)]) {
      const readScope = { scope: season ? 'season' : 'career', seasonId: season };
      output.views.push({
        summary: await store.getSummary(leagueId, owner, readScope),
        matches: await pages(cursor => store.pageMatches({ ...scope, seasonId: season ?? undefined, limit: 1, cursor })),
        awards: await pages(cursor => store.pageAwards({ ...scope, scope: readScope, limit: 1, cursor }))
      });
    }
    requireProof(output.publication && output.views.every(view => view.summary && view.matches.length),
      'qa_public_results_not_exercised');
    return output;
  }
  async function drain(scope, queue, partition, before, candidates) {
    const intended = new Set(candidates.map(row => row.sk.S));
    const baseline = new Map(before.map(row => [row.sk.S, row]));
    const markerKey = queue.family === 'final-summary' ? prefix(scope.generation) + 'META' : null;
    const former = markerKey && parse(baseline.get(markerKey), 'playerHistoryGeneration');
    let last = before.length;
    const batches = [];
    for (let attempt = 0; attempt < 12; attempt++) {
      await assertInvokeScope(scope, queue);
      const result = await invoke(cleanupArn, {});
      requireProof(result.enabled === true, 'qa_cleaner_disabled_during_proof');
      const remaining = await readRows(partition);
      const present = new Set(remaining.map(row => row.sk.S));
      for (const row of remaining) {
        if (row.sk.S !== markerKey) {
          assert.deepEqual(row, baseline.get(row.sk.S));
          continue;
        }
        assert.deepEqual({ ...row, data: baseline.get(markerKey).data }, baseline.get(markerKey));
        const removed = [...intended].filter(key => !present.has(key));
        const expectedMarker = removed.length
          ? { ...former, retiredSummaryKeys: [...new Set([...(former.retiredSummaryKeys ?? []), ...removed])].sort() }
          : former;
        assert.deepEqual(parse(row, 'playerHistoryGeneration'), expectedMarker);
      }
      requireProof([...baseline.keys()].every(key => present.has(key) || intended.has(key)), 'protected_qa_row_removed');
      const deleted = last - remaining.length;
      requireProof(deleted >= 0 && deleted <= 25 && result.deleted === deleted && result.conflicted === 0 && result.held === 0,
        'qa_cleanup_batch_or_worker_report_differs');
      batches.push(deleted);
      last = remaining.length;
      const request = await workFor(scope, queue);
      progress('qa-cleanup-batch-verified', { work: queue.family, attempt: attempt + 1, deleted, completed: !request });
      if (!request) {
        requireProof(remaining.length === before.length - intended.size, 'qa_cleanup_stopped_early');
        return { remaining, batches };
      }
      requireProof(Date.parse(request.body.dueAt) < Date.now() + 60_000, 'qa_candidate_was_unexpectedly_held');
      await delay(1150);
    }
    throw new Error('qa_cleanup_did_not_complete');
  }

  const registry = parse(await get(league, 'METADATA'), 'league');
  requireProof(registry.leagueId === leagueId && registry.acceptance?.id === fixture &&
    registry.acceptance.head === options.head && registry.acceptance.runId === options.runId, 'qa_fixture_ownership_mismatch');
  const originalRows = await readRows(pk);
  const originalPrefix = prefix(target.generation), activeRow = originalRows.find(row => row.sk.S === 'PUBLISHED');
  const live = parse(activeRow, 'playerHistoryPublication');
  const appendId = pipeline.incremental.players[0].generation;
  const correctedId = pipeline.afterCorrection.participant.generation;
  const archive = parse(originalRows.find(row => row.sk.S === auditKey(target.generation)), 'playerHistoryPublicationAudit');
  const priorAppend = parse(originalRows.find(row => row.sk.S === auditKey(appendId)), 'playerHistoryPublicationAudit');
  requireProof(live.leagueId === leagueId && live.playerId === playerId && live.generation === correctedId &&
    live.previousGeneration === appendId && !live.projectionGeneration && priorAppend.projectionGeneration === target.generation &&
    priorAppend.previousGeneration === target.generation, 'qa_correction_did_not_replace_shared_projection');
  const independent = 'independent-' + fixture;
  const independentActive = await store.getPublication(leagueId, independent);
  const independentTarget = { leagueId, playerId: independent, generation: independentActive?.projectionGeneration };
  requireProof(independentActive?.generation === pipeline.incremental.players[1].generation &&
    independentActive.projectionGeneration === pipeline.before.unrelatedParticipant.generation &&
    (await Promise.all([...publicationQueues, orderedFactQueue].map(queue => workFor(independentTarget, queue)))).every(work => !work),
  'qa_append_enrolled_active_projection');
  const work = await Promise.all(publicationQueues.map(queue => workFor(target, queue)));
  const [automaticallyQueued, automaticallyQueuedAwards, automaticallyQueuedAppearances] = work;
  for (const [index, queue] of publicationQueues.entries()) expectAutomatic(work[index], queue);
  const { newSeasonId: seasonId, inheritedSeasonId } = pipeline.incremental;
  requireProof(archive.seasons.some(season => season.seasonId === seasonId) && seasonId !== inheritedSeasonId &&
    archive.seasons.some(season => season.seasonId === inheritedSeasonId), 'qa_fixture_did_not_publish_both_seasons');
  const seasons = [seasonId, inheritedSeasonId];
  const before = await publishedView(playerId, seasons);
  const independentPk = historyPartition(leagueId, independent);
  const independentRows = await readRows(independentPk);
  const inheritedKey = pipeline.incremental.players[1].inheritedSummaryKey;
  const inheritedBefore = await get(independentPk, inheritedKey);
  const independentBefore = await publishedView(independent, seasons);
  const independentSummaries = pipeline.incremental.players[1].supersededSummaryKeys;
  const independentWork = await workFor(independentTarget, finalSummaryQueue);
  expectAutomatic(independentWork, finalSummaryQueue, independentSummaries);
  assert.deepEqual(independentBefore.views[2].summary, parse(inheritedBefore, 'playerHistorySummary'));
  requireProof(!independentSummaries.includes(inheritedKey), 'qa_append_enrolled_inherited_summary');
  const independentCandidates = independentRows.filter(row => independentSummaries.includes(row.sk.S));
  assert.equal(independentCandidates.length, independentSummaries.length);
  await makeDue(independentWork, independentTarget, finalSummaryQueue);
  const independentClean = await drain(independentTarget, finalSummaryQueue, independentPk, independentRows, independentCandidates);
  assert.deepEqual(await publishedView(independent, seasons), independentBefore);
  assert.deepEqual(await get(independentPk, inheritedKey), inheritedBefore);

  const awards = originalRows.filter(row => row.sk.S.startsWith(originalPrefix + 'AWARD#') && row.entityType.S === awardType);
  const archivedAwards = awards.map(row => parse(row, awardType));
  const appendedAwards = archivedAwards.filter(award => award.sourceRevision === priorAppend.sourceRevision);
  requireProof(priorAppend.sourceRevision !== archive.sourceRevision && appendedAwards.length > 0 &&
    appendedAwards.length === pipeline.incremental.players[0].awardRows && archivedAwards.length > appendedAwards.length,
  'qa_fixture_missing_both_award_revisions');
  const liveAwards = before.views.flatMap(view => view.awards);
  const liveMilestones = new Map(liveAwards.map(award => [award.id, publicUnlock(award)]));
  requireProof(liveMilestones.size === liveAwards.length && liveAwards.length === archivedAwards.length,
    'qa_correction_changed_award_count');
  for (const award of archivedAwards) assert.deepEqual(liveMilestones.get(award.id), publicUnlock(award));

  const scopeSource = await get(league, 'HISTORY_SOURCE');
  const archivedMeta = parse(originalRows.find(row => row.sk.S === originalPrefix + 'META'), 'playerHistoryGeneration');
  const activeMeta = parse(originalRows.find(row => row.sk.S === prefix(correctedId) + 'META'), 'playerHistoryGeneration');
  const priorAppendMeta = parse(originalRows.find(row => row.sk.S === prefix(appendId) + 'META'), 'playerHistoryGeneration');
  const appendTarget = { ...target, generation: appendId };
  const orderedWork = await workFor(target, orderedFactQueue);
  const appendSummaryWork = await workFor(target, finalSummaryQueue);
  const correctionSummaryWork = await workFor(appendTarget, finalSummaryQueue);
  const appendSummaryKeys = pipeline.incremental.players[0].supersededSummaryKeys;
  const currentSummaryKeys = new Set(Object.values(activeMeta.summaryKeys));
  const correctionSummaryKeys = Object.values(priorAppendMeta.summaryKeys).filter(key => !currentSummaryKeys.has(key)).sort();
  expectAutomatic(orderedWork, orderedFactQueue);
  expectAutomatic(appendSummaryWork, finalSummaryQueue, appendSummaryKeys);
  expectAutomatic(correctionSummaryWork, finalSummaryQueue, correctionSummaryKeys);
  requireProof(correctionSummaryKeys.includes(pipeline.incremental.players[0].inheritedSummaryKey),
    'qa_full_replacement_did_not_retire_detached_inherited_summary');
  const orderedFacts = originalRows.filter(row => row.sk.S.startsWith(originalPrefix + 'FACT#'));
  const eligible = originalRows.filter(row => row.sk.S.startsWith(originalPrefix + 'GAME#'));
  requireProof(archivedMeta.storageVersion === 2 && orderedFacts.length > 0 && orderedFacts.length === eligible.length,
    'qa_fixture_missing_compact_result_candidates');
  for (const row of eligible) {
    const guard = parse(row, 'playerHistoryFactIdentity');
    const twin = orderedFacts.find(item => item.sk.S === originalPrefix + 'FACT#' + guard.orderKey);
    requireProof(guard.version === 2 && twin && guard.factDigest === historyHash(twin.data.S), 'qa_compact_game_guard_does_not_match_fact');
  }
  progress('qa-correction-enrollment-verified', { resultRows: eligible.length, awardRows: awards.length, appendedAwards: appendedAwards.length });
  await makeDue(orderedWork, target, orderedFactQueue);
  await assertInvokeScope(target, orderedFactQueue);
  const guarded = await invoke(cleanupArn, {});
  requireProof(guarded.enabled && guarded.held === 1 && guarded.deleted === 0, 'qa_ordered_fact_cleanup_did_not_wait_for_game_guard');
  assert.deepEqual(await readRows(pk), originalRows);
  const heldFacts = await workFor(target, orderedFactQueue);
  requireProof(heldFacts && Date.parse(heldFacts.body.dueAt) > Date.now() + 23 * 60 * 60_000,
    'qa_ordered_fact_guard_did_not_defer_request');
  await makeDue(automaticallyQueued, target, resultQueue);
  const real = await drain(target, resultQueue, pk, originalRows, eligible);
  assert.deepEqual(await publishedView(playerId, seasons), before);
  await makeDue(heldFacts, target, orderedFactQueue);
  const realFacts = await drain(target, orderedFactQueue, pk, real.remaining, orderedFacts);
  assert.deepEqual(await publishedView(playerId, seasons), before);
  const selectedSummaries = (rows, keys) => {
    const selected = rows.filter(row => keys.includes(row.sk.S));
    assert.equal(selected.length, keys.length);
    return selected;
  };
  await makeDue(appendSummaryWork, target, finalSummaryQueue);
  const realAppendSummaries = await drain(target, finalSummaryQueue, pk, realFacts.remaining,
    selectedSummaries(realFacts.remaining, appendSummaryKeys));
  await makeDue(correctionSummaryWork, appendTarget, finalSummaryQueue);
  const realCorrectionSummaries = await drain(appendTarget, finalSummaryQueue, pk, realAppendSummaries.remaining,
    selectedSummaries(realAppendSummaries.remaining, correctionSummaryKeys));
  assert.deepEqual(await publishedView(playerId, seasons), before);
  await makeDue(automaticallyQueuedAwards, target, awardQueue);
  const realAwards = await drain(target, awardQueue, pk, realCorrectionSummaries.remaining, awards);
  assert.deepEqual(await publishedView(playerId, seasons), before);
  assert.deepEqual(await get(league, 'HISTORY_SOURCE'), scopeSource);
  requireProof(realAwards.remaining.filter(row => row.entityType.S === 'playerHistoryPublicationAudit').length >= 3,
    'qa_correction_publication_audits_unexercised');

  const oldAppearances = originalRows.filter(row => row.sk.S.startsWith(originalPrefix) &&
    ['playerHistoryAppearance', 'playerHistorySeasonAppearance'].includes(row.entityType.S));
  const activeRows = new Map(originalRows.map(row => [row.sk.S, row]));
  const eligibleAppearances = oldAppearances.filter(row => {
    const twin = activeRows.get(prefix(correctedId) + row.sk.S.slice(originalPrefix.length));
    return twin?.entityType?.S === row.entityType.S && twin.data.S === row.data.S;
  });
  const seasonalLink = oldAppearances.find(row => row.entityType.S === 'playerHistorySeasonAppearance');
  const fullTwin = seasonalLink && activeRows.get(prefix(correctedId) + seasonalLink.sk.S.slice(originalPrefix.length));
  requireProof(eligibleAppearances.some(row => row.sk.S.startsWith(originalPrefix + 'MATCH#')) &&
    eligibleAppearances.some(row => row.sk.S.startsWith(originalPrefix + 'SEASON#')) &&
    fullTwin?.entityType?.S === 'playerHistoryAppearance', 'qa_appearance_twins_unexercised');
  await makeDue(automaticallyQueuedAppearances, target, appearanceQueue);
  const realAppearances = await drain(target, appearanceQueue, pk, realAwards.remaining, eligibleAppearances);
  assert.deepEqual(realAppearances.remaining.find(row => row.sk.S === seasonalLink.sk.S), seasonalLink);
  assert.deepEqual(await publishedView(playerId, seasons), before);

  const beforeDue = () => new Date(Date.now() - 5000).toISOString();
  const abandoned = createSealedUnpublished(originalRows, target);
  const retiredTicket = requestRow(retiredOutputQueue, request(retiredOutputQueue, abandoned.retired, beforeDue()));
  await assertInvokeScope(abandoned.retired, retiredOutputQueue);
  const retiredSeed = [...abandoned.rows, retiredTicket];
  retiredSeed.forEach(allow);
  await write(retiredSeed.map(insert));
  const beforeRetired = await readRows(pk);
  assert.equal(beforeRetired.length, realAppearances.remaining.length + abandoned.rows.length);
  const clearRetired = await drain(abandoned.retired, retiredOutputQueue, pk, beforeRetired, abandoned.expected);
  assert.deepEqual(await get(pk, abandoned.metadata.sk.S), abandoned.metadata);
  assert.deepEqual(await get(pk, abandoned.seal.sk.S), abandoned.seal);
  requireProof(!await get(pk, auditKey(abandoned.retired.generation)), 'qa_unpublished_audit_changed');
  assert.deepEqual(await publishedView(playerId, seasons), before);

  const synthetic = createSynthetic({ originalRows, target, activeRow, archive, seasonId });
  const seeded = requestRow(awardQueue, request(awardQueue, synthetic.target, beforeDue()));
  await assertInvokeScope(synthetic.target, awardQueue);
  const seed = [...synthetic.rows, seeded];
  seed.forEach(allow);
  await write(seed.map(insert));
  const shared = await readRows(synthetic.pk);
  requireProof(shared.length === synthetic.rows.length, 'qa_fixture_seed_does_not_match');
  const inherited = parse(await get(synthetic.pk, synthetic.inheritedKey), 'playerHistorySummary');
  const sharedView = await publishedView(synthetic.target.playerId, synthetic.seasonId);
  assert.deepEqual(sharedView.views[1].summary, inherited);
  requireProof(sharedView.publication.projectionGeneration === synthetic.target.generation, 'qa_missing_shared_projection');
  await assertInvokeScope(synthetic.target, awardQueue);
  requireProof((await invoke(cleanupArn, {})).enabled === true, 'qa_cleaner_disabled_during_hold');
  assert.deepEqual(await readRows(synthetic.pk), shared);
  assert.deepEqual(await publishedView(synthetic.target.playerId, synthetic.seasonId), sharedView);
  const held = await workFor(synthetic.target, awardQueue);
  requireProof(held && Date.parse(held.body.dueAt) > Date.now() + 23 * 60 * 60_000, 'qa_shared_projection_was_not_held');
  progress('qa-shared-projection-held', { savedSeasonSummary: true });

  [...synthetic.afterDetach, synthetic.detached].forEach(allow);
  await makeDue(held, synthetic.target, awardQueue, [...synthetic.afterDetach.map(insert), replace(synthetic.detached, synthetic.live)]);
  const detached = await readRows(synthetic.pk);
  const detachedView = await publishedView(synthetic.target.playerId, synthetic.seasonId);
  requireProof(detachedView.views.every(view => view.awards.length === synthetic.expectedAwards.length / 2),
    'qa_live_award_pagination_unexercised');
  const largeAwards = await drain(synthetic.target, awardQueue, synthetic.pk, detached, synthetic.expectedAwards);
  assert.deepEqual(largeAwards.batches.filter(value => value > 0), [25, 5]);
  assert.deepEqual(await publishedView(synthetic.target.playerId, synthetic.seasonId), detachedView);

  const syntheticResults = requestRow(resultQueue, request(resultQueue, synthetic.target, beforeDue()));
  await assertInvokeScope(synthetic.target, resultQueue);
  allow(syntheticResults);
  await write([insert(syntheticResults)]);
  const large = await drain(synthetic.target, resultQueue, synthetic.pk, largeAwards.remaining, synthetic.expected);
  requireProof(large.batches.filter(value => value > 0).length >= 2, 'qa_cleanup_continuation_unexercised');
  assert.deepEqual(await publishedView(synthetic.target.playerId, synthetic.seasonId), detachedView);

  const sample = orderedFacts.map(row => parse(row, 'playerHistoryFact')).find(({ facts }) => !facts.goals.length);
  requireProof(sample, 'qa_archive_continuation_fact_fixture_missing');
  const manyFacts = Array.from({ length: 30 }, (_, index) => {
    const facts = { ...sample.facts, gameId: `archive-fact-${fixture}-${index}`,
      kickoffAt: new Date(Date.parse(sample.facts.kickoffAt) + index * 1000).toISOString(),
      roster: sample.facts.roster.map(member => member.playerId === playerId ? { ...member, playerId: synthetic.target.playerId } : member) };
    return historyRow(synthetic.pk, prefix(synthetic.target.generation) + 'FACT#' + matchOrderKey(facts),
      'playerHistoryFact', { ...sample, facts });
  });
  const manyFactTicket = requestRow(orderedFactQueue, request(orderedFactQueue, synthetic.target, beforeDue()));
  await assertInvokeScope(synthetic.target, orderedFactQueue);
  const seedFacts = [...manyFacts, manyFactTicket];
  seedFacts.forEach(allow);
  await write(seedFacts.map(insert));
  const beforeManyFacts = await readRows(synthetic.pk);
  requireProof(beforeManyFacts.length === large.remaining.length + manyFacts.length, 'qa_archive_continuation_seed_did_not_match');
  const largeFacts = await drain(synthetic.target, orderedFactQueue, synthetic.pk, beforeManyFacts, manyFacts);
  assert.deepEqual(largeFacts.batches.filter(value => value > 0), [25, 5]);
  assert.deepEqual(largeFacts.remaining, large.remaining);
  assert.deepEqual(await publishedView(synthetic.target.playerId, synthetic.seasonId), detachedView);

  await assertInvokeScope(synthetic.target, orderedFactQueue);
  const repeated = await invoke(cleanupArn, {});
  requireProof(repeated.enabled && repeated.deleted === 0 && repeated.completed === 0 && repeated.inspected === 0,
    'qa_repeated_cleanup_changed_scope');
  const references = ['HISTORY_WORK#' + live.sourceRevision, 'HISTORY_JOB#' + historyHash(playerId)];
  const replay = await invoke(workerArn, { Records: references.map((key, index) => ({
    eventSource: 'aws:sqs', messageId: randomUUID(), body: JSON.stringify({ version: 1, kind: index ? 'player' : 'work', leagueId, key })
  })) });
  assert.deepEqual(replay, { batchItemFailures: [] });
  assert.deepEqual(await readRows(pk), clearRetired.remaining);
  assert.deepEqual(await readRows(synthetic.pk), largeFacts.remaining);
  assert.deepEqual(await readRows(independentPk), independentClean.remaining);
  assert.deepEqual(await get(league, 'HISTORY_SOURCE'), scopeSource);
  requireProof((await Promise.all(publicationQueues.map(queue => workFor(target, queue)))).every(work => !work) &&
    !await workFor(abandoned.retired, retiredOutputQueue) &&
    !await workFor(synthetic.target, resultQueue) && !await workFor(synthetic.target, awardQueue) &&
    !await workFor(target, orderedFactQueue) && !await workFor(synthetic.target, orderedFactQueue) &&
    !await workFor(target, finalSummaryQueue) && !await workFor(appendTarget, finalSummaryQueue) &&
    !await workFor(independentTarget, finalSummaryQueue), 'qa_cleanup_request_reappeared_after_retry');
  recheck();
  return { environment: 'qa', table, head: options.head, runId: options.runId, fixture,
    incrementalDidNotScheduleSharedProjection: true,
    compactRebuild: pipeline.afterCorrection.participant.compactRebuild,
    appendSummaryRetirement: { rows: independentCandidates.length, batches: independentClean.batches,
      inheritedSeasonUnchanged: true, liveResultsAndAuditsUnchanged: true },
    displacedSummaryRetirement: { rows: appendSummaryKeys.length + correctionSummaryKeys.length,
      batches: [...realAppendSummaries.batches, ...realCorrectionSummaries.batches], retiredKeysRecorded: true },
    orderedFactRetirement: { rows: orderedFacts.length, batches: realFacts.batches, deferredWhileGameGuardsExisted: true,
      continuationRows: manyFacts.length, continuationBatches: largeFacts.batches, liveResultsAndAuditsUnchanged: true },
    scheduledAfterCorrection: { resultRows: eligible.length, batches: real.batches, awardRows: awards.length, awardBatches: realAwards.batches,
      appendedAwards: appendedAwards.length, stableAwardIdentityAndEarnedDate: true, sourceAndPublicResultsUnchanged: true },
    detachedAppearances: { rows: eligibleAppearances.length, batches: realAppearances.batches, differentSeasonalLinkPreserved: true },
    sealedUnpublishedOutputs: { rows: abandoned.expected.length, batches: clearRetired.batches, metadataAndSealPreserved: true },
    activeProjection: { held: true, inheritedSeasonSummaryUnchanged: true, liveMatchesAndAwardsUnchanged: true },
    continuation: { resultRows: synthetic.expected.length, batches: large.batches, awardRows: synthetic.expectedAwards.length,
      awardBatches: largeAwards.batches, oldAndLiveAuditsUnchanged: true },
    duplicateCleanupAndWorkerDelivery: 'unchanged' };
}

try {
  requireProof(!process.env.AWS_PROFILE || process.env.AWS_PROFILE === '3fc-agent', 'wrong_qa_aws_profile');
  process.env.AWS_PROFILE = '3fc-agent';
  process.env.AWS_PAGER = '';
  process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = 'true';
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
  for (const name of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN',
    'AWS_ROLE_ARN', 'AWS_WEB_IDENTITY_TOKEN_FILE']) delete process.env[name];
  const options = argumentsFor(process.argv.slice(2));
  progress('qa-result-retirement-verifying-deployment');
  const recheck = binding(options);
  const credentials = cloud('configure', 'export-credentials', '--format', 'process');
  requireProof(credentials.Version === 1 && credentials.SessionToken &&
    Date.parse(credentials.Expiration) > Date.now() + 60_000, 'missing_qa_session_credentials');
  const client = new DynamoDBClient({ region, endpoint: 'https://dynamodb.ap-southeast-2.amazonaws.com', maxAttempts: 1,
    credentials: { accessKeyId: credentials.AccessKeyId, secretAccessKey: credentials.SecretAccessKey,
      sessionToken: credentials.SessionToken } });
  try { console.log(JSON.stringify(await prove(client, options, recheck), null, 2)); }
  finally { client.destroy(); }
} catch (error) {
  const code = /^[a-z][a-z_0-9]+$/.test(error?.message ?? '') ? error.message : error?.name;
  progress('qa-result-retirement-proof-failed', { code });
  process.exitCode = 1;
}
