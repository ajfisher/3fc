# DynamoDB Single-Table Design (M1-01)

This document defines the baseline key structure and access patterns for the
3FC application table.

## Table

- Table name: environment-specific (`3fc-<env>-app`)
- Partition key: `pk` (string)
- Sort key: `sk` (string)
- Billing mode: on-demand

## Player history generations (additive, disabled until writer/backfill rollout)

`PLAYER_HISTORY#{sha256(JSON.stringify([leagueId, canonicalPlayerId]))}` owns
derived history for one canonical player in one league. Performance projections
exclude private account data. Raw staging and transaction fences are private
operational records which can retain source account identifiers; they must never
be exposed as presentation payloads. The generation prefix `GEN#{sha256(JSON.stringify([generationId]))}#`
isolates immutable facts, summaries, appearances and milestone evidence.

| Sort key | Ownership and access |
| --- | --- |
| `PUBLISHED` | Transactionally published generation, source/identity revisions and freshness metadata |
| `GEN#…#META` | Persisted collection/evaluation checkpoints and summary references |
| `GEN#…#FACT#{order}` | Complete canonical match facts, queried oldest first for evaluation |
| `GEN#…#GAME#{digest}` | Immutable game identity guard preventing duplicate collection |
| `GEN#…#STATE#{ordinal}#CAREER` | Career accumulator at an evaluated checkpoint |
| `GEN#…#STATE#{ordinal}#SEASON#{digest}` | Season accumulator at an evaluated checkpoint |
| `GEN#…#MATCH#{order}` | Appearance log, newest first, bounded to 20 per reader page |
| `GEN#…#SEASON#{digest}#MATCH#{order}` | Direct selected-season appearance index |
| `GEN#…#AWARD#{scope}#{earnedAt}#{unlockId}` | Every season/career milestone with rule/source evidence and calculation time |
| `PUBLICATION#{generationDigest}` | Append-only publication transition retaining the previous generation link |

`order` is UTC kickoff followed by the SHA-256 digest of the raw opaque game ID;
the evaluator uses the identical ordering. Other digests use the shared JSON-array
hash helper. Reader cursors bind league/player partition, generation and scope.
All source and projection queries are bounded and strongly consistent. No GSI or
request-time scan is required. The internal store confers no read authority.

`LEAGUE#{leagueId} / HISTORY_SOURCE` (`playerHistorySource`) is the versioned
source-writer prerequisite `{leagueId, version: 1, revision}`. The following delivery
slice installs revision-aware source writers: relevant mutations atomically replace
the token and insert `LEAGUE#{leagueId} / HISTORY_WORK#{revision}`
(`playerHistoryWork`). Each immutable marker holds `{version:1, leagueId, reason,
revision, createdAt}` plus the relevant game, season or canonical-player identifier.
The token is not a coverage assertion. Queue delivery/processing and reader
activation remain subsequent rollout steps; pending markers must be recoverable.
Publication conditions include the captured source, identity, identity-control,
league and deletion boundaries, the completed generation and previous publication.

The live projection keeps every valid milestone with its earned date, qualifying
game and provenance. Corrections derive the current awards from match facts.
Publication records track transitions. The scheduled worker can remove detached
award rows after the retirement grace period and a fresh reference check.
Incomplete or stale work cannot replace an active publication. See
[ADR 0004](decisions/0004-player-history-generations.md) for rollout and rollback
responsibilities.

## History work, activation and recovery

`PLAYER_HISTORY / CONTROL` stores a validated writer/rule activation manifest,
readiness revision and enabled state. It is not a source coverage inference.
Identity migration disables it atomically; imports preserve only a disabled
record. See [ADR 0006](decisions/0006-player-history-worker-and-activation.md).

Within `LEAGUE#{leagueId}`:

| Sort key | Ownership and access |
| --- | --- |
| `HISTORY_SWEEP` | Coalesced directory fanout/verification checkpoint, source/readiness fences |
| `HISTORY_GAME_SCOPE#{revision}` | Atomic predecessor proof for an ordinary finished-game mutation |
| `HISTORY_SCOPE_SWEEP` | Bounded roster for a scoped sweep, bound to the v1 sweep ID and revision |
| `HISTORY_COVERAGE` | Bounded proven revision order and affected canonical player and game ordinals |
| `HISTORY_GAME_FACT#{gameDigest}` | One replaceable validated fact record per finished game for bounded direct collection |
| `HISTORY_JOB#{playerDigest}` | Canonical player generation and pending/done/failed state |
| `HISTORY_ACK#{revision}` | Strict receipt proving a marker satisfied by a completed sweep or scope deletion |
| `HISTORY_COMPARE#{comparisonId}` | Resumable isolated career-summary comparison; never changes publication |

