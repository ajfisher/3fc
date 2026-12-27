import assert from 'node:assert/strict';
import test from 'node:test';
import { ACHIEVEMENT_RULE_VERSION } from '@3fc/contracts';
import { HISTORY_COVERAGE_MAX_REVISIONS, HISTORY_COVERAGE_MAX_TARGETS, HISTORY_COVERAGE_SK, HISTORY_COVERAGE_TYPE,
  createHistoryCoverage, extendHistoryCoverage, historyGameRevisionCurrent, historyPublicationCurrent, readHistoryCoverage } from '../data/player-history-coverage.js';
import { historyHash, historyRow, type HistoryPublication } from '../data/player-history-model.js';

const publication: HistoryPublication = { leagueId: 'league', playerId: 'player', sourceRevision: 'base', readinessRevision: 'ready',
  ruleVersion: ACHIEVEMENT_RULE_VERSION, generation: 'generation', identityEpoch: 'identity-epoch', identityWriteVersion: 'identity',
  calculatedAt: '2026-11-10T00:00:00.000Z', latest: null, seasons: [], previousGeneration: null };
const scope = { leagueId: publication.leagueId, playerId: publication.playerId, readinessRevision: publication.readinessRevision! };

test('reuse follows proved revision order and the latest change for the exact player', () => {
  const baseline = createHistoryCoverage('league', 'base', 'ready');
  const unrelated = extendHistoryCoverage(baseline, 'z-change', ['other'], 'first-game')!;
  assert(historyPublicationCurrent(publication, { ...scope, sourceRevision: 'z-change', coverage: unrelated }));
  const affected = extendHistoryCoverage(unrelated, 'a-change', ['player', 'other', 'player'], 'second-game')!;
  assert.equal(affected.targets[historyHash('player')], 2);
  assert.equal(historyPublicationCurrent(publication, { ...scope, sourceRevision: 'a-change', coverage: affected }), false);
  const later = extendHistoryCoverage(affected, 'b-change', ['other'], 'first-game')!;
  assert(historyPublicationCurrent({ ...publication, sourceRevision: 'a-change' }, { ...scope, sourceRevision: 'b-change', coverage: later }));
  assert.equal(historyPublicationCurrent({ ...publication, sourceRevision: 'z-change' }, { ...scope, sourceRevision: 'b-change', coverage: later }), false);
  assert.equal(historyPublicationCurrent({ ...publication, sourceRevision: 'unknown' }, { ...scope, sourceRevision: 'b-change', coverage: later }), false);
});

test('an absent, stale or wrongly scoped proof cannot make an older publication current', () => {
  const baseline = createHistoryCoverage('league', 'base', 'ready');
  const coverage = extendHistoryCoverage(baseline, 'change', [], 'game')!;
  for (const invalid of [null, baseline, { ...coverage, readinessRevision: 'other' }, { ...coverage, leagueId: 'other' }]) {
    assert.equal(historyPublicationCurrent(publication, { ...scope, sourceRevision: 'change', coverage: invalid }), false);
    assert(historyPublicationCurrent({ ...publication, sourceRevision: 'change' }, { ...scope, sourceRevision: 'change', coverage: invalid }));
  }
  assert.equal(historyPublicationCurrent({ ...publication, playerId: 'different' }, { ...scope, sourceRevision: 'base', coverage }), false);
  assert.equal(historyPublicationCurrent({ ...publication, ruleVersion: 999 }, { ...scope, sourceRevision: 'base', coverage }), false);
});

test('a repeated revision or bounded history overflow declines the scoped transition', () => {
  const baseline = createHistoryCoverage('league', 'base', 'ready');
  assert.equal(extendHistoryCoverage(baseline, 'base', [], 'game'), null);
  const targets = Array.from({ length: HISTORY_COVERAGE_MAX_TARGETS }, (_, index) => `player-${index}`);
  const saturated = extendHistoryCoverage(baseline, 'change', targets, 'game')!;
  assert.equal(Object.keys(saturated.targets).length, HISTORY_COVERAGE_MAX_TARGETS);
  assert.equal(extendHistoryCoverage(saturated, 'overflow', ['extra'], 'game'), null);
  assert(extendHistoryCoverage(saturated, 'repeat-target', [targets[0]], 'game'));
  let record = baseline;
  for (let index = 1; index < HISTORY_COVERAGE_MAX_REVISIONS; index++)
    record = extendHistoryCoverage(record, `source-${index}`, [], 'game')!;
  assert.equal(extendHistoryCoverage(record, 'overflow', [], 'game'), null);
});

test('the durable proof rejects malformed windows and targets before they can be used', () => {
  assert.equal(readHistoryCoverage(null, 'league'), null);
  const record = extendHistoryCoverage(createHistoryCoverage('league', 'base', 'ready'), 'change', ['player'], 'game')!;
  const row = (value: unknown) => historyRow('LEAGUE#league', HISTORY_COVERAGE_SK, HISTORY_COVERAGE_TYPE, value);
  assert.deepEqual(readHistoryCoverage(row(record), 'league'), record);
  for (const broken of [{ ...record, leagueId: 'other' }, { ...record, sourceRevision: 'bad' },
    { ...record, revisions: ['change', 'change'] }, { ...record, targets: { [historyHash('player')]: 2 } },
    { ...record, targets: { 'not-a-digest': 1 } }])
    assert.throws(() => readHistoryCoverage(row(broken), 'league'), /Malformed history coverage/);
});

test('a match cache may cross only revisions that prove its game remained current', () => {
  const coverage = extendHistoryCoverage(createHistoryCoverage('league', 'base', 'ready'), 'current', [], 'changed')!;
  const current = { leagueId: 'league', sourceRevision: 'current', readinessRevision: 'ready', coverage };
  assert(historyGameRevisionCurrent('base', { ...current, gameId: 'unchanged' }));
  assert(!historyGameRevisionCurrent('base', { ...current, gameId: 'changed' }));
  assert(!historyGameRevisionCurrent('unknown', { ...current, gameId: 'unchanged' }));
  assert(!historyGameRevisionCurrent('base', { ...current, gameId: 'unchanged', readinessRevision: 'new-readiness' }));
});
