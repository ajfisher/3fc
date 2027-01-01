# ADR 0010 • Player history staging retirement

## Decision

Keep player history in the application table. Source game records, published
results, publication audits, and award evidence retain their ownership. Collector
scratch rows under `GEN#…#COLLECT#` have their own lifecycle.

Replacing a player's durable rebuild job, confirming a publication, and saving
a completed comparison each enqueue the exact rebuild for retirement in the
same transaction. The request sits out a one-hour grace period. A scheduled
worker reads only due requests from the retirement partition. The producer does
not gain delete authority.

Before closing collection, the worker checks the exact generation, current
publication and its audit, the target's audit, job, comparison, source and
cleanup marker. A transaction compares this evidence and writes the generation's
cleanup marker and a ready request together. An unpublished rebuild also moves
to a terminal metadata state, stopping old evaluation and publication writes
that compare its previous metadata. A published rebuild keeps its published
state. A stored comparison result stays available to the comparison reader.

A ready request authorizes deletion only for the four allowlisted collector
row types under that player's exact generation prefix. The worker checks the
marker and terminal metadata and compares each row in the same transaction as
its deletion. It moves the request to its next due time in that transaction.
An empty strong query completes the request. Duplicate invocations and lost
acknowledgements converge from the saved state. Each invocation processes at
most eight requests and deletes at most 25 rows per request. Held work is deferred so
it does not prevent other requests progressing. Malformed work is held for
inspection.

The distinct cleanup Lambda has a dedicated execution role. Its reads can check
league ownership and references. Its writes are restricted by IAM to history
partition keys and by the worker to exact generation and retirement keys. The
production schedule and handler default to disabled. The existing history
worker still has no delete permission.

## Legacy data and operations

Legacy eligibility is a separate review rule. A rebuild must be unpublished and
on an older source revision, with a valid current publication and matching
audit, no target publication audit, no job or comparison reference, and no
existing cleanup marker. Use a read-only inventory to review that cohort. The
first legacy review does not enroll work in production. Any enrollment requires
a separate operational decision and fresh ownership checks.

Keep cleanup markers while any deployed writer or operator can resume work
using the old absence check. Age and TTL are insufficient to prove that a
rebuild is closed. Publication and milestone retention follow the generation
retention decision.

## Superseded result cleanup

A full publication queues result cleanup for the displaced projection in its
publication transaction. It also queues award and detached appearance cleanup
when the previous publication had an appearance. When the previous publication
shares a projection with an earlier generation, queue that earlier generation.
Incremental appends keep the projection live. The application table stores
result requests under `PLAYER_HISTORY#OUTPUT_RETIREMENT`, award requests under
`PLAYER_HISTORY#AWARD_RETIREMENT`, and detached appearance and retired
unpublished output requests under `PLAYER_HISTORY#RETIRED_OUTPUT_RETIREMENT`.
Each request has its own scope and progress. Existing result and award requests
finish their original ranges. An older compatible cleaner leaves requests from
newer queues waiting for a worker that understands them.

Result and award requests wait an hour. Before each page, verify the active
publication, both metadata and audit pairs, and the relevant job and comparison
records. Hold a generation that serves the live projection. Exclude final
summary keys from both publications. To delete a duplicate game fact, check
the content and exact key of the retained ordered fact in the same transaction.
For an award, validate the target generation and the award's full key and
payload. Awards appended to a shared projection can carry newer source revisions
than that generation. Keep the live award range, publication audits and needed
metadata. The current publication and source remain part of the transaction
checks.

### Detached match appearances

An appearance request waits an hour. The worker uses the same publication,
job, comparison and source checks as result cleanup. It checks the career and
season ranges in turn. A full appearance is eligible only when the live
projection contains the same key suffix and row type and the entire saved
payload matches byte for byte. The deletion transaction checks both rows and
the live publication. Missing or differing copies and season lookup rows that
only store a season ID are retained. Ordered facts and final summaries follow
the separate archive rules below. Metadata and audits stay available.

### Retired unpublished rebuild outputs

When collection scratch cleanup finishes for a job-replaced rebuild with
retired metadata, it atomically queues a separate request due after one hour.
The worker checks that the collection marker and retired metadata are valid,
the scratch range is empty, and the target has no publication audit or job or
comparison reference. It requires valid current publication, audit, metadata
and source records. The target cannot be the current publication or shared
projection or hold any summary referenced by the current publication. Before
deleting it validates the exact key, row type and contents of each supported
derived row in that generation. Supported rows include ordered and duplicate
match facts, summaries, awards and career and season appearances. Metadata and
the collection marker remain until the final cleanup step. The worker compares
the evidence in the same transaction as deletion and checkpoint advancement.

### Archived ordered facts and final summaries

A full replacement queues ordered facts for the displaced projection and the
final summary keys of the preceding publication. A normal append queues only
the replaced career and affected season keys. Requests wait an hour in
`PLAYER_HISTORY#ARCHIVE_RETIREMENT`. The worker verifies current source coverage,
publication and rebuild evidence, and work references in each delete
transaction. An ordered fact needs a detached projection and an absent matching
duplicate-game guard. A final summary needs an exact saved key absent from the
live summary map. For inherited keys, the worker also verifies their original
owner and its audit and work references. Archived metadata records which final
keys were retired and preserves the original map for older workers.

### Final cleanup of rebuild records

The cleanup worker checks the owning job or comparison, the live publication
and projection, inherited summary references, and the generation's own
outputs and cleanup obligations. The generation must be detached and drained
before the worker retires its metadata and any archived publication audit.
The worker pages through outstanding cleanup requests and saves its position
when it reaches the read limit. A change to the authority records restarts that
review. The same transaction checks the evidence used for deletion. The
matching audit of the current publication and evidence referenced by a saved
operator comparison remain available.

Rebuild transactions check the exact pending job or incomplete comparison
that owns the generation. Collector writes also check the exact open rebuild
checkpoint. The collector guard continues to check the legacy closure marker
during rollout. Once every writer has the ownership checks, a closed or
absent checkpoint prevents a delayed delivery from recreating staging even
after its marker is removed.

Terminal requests use the existing schedule. Deploy compatible writers and
readers before enabling terminal deletion. Mode `metadata` keeps closure
markers. Mode `all` can also retire closure markers after the old workers
have drained. Restore compatible writers when rolling back a release after
closure markers have been removed.

### Limits and rollout

The worker shares its limit of eight due requests per invocation across all
six queues. It reads at most 25 rows from one output range at a time and
advances the request atomically with any deletions. Invalid evidence defers the
request for review. All ranges in a request finish before the worker removes the
request. The existing hourly production and six-hour QA schedules serve all
six queues. Deployment does not scan or enroll old work. Any existing
result, award, appearance or unpublished output backlog with no queued request
requires separately reviewed enrollment. An already queued job-replacement
scratch request can enqueue its successor when scratch cleanup finishes on a
new worker.

Rollback disables the scheduled cleanup and keeps its checkpoints and
markers. A rollback must retain the collector marker check and the metadata
fence. Use the per-generation evidence and the table's recovery window to
investigate any interrupted operation.

## Invariants

INV-003 applies to retry and concurrency behavior. The enqueue is atomic with
the job, comparison or publication update. Cleanup and checkpoint movement
are atomic.

INV-004 applies to the due-request partitions. Deletion works only against
allowlisted ranges of the exact generation. Authoritative source keys and active
history output keys retain their existing ownership.