Within the player-history generation, `COLLECT#{memberDigest}#…` contains
immutable cursor receipts, paginated raw/resolved rows and canonical mappings.
Caches bind the generation, member and captured identity/source/readiness context.
A cursor is progress, never authorization. Stream/SQS payloads contain only strict
scope references; workers re-read these records and apply the same source fences.
The dispatcher and worker have separate roles. Queue delivery does not remove
work obligations; operator recovery uses bounded keyed queries, never table scans.

`PLAYER_HISTORY#RETIREMENT / DUE#<ISO timestamp>#<request digest>` stores an
exact generation's retirement request and resumption state. The scheduler reads
the due key range. `HOLD#<digest>` retains a malformed request for inspection.
The generation's `COLLECT_SEAL` remains outside the deleted collector range.
`PLAYER_HISTORY#OUTPUT_RETIREMENT` and `PLAYER_HISTORY#AWARD_RETIREMENT` use the
same due-key structure. They track separate requests and checkpoints for the
intermediate result ranges and award range of the displaced projection.
See [ADR 0010](decisions/0010-player-history-staging-retirement.md).

## Home league lookup preparation

`HOME_ACCOUNT#<SHA-256 of exact account identifier> / LEAGUE#<SHA-256 of league identifier>`
(`homeLeagueLookup`) contains `{leagueId, version:1}` and repository timestamps.
ACL writers and their exact/no-op retries maintain this candidate in the same
transaction as authoritative league/ACL checks. League deletion removes pointers
with each ACL cleanup page and checkpoint. Account hashes are internal pseudonymous
keys; they are not anonymization and must not be exposed or logged.

Current home reads remain on their previous access path. Pointer presence does not
certify completeness or grant access. Before indexed reads can be enabled, a separate
bounded backfill and verification phase must establish coverage and deployed writer
continuity. Readers must check current metadata, deletion state and ACL; pointer
payloads never copy roles. See [delivery plan](design/screen-read-model-delivery.md).

`HOME_LOOKUP / CONTROL` (`homeLeagueCoverage`) records the operator manifest,
epoch, bounded physical checkpoint and backfill/verification/ready/disabled phase.
It is independent of reader enablement and confers no authority. Readiness requires
verified deployed writer continuity plus a complete separate ACL verification pass;
counts alone are not coverage proof. Each 25-record page commits with its source
conditions and control update. Reversal disables coverage before incompatible
writer rollback; pointers remain candidates for recovery.

`HOME_LOOKUP / READER` (`homeLeagueReader`) independently enables paged home reads
and binds them to a verified coverage epoch. Candidate queries are bounded; a
transactional read rechecks both verified account ACLs, league metadata/deletion and
coverage/activation. Disabled/absent activation uses the retained old reader.
Incomplete enabled coverage is unavailable, not an empty list. Disabling the reader
retains compatible writers/coverage; an incompatible rollback also disables coverage.
The page response excludes private creator identifiers.

## Core Key Patterns

Disabled-mode proof-bearing joins also write an immutable
`GAME#<gameId> / JOIN_RECEIPT#<playerId>` (`gameJoinReceipt`). It records the
request hash and the original no-proof decision atomically with registration.
It contains no bearer secret, has no TTL, and is separate from mutable roster
membership. Re-enabling linking cannot retroactively mint proof on replay.

- League metadata:
  - `pk=LEAGUE#{leagueId}`
  - `sk=METADATA`
- Season:
  - `pk=LEAGUE#{leagueId}`
  - `sk=SEASON#{seasonId}`
- Season lookup mirror (for ACL scope resolution):
  - `pk=SEASON#{seasonId}`
  - `sk=METADATA`
- Season team:
  - `pk=LEAGUE#{leagueId}`
  - `sk=SEASON#{seasonId}#TEAM#{teamId}`
  - canonical scoped season team defaults used when creating games
- Session:
  - `pk=LEAGUE#{leagueId}`
  - `sk=SEASON#{seasonId}#SESSION#{sessionId}`
  - canonical scoped season session/day owned by the league season
