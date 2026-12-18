# Data model — `router-api` TypeORM entities

PostgreSQL in production, SQLite in dev/test (portable column types only: `uuid` as `varchar(36)` under
SQLite via a shared column helper, `bigint` stored as string, JSON as `simple-json`). Schema changes go
through TypeORM migrations (`apps/router-api/src/migrations`, runner in the release image — SUP-83).
Auth tables (`user`, `session`, `account`, `verification`) are owned by Better Auth (ADR-004).

| Entity | Table | Purpose |
| --- | --- | --- |
| `User` | `user` (Better Auth) | read-only mapping: `id`, `email`, `name`, `image`, `createdAt` |
| `Workspace` | `workspaces` | billing/tenancy unit; `id`, `name`, `slug` (unique), `balanceMicros` (bigint cache), `stripeCustomerId?`, `autoTopUpEnabled`, `autoTopUpThresholdMicros?`, `autoTopUpAmountMicros?`, `autoTopUpLastAt?`, `firstRequestAt?` (when the first generation was metered — *claimed* by a conditional `UPDATE … WHERE firstRequestAt IS NULL`, which is what makes the `first_request_sent` event fire exactly once per workspace), `createdAt` |
| `WorkspaceMember` | `workspace_members` | `workspaceId`, `userId`, `role: owner\|member`; PK `(workspaceId,userId)` |
| `ChatThread` | `chat_threads` | `id`, `workspaceId`, `userId`, `title` (128, derived from the first user message), `modelId`, `createdAt`, `updatedAt` (idx `workspaceId,userId,updatedAt`) — a console-chat conversation, scoped to one member of one workspace |
| `ChatMessage` | `chat_messages` | `id`, `threadId` (cascades), `role` (`user`\|`assistant`), `content` (**text — the one documented exception to "no request content is stored"**, ADR-007 §4), `error?` (512), `createdAt` (idx `threadId,createdAt`) |
| `ApiKey` | `api_keys` | `id`, `workspaceId` (idx), `name`, `keyHash` (sha256, unique), `prefix` (12 chars, display), `purpose: 'console_chat'\|null` (null for every key a person created; see ADR-007), `modelScope: string[]\|null` (model ids; null = all), `spendLimitMicros?`, `spentTotalMicros` (bigint), `requestsPerMinute?`, `tokensPerMinute?`, `expiresAt?`, `lastUsedAt?`, `revokedAt?`, `createdByUserId`, `createdAt` |
| `Model` | `models` | one catalogue table, two origins (`origin: config\|external`). A `config` row is a **projection of router config**, upserted at boot; an `external` row is admin-managed at runtime and points at an `ExternalEndpoint` instead (ADR-008 §6). `id` (= slug, PK), `name`, `litellmModel` (the name the *upstream* knows the model by), `origin`, `endpointId?`, `externalEndpointId?` (**exactly one**, per `origin`), `contextLength` (0 for a `transcription`-only model, which has no text window), `capabilities: string[]` (`chat|completions|embeddings|transcription`), `promptPer1mMicros`, `completionPer1mMicros`, `audioPerSecondMicros` (micro-USD per **second** of audio — the transcription route is metered per second, not per token, SUP-1128; zero on a model that serves no audio route), `enabled`, `updatedAt`. Config is the source of truth; rows exist for FK integrity and history |
| `Endpoint` | `endpoints` | **projection of router config** (`endpoints[]`): `id` (uuid), `name` (unique), `hostname` (unique), `evidenceUrl?`, `enabled`, `updatedAt` |
| `EvidenceSnapshot` | `evidence_snapshots` | what the platform published: `id`, `endpointId?` (idx), `fetchedAt`, `issuedAt`, `evidenceDigest`, `evidenceDigestHex`, `certFingerprint`, `quoteFormat?`, `containerImages: string[]`, `workloads: JSON?` (kind/name/namespace/containers per Kubernetes workload the snapshot declares; null means "filed before the column existed", which is not the same as a producer that declares none), `chainSummary: JSON` (subject/issuer/notAfter/fingerprint per cert), `measurements: JSON?`, `externalEndpointId?` (the external upstream that published it, ADR-008 §6), `jws` (text, nullable), `bundle: JSON?` (raw), `payloadStrippedAt?` (when the retention sweep removed the two); **unique** `(endpointId, evidenceDigest, certFingerprint, issuedAt)` **and** `(externalEndpointId, evidenceDigest, certFingerprint, issuedAt)` — one identity key per publisher kind, because a unique index treats NULLs as distinct on both drivers and the own-endpoint key would therefore never collide for an upstream's rows; both give idempotent multi-replica polling; retention per `UserPreferences.evidenceRetentionDays` applies to `bundle`/`jws` blobs only, digests are kept — enforced by `preferences/evidence-retention.service.ts` (SUP-498), which nulls both and stamps `payloadStrippedAt` once a publication is past the *longest* window of the accounts that hold it — counting only the holders whose `archiveEvidence` is on — and never touches the publication a live surface still relays |
| `Generation` | `generations` | metered request, **no content columns**: `id` (`gen-<ulid>`), `workspaceId` (idx), `apiKeyId?` (SET NULL), `modelId`, `endpointId?` / `externalEndpointId?` (**exactly one**, `generationEndpointIsExclusive`: one of this deployment's endpoints, or the external one the request was forwarded to — ADR-008 §6), `evidenceSnapshotId?` (idx — the retention sweep's holder lookup; fresh snapshot at request time; null = no coverage, and always null for an external generation — there is no snapshot row behind an upstream's bundle yet), `evidenceDigest?` (denormalised: the published snapshot's digest for a config endpoint, the digest the *admitting verdict* observed for an external one), `promptTokens`, `completionTokens`, `audioSeconds` (real — seconds of audio a transcription was billed on, the quantity beside the two token counts and zero on every other route; the upstream's own `verbose_json.duration` where it gave one, a container-header read of the upload where it did not, unmarked either way as an estimated token count is, SUP-1128), `costMicros` (bigint), `promptPer1mMicros`, `completionPer1mMicros`, `audioPerSecondMicros` (frozen prices), `streamed`, `status: pending\|ok\|error\|aborted` (written `pending` at admission and replaced when the request ends, so a request the router does not live to finish is a row rather than a silence — SUP-423; a row left `pending` past `metering.incompleteAfter` is closed `error` / `no_response`), `errorCode?`, `finishReason?`, `latencyMs`, `timeToFirstTokenMs?` (null unless the stream delivered output — content, a tool call or reasoning — so a non-streamed request has none), `tokensPerSecond?` (output tokens over the window *after* the first token; null when that window was never measured or is too small to divide: under 4 tokens or under 25 ms), `requestId?`, `clientIpHash?`, `client?` (closed set, SUP-466: which client sent the request — **never the `User-Agent`**, which is a fingerprinting vector this schema stores only as `invite_redemptions.userAgentHash`; unrecognised and absent alike become `other`, and null means the row predates the column), `createdAt` (idx with workspaceId); also **idx** `(externalEndpointId, evidenceDigest)`, the other half of that holder lookup — both exist because `windowDaysOf` runs once per candidate batch and neither `workspaceId` index serves either predicate |
| `CreditTransaction` | `credit_transactions` | append-only ledger: `id`, `workspaceId` (idx), `kind: purchase\|usage\|refund\|adjustment\|auto_topup\|grant`, `amountMicros` (signed bigint), `reference?` (Stripe id / generation id / invitation campaign / `signup` / `feedback` / `operator`), `description?`, `idempotencyKey` (unique), `grantedByUserId?` (the operator who wrote this entry by hand — `grantCredit`, SUP-406; null on every row a user, a provider or a worker produced, so a non-null value *is* "a named human moved this credit"; no FK, ADR-004 §3), `createdAt`; a unit test asserts no `UPDATE`/`DELETE` path exists in the service |
| `InviteCode` | `invite_codes` | one mailed invitation: `id`, `code` (**normalised** — upper case, separators stripped — unique), `grantMicros` (bigint), `campaign` (idx), `maxRedemptions` (default 1), `redemptionCount`, `expiresAt?`, `disabledAt?`, `note?`, `issuedByUserId?` (the console operator who minted it — null for the CLI; no FK, ADR-004 §3), `createdAt`. Normalising on write and on lookup is what makes the match case-insensitive as a plain index hit; neither `citext` nor `COLLATE NOCASE` exists on both databases |
| `InviteCarriedRedemption` | `invite_carried_redemptions` | a redemption that happened on **another deployment**, brought here by a codes CSV import (SUP-272): `id`, `inviteCodeId` (idx, FK CASCADE), `email?` (lower case; null when the source had lost the account), `redeemedAt`, `importedAt`. Not an `InviteRedemption`: it names no workspace and no ledger entry, because no credit was written here. What makes the code unredeemable is `invite_codes.redemptionCount`, which the import sets; this row only answers "who used it". The address is matched to an account at read time, never stored as a `userId` |
| `InviteRedemption` | `invite_redemptions` | that an account spent one, once and for all: `id`, `inviteCodeId` (idx, FK CASCADE), `userId` (**unique**), `workspaceId` (FK CASCADE), `creditTransactionId`, `ipHash?`, `userAgentHash?` (salted digests, never the values), `redeemedAt`. No FK on `userId` — Better Auth owns `user` (ADR-004 §3) |
| `FeedbackSubmission` | `feedback_submissions` | one verified feedback submission and the second grant it did or did not earn: `id`, `provider`, `formId?`, `submissionId` (**unique**), `userId` (idx), `workspaceId` (FK CASCADE), `grantedUserId?` (**unique**, set only when credited), `grantMicros?`, `creditTransactionId?`, `refusalReason?`, `answers: JSON`, `submittedAt`, `createdAt`. A refused submission is kept — the answers are what the grant buys — and leaves `grantedUserId` null, which a unique index ignores on both drivers. No FK on `userId` — Better Auth owns `user` (ADR-004 §3); the hidden token the form carried is **never** stored |
| `ExternalEndpoint` | `external_endpoints` | a model endpoint in **another** deployment, registered at runtime by an admin and attested by this router before any prompt is proxied (ADR-008): `id`, `name` (unique — its own namespace, **not** `endpoints`, which holds the router's own hostnames), `baseUrl`, `hostname` (derived), `listenPort` (the sidecar's loopback listener, allocated deterministically and recorded so a restart renders the same config), `enabled` (the operator's switch), `status: pending\|verified\|denied\|disabled`, `lastCheckedAt?`, `lastStage?`, `lastReason?` (`text`, not a clipped column — the sidecar's whole sentence, bounded on the write by `MAX_REASON_LENGTH` and no longer by 255 characters, which cut the registry-signature correction off the one denial it mattered on — SUP-243), `measurementSeen?`, `measurementSource?` (`registry`\|`operator-pinned`), `measurementInRegistry?` (the sidecar's `attestedRoot.inRegistry`, reported on a denial too; informational, never admits — SUP-251), `evidenceDigestSeen?`, `pinnedEvidenceDigest?` (the deployment an admin approved — the second trust factor, SUP-252; **trust, not a verdict**: rendered as the endpoint's `trustedEvidence`, never written by the status poll and kept across restarts; cleared when `baseUrl` is re-pointed unless the update states an approval of its own — `UpdateExternalEndpointInput.evidenceDigest`, SUP-435), `pinnedCertFingerprint?`, `observedCertFingerprint?` (the leaf the last *cryptographically verified* report bound its evidence to, admitted or refused by a trust factor — what the evidence poller binds a bundle to; never an egress pin), the failure run (SUP-517): `lastSuccessAt?` (when a verdict last admitted — the column that answers "is it serving" as against `lastCheckedAt`'s "when did we last look"), `lastFailureAt?` (when one last denied; the one liveness column a recovery does **not** clear, so flapping is visible on the row), `notServingSince?` (since when it has not been known to serve — set by a denial, by an operator switching it back on, and by the boot reset; cleared by an admitting verdict, and what `externalEndpoints.outage.afterNoSuccess` is measured from), `consecutiveFailures` (denied checks in the current run, counted per *distinct* check rather than per poll — the status poll re-reads the same verdict every 5 s against a re-attestation every 10 minutes, and a report carrying no `checkedAt` of its own does not advance it either), `upstreamUnreachable?` (the sidecar's own `Report.unreachable`, SUP-422 — **read, never inferred from the stage**, which is wider: a non-2xx answer to the bundle fetch, an over-sized bundle and a refused hostname all stop at `fetch` while the upstream answered; null means nothing has been checked, which is a third answer and not "reachable"), `apiKeyCiphertext` (AES-256-GCM under `CR_API_SECRETS_KEY`, bound to the row id; **write-only**, rotation is a new write), `apiKeyPrefix` (display), `createdByUserId?`, `createdAt`, `updatedAt`. The verdict columns are the invariant-2 exception above |
| `TrustedMeasurement` | `trusted_measurements` | the admin trust list — the **cloud** factor of two-factor admission (ADR-008 §3, SUP-252): `measurement` (normalised mrEnclave hex, **unique** — the list is a set), `note?`, `addedByUserId?`, `addedAt`. Rendered into the sidecar's `attestedRoots.trustedMeasurements`; a measurement admits a *cloud*, never a deployment — the endpoint's `pinnedEvidenceDigest` is the deployment factor — and a delete denies on the next forced re-check |
| `ExternalEndpointEvent` | `external_endpoint_events` | append-only timeline: `externalEndpointId` (idx with `at`, FK CASCADE), `at`, `kind: registered\|verified\|denied\|digest_changed\|digest_pinned\|digest_unpinned\|measurement_changed\|disabled\|key_rotated\|outage\|recovered`, `stage?`, `reason?` (`text`, for the same reason as `ExternalEndpoint.lastReason` and carrying the same sentences — SUP-243), `measurement?`, `evidenceDigest?`. A *transition* is an event and a repetition is not, so a ten-minute re-attestation does not write 144 rows a day; `digest_changed` and `measurement_changed` are reported on every change, and under two-factor trust a `digest_changed` is gating — on an admitted endpoint it arrives with the `denied` (`stage: digest-mismatch`) it caused. `digest_pinned` is an admin's approval and carries the digest approved, and `digest_unpinned` is one an edit withdrew — carrying the digest that is no longer approved and why (SUP-435). `outage` / `recovered` are the sustained-failure pair (SUP-517) and are not `denied` / `verified` under another name: a `denied` is one check that refused, an `outage` is this router declaring that the run of them crossed `externalEndpoints.outage.*` and alerting on it. One per run in each direction. No `updatedAt` |
| `MailAddressState` | `mail_address_states` | what the mail provider reported about one address after it accepted a message (SUP-551): `id`, `email` (lower case, **unique** — a state, not a log), `state: rejecting\|delayed\|delivering` (idx), `reason?` (`bounced\|complained\|suppressed\|failed\|delayed`), `detail?` (the provider's own words, 512), `lastDeliveryId?` (the provider's delivery id — the idempotency key, so a redelivery does not count a second failure), `failures` (messages dropped since the last one that arrived), `firstEventAt`, `lastEventAt`, `rejectingSince?`, `updatedAt`. **Only bad news creates a row**: a delivery that worked clears one that exists and inserts nothing, so this is a list of addresses with a problem and not a list of everyone the deployment has mailed. No `userId` and no FK — the address that bounces usually has no account, and Better Auth owns `user` (ADR-004 §3) |
| `UserPreferences` | `user_preferences` | 1:1 with user: `userId` (PK), `archiveEvidence` (default true; off, the account holds no archived bundles and contributes nothing to a publication's retention maximum — SUP-525), `evidenceRetentionDays` (default 90, bounded 1–3650, enforced by the retention sweep; ignored while `archiveEvidence` is off, and still settable), `notifyOnMeasurementChange` (default true), `desktopNotifications`, `emailReceipts`, `updatedAt` |
| `DataImport` | `data_imports` | one deployment export **this** deployment has taken (SUP-481): `id`, `sourcePublicBaseUrl`, `sourceRouterVersion`, `bundleExportedAt`, `contentSha256`, `importedByUserId?` (no FK — Better Auth owns `user`, ADR-004 §3), `importedAt` (idx). Append-only, written by `DataImportService.apply` in the same transaction as the rows. It answers one question — whether a *second* import of the same dataset may run here — which is what lets a cutover catch up the drift after the new deployment has been verified by a real sign-up. Not carried in the bundle: it is a record of what happened here |
| `ActivityRollup` | `activity_rollups` | **derived**, hourly `(workspaceId, modelId, apiKeyId, bucket)` → `requests`, `promptTokens`, `completionTokens`, `costMicros`, `coveredRequests`; rebuildable. **Not written yet** (SUP-75): Activity aggregates in SQL over `generations`, which one indexed range scan answers, and a cache no screen needs is a second source of truth to keep correct. The table stays for the day a log outgrows the scan |

Relations: `InviteCode 1—* InviteRedemption`, `Workspace 1—* FeedbackSubmission`, `Workspace 1—* ApiKey`, `Workspace 1—* Generation`, `Workspace 1—* CreditTransaction`,
`Endpoint 1—* Model`, `Endpoint 1—* EvidenceSnapshot`, `ExternalEndpoint 1—* Model`,
`ExternalEndpoint 1—* ExternalEndpointEvent`, `Model 1—* Generation`, `ApiKey 1—* Generation`
(nullable), `EvidenceSnapshot 1—* Generation` (nullable), `User 1—1 UserPreferences`, `User *—*
Workspace` via `WorkspaceMember`.

Invariants enforced in code and tests:

1. `generations` has no column whose type can hold prompt/completion text (test walks entity metadata).
2. No table stores a verification verdict **about this deployment's own endpoints**;
   `EvidenceSnapshot` has no boolean about validity. The narrowing is ADR-008 §1: toward an external
   upstream the router occupies the position the gatekeeper occupies toward the router — it is the
   paying client that fetches the upstream's evidence, verifies it and refuses to send traffic
   without a valid verdict — so `ExternalEndpoint.status` and `external_endpoint_events` *are*
   verdict state, and they are the documented exception. They are **never trust**: both are
   display and admission state re-derived from live verification, never an input to one. On restart
   every external endpoint is forced back to `pending`, out of `/v1/models` and refusing routing,
   until the sidecar reports a fresh verdict (ADR-008 §8); the event table is history, not input.
   `external_endpoints.pinnedEvidenceDigest` (SUP-252) is the one column on that table that *is*
   trust — an operator's approval of a deployment, like a `trusted_measurements` row, rendered into
   the sidecar's config and never derived from a verdict — so it survives the boot reset that clears
   every verdict column.
   The five failure-run columns (SUP-517) are verdict projections under exactly that rule, not an
   exception to it: the boot reset clears them, the export bundle carries none of them, and an import
   lands them empty. The cost is accepted and named — a router restarted during an outage reports the
   outage as starting at the restart, because the alternative is a persisted verdict. The true start
   survives on the timeline, as the `outage` row.
   `invariants.spec.ts` names the two tables, and fails the build on a verdict column anywhere else,
   on an `updatedAt` in the timeline, or on a column in `external_endpoints` that would imply a
   verdict outlives the process that derived it.
3. `Workspace.balanceMicros == SUM(credit_transactions.amountMicros)` after every ledger write. Enforced
   in one transaction per entry that updates the balance *relatively*
   (`balanceMicros = balanceMicros + :delta`) and inserts the row: no read-modify-write means no lost
   update, and no `SELECT … FOR UPDATE` means the same code is correct on SQLite, which has neither row
   locks nor the syntax. The unique index on `idempotencyKey` is what makes a redelivered webhook or a
   retried debit collapse onto the existing row (`ledger.service.spec.ts`).
4. `Model` rows of `origin: 'config'`, and all `Endpoint` rows, are never edited through the API; a
   config change re-projects them at boot (disabled rows are kept for history, `enabled = false`).
   `Model` rows of `origin: 'external'` are the ADR-008 §6 exception: admin-managed at runtime, and
   never touched by `CatalogService.project()` or its `retire` — which is why that `UPDATE` carries
   `origin: 'config'` and would otherwise disable every external model at every boot. Exactly one of
   `Model.endpointId` / `Model.externalEndpointId` is set, per the row's origin
   (`modelOriginIsExclusive`): one catalogue table is what keeps `/v1/models`, key scopes, metering,
   Activity and Logs working without a union. The same XOR holds on `Generation`
   (`generationEndpointIsExclusive`): a row with both set would be counted once in the per-endpoint
   token totals and once as external traffic, and a row with neither would be counted on no screen at
   all. `Generation.endpointId` is deliberately *not* backfilled with the external endpoint's id — the
   two tables are separate namespaces precisely so "a host we publish evidence for" cannot be read as
   "a host we verified". The same XOR holds on `EvidenceSnapshot`
   (`evidenceSnapshotEndpointIsExclusive`, ADR-008 §6): a bundle an external upstream published is
   filed under `externalEndpointId` alone, so another operator's publications cannot turn up in this
   deployment's own digest history, and a row with neither column set belongs to nobody and no screen
   can reach it.
5. Deleting a user nulls `Generation.apiKeyId`/`createdByUserId` references; ledger rows are never deleted.
6. One invitation grant per account, ever. The unique index on `invite_redemptions.userId` **is** the
   policy; a composite unique on `(inviteCodeId, userId)` is deliberately absent because this one implies
   it. A seat is taken by one relative `UPDATE … WHERE redemptionCount < maxRedemptions AND disabledAt IS
   NULL AND (expiresAt IS NULL OR expiresAt > :now)`, in the same transaction as the `grant` ledger row and
   the redemption — so two sign-ups racing for the last seat resolve to exactly one grant without a row
   lock, which SQLite has not got. The ledger's `idempotencyKey` is `invite:<codeId>:<userId>`, which
   refuses a second credit even if the first two locks were bypassed (`invites.service.spec.ts`).
   `disabledAt` has exactly one writer, `InviteWithdrawalService` — the kill switch behind
   `invites disable` and the admin-gated `disableInviteCodes` mutation. Setting it stops the *next* claim
   and **cannot take back a grant already made**: it is read when a seat is claimed and nowhere else, so
   balances, `credit_transactions` and `invite_redemptions` are untouched by a withdrawal
   (`invite-withdrawal.service.spec.ts`).
   A codes CSV import (SUP-272) writes `invite_codes` and `invite_carried_redemptions` only — never the
   ledger, never `invite_redemptions` — so importing a file can make a code spent but cannot grant
   anything (`invite-codes-csv.e2e.spec.ts`).
7. One **feedback** grant per account, ever, and one grant per submission however often the form provider
   redelivers it. Three locks again, all in the database: the unique `feedback_submissions.submissionId`
   (a redelivery settles onto the row the first delivery wrote), the unique *nullable*
   `feedback_submissions.grantedUserId` (the one-per-account policy — nullable so a refused submission can
   sit beside a credited one without the index calling them duplicates), and the ledger's
   `idempotencyKey`, `feedback:<userId>`. The credit and the submission row are written in one
   transaction (`feedback.service.spec.ts`, `feedback.e2e.spec.ts`).
8. One **sign-up** grant per account, ever (SUP-249). `billing.signupGrantMicros` (0 by default; the
   marketplace listing's `signupGrantUsd` sets it) is credited at account creation as a `grant` with
   `reference` `signup` and `idempotencyKey` `signup:<userId>` — the unique key is the whole policy, so a
   replayed hook or two racing creations of one account collapse onto the first row
   (`signup-grant.service.spec.ts`). It is independent of, and stacks with, an invitation grant. It is an
   operator's deploy-time setting written through `LedgerService` like every other credit, not a
   purchase: no user-reachable call can trigger it for an account that already exists.
9. The deployment export (SUP-271) carries **no credential and no request content**, by construction:
   `DataExportService` names every column it writes, reads Better Auth's `user` table and none of its
   other three, and `buildBundle` refuses to assemble a document with a credential-shaped key in it.
   `ChatThread`, `ChatMessage`, `Generation`, `EvidenceSnapshot`, `FeedbackSubmission`,
   `UserPreferences`, `ExternalEndpointEvent`, `ExternalEndpoint.apiKeyCiphertext` and every verdict
   column are left behind (`data-migration.e2e.spec.ts` asserts both the key names and that no session
   token, sign-in code, key plaintext or sealed ciphertext is in the bytes). `ApiKey` travels since
   SUP-445 — as `sha256(secret)`, which recognises a key and cannot present one; `bundle-coverage.ts`
   holds the carried/left-behind decision for every entity and a spec fails the build on a new one in
   neither list. `Generation` is not merely left out but **cannot** be carried: `modelId` is `NOT
   NULL` and names a `models` row the deployment projects from its own `router.yaml`, which the bundle
   does not carry at all, and nulling `endpointId` instead would break `generationEndpointIsExclusive`
   above and leave a row no screen can reach.
   Because the log stays behind, **no exported or imported ledger row may name one** (SUP-446):
   `LedgerService.debitGeneration` writes one `usage` entry per metered request, `reference` the
   generation id and `idempotencyKey` `generation:<id>`, and carrying those as written leaves the
   importing deployment charging for requests its Logs and Activity screens have no row for — $0.24
   for 87 requests beside a log of 22, as production did. `carryUsageForward` collapses them into one
   `usage` entry per workspace **per calendar month**, `reference: null` and `idempotencyKey`
   `carried-usage:<yyyy-mm>:<workspaceId>`, for exactly the same total — a month because one row per
   workspace would date a year of spend at its last charge, and because twelve rows a year is bounded
   however busy the workspace. `buildBundle` refuses to write a bundle that still holds a per-request
   debit (or an id past `MAX_ID_LENGTH`), and the import collapses any it is given, so a file written
   by an older build is repaired rather than refused. There is at most one carried entry per workspace
   per month, ever: a month that gets new traffic on a deployment which was itself imported into folds
   the inherited entry into the new one, and a month with nothing new is passed through untouched.
   The import is the one writer that sets `Workspace.balanceMicros` absolutely — to the sum of the
   ledger it has just inserted, inside the same transaction — and the one path that creates a `user`
   row without `databaseHooks`, so an imported account is not gated, re-provisioned, re-granted or
   reported as a sign-up.
10. An export is imported into a deployment holding **nobody else's data** — not only into an empty
   one (SUP-481). A local account the bundle does not carry refuses the import, unless it is an
   operator's own or this deployment has already taken this dataset (a `data_imports` row from the
   same `source.publicBaseUrl`, or a row here under an exported row's own id). That second case is
   the rebuild's own shape: the cutover verifies the new deployment with a real sign-up and the old
   one serves until the handover, so the last step is a repeat import to catch up the rows written in
   between. A *later* export of the same deployment therefore has three outcomes per row, not two:
   created when it is missing, **brought up to date** when it is here under its own id, and left
   untouched when this deployment has it and the bundle does not (`localOnly`). The refresh is
   bounded by three rules — never through an operator mapping, never a column another row could hold
   (slug, endpoint name, listen port), and never backwards: `ApiKey.spentTotalMicros` and `lastUsedAt`
   take the larger value, `revokedAt` and `InviteCode.disabledAt` the earlier, and
   `InviteCode.redemptionCount` the seats spent on both deployments, because that counter *is* the
   seat gate (`invites.service.ts`). `creditLedger`, `inviteRedemptions` and the Better Auth `user`
   table are never rewritten; nothing is ever deleted; and nothing this deployment's own operator
   set is overwritten — `ExternalEndpoint.enabled`/`apiKeyCiphertext`, `Model.enabled` and
   `pinnedEvidenceDigest` stay as they are, the pin travelling only with a moved `baseUrl`, which is
   what SUP-435 asks of an edit that re-points an endpoint. Both counts are in the plan per section
   (`import-plan.spec.ts`, `data-migration.e2e.spec.ts`).
