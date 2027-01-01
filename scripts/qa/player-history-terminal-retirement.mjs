#!/usr/bin/env node
// Exercise the deployed cleaner and exact-head rebuild writer on a manifest-owned QA fixture.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DynamoDBClient, GetItemCommand, QueryCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { ResumableHistoryCollector } from '../../api/dist/data/player-history-collector.js';
import { historyHash, historyKey, historyPartition, historyRow } from '../../api/dist/data/player-history-model.js';
import { historyArchiveRetirementPartition, historyAwardRetirementPartition, historyControlRetirementPartition,
  historyResultRetirementPartition, historyRetiredOutputRetirementPartition, historyRetirementPartition,
  requestHistoryArchivedSummaryRetirement, requestHistoryControlRetirement,
  requestHistoryRetiredOutputRetirement } from '../../api/dist/data/player-history-retirement.js';
import { HistorySource } from '../../api/dist/data/player-history-source.js';
import { PlayerHistoryStore } from '../../api/dist/data/player-history-store.js';
import { readCleanupSnapshot, verifyCleanupSnapshot } from '../deploy/verify-player-history-cleanup.mjs';
import { readHistorySnapshot, verifyHistoryManifest } from '../deploy/verify-player-history.mjs';

const table = '3fc-qa-app', account = '301691475109', region = 'ap-southeast-2', profile = '3fc-agent';
const cleaner = `arn:aws:lambda:${region}:${account}:function:3fc-qa-player-history-cleanup`;
const worker = `arn:aws:lambda:${region}:${account}:function:3fc-qa-player-history-worker`;
const partitions = [historyRetirementPartition, historyResultRetirementPartition, historyAwardRetirementPartition,
  historyRetiredOutputRetirementPartition, historyArchiveRetirementPartition, historyControlRetirementPartition];
const hour = 60 * 60 * 1000;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const prefix = generation => `GEN#${historyHash(generation)}#`;
const auditSk = generation => `PUBLICATION#${historyHash(generation)}`;
const rowKey = row => historyKey(row.pk.S, row.sk.S);
const id = key => JSON.stringify([key.pk.S, key.sk.S]);
const clock = offset => new Date(Date.now() + offset).toISOString();
const career = { scope: 'career', seasonId: null };
const stage = (phase, details = {}) => console.error(JSON.stringify({ phase, ...details }));

function parse(row, type) {
  assert(row?.entityType?.S === type && typeof row.data?.S === 'string', `missing_qa_${type}`);
  return JSON.parse(row.data.S);
}

function cli(command, args, timeout = 30_000) {
  return JSON.parse(execFileSync(command, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] }));
}
const cloud = (...args) => cli('aws', [...args, '--profile', profile, '--region', region, '--output', 'json', '--no-cli-pager'], 45_000);