- Legacy season team template:
  - `pk=SEASON#{seasonId}`
  - `sk=TEAM#{teamId}`
  - compatibility read/write path during the scoped-key migration
  - scoped reads only accept templates with row-level `leagueId` provenance
    after atomically validating the requested scoped season exists
  - scoped season deletion removes owned legacy templates in the same
    conditional cleanup transaction as the season mirror
- Legacy session:
  - `pk=SEASON#{seasonId}`
  - `sk=SESSION#{sessionId}`
  - compatibility read/write path during the scoped-key migration
  - scoped reads accept row-attributed sessions, or provenance-less legacy
    sessions only while the global season mirror still belongs to the requested
    league
  - scoped session creation writes rollback-compatible legacy rows under the
    same mirror ownership rule and only when existing legacy rows are absent,
    provenance-less under that mirror, or already carry matching row-level
    `leagueId` provenance
  - row-attributed legacy session rows remain cleanup targets for that league
    even if another league later replaces the global season mirror
- Session lookup mirror (for ACL scope resolution):
  - `pk=SESSION#{sessionId}`
  - `sk=METADATA`
- Game metadata:
  - `pk=GAME#{gameId}`
  - `sk=METADATA`
  - stores generated or custom `joinCode`, game status, timer segments, `finishedAt`, and final `result`
  - each segment may carry up to 100 ordered `holds` with UTC `pausedAt` and
    `resumedAt`. Only the last hold of an active third can have a null resume.
    Legacy segments have zero holds. Clock changes condition the game snapshot
    and goal state in one transaction. No auxiliary key or index is needed.
- Join code lookup:
  - `pk=JOIN_CODE#{joinCode}`
  - `sk=METADATA`
  - maps a QR/join code to its `gameId`; finished games keep the lookup so late players can join and claim their profile
- League organiser invite:
  - `pk=LEAGUE_INVITE#{inviteCode}`
  - `sk=METADATA`
  - maps an organiser invite code to its league, `kind` (`share` or `email`), optional email restriction, creator, and acceptance state
  - `kind=share` invites are reusable league share codes and are not consumed on accept
  - `kind=email` invites are one-time, email-restricted, and are consumed on accept
  - deleting a league invalidates organiser invite records for that league
- League organiser share invite pointer:
  - `pk=LEAGUE#{leagueId}`
  - `sk=INVITE#ORGANISER_SHARE`
  - points each league at its active reusable organiser share invite code
  - deleted with the league so old share codes cannot target a replacement league id
- Goal event timeline:
  - `pk=GAME#{gameId}`
  - `sk=GOAL#{third}#{gameMinuteSortable}#{elapsedSecondsSortable}#{eventId}`
- Goal event id marker:
  - `pk=GAME#{gameId}`
  - `sk=GOAL_EVENT#{eventId}`
- Goal correction state:
  - `pk=GAME#{gameId}`
  - `sk=GOAL_STATE`
- Goal correction operation marker:
  - `pk=GAME#{gameId}`
  - `sk=GOAL_CORRECTION#{operationId}`
- Goal audit entry:
  - `pk=GAME#{gameId}`
  - `sk=AUDIT#GOAL#{createdAt}#{auditId}`
- Roster assignment:
  - `pk=GAME#{gameId}`
  - `sk=ROSTER#{teamId}#{playerId}`
- Scheduled-game player removal receipt:
  - `pk=GAME#{gameId}`
  - `sk=ROSTER_REMOVAL#{sha256(idempotencyKey)}`
  - stores the immutable league scope, exact removed registration ID, former
    team, removal time, request hash, actor role and a league-scoped hash of the
    actor identity; it never stores an email address or the raw idempotency key
  - is an immutable retry/audit receipt: replay returns the original settled result
    and cannot remove a later registration of the same player; ordinary game
    deletion retains it so an authorised exact-key response-loss retry can settle
- Session -> game index:
  - `pk=SESSION#{sessionId}`
  - `sk=GAME#{gameStartTs}#{gameId}`
- League ACL grants:
  - `pk=LEAGUE#{leagueId}`
  - `sk=ACL#USER#{userId}`
- Player profile:
  - `pk=PLAYER#{playerId}`
  - `sk=PROFILE`
- Private registration proof or directed profile invitation:
  - `pk=PLAYER_PROOF#{proofId}`
  - `sk=METADATA`
  - stores a SHA-256 verifier, never the bearer secret; binds exact player,
    registration/game, league and profile revision, plus the issuer's exact admin
    ACL identity for an invitation
  - pending/revoked proofs retain the persisted seven-day expiry and TTL;
    consumed receipts atomically lose TTL and retain their original owner/result
  - ownership acquisition updates profile, user-player index and consumed proof
    in one transaction with current context/authority checks
