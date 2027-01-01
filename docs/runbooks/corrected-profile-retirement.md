# Retire profiles after the finished-match correction

This operator workflow is scoped to one of the three registrations removed by
the reviewed 15 November correction. Its QA scope is the same disposable
fixture used to verify that correction. Access requires the configured AWS
operator profile for the target environment.

## Prepare the operator manifest

Start from a clean checkout matching the accepted release. Build the contracts
and API workspaces. Keep the manifest, previews and snapshots in private
operator storage. Use the manifest fields from the
[finished-match correction](finished-registration-correction.md) and add:

- `playerId` for the one target in the correction's three-player set
- `deployment.runId` for the successful GitHub deployment
- `deployment.apiCoreManifest` and `deployment.historyManifest` for the accepted
  release artifacts from that run

The command verifies the exact live AWS account, table, API and history worker
against those artifacts. Verify the operator has separate approval for the
intended environment and target before applying any batch. Review the current
portrait prefix and the private before snapshot as part of that approval.

## Retire the older rows

```sh
node scripts/corrected-profile-retirement.mjs preview archive /private/path/retirement.json
node scripts/corrected-profile-retirement.mjs apply archive /private/path/retirement.json <approved-fingerprint>
```

Each preview selects at most one generation and 25 deletes. The planner checks
the current publication, its audit, the history source and the completed job
before selecting old outputs. A comparison revision guards against a new
comparison committing during the review. It removes archived outputs first. The older
publication audit and rebuild metadata follow once their outputs are gone.
A closure marker is removed only after its generation is drained. An empty
unfinished rebuild first gets a closure marker and a retired state.

Compare the selected changes to the before and after snapshots after every
batch. Then take a fresh preview until the archive stage reports `drained`.
A new registration, ownership change, comparison or cleanup ticket stops the
operation. Review any unexpected change before continuing.

## Confirm the profile removal

```sh
node scripts/corrected-profile-retirement.mjs preview profile /private/path/retirement.json
node scripts/corrected-profile-retirement.mjs apply profile /private/path/retirement.json <approved-fingerprint>
```

The final preview uses a bounded, strongly consistent search for the target ID
and its index keys. It returns only potential references and league metadata,
then checks for an opaque player history partition in each other league. It requires the exact finished correction receipt, a
standalone unclaimed profile unchanged since the correction, complete identity
coverage, no registration or
claim evidence and no older history. The current publication must describe
zero appearances, goals and assists. The profile, roster, identity and history
checks bind to the confirmed preview.

One conditional transaction removes the profile, the identity and membership
rows, the directory entry, the completed job and the current zero-result
history. It advances the directory revision and records a minimal deletion
marker. The original create receipt keeps its key and request hash and now
returns the terminal deleted response. The marker stops creation with the
same player ID and lets the history worker acknowledge delayed deliveries.
The match, correction receipt, scoring audit and other players' results are
retained.

After applying, verify the deletes and the new marker against the preview.
Confirm that the source revision and the other players' published results and
audits stay unchanged after directory reconciliation.

## Failure and recovery

A changed fingerprint or failed DynamoDB condition cancels the batch before
any of its rows change. If a response is lost, check the before and after rows
before taking a new archive preview. For final removal, repeating the exact
confirmation returns the stored outcome. Keep the deletion-marker-aware
writers and worker deployed for old requests and delayed deliveries. Treat
any restoration as a separate operation with its own review and verification.