function bind(args) {
  const flags = ['--history-manifest', '--cleanup-manifest', '--pipeline-proof'];
  const files = new Map();
  for (let at = 0; at < args.length; at += 2) {
    const [name, file] = args.slice(at, at + 2);
    assert(flags.includes(name) && !files.has(name) && file && isAbsolute(file), 'invalid_qa_arguments');
    files.set(name, JSON.parse(readFileSync(file, 'utf8')));
  }
  assert.equal(files.size, flags.length, 'missing_qa_deployment_evidence');
  const [history, cleanup, pipeline] = flags.map(flag => files.get(flag));
  const { head, runId, fixture } = pipeline;
  assert(/^[0-9a-f]{40}$/.test(head) && /^[1-9]\d*$/.test(runId) && uuid.test(fixture), 'invalid_qa_pipeline_identity');
  assert(pipeline.environment === 'qa' && pipeline.tableName === table &&
    pipeline.afterCorrection?.participant?.compactRebuild?.storageVersion === 2 &&
    pipeline.incremental?.duplicateFinishAndWorkerDeliveryPreservedRows === true &&
    pipeline.afterCorrection?.unrelatedPublicationsPreserved === true, 'missing_qa_live_history_proof');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim(), head);
  for (const row of [history, cleanup]) {
    assert(row.env === 'qa' && row.tableName === table && row.accountId === account && row.region === region &&
      row.gitCommit === head, 'wrong_qa_manifest_scope');
  }
  assert(history.processingEnabled === 'true' && history.incrementalEnabled === 'true' &&
    history.compactRebuildsEnabled === 'true' && cleanup.enabled === 'true' &&
    cleanup.controlRetirementMode === 'all', 'qa_terminal_retirement_disabled');
  const run = cli('gh', ['api', `repos/ajfisher/3fc/actions/runs/${runId}`]);
  assert(run.repository?.full_name === 'ajfisher/3fc' && run.name === 'Deploy QA' && run.head_sha === head &&
    run.status === 'completed' && run.conclusion === 'success', 'wrong_qa_deployment_run');
  assert.equal(cloud('sts', 'get-caller-identity', '--query', 'Account'), account);
  const recheck = () => {
    verifyHistoryManifest(history, readHistorySnapshot(history), 'qa', head);
    const snapshot = readCleanupSnapshot(cleanup);
    verifyCleanupSnapshot(cleanup, snapshot, 'qa', head);
    assert.deepEqual(snapshot, cleanup.snapshot);
    assert(history.snapshot.functions.worker.functionArn === worker && snapshot.function.arn === cleaner &&
      snapshot.function.controlRetirementMode === 'all', 'wrong_qa_function_scope');
  };
  recheck();
  return { head, runId, fixture, pipeline, recheck };
}

