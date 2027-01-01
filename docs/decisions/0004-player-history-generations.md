# ADR 0004: Revision-fenced player history generations

- Status: Accepted
- Date: 2026-10-03
- Context: M3-08 history foundation, M3-10 projections and M3-11 unlock persistence

## Decision

Build complete league-scoped player history into an immutable generation before
publishing a pointer to it. Resolve the canonical identity and its complete alias
closure first. Capture strongly consistent league, source-revision, identity and
identity-control snapshots; publication checks those snapshots transactionally.
Source records remain authoritative. Generations are derived data, never a new
source of scoring truth.

Enumerate every original member's reverse game references with bounded queries.
Read the complete roster, goals, audit evidence and team partitions for each match;
the existing bounded directory sample and non-paginated convenience queries cannot
establish career coverage. Reconcile goal-derived totals against stored team totals
and final results. Invalid aggregate data fails derivation; uncertain timing retains
valid aggregate statistics and makes affected temporal achievements unassessable.

Collection and evaluation have persisted checkpoints. Evaluate staged facts in UTC
kickoff order, using the SHA-256 digest of the opaque game ID as a deterministic
tie-breaker. Both the evaluator and storage use the same ordering helper. Hashing
keeps sort keys bounded even for long or non-ASCII identifiers. Each bounded step
is retryable; the completion state follows exhausted collection and evaluation,
not a caller assertion that history is complete.

Keep season and career summaries, a chronological appearance index and every
milestone, including earlier tiers hidden by a higher achievement. Publication is
an atomic pointer change after completion. Readers use a single published generation
and bind continuations to its scope; a newer generation invalidates old continuation
tokens rather than silently mixing revisions. A failed or stale worker leaves the
previous publication untouched.

Keep every milestone in the award range used by the live publication, with its
stable unlock identity, earned date, qualifying game, rule and source revisions,
and calculation time. Corrections replay authoritative match facts. A correction
can change the qualifying game and earned date while keeping the milestone's
identity. Reinstating the same facts restores the same milestone and earned date.

A complete replacement can retire intermediate summary states and redundant
duplicate-game facts from the displaced projection. It can also retire awards
after the grace period once the award range serves no live publication and no
job or comparison holds the generation. Keep the current publication audit
and the metadata needed by live reads or remaining cleanup. The worker checks
archived and active summary maps, including inherited keys, before retiring a displaced final
summary. A detached ordered match fact can retire after its duplicate-game
guard is gone. The guard can retire only while its exact ordered fact remains
available. Replay uses the authoritative game records and the current rules.

Retire a detached publication's metadata and publication audit after its
outputs and work references are gone. Keep the matching audit for the
current publication. An expired publication receipt can no longer show
the exact profile served at that old revision. Canonical match records,
scoring audits and live milestone evidence remain available.

A compact rebuild stores the ordered fact body once. Its duplicate-game check
stores the game and order keys, collection checkpoint and a digest of the exact
fact. Evaluation saves a single working accumulator per scope in the same
transaction as the evaluation cursor. After evaluation the final keys are
published without copying the states. Running legacy rebuilds keep their
original write format so an update can resume them safely.

A detached projection's full match appearance can be removed when an appearance
at the same career or season key in the live projection has the identical
stored payload. Missing or differing copies are kept. A season lookup that
contains only the season ID stays in the detached projection because its payload
does not establish match equality. Retired unpublished rebuilds can release
all supported derived output once collection is closed, scratch is empty, and
the live publication, summaries, jobs, comparisons and audits do not reference
the rebuild. Its control rows follow the final cleanup rules. The
[retirement decision](0010-player-history-staging-retirement.md) defines the
worker checks.

An ordinary finish can append one match when the preceding source revision is
covered and the player's current accumulators precede the incoming match. An
append commits the new appearance, season lookup, changed summaries, newly
earned awards, publication audit and job completion together. It keeps the
existing appearance and award ranges and uses a new publication identifier so
pagination still detects a changed publication. A summary for an untouched
season can reference its last saved state. Retirement must account for these
live references even when their storage generation is no longer current.

Corrections, identity or rule changes, and finishes without a proved predecessor
continue through ordered replay and publish a replacement range. Deploy readers
that understand the shared ranges before setting
`HISTORY_INCREMENTAL_FINISH_ENABLED=true` on the worker. To stop appends,
disable the flag on a compatible build. Keep compatible readers and workers
while appended publications or scoped checkpoints exist.

## Source and delivery boundary

This foundation does not enable a runtime endpoint or claim that source writers
already maintain the new revision. It requires a versioned league `HISTORY_SOURCE`
record and verified identity coverage. The following slice must atomically change
that revision and a durable work marker on every relevant source mutation, then
deliver work through DynamoDB Streams and SQS. Deploy writers and readers before
backfilling or enabling profiles. No request-time table scans or browser fan-out
are permitted.

Historical timing is proven from original creation audit evidence, matching raw
timing fields and recorded third intervals. New writers will record explicit
versioned live/post-completion provenance and preserve it on correction/import.
Missing, contradictory or synthetic timing cannot become a timed unlock. An event
inserted after completion remains excluded even if its aggregate credit is valid.
An unavailable original goal creation timestamp remains null; it is never replaced
by the import or calculation time. Live evidence requires a real creation instant.
Unusable audit dates or snapshots cannot discard valid aggregate credit, and damaged
duplicate creation audits still prevent a claim of unique original timing evidence.

## Alternatives and consequences

Appending corrections into an existing accumulator corrupts later streaks and
milestone dates. Publishing pages independently exposes mixed totals. Treating an
asynchronously maintained index as complete without a matching revision fence can
publish stale facts under a current revision. These alternatives are rejected.

Immutable full generations trade extra storage and rebuild work for simple,
auditable correction semantics. Query and transaction batches are bounded. Explicit
storage limits fail as unavailable rather than truncating totals. Optimising rebuild
checkpoints or retained storage is follow-up work and must keep the same guarantees.

## Failure, privacy and reversal

Source changes, consolidation, deletion or competing publication invalidate stale
work. Retries may complete immutable staging, but cannot restore a superseded
publication. Malformed or incomplete source history cannot publish complete totals.
The future read layer must compare freshness and enforce league visibility; this
internal store grants no authorisation. Performance facts, summaries and publication
DTOs exclude private account fields. Raw collection staging and exact transaction
preconditions are private operational evidence: source audit or league metadata
snapshots may contain legacy account identifiers. Never serialize these internal
records into safe responses, queue payloads, exports, logs or telemetry. Only
explicit allowlisted projections may cross the read boundary.

Disable workers and feature exposure to roll back. Preserve source data and
publication records. Pausing scheduled cleanup preserves pending requests and
their checkpoints. Rebuild awards from authoritative match facts. Use the
table's recovery window if an investigation needs the original deleted rows.

## Evidence

Source and store tests exercise pagination, canonical context, timing evidence,
aggregate consistency, checkpoint retries and publication conditions. Independent
reviews challenge source completeness and concurrent/stale-worker safety. The
delivery record carries exact validation and current-head review evidence.
