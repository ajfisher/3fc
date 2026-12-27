# Live-scoring presentation and recovery ownership

## Presentation and actors

Score keeps the last confirmed totals and server-owned clock visible in a
compact header. Scrolling past the tabs reduces the pinned header height until
the tabs unpin. A short visual viewport lets the score scroll out of the way.
Routine goal saves are announced without moving the page. The clock reports
phase changes. A stale or pending read is labelled. The match log initially
shows three events. Each goal has an actions menu for edits and confirmed
deletion. Third history lives in Overview. FT means the playing time has ended.
The ref still confirms Finish game. Results uses the same team totals and a
contribution table keyed by player ID. The selected Goals or Assists sort stays
local to this game view across refreshes. Own goals have a separate column only
when present. At high zoom the table scrolls horizontally within Results.
The full match log stays available below it.

Add goal opens a native form. Select the scoring team, who they scored against,
then the scorer. The named buttons use the existing roster and exact player IDs.
Own goals require only the conceding team. A–Z assists span every team and
preserve the original order on unchanged edits. Switching destinations keeps the
draft. End third is blocked during entry and a remote third change requires
cancelling that draft. End third opens an in-app dialog bound to the current
third and clock version. A change to either invalidates the confirmation.
An explicit final confirmation opens Results. The finish
action names achievements only when enabled. Results shows the outcome directly
and retains recovery messages if the finish or subsequent read is uncertain.

Existing league-scoped scorers and organisers may score unfinished games.
Finished corrections still require an organiser and explicit correction entry.
Claiming a player does not grant scoring access. Both rendering and handlers
check the current capability; backend authorization remains authoritative.

## Goal mutation ownership

One unresolved operation owns its kind, method, path, serialized body,
idempotency key and event identity. Deleting the newest goal uses
the guarded undo endpoint with the expected event ID. Deleting an older goal
addresses that exact event. A legacy ID with surrounding whitespace also uses
the exact event endpoint because the undo contract trims its input. A target
that neither request can represent exactly is read-only. A retry cannot use edited fields, a new event, a newer last goal
or a fresh key. Pending and uncertain operations block competing goal and clock
writes; read-only navigation remains available. There is no automatic retry.

A confirmed create/edit response clears the completed draft even when a
subsequent read fails. Delete/undo preserves an unrelated draft; it clears an
edit only when that same event was removed. A failed refresh must not turn a
confirmed save into an unconfirmed write.
Response loss is different: the original request remains available for explicit
retry. Unknown/idempotency conflicts cannot prove that no commit happened, and
a rejection after earlier uncertainty cannot establish the first attempt failed.

The record is local to the mounted page, not new durable or offline state.
Reloading reads the server and does not automatically replay a saved operation.
This does not introduce multi-scorekeeper editing or guarantee attribution of
another actor's concurrent actions.

## Shared match clock

An organiser or scorer can pause or resume the active third. The server
records the UTC boundaries on the existing game. A paused third is still
active. The clock freezes at the server's pause time even on a slow handset.
The browser projects running time locally and reconciles on the normal
visible-page cadence and after wake. A remote change can take one refresh
to appear. Device skew can affect the running display. Goal timing always
comes from the server.

Each completed pause contributes two to the version, an open pause one.
The pair of third and version identifies a single transition. At most 100
intervals per third bound the metadata. Pause at the limit returns a conflict
and leaves End third available. Ending during a hold closes that interval.
The repository reads the game and latest goal revision consistently and
conditions both in one transaction. A racing goal also checks the game.
Only an explicit transaction contention response can trigger up to three
bounded server retries of that same conditional write. Transport errors and
failed conditions go directly to the existing recovery path.
A first losing save with a definite game conflict leaves the draft editable.
An earlier uncertain write retains its original request and recovery controls.

Live goal creation includes the observed third and version. An open goal
survives a pause, including its assists. New saves wait for Resume. The ref
checks and submits the goal at the current playing time. There is no automatic
save or backdating. Edits retain their original time. Finished corrections
omit the live clock. Legacy clients can still save in an uninterrupted third.
Their unversioned saves and end requests are refused once a third has paused.

Playing time at an instant is wall time from the start minus each interval
up to that instant. Round to seconds once after subtraction. Apply the same
calculation to the history evidence for goal creation and third ends.
An event inside a pause cannot establish live timing. Existing matches need
no backfill. Finishing and score comparison rules are unchanged.

After a lost pause response, first read the game. Advancement of the original
third's version or completion of that third settles the observed state. A
negative or unavailable read keeps recovery visible. An explicit retry uses
the same command and version. A conflict after uncertainty still needs an
authoritative read. Automatic navigation to Results requires a local Finish
game operation.

## Clock recovery and reads

Start-third and finish-third are monotonic conditional transitions without an
idempotency wrapper. Do not retry a POST merely because its response was lost.
Capture the action and exact third, then reconcile through GET. Describe the
observed state without pretending a successful GET proves which request changed
it. A failed or negative read does not prove the original write failed.
Finish-game uses its existing idempotent contract with a captured stable key.
After a confirmed finish or replay, a fresh game read supplies the result. If
that read fails, the game remains confirmed finished but its result is shown as
unavailable, not replaced with an older replay snapshot.

Game reads and goal/scoreboard reads are separate snapshots. Replayed mutation
responses may contain older totals, so refresh current data rather than treating
the replay as the latest scoreboard. This slice does not add an atomic combined
read contract. Own goals still increase only conceded; assists retain unique
rostered IDs, no self-assist, any-team eligibility and a maximum of three.

Navigation revisions and logical focus ownership prevent delayed responses from
overriding a later destination or independent keyboard/pointer interaction,
including leaving and returning to the same view while a request is pending.

## Review, failure and rollback

Review INV-002 (existing operator authority), INV-003 (exact goal retry),
INV-004 (game metadata), INV-005 and INV-006 (totals and outcomes), INV-008
(assist identities) and INV-009 (session and response protections).
The clock adds no account fields, new table, index, IAM grant or migration.

Deploy the history reader, then the core API, then the site. Check the
unauthenticated route smoke, two-client clock changes and the final result
on disposable data. Before the first pause, the parent is a compatible
rollback. After any pause, keep hold-aware API writers, history readers and
a site able to resume and end that third. To suspend new pauses, block only
new pause commands and hide Pause in a follow-up deployment. Preserve Resume,
End third, stored intervals and versioned goal requests. Never replace game
metadata with an old snapshot or erase a hold to repair a display issue.