- Active directed profile invitation:
  - `pk=PLAYER#{playerId}`
  - `sk=CLAIM_INVITATION`
  - retains proof ID and expiry; replacement conditionally names this predecessor
    so stale issuance/revocation cannot acquire a different identity
  - does not grant league permissions; no canonical aliases are introduced by
    this proof feature (see `docs/runbooks/player-claim-proof.md`)

`gameMinuteSortable` is zero-padded to preserve lexical ordering.

Persisted join codes are bearer codes generated randomly at game creation unless
an organizer supplies a validated custom code. Deterministic join-code fallback
exists only to normalize legacy game records before repair replaces missing
lookup ownership.

## Player identity and reusable directory (additive cutover)

`PLAYER_IDENTITY / CONTROL` owns compatible/paused/fenced writer mode, coverage
and epoch. All identity and membership writers condition on it. The operator
runbook in `docs/runbooks/player-identity-directory.md` is required before marking
coverage verified; API traffic cannot certify its own coverage.

| Partition | Sort key | Purpose |
| --- | --- | --- |
| `PLAYER#{originalId}` | `IDENTITY` | Canonical root, complete member IDs, display/former names and identity/write revisions |
| `PLAYER#{originalId}` | `GAME#{digest}`, `SEASON#{digest}`, `LEAGUE#{digest}` | Reverse membership; original identifiers remain in the payload |
| `LEAGUE#{leagueId}` | `PLAYER#{digest}` | Private reusable-player directory with verified season context |
| `LEAGUE#{leagueId}` | `DELETION` | Initiating account and bounded cleanup checkpoint; completed receipt preserves DELETE-only retry |
| `PLAYER_MIGRATION#{migrationId}` | `AUDIT`, `ATTEMPT#{epoch}` | Audited progress and archived blocked attempts |

Projection digests are SHA-256 of the JSON-encoded identifier tuple, generated
by the shared identity key helpers. Never parse a digest as an original ID.
Deletion tombstones retain scope needed to verify historical membership.
Profiles, registrations, roster entries and goal events retain original IDs;
canonical readers must resolve aliases without rewriting those historical keys.
Removing a player from a scheduled game deletes only that exact
`GAME#{gameId} / PLAYER#{originalId}` registration, any roster assignment and the
matching `PLAYER#{originalId} / GAME#{digest}` reverse marker. The same transaction
advances the league directory revision and fences the canonical identity revision.
League/season reverse memberships, the directory profile, claims, aliases and
other-game registrations remain intact.

Consolidation proposals use `PLAYER_CONSOLIDATION#{proposalId} / PROPOSAL`, with
an immutable proposal digest, exact selected roots/member snapshots, initiating
organiser, affected owner, original coverage epoch, expiry and decision state.
Only the affected owner can approve additions to a claimed identity. The commit
atomically changes identity sidecars, active directory rows and ownership indexes
and stores `AUDIT` under the same partition. The audit includes before/after
identities and index changes; the committed proposal is the retry receipt.
Neither record is a bearer credential; authenticated authority is checked on reads.
No historical PROFILE, registration, roster or goal record is rewritten.

Consolidated roots retain every underlying member (maximum20). Alias sidecars
point directly to the retained root and have no member list. The retained root's
directory entry is active; alias directory rows remain inactive. Reverse game and
season memberships remain attached to original profiles and are read as a union.
Future registrations use the root, while old-game actions resolve to that game's
unique original registration. Disabling new consolidation must retain these reads.

The existing account claim index stays `USER#{userId} / PLAYER#{playerId}` when
that sort key fits 1,024 UTF-8 bytes. An oversized but valid standalone profile
uses the disjoint `PLAYER_HASH#{sha256(playerId)}` namespace and stores the exact
original ID in its `playerClaim` payload. Returning-player enumeration and
consolidation reconciliation must read both namespaces, validate the payload and
resolve the complete canonical group. Never reconstruct an ID from an index key.

`USER#{userId} / PLAYER_CLAIMS_REVISION` is a private, opaque revision updated
atomically with claim acquisition and consolidation index changes. Returning
discovery checks both trusted session-subject and legacy-email partitions and
binds their revisions to pagination cursors. A missing legacy revision is fenced
with an absence condition; it is safe only after revision-aware writers have
replaced and outlived every old writer (see the returning-player rollout runbook).

