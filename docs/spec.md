# 3FC Web App — Technical Spec (v0)

Clean, consolidated version of the technical spec. Canonical going forward.

## 1. Goals + constraints

- AWS-first, serverless where possible.
- Backend: modular Lambdas per domain/endpoint.
- Data: DynamoDB single-table.
- Auth: Cognito with Google + Facebook OAuth AND true email magic-link (no code
  entry).
- Frontend: minimal framework (Astro/Vite) with Web Components; vanilla JS
  islands.
- Tests from day one.

## 2. High-level architecture

- Static web app: S3 + CloudFront.
- API: API Gateway HTTP API → Lambda (Node.js + TypeScript).
- Auth: Cognito User Pool + Hosted UI (social) + custom passwordless (magic
  link).
- Email: SES for notifications (game finished).
- Observability: CloudWatch + structured JSON logs.

## 3. Terraform resources (minimum set)

- S3 (site + optional logs)
- CloudFront + OAC; ACM; Route53 for `3fc.football`
- Cognito User Pool, clients, IdPs (Google/Facebook)
- API Gateway HTTP API + JWT authorizer
- Lambda functions + IAM
- DynamoDB PAY_PER_REQUEST + PITR
- SES verified domain/from-address for `3fc.football` (+ optional SNS bounces)
- EventBridge/SQS optional for async notifications

## 4. ID + URL strategy

- IDs: ULID.
- Public URLs: /{league}/{season}/{game} (league+season can be slug or id; game
  always accessible by gameId).
- Production base URL: `https://3fc.football`.

## 5. Data model (DynamoDB single table)

Season identity is (leagueId, seasonId). Game is globally addressable by
gameId.

### 5.1 PK/SK patterns

- League: PK=LEAGUE#{leagueId}  SK=METADATA
- Season: PK=LEAGUE#{leagueId}  SK=SEASON#{seasonId}
- Season team: PK=LEAGUE#{leagueId} SK=SEASON#{seasonId}#TEAM#{teamId}
- Session/Day: PK=LEAGUE#{leagueId} SK=SEASON#{seasonId}#SESSION#{yyyymmdd}
- Legacy season team template: PK=SEASON#{seasonId} SK=TEAM#{teamId}
  (compatibility read/write path during scoped-key migration; scoped reads only
  accept templates with row-level `leagueId` provenance for an atomically
  validated scoped season).
- Legacy session/day: PK=SEASON#{seasonId} SK=SESSION#{yyyymmdd}
  (compatibility read/write path during scoped-key migration; scoped reads
  accept row-attributed sessions and provenance-less legacy sessions only while
  the global season mirror still belongs to the requested league. Scoped writes
  preserve rollback-compatible legacy rows only under the same mirror ownership
  rule and when existing legacy rows are absent, provenance-less under that
  mirror, or carry matching row-level `leagueId` provenance. Row-attributed
  legacy session rows remain owned cleanup targets even if the global mirror is
  later replaced by another league).
- Game (metadata): PK=GAME#{gameId} SK=METADATA (leagueId, seasonId, sessionId,
  date, location, thirdLength, status, finishedAt, result).
- GoalEvent (timeline): PK=GAME#{gameId}
  SK=GOAL#{third}#{gameMinuteSortable}#{elapsedSecondsSortable}#{eventId}
- GoalEvent id marker: PK=GAME#{gameId} SK=GOAL_EVENT#{eventId}
- Goal correction state: PK=GAME#{gameId} SK=GOAL_STATE
- Goal correction operation marker: PK=GAME#{gameId}
  SK=GOAL_CORRECTION#{operationId}
- Goal audit entry: PK=GAME#{gameId} SK=AUDIT#GOAL#{createdAt}#{auditId}
- Roster assignment: PK=GAME#{gameId} SK=ROSTER#{teamId}#{playerId}
- Session→Game index: PK=SESSION#{sessionId} SK=GAME#{gameStartTs}#{gameId}
- Player: PK=PLAYER#{playerId} SK=PROFILE
- Player claim: PK=USER#{cognitoSub} SK=PLAYER#{playerId}
- League organiser invite: PK=LEAGUE_INVITE#{inviteCode} SK=METADATA
  (leagueId, kind=`share|email`, role=admin, optional email restriction,
  acceptedByUserId).
- League organiser share invite pointer: PK=LEAGUE#{leagueId}
  SK=INVITE#ORGANISER_SHARE (active reusable organiser share invite code).
  Deleting a league invalidates organiser invite records and removes this pointer.
- League ACL grants: PK=LEAGUE#{leagueId} SK=ACL#USER#{userId}

### 5.2 GoalEvent fields

- third (1..3), thirdMinute, stoppageMinute, displayTime
- scoringTeamId (null when ownGoal), concedingTeamId
- scorerPlayerId, assistPlayerIds[], ownGoal

## 6. Auth + identity

