# Finished-match registration correction

PR #189 lets organisers remove registrations before scoring starts. The 15
November match is already finished. Its three accidental registrations require
a one-time operator correction that has no API route or schedule.

The production command accepts only the reviewed match and three player IDs.
Keep the exact manifest and preview output in private operator storage. QA
accepts a synthetic league named `qa-finished-correction-<uuid>` and the matching
game `game-qa-finished-correction-<uuid>`.

## Preview and approval

Use a reviewed checkout, Node 22, the AWS CLI and a signed-in AWS operator
profile. Build the workspaces first.

```sh
npm run build -w @3fc/contracts
npm run build -w @3fc/api
node scripts/finished-registration-correction.mjs preview /private/path/correction.json
```

The private JSON manifest supplies `stage`, `profile`, `tableId`, `leagueId`,
`seasonId`, `gameId`, `gameStartTs` and the three distinct `playerIds`. Use
the exact UTC kickoff and DynamoDB table ID. The command verifies the account
and active table before reading. Preview uses strongly consistent reads and
lists the six registration rows, four revision rows and one receipt key.

Check the preview against the intended registrations and record its fingerprint
for approval. The command checks the final match, roster, scoring ledger and
audit, the history source and cached match facts, and each player's unclaimed
identity and corresponding league, season and registration records.

## Apply and verify

Run apply only after explicit authorisation for the exact stage and preview.

```sh
node scripts/finished-registration-correction.mjs apply /private/path/correction.json <approved-fingerprint>
```

One conditional DynamoDB transaction removes the three match registrations
and their three reverse membership rows. It advances each player's identity
write version to fence concurrent membership changes. It also advances the
league directory revision so roster lookups with older cursors refresh, and
records one receipt under the match. Directory reconciliation can run at the
same history source revision. The transaction keeps that source and cached match
facts, all player profiles, team assignments, the result, goals and goal audit
records.

Verify that only the three selected pairs disappeared and that the retained
roster, result, goals, audit and live history match the before snapshot. A stale
preview or failed condition aborts the entire transaction. Run a new preview
and review any difference before seeking fresh approval.

After an ambiguous response, repeat the same apply with the approved
fingerprint. A committed receipt returns `already_applied` without writing,
including after a later registration. Investigate an unexpected result from
the before snapshot and receipt. Any restoration is a separate reviewed
operation. Withdraw the command to stop future operator use.