Returning self-registration stores an immutable `ownedPlayerJoinReceipt` at
`GAME#{gameId} / OWNED_JOIN#{sha256([accountId,idempotencyKey])}` in the same
transaction as registration and membership revisions. Its request digest binds
the join code and selected ID. Replay checks current account ownership and game
scope, then preserves the original registered player ID and receipt. The team
snapshot in a receipt is historical, not authoritative current assignment.
No new player, proof or league permission is created by this operation.

Readable profile IDs may occupy the full 2,048-byte `PLAYER#` partition-key
budget. Game registration and roster writes separately enforce their 1,024-byte
sort-key budgets and return controlled errors before any partial write. Reject
malformed Unicode rather than silently replacing it during UTF-8 encoding.

## Item Envelope

Repository-managed records are written with:

- `pk`
- `sk`
- `entityType`
- `createdAt`
- `updatedAt`
- `data` (JSON payload string)

This keeps key semantics explicit while allowing entity payload evolution
without schema rewrites at this stage.

## Supported Access Patterns (M1 Baseline)

- Create/read league metadata.
- Create/list seasons for a league.
- Create/list scoped teams for a league season, with owned legacy template
  compatibility during migration.
- Create/list scoped sessions for a league season, with global-mirror-gated
  legacy session compatibility during migration.
- Create/read game metadata.
- Resolve join code to game for player self-registration.
- Create/accept reusable share organiser invites and one-time email organiser invites, then grant league admin ACL entries.
- Finish game and store deterministic winner/draw result on game metadata.
- Link/list games for a session (`SESSION#{sessionId}` query).
- Create/read player profile.
- Grant/list league ACL entries.
- Assign/list game roster entries.
- Create/list goal events for a game in deterministic timeline order.

## Repository

Implementation lives in:

- `api/src/data/repository.ts`
- `api/src/data/keys.ts`
- `api/src/data/types.ts`

Tests live in:

- `api/src/tests/repository.test.ts`

### Profile default season

`LEAGUE#<leagueId> / PROFILE_SEASON_DEFAULT` is a worker-owned complete latest-season
projection, scoped to history source and readiness revisions. The bounded season phase
selects metadata by startsOn (creation date fallback), creation timestamp and stable ID.
Readers never infer a latest season from opaque key order or a truncated directory sample.
See [ADR 0007](decisions/0007-player-profile-read-boundary.md).

### Owner presentation and name work

`PLAYER#<canonicalPlayerId> / PRESENTATION` holds the owner presentation revision.
Only a verified-owner mutation writes it. A name save atomically changes canonical
presentation and creates `PLAYER_PROFILE_WORK#<hash(canonicalPlayerId)> / NAME#<uuid>`.
This worker-owned job checkpoints a bounded traversal of member league references;
it never changes historical IDs or source game facts.

`PLAYER_PROFILE_WORK#<hash(submittedPlayerId)> / RECEIPT#<hash(actor,key)>` is an
API-owned immutable retry receipt with a request digest and safe response. Worker
constructors write only `NAME#` jobs; IAM constrains its partition family but cannot
distinguish receipt and job sort keys. Queue messages carry the partition hash and
job key, with no raw legacy player ID, name or account identifier. See
[ADR 0008](decisions/0008-owner-profile-name-and-directory-work.md).

### Private portrait state

`PRESENTATION` may also hold a processed portrait pointer (job UUID, object key,
digest, byte count, PNG format and512px dimensions). It is private persistence;
safe profile DTOs expose only `hasPortrait`.

Within `PLAYER_PROFILE_WORK#<hash(playerId)>`, API reservations use
`PORTRAIT_REQUEST#<hash(actor,key)>` and immutable replies use
`PORTRAIT_RECEIPT#<hash(actor,key)>`. `MEDIA#<uuid>` records a processed object's
uploading/active/cleanup/deleting/deleted lifecycle, original expiry and digest.
An upload reserves work before S3 IO; pointer publication and predecessor cleanup
commit together. `RETIRE#<uuid>` records bounded cleanup of retired identity
portraits after consolidation. Name jobs remain `NAME#<uuid>`. Worker constructors
write these job families only, although partition-scoped IAM cannot constrain sort
keys. Storage has no public route. See [ADR0009](decisions/0009-private-player-portraits.md).
