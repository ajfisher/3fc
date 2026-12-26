# Player history staging dry run

Use this read-only inventory after proving the history worker changes in QA. Start with one reviewed, superseded published generation. Use the exact history partition and generation UUID from a publication audit row. A partition is `PLAYER_HISTORY#` followed by the SHA-256 digest of the JSON array `[leagueId, playerId]`. Publication audit rows are under the partition's `PUBLICATION#` prefix. Use bounded keyed reads to select the target and keep source payloads out of the review record. A completed inventory is evidence for review. Live cleanup requires a separately authorised run with eligibility revalidation and a transactional staging seal.

Record the deployment's worker package hash and revision ID and the intended DynamoDB table ID. AWS `DescribeTable` returns the table ID. The history deployment manifest records the worker fingerprint. The command verifies those values and the fixed 3FC account, Region and environment before and after each page. Use the actual QA or production deployment for the environment in the manifest.

```json
{
  "version": 1,
  "env": "qa",
  "profile": "3fc-agent",
  "tableId": "<DescribeTable TableId>",
  "worker": {
    "revisionId": "<snapshot.functions.worker.revisionId>",
    "codeSha256": "<snapshot.functions.worker.codeSha256>"
  },
  "target": {
    "partition": "<exact PLAYER_HISTORY# partition>",
    "generation": "<generation UUID>"
  }
}
```

Create an owned private directory for the continuation. Run the same command until it reports `complete` or `held`. One invocation inventories at most 25 rows. Repeating a completed invocation checks the live binding and authority evidence and returns the previous observation. Use a new state file to obtain a fresh inventory or if the evidence changed. If an interrupted operator process left a lock, verify that process has exited before removing its local lock file.

```sh
history_compaction_state_dir=$(mktemp -d)
node scripts/player-history-compaction-dry-run.mjs \
  --manifest /absolute/path/history-compaction-target.json \
  --state "$history_compaction_state_dir/state.json"
```

The command checks exact generation metadata, both publication audits, the current publication pointer, the player job and the generation's direct comparison key. The currently published generation, a generation with a durable job or comparison reference, and a generation with missing publication evidence are held. Unknown or malformed items in the staging range stop the run. A generation marked `sealed` has an existing staging seal, which the command verifies. A completed report for an unsealed generation still measures its candidate staging footprint for review.

The report includes raw and resolved staging counts, identity mappings, receipt counts, logical item bytes and evidence digests. Logical bytes sum UTF-8 attribute names and values for the four-string staging envelope. The report contains the hashed partition and generation UUID needed for the review. Raw source values, display names, player IDs and storage continuations stay out of the report. The scan is an observation over the reported window. The operational apply procedure must revalidate all relevant live references and seal the generation atomically before deleting any staging.
