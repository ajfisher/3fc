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
acknowledgements converge from the saved state. Each invocation reads at most
eight requests and deletes at most 25 rows per request. Held work is deferred so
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

Keep cleanup markers while deployed collectors or delayed notifications can
recreate an old generation. Age and TTL are insufficient to prove that a
rebuild is closed. Archived results and evidence kept for previously awarded
milestones follow the generation retention decision.

## Superseded result cleanup

A full publication queues result cleanup for the displaced projection in its
publication transaction. It also queues award cleanup when the previous
publication had an appearance. When the previous publication shares a projection
with an earlier generation, queue that earlier generation. Incremental appends
keep the projection live. The application table stores result requests under
`PLAYER_HISTORY#OUTPUT_RETIREMENT` and award requests under
`PLAYER_HISTORY#AWARD_RETIREMENT`. In-flight result requests finish their
original ranges. A rollback to a cleaner that predates award retirement leaves
award requests waiting for a compatible worker.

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

The worker shares its limit of eight due requests per invocation across the
scratch, result and award queues. It reads at most 25 rows from one range at a
time and advances the request atomically with any deletions. Invalid evidence
defers the request for review. All ranges in a request finish before the worker
removes the request. The existing hourly production and six-hour QA schedules
serve all three queues. The production award backlog requires a separate
reviewed enrollment.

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