- Public pages show nickname + optional avatar only; no emails.
- Player-profile account emails and private settings are visible only to their owning account; league administration does not grant owner-profile access.
- Admin permissions scoped per League/Season/Game via ACL items.
- Social sign-in: Cognito Hosted UI (Google + Facebook).
- Magic-link: custom flow using SES + Dynamo TTL + Cognito CUSTOM_AUTH (open
  link, then explicitly complete sign-in in the browser).

## 7. API design

- JSON over HTTP, /v1, Zod validation.
- Idempotency-Key for retry-sensitive write endpoints, including setup creation,
  organiser invites, public joins, goals, and finish.
- League organiser invites have two modes on the same endpoints:
  no-email creation ensures the league's reusable share invite (`kind=share`),
  while direct-email creation creates a one-time, email-restricted invite
  (`kind=email`). Accepting share invites grants league admin access without
  consuming the invite; accepting email invites marks that invite consumed.
- Direct-email organiser invite creation reserves the idempotency key before
  creating the invite or sending email, so concurrent retries replay the same
  completed response instead of delivering duplicate valid invites. Pending
  reservations are recoverable after a bounded stale window, and uncertain email
  delivery returns the original invite link with `emailDelivery.status=unknown`
  rather than reopening the mutation.

```
Public:
GET   /v1/public/leagues
GET   /v1/public/leagues/{leagueIdOrSlug}/seasons
GET   /v1/public/games/{gameId}
GET   /v1/public/games/{gameId}/timeline

Auth:
POST  /v1/auth/magic/start
POST  /v1/auth/magic/complete
POST  /v1/auth/logout

Core (authed):
POST  /v1/leagues
POST  /v1/leagues/{leagueId}/seasons
GET   /v1/leagues/{leagueId}/seasons/{seasonId}
DELETE /v1/leagues/{leagueId}/seasons/{seasonId}
GET   /v1/leagues/{leagueId}/seasons/{seasonId}/games
POST  /v1/leagues/{leagueId}/seasons/{seasonId}/sessions
POST  /v1/leagues/{leagueId}/seasons/{seasonId}/sessions/{sessionId}/games
POST  /v1/seasons/{seasonId}/sessions
POST  /v1/sessions/{sessionId}/games
PATCH /v1/games/{gameId}
POST  /v1/games/{gameId}/roster
POST  /v1/games/{gameId}/thirds/{third}/start
POST  /v1/games/{gameId}/thirds/{third}/pause?expectedVersion=N
POST  /v1/games/{gameId}/thirds/{third}/resume?expectedVersion=N
POST  /v1/games/{gameId}/thirds/{third}/finish?expectedVersion=N
POST  /v1/games/{gameId}/goals
PATCH /v1/games/{gameId}/goals/{eventId}
DELETE /v1/games/{gameId}/goals/{eventId}
POST  /v1/games/{gameId}/finish
POST  /v1/join/{joinCode}
POST  /v1/players
POST  /v1/players/{playerId}/claim
POST  /v1/leagues/{leagueId}/organiser-invites
POST  /v1/invites/{inviteCode}/accept
```

`POST /v1/auth/magic/start` accepts a required `email` and an optional IANA
`timeZone` presentation hint. The timezone is used only to render the token's
persisted expiry in the sign-in email; it is not persisted, logged, returned,
or used for token lifetime, identity, authorization, or rate limiting. Missing
or invalid hints fall back to a human-readable UTC expiry.

The player-link screen can additionally submit a private `playerProof`
credential with the email. The server validates that invitation before sending
claim-specific mail and binds the verified invitation to the resulting session.
The email keeps its credential in the callback fragment. Opening it requires
an explicit Continue before sign-in and a separate account-bound confirmation
before claiming. Cookie conflicts require an explicit account switch.
`POST /v1/auth/magic/resend-player-claim` accepts only the original mail token
and requires an allowed Origin. With the same send limits as sign-in, it can
send a fresh token to the original address while the invitation remains valid.
The old token still expires at the existing login deadline. Server validation
and the claim transaction continue to enforce revocation, replacement, issuer
permission and identity revision. The session response excludes the internal
invitation binding.

Organisers may also send an email invitation for a specific player. Email and
private share links use the same active-invitation pointer. Sending to a new
address or changing the delivery mode replaces the current invitation. An
explicit resend to the original address preserves the existing expiry. Email
mode reserves its request ID before delivery, restricts acceptance to the
invited account and returns only expiry, invitation metadata and delivery
status to the organiser. If delivery is uncertain, a retry reports that
outcome instead of sending a second copy. Delivery receipts use existing
idempotency retention and record the original send result. If another organiser
replaces an invitation, reopening the panel loads the new state. An email
already in flight can arrive after replacement, but it cannot complete sign-in
or link the player after the server observes the replacement.

## 8. Timer + thirds

