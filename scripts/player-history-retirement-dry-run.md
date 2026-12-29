# Legacy player history retirement dry run

Build the API for the checkout being reviewed and use an authenticated AWS CLI
profile for the reviewed table. The dry run imports the same eligibility and
staging validation policy as scheduled cleanup.

Make a manifest with the exact environment, table ID, AWS profile name and worker
fingerprint. For a scoped QA fixture, add its hashed history partition as
`partition`. Omit `partition` for the production inventory.

```json
{
  "version": 1,
  "env": "qa",
  "profile": "<reviewed AWS profile>",
  "tableId": "<active table ID>",
  "worker": {
    "revisionId": "<deployed history worker revision ID>",
    "codeSha256": "<deployed history worker package hash>"
  }
}
```

Run with an absolute manifest path and a new report file in an owned mode-`0700`
directory. Use the workspace's owned process guard for autonomous cloud runs.

```sh
node scripts/player-history-retirement-dry-run.mjs \
  --manifest /absolute/path/retirement-manifest.json \
  --report /absolute/private-directory/retirement-report.json
```

The command checks the live account, table and worker before and after an
inventory. Discovery covers only collector staging keys and their generation
metadata. It strongly reads the exact current source, publication, audits, job,
comparison and marker records for each observed rebuild using the legacy policy.
It reports candidate and held counts by row type. The private report includes
digests of the candidate scope and each rebuild's evidence.

The inventory is a live observation over a paginated scan. A later retirement
must recheck current ownership and authoritatively close the generation before
the scheduler can remove staging. This command only reads DynamoDB and writes
its local report.