function invoke(arn, payload) {
  assert(arn === cleaner || arn === worker, 'wrong_qa_invocation_target');
  const directory = mkdtempSync(join(tmpdir(), '3fc-qa-terminal-cleanup-'));
  try {
    const file = join(directory, 'result.json');
    const receipt = cloud('lambda', 'invoke', '--function-name', arn,
      '--cli-binary-format', 'raw-in-base64-out', '--payload', JSON.stringify(payload), file);
    assert(receipt.StatusCode === 200 && !receipt.FunctionError, 'qa_lambda_invocation_failed');
    return JSON.parse(readFileSync(file, 'utf8'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

const put = Item => ({ Put: { TableName: table, Item, ConditionExpression: 'attribute_not_exists(pk)' } });
const exact = row => ({ TableName: table, Key: rowKey(row), ConditionExpression: '#body = :body AND #kind = :kind',
  ExpressionAttributeNames: { '#body': 'data', '#kind': 'entityType' },
  ExpressionAttributeValues: { ':body': row.data, ':kind': row.entityType } });
function replace(Item, before) {
  const { Key, ...condition } = exact(before);
  assert.equal(id(Key), id(rowKey(Item)));
  return { Put: { ...condition, Item } };
}

async function prove(client, { head, runId, fixture, pipeline, recheck }) {
  const leagueId = `qa-history-${fixture}`, league = `LEAGUE#${leagueId}`;
  const playerId = `played-${fixture}`, independent = `independent-${fixture}`;
  const partition = historyPartition(leagueId, playerId), independentPartition = historyPartition(leagueId, independent);
  const send = command => client.send(command, { abortSignal: AbortSignal.timeout(12_000) });
  const get = async (pk, sk) => (await send(new GetItemCommand({ TableName: table, Key: historyKey(pk, sk), ConsistentRead: true }))).Item;
  async function rows(pk, lower, upper) {
    const output = [];
    let cursor;
    for (let page = 0; page < 12; page++) {
      const bounds = upper ? ' AND sk BETWEEN :lower AND :upper' : lower ? ' AND begins_with(sk, :lower)' : '';
      const result = await send(new QueryCommand({ TableName: table, ConsistentRead: true, Limit: 25,
        KeyConditionExpression: 'pk = :pk' + bounds, ExpressionAttributeValues: { ':pk': { S: pk },
          ...(lower ? { ':lower': { S: lower } } : {}), ...(upper ? { ':upper': { S: upper } } : {}) }, ExclusiveStartKey: cursor }));
      const found = result.Items ?? [];
      assert(result.Count === found.length && result.ScannedCount === found.length && found.every(row => row.pk.S === pk));
      output.push(...found);
      cursor = result.LastEvaluatedKey;
      if (!cursor) return output;
      assert.equal(id(cursor), id(rowKey(output.at(-1))), 'invalid_qa_query_cursor');
    }
    throw new Error('qa_fixture_partition_budget_exceeded');
  }
  const registry = await get(league, 'METADATA');
  const registration = parse(registry, 'league');
  assert(registration.leagueId === leagueId && registration.acceptance?.id === fixture &&
    registration.acceptance.head === head && registration.acceptance.runId === runId, 'qa_fixture_ownership_mismatch');
  const permitted = new Set();
  const permit = (...items) => items.forEach(row => permitted.add(id(rowKey(row))));
  async function write(actions) {
    assert(actions.every(action => {
      const operation = action.Put ?? action.Delete;
      return operation?.TableName === table && permitted.has(id(operation.Key ?? rowKey(operation.Item)));
    }), 'qa_fixture_write_out_of_scope');
    await send(new TransactWriteItemsCommand({ ClientRequestToken: randomUUID(),
      TransactItems: [{ ConditionCheck: exact(registry) }, ...actions] }));
  }
  const store = new PlayerHistoryStore({ send }, table);
  const publicationRow = await get(partition, 'PUBLISHED');
  const publication = parse(publicationRow, 'playerHistoryPublication');
  assert(publication.leagueId === leagueId && publication.playerId === playerId &&
    publication.generation === pipeline.afterCorrection.participant.generation, 'qa_fixture_publication_drift');
  const currentMeta = parse(await get(partition, prefix(publication.generation) + 'META'), 'playerHistoryGeneration');
  const currentState = await get(partition, currentMeta.summaryKeys.CAREER);
  parse(currentState, 'playerHistorySummary');
  const liveBefore = await store.getSummary(leagueId, playerId, career);
  assert(liveBefore?.state.totals.played > 0, 'qa_fixture_career_summary_unexercised');
  const before = await rows(partition);
  const cachedBefore = await rows(league, 'HISTORY_GAME_FACT#');
  const independentBefore = await rows(independentPartition);
  const independentCurrent = parse(independentBefore.find(row => row.sk.S === 'PUBLISHED'), 'playerHistoryPublication');
  assert.equal(independentCurrent.projectionGeneration, pipeline.before.unrelatedParticipant.generation);
  assert(independentBefore.some(row => row.sk.S === pipeline.incremental.players[1].inheritedSummaryKey),
    'qa_fixture_inherited_key_missing');

  function bodyFrom(request) {
    assert.equal(request.Put.TableName, table);
    return request.Put.Item;
  }
  const sameKey = (left, right) => id(rowKey(left)) === id(rowKey(right));
  const remove = row => ({ Delete: exact(row) });
  async function dueRows() {
    const end = clock(60_000);
    return (await Promise.all([...partitions.map(pk => rows(pk, 'DUE#', `DUE#${end}#~`)),
      rows(historyControlRetirementPartition, 'SEAL#', `SEAL#${end}#~`)])).flat();
  }
  const initialDue = await dueRows();
  assert.equal(initialDue.length, 0, `unrelated_qa_cleanup_due_${initialDue.length}`);
  const outstanding = await Promise.all(partitions.filter(pk => pk !== historyControlRetirementPartition)
    .map(pk => rows(pk, 'DUE#', 'HOLD#~')));
  assert(outstanding.every(queue => queue.length < 100), 'qa_cleanup_backlog_exceeds_terminal_bound');
  async function invokeCleaner(expected) {
    const due = await dueRows();
    assert(expected ? due.length === 1 && sameKey(due[0], expected) : due.length === 0,
      `unrelated_qa_cleanup_due_${due.length}`);
    const result = invoke(cleaner, {});
    assert(result.enabled === true && result.conflicted === 0, 'qa_cleaner_disabled_or_conflicted');
    assert.equal(result.inspected, expected ? 1 : 0, 'qa_unexpected_cleanup_scope');
    return result;
  }
  async function workFor(scope, stageName) {
    const hash = historyHash(scope.leagueId, scope.playerId, scope.generation);
    const keyPrefix = stageName === 'closure' ? 'SEAL#' : 'DUE#';
    const found = (await rows(historyControlRetirementPartition, keyPrefix)).filter(row => row.sk.S.endsWith(`#${hash}`));
    assert(found.length <= 1, 'duplicate_qa_terminal_request');
    if (!found.length) return undefined;
    const body = parse(found[0], 'playerHistoryControlRetirement');
    assert.deepEqual(body.target, scope);
    assert.equal(body.stage, stageName);
    assert.equal(found[0].sk.S, `${keyPrefix}${body.dueAt}#${hash}`);
    return found[0];
  }
  async function makeDue(row) {
    const body = parse(row, 'playerHistoryControlRetirement');
    assert((await dueRows()).every(existing => sameKey(existing, row)), 'unrelated_qa_cleanup_due_before_promotion');
    const dueAt = clock(-5_000);
    if (Date.parse(body.dueAt) <= Date.parse(dueAt)) return row;
    const next = historyRow(row.pk.S, row.sk.S.replace(body.dueAt, dueAt), row.entityType.S, { ...body, dueAt });
    permit(row, next);
    await write([remove(row), put(next)]);
    return next;
  }

  const context = await new HistorySource({ send }, table).captureContext(leagueId, playerId);
  assert.equal(context.sourceRevision, publication.sourceRevision, 'qa_comparison_source_drift');
  async function startOwner() {
    const generation = randomUUID();
    const spec = { generation, context, calculatedAt: clock(0) };
    const owner = historyRow(league, `HISTORY_COMPARE#${generation}`, 'playerHistoryComparison', {
      version: 1, leagueId, playerId, spec, result: null
    });
    permit(owner);
    await write([put(owner)]);
    return { scope: { leagueId, playerId, generation }, spec, owner };
  }
  const completedOwner = candidate => historyRow(league, candidate.owner.sk.S, 'playerHistoryComparison', {
    ...parse(candidate.owner, 'playerHistoryComparison'),
    result: { comparisonScope: 'career-summary', comparisonGeneration: candidate.spec.generation,
      priorGeneration: publication.generation, totalsChanged: false, achievementsChanged: false, after: liveBefore.state }
  });
  function raceOwner(candidate, itemType, meta) {
    let observed = false;
    const completed = completedOwner(candidate);
    const sending = async command => {
      if (command instanceof TransactWriteItemsCommand) {
        const actions = command.input.TransactItems;
        const generationPrefix = prefix(candidate.spec.generation);
        assert(actions.every(action => {
          if (action.ConditionCheck) return action.ConditionCheck.TableName === table;
          if (!action.Put || action.Put.TableName !== table) return false;
          const item = action.Put.Item;
          return (item.pk.S === partition && item.sk.S.startsWith(generationPrefix)) ||
            (item.pk.S === league && item.sk.S.startsWith('HISTORY_GAME_FACT#'));
        }), 'qa_ownership_race_write_out_of_scope');
        const match = actions.find(action => action.Put?.Item?.entityType?.S === itemType);
        assert(match && match.Put.Item.pk.S === partition &&
          match.Put.Item.sk.S.startsWith(generationPrefix), 'wrong_qa_ownership_race_target');
        const fenced = (row) => actions.some(action => action.ConditionCheck?.TableName === table &&
          id(action.ConditionCheck.Key) === id(rowKey(row)) && Object.values(action.ConditionCheck.ExpressionAttributeValues ?? {})
            .some(value => value.S === row.data.S));
        assert(fenced(candidate.owner), 'qa_exact_ownership_fence_missing');
        if (meta) assert(fenced(meta), 'qa_open_collection_checkpoint_fence_missing');
        assert(!observed, 'qa_ownership_race_repeated');
        observed = true;
        await write([replace(completed, candidate.owner)]);
      }
      return send(command);
    };
    return { sending, completed, observed: () => observed };
  }
  const changed = error => error?.code === 'history_changed';
  const neverStarted = await startOwner();
  const createRace = raceOwner(neverStarted, 'playerHistoryGeneration');
  await assert.rejects(new PlayerHistoryStore({ send: createRace.sending }, table, true)
    .beginGeneration(neverStarted.spec, neverStarted.owner), changed);
  assert(createRace.observed(), 'qa_creation_race_not_observed');
  assert.deepEqual(await rows(partition, prefix(neverStarted.spec.generation)), []);
  await write([remove(createRace.completed)]);

  const abandoned = await startOwner();
  assert.equal((await new PlayerHistoryStore({ send }, table, true).beginGeneration(abandoned.spec, abandoned.owner)).phase, 'collecting');
  const abandonedPrefix = prefix(abandoned.spec.generation);
  const openMeta = await get(partition, abandonedPrefix + 'META');
  assert.equal(parse(openMeta, 'playerHistoryGeneration').phase, 'collecting');
  permit(openMeta);
  assert(!await get(partition, abandonedPrefix + 'COLLECT_SEAL'));
  const collectionRace = raceOwner(abandoned, 'playerHistoryCollectionReceipt', openMeta);
  const storeWithRace = new PlayerHistoryStore({ send: collectionRace.sending }, table, true);
  const collector = new ResumableHistoryCollector({ send: collectionRace.sending }, table, abandoned.spec.generation);
  await assert.rejects(storeWithRace.collectNext(abandoned.spec, abandoned.owner, collector.readPage), changed);
  assert(collectionRace.observed(), 'qa_stale_collection_transaction_not_observed');
  assert.deepEqual(await rows(partition, abandonedPrefix), [openMeta]);
  assert.deepEqual(await rows(league, 'HISTORY_GAME_FACT#'), cachedBefore);
  stage('qa-rebuild-ownership-races-verified', { creation: true, collection: true });

  const sealedAt = clock(-2 * hour);
  const marker = scope => historyRow(partition, prefix(scope.generation) + 'COLLECT_SEAL', 'playerHistoryStagingSeal',
    { ...scope, version: 1, sealedAt });
  const outputKey = (generation, ordinal) => prefix(generation) + 'STATE#' + String(ordinal).padStart(16, '0') + '#CAREER';
  const smallState = key => historyRow(partition, key, 'playerHistorySummary', parse(currentState, 'playerHistorySummary'));

  async function retireControls(scope, metadata, seal, audit) {
    const request = await workFor(scope, 'controls');
    assert(request && Date.parse(parse(request, 'playerHistoryControlRetirement').dueAt) > Date.now(),
      'qa_terminal_request_not_enrolled_after_output_cleanup');
    const due = await makeDue(request);
    const controls = await invokeCleaner(due);
    assert(controls.held === 0 && controls.deleted === (audit ? 2 : 1), 'qa_terminal_phase_one_did_not_retire_only_controls');
    assert(!await get(partition, metadata.sk.S));
    assert(!await get(partition, auditSk(scope.generation)));
    assert.deepEqual(await get(partition, seal.sk.S), seal);
    assert(!await workFor(scope, 'controls'));
    const closure = await workFor(scope, 'closure');
    assert(closure, 'qa_terminal_closure_stage_missing');
    const markerResult = await invokeCleaner(await makeDue(closure));
    assert(markerResult.held === 0 && markerResult.deleted === 1, 'qa_terminal_closure_did_not_remove_marker');
    assert.deepEqual(await rows(partition, prefix(scope.generation)), []);
    assert(!await workFor(scope, 'closure'));
    stage('qa-terminal-generation-verified', { wasPublished: Boolean(audit), controlsRemoved: controls.deleted, closureRemoved: true });
  }

  // A valid retired-output ticket should leave its controls for the terminal worker.
  const unpublishedSummarySk = outputKey(abandoned.spec.generation, 1);
  const unpublishedMeta = historyRow(partition, openMeta.sk.S, 'playerHistoryGeneration', {
    ...parse(openMeta, 'playerHistoryGeneration'), phase: 'retired', retiredAt: sealedAt,
    collected: 1, evaluated: 1, evaluationDone: true, summaryKeys: { CAREER: unpublishedSummarySk }
  });
  const unpublishedSeal = marker(abandoned.scope), unpublishedOutput = smallState(unpublishedSummarySk);
  const unpublishedWork = bodyFrom(requestHistoryRetiredOutputRetirement(table, abandoned.scope, 'retired-output', clock(-2 * hour)));
  permit(unpublishedSeal, unpublishedOutput, unpublishedWork);
  assert.deepEqual(await dueRows(), [], 'unrelated_qa_cleanup_due_before_retired_seed');
  await write([remove(collectionRace.completed), replace(unpublishedMeta, openMeta),
    put(unpublishedSeal), put(unpublishedOutput), put(unpublishedWork)]);
  const archivedOutput = await invokeCleaner(unpublishedWork);
  assert(archivedOutput.deleted === 1 && archivedOutput.held === 0 && !await get(partition, unpublishedOutput.sk.S),
    'qa_unpublished_output_drain_failed');
  assert.deepEqual(await get(partition, unpublishedMeta.sk.S), unpublishedMeta);
  assert.deepEqual(await get(partition, unpublishedSeal.sk.S), unpublishedSeal);
  await retireControls(abandoned.scope, unpublishedMeta, unpublishedSeal, null);
  await assert.rejects(new PlayerHistoryStore({ send }, table, true).beginGeneration(abandoned.spec, abandoned.owner), changed);
  assert.deepEqual(await rows(partition, abandonedPrefix), [], 'qa_stale_owner_resurrected_generation');

  // The archived-summary completion must schedule retirement for a superseded publication.
  const formerId = pipeline.cleanupTarget.generation;
  const former = parse(await get(partition, auditSk(formerId)), 'playerHistoryPublicationAudit');
  const formerMeta = parse(await get(partition, prefix(formerId) + 'META'), 'playerHistoryGeneration');
  const archived = { leagueId, playerId, generation: randomUUID() };
  const archivedPublication = { ...former, generation: archived.generation, latest: null, seasons: [], previousGeneration: formerId };
  const archivedAudit = historyRow(partition, auditSk(archived.generation), 'playerHistoryPublicationAudit', archivedPublication);
  const archivedSummarySk = outputKey(archived.generation, 1);
  const archivedMeta = historyRow(partition, prefix(archived.generation) + 'META', 'playerHistoryGeneration', {
    ...formerMeta, spec: { ...formerMeta.spec, generation: archived.generation },
    phase: 'published', collected: 1, evaluated: 1, latest: null, seasons: [],
    evaluationCursor: null, evaluationDone: true, summaryKeys: { CAREER: archivedSummarySk }, retiredSummaryKeys: []
  });
  const archivedSummary = smallState(archivedSummarySk), archivedSeal = marker(archived);
  const summaryWork = bodyFrom(requestHistoryArchivedSummaryRetirement(table, archived, [archivedSummarySk], clock(-2 * hour)));
  permit(archivedAudit, archivedMeta, archivedSummary, archivedSeal, summaryWork);
  assert.deepEqual(await dueRows(), [], 'unrelated_qa_cleanup_due_before_archived_seed');
  await write([archivedAudit, archivedMeta, archivedSummary, archivedSeal, summaryWork].map(put));
  const archivedResult = await invokeCleaner(summaryWork);
  assert(archivedResult.deleted === 1 && archivedResult.held === 0 && !await get(partition, archivedSummarySk),
    'qa_published_summary_drain_failed');
  const emptied = await get(partition, archivedMeta.sk.S);
  assert.deepEqual(parse(emptied, 'playerHistoryGeneration').retiredSummaryKeys, [archivedSummarySk]);
  assert.deepEqual(await get(partition, archivedAudit.sk.S), archivedAudit);
  await retireControls(archived, emptied, archivedSeal, archivedAudit);

  // Simulate a reader that had already read the previous publication pointer before the swap.
  const stalePointer = historyRow(partition, 'PUBLISHED', 'playerHistoryPublication', archivedPublication);
  let suppliedOldPointer = false;
  const staleRead = new PlayerHistoryStore({ send: command => {
    if (!suppliedOldPointer && command instanceof GetItemCommand &&
      id(command.input.Key) === id(rowKey(stalePointer))) {
      suppliedOldPointer = true;
      return Promise.resolve({ Item: stalePointer });
    }
    return send(command);
  } }, table);
  await assert.rejects(staleRead.getSummary(leagueId, playerId, career), changed);
  assert(suppliedOldPointer);

  // A detached-looking generation may still supply the active projection and season accumulator.
  const inherited = { leagueId, playerId: independent, generation: independentCurrent.projectionGeneration };
  const protect = bodyFrom(requestHistoryControlRetirement(table, inherited, clock(-2 * hour)));
  permit(protect);
  assert.deepEqual(await dueRows(), [], 'unrelated_qa_cleanup_due_before_hold_proof');
  await write([put(protect)]);
  const held = await invokeCleaner(protect);
  assert(held.deleted === 0 && held.held === 1, 'qa_inherited_publication_was_not_held');
  assert.deepEqual(await rows(independentPartition), independentBefore);
  assert.deepEqual(await rows(partition), before);
  assert.deepEqual(await store.getSummary(leagueId, playerId, career), liveBefore);
  assert.deepEqual(await rows(league, 'HISTORY_GAME_FACT#'), cachedBefore);
  const repeatedCleanup = await invokeCleaner(null);
  assert.equal(repeatedCleanup.deleted, 0, 'qa_terminal_retry_removed_extra_rows');
  const ref = { version: 1, kind: 'player', leagueId, key: `HISTORY_JOB#${historyHash(playerId)}` };
  assert.deepEqual(invoke(worker, { Records: [{ eventSource: 'aws:sqs', messageId: randomUUID(), body: JSON.stringify(ref) }] }),
    { batchItemFailures: [] });
  assert.deepEqual(await rows(partition), before);
  recheck();
  return { environment: 'qa', tableName: table, head, runId, fixture,
    ownership: { staleCreationRejectedInTransaction: true, staleCollectorRejectedInTransaction: true,
      lostOwnerCannotRecreateWithoutClosureMarker: true, delayedDeployedWorkerDeliveryPreservedRows: true },
    terminal: { completedOutputAutomaticallyScheduled: true, publishedControlsRemoved: 2, unpublishedControlsRemoved: 1,
      closureMarkersRemoved: 2, liveInheritedProjectionHeld: true, repeatedCleanupUnchanged: true },
    readers: { retiredMetadataRaceRetryable: true, liveResultsAndAuditsUnchanged: true } };
}

try {
  assert(!process.env.AWS_PROFILE || process.env.AWS_PROFILE === profile, 'wrong_qa_aws_profile');
  process.env.AWS_PROFILE = profile;
  process.env.AWS_PAGER = '';
  process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = 'true';
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
  for (const name of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN',
    'AWS_ROLE_ARN', 'AWS_WEB_IDENTITY_TOKEN_FILE']) delete process.env[name];
  const options = bind(process.argv.slice(2));
  const credentials = cloud('configure', 'export-credentials', '--format', 'process');
  assert(credentials.Version === 1 && credentials.SessionToken && Date.parse(credentials.Expiration) > Date.now() + 60_000,
    'missing_qa_session_credentials');
  const client = new DynamoDBClient({ region, endpoint: `https://dynamodb.${region}.amazonaws.com`, maxAttempts: 1,
    credentials: { accessKeyId: credentials.AccessKeyId, secretAccessKey: credentials.SecretAccessKey,
      sessionToken: credentials.SessionToken } });
  try { console.log(JSON.stringify(await prove(client, options), null, 2)); }
  finally { client.destroy(); }
} catch (error) {
  const code = /^[a-z][a-z_0-9]+$/.test(error?.message ?? '') ? error.message : error?.name;
  const line = error?.stack?.match(/player-history-terminal-retirement\.mjs:(\d+):\d+/)?.[1];
  stage('qa-terminal-retirement-proof-failed', { code, line });
  process.exitCode = 1;
}