- Each third has its own clock. The server records the start, pauses, resumes
  and explicit end. Only playing time counts towards the clock, goal times,
  stoppage and timed achievements. End third also closes an outstanding pause.
- Pause and Resume require the observed version for that third. Finish defaults
  to zero for existing clients. Each pause and each resume increments the version.
  A stale command returns a conflict. See [live scoring](architecture/live-scoring.md).
- Live goal requests carry the observed third and version in `clock`. The
  server rejects new goals during a pause or after a clock mismatch. A missing
  clock is accepted for a third without pauses and for finished corrections.
- Finish Game computes and stores result on the game metadata record using:
  fewest conceded, then most scored, otherwise draw.

## 9. Undo/delete + audit (minimal)

- Undo last goal = immediate delete of most recent event.
- Edit/remove supported.
- Audit: minimal admin-only audit entries (who/when/what).

## 10. Token storage + CSP

- Decision: httpOnly secure cookies for tokens.
- Authenticated sessions expire eight days after sign-in so weekly players do not need to authenticate again between games. The lifetime is absolute rather than sliding; sessions issued before a configuration change retain their original expiry.
- Sign-out deletes only the session identified by the current cookie and expires that cookie. Subsequent authentication reads are strongly consistent. Consumed magic-link recovery retains its session reference and cannot recreate a deleted session. Independently issued sessions remain valid; browsers sharing a replayed session are signed out together. See [session revocation](architecture/session-sign-out.md) for failure, concurrency and rollback boundaries.
- Backstop: strong CSP + security headers.

## 11. Email notifications

- On game finish: send summary + personal callouts + link.

## 12. Frontend

- Astro + Web Components islands (timer, roster, goal entry).
- Keep JS minimal; no heavy state libs.

## 13. Testing + CI

- Unit: scoring rules + own-goal behavior + stoppage formatting.
- Contract: OpenAPI + validation.
- E2E: Playwright incl. magic-link flow (SES stub).

## 14. Local development

- As much as possible, local development should be made possible to test front
  end / API etc by writing to a “stubbed” data model locally. This will enable
  rapid human and agent development cycles without having to deploy everything
  to AWS for testing.
- Stubbed approaches to include:
    - DynamoDB Local for data
    - “fake SES” will capture to a local file log to be able to retrieve magic
      links etc.
- Any local scaffolding must be available via make recipes, backed by
  appropriate NPM, shell or other scripts or commands (eg `make install`, `make
  build`, `make dev` , `make deploy` etc.

## 15. Environments

- A local development environment can be spun up locally with appropriate data
  structure and service “stubbing” as needed to replicate effects of AWS
  service behaviour (actual behaviour doesn’t need to replicated, just enough
  to be able to create local feedback loops without deployment)
- The `qa` environment application will be deployed to via github workflows and
  will reside in AWS. It will be automatically deployed to when a PR is labeled
  `QA-ready` and will be fully automated.
- The `production` environment application will be deployed to via github
  workflows and will reside in AWS. It will be automatically deployed to when a
  branch is merged to the `main` branch and will be fully automated.
- Production app host/domain: `https://3fc.football`.
- Production public share-link host/domain: `https://3fc.football`.
- QA app host/domain: `https://qa.3fc.football`.
- Production API host/domain: `https://api.3fc.football`.
- QA API host/domain: `https://qa-api.3fc.football`.
- Infrastructure will be deployed via terraform from local shells to apply
  updates using AWS Developer accounts. State will be managed using S3 based
  state management in a bucket that will be used explicitly for this purpose
  along with a Dynamo table for locking information (standard AWS pattern)

## 16. CI/CD

- Test runners will be established using github workflows and will surface
  events that will need to pass in order for merging to occur.
- On merge to `main` the deployment will run and deploy to the `production`
  environment. The gate will be deciding to merge to `main`
- To deploy to the `qa` environment, a label will be added to the PR called
  `QA-ready` and then that will be used to trigger deployment.
- `make deploy` script must check an explicit `ENV=[qa|prod]` value or return a
  failure.
- Github will only push application code changes - all infrastructure will be
  managed via local terraform updates.
- Feedback on success should occur in the github deploy process.
- Keys for access to deploy application code will be provided in github
  secrets.

## 17. Milestones

1. M0 Terraform skeleton + hello API
2. M1 Auth (social+magic-link) + ACL + create league/season/session/game
3. M2 Roster + timer + goals CRUD + undo + timeline
4. M3 Results + public game page + season leaderboards
5. M4 SES notifications + QR join polish

---

## Change log

- 2026-02-21 - Revision to include infra elements; CI/CD process included.
- 2026-02-21 — Clean copy created; ULID IDs confirmed; minimal
  undo/delete/audit; token storage httpOnly cookies + CSP; game global
  addressing + session index.
- 2026-02-20 — Added Cognito true magic-link flow + modular lambda
  decomposition.
