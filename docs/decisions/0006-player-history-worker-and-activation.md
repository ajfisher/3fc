# ADR 0006: Bounded history processing and explicit activation

- Status: Accepted
- Date: 2026-10-03
- Context: M3-10/M3-11, following the atomic source outbox in PR #207

## Decision

Terraform owns DynamoDB Streams, encrypted SQS queues, dead-letter queues,
dedicated least-privilege roles and operational alarms. Serverless owns the two
Lambda functions and disabled-by-default event mappings. The dispatcher accepts
three stream event classes: work inserts, job inserts/updates, and league directory
revision inserts/updates. The directory filter requires `LEAGUE#*` / `PLAYER_DIRECTORY`
keys and the `playerDirectoryRevision` entity type. It schedules reconciliation when
eligible players change after a prior sweep. The dispatcher sends validated
identifiers, never stored player facts, account information or checkpoints. The SQS
worker re-reads authority from the table. HTTP scoring never waits for derivation.

A league sweep enumerates the complete active canonical directory in bounded
pages and creates durable player jobs. A second verification pass proves every
publication matches the captured league source/readiness revisions before the
sweep can acknowledge work. Old markers can be satisfied by a newer complete
sweep; queue delivery alone cannot acknowledge a durable obligation. Directory
changes fence enumeration. Deleted leagues terminate work only with a valid
scope tombstone. Pending markers and failed jobs remain recoverable by keyed
queries independently of the stream retention period.

A directory revision schedules reconciliation against the current history source
revision. A new eligible profile can publish an empty or played history while
current publications stay current. On first activation, a directory event can
conditionally initialise a missing history source. A concurrent match writer
wins that initialization race. Finished-game changes, identity consolidation
and requested rebuilds still advance the history source revision.

Ordinary finish, goal and roster writes can prove the preceding history source
revision in the same transaction as the unchanged v1 work marker. The worker
can narrow a proved successor of a completed sweep to the changed finished
game's complete canonical roster. Current roster writers add or transfer a
player, so that roster covers the prior participants too. A roster removal
writer must provide the removed identity or use the full sweep. The bounded
coverage ledger records revision order and each affected player and game's most
recent change. Readers and workers condition on that exact ledger before
reusing earlier results. An accompanying directory change also reconciles the
active directory so newly eligible profiles get built. Unproved predecessors,
legacy repairs, structural writes or an exhausted ledger require a full sweep.
Roster proof also carries the verified default-season catalogue to the new
source revision.

Collection persists immutable receipts and raw source pages, then resolves up to
25 consecutive rows with at most four uncached identities per step. Canonical
mapping caches bind the generation, member and full source context. Resolved
rows, mappings and the continuation receipt commit atomically under the same
fences. Every source partition must be exhausted before constructing a match.
Oversized or malformed history fails explicitly: collection budgets are 10,000
rows and 8 MiB per match, including resolved identity data. No truncation is
reported as complete history.

Before collecting a finished game, verify roster participation across the
complete canonical identity group under the existing history source and
identity checks. An unassigned registration can advance without staging match
facts. A missing or contradictory roster read blocks completion. Collector
writes also condition on the absence of a generation staging seal. This permits
a future operator to retire the temporary rows of a verified superseded
generation while preserving its published facts, summaries and awards.

For a complete small game, read and validate all four source ranges and solve
canonical identity before writing the collection receipt. One replaceable
shared record per game stores the validated facts. Participants reuse the
record at its source revision or when current coverage proves the game was
unaffected. Receipt commits check the source and identity fences and either
compare-and-set the shared record or check the coverage used for reuse. A
paginated or oversized game uses the existing bounded resumable collector.
Both paths use the same clock and goal timing validation.

Each invocation advances up to eight durable steps or five seconds, retaining
15 seconds of Lambda time for completion. A step settles before another starts.
Unfinished work sends one continuation before acknowledging its SQS message;
failed sends preserve the original retry. All publication paths compare the
captured source, identity, readiness and previous publication. Failed source
jobs require explicit recovery after repair. Stale work cannot publish or revive
an invalid award. Prior generations and publication transitions retain the audit.

## Activation and operational authority

`PLAYER_HISTORY / CONTROL` is a separate global readiness record, not inferred
from a source token. Activation requires a validated writer/rule manifest and
verified identity coverage. Cloud operations require the exact clean reviewed
checkout, account, table, region, deployed API and worker fingerprints, drained
old writers, and a frozen deployment workflow with zero pending deployments in
all checked states. The [deployment freeze procedure](../player-history-operations.md#deployment-freeze-checks)
has no incident-specific bypass. Full fingerprints are checked at start/end; API
provenance and deployment exclusion are rechecked between bounded steps at least
every 30 seconds. The CLI shares the worker coordinator;
it introduces no public activation or repair endpoint. Local operations use the
same service against explicit local DynamoDB.

Identity migration atomically disables history readiness before changing source
coverage. Empty-destination season imports preserve a disabled readiness record
and reject an active one. Re-activation and a new league rebuild are required
after such source maintenance. Runtime freshness uses source/readiness/rule
revisions; generic identity epochs still fence in-flight work but do not alone
invalidate an already published unchanged league history.

Dry-run derivation writes an isolated resumable generation and compares career
totals, progress, assessability, streaks and highest milestones without moving
the active pointer. It explicitly reports `career-summary` scope; it does not
claim an exhaustive comparison of every season or earlier milestone. Comparison
ignores calculation/source bookkeeping while retaining semantic award changes.

## Retired stuck-run exception

PR #229 temporarily allowed the explicit `--exclude-stuck-run 37241624452`
option for one queued, jobless production dispatch. It required the pinned old
workflow's pre-credential head guard, a newer accepted production main and all
normal writer-drain and AWS fingerprint checks; it did not grant AWS authority.
GitHub Support [ticket 4822740](https://help.github.com/ticket/personal/0/4822740)
cleared [run 37241624452](https://github.com/ajfisher/3fc/actions/runs/37241624452)
(cancelled on November 20, 2026), and replacement
[run 37248306294](https://github.com/ajfisher/3fc/actions/runs/37248306294) succeeded.
The exception is retired: the CLI rejects the former option and freeze checks
require zero pending deployments without exclusions. This paragraph preserves
incident history, not a procedure to reuse or extend.

## Failure, rollout and rollback

Provision QA resources, deploy disabled consumers and revision-aware writers,
drain older writers, then activate/backfill using reviewed deployment evidence.
Readers and feature flags follow in later slices. Monitor queue age, both dead
letter queues, Lambda errors, dispatcher iterator age, failed jobs and coverage.
Recovery replays persisted checkpoints; it never edits authoritative scoring
records. Disable feature exposure and consumers to roll back, preserving source
records, pending obligations and unlock audit history. AJ retains merge and
production release authority.

On rollback from scoped history, prepare a fresh full source revision before
restarting a v1 worker. The v1 reader understands exact-current publications
and does not reuse other revisions from the coverage ledger. Confirm that the
full sweep has completed before restoring profile and achievement exposure.
Keep the staging seal guard in place if compaction has executed.

## Evidence

Collector, coordinator and transport tests exercise every bounded phase, alias
resolution, zero appearances, lost acknowledgements, concurrent deliveries,
source/directory changes, failed jobs, deleted scopes, recovery and non-publishing
comparisons. Deployment tests falsify mismatched roles, queues, hashes and mapping
configuration. Import tests preserve disabled readiness and reject active history.
Independent reviewers remain read-only; the primary serialises validation under
the 4 GiB process-tree ceiling.
