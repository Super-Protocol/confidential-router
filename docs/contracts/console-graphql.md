# Console GraphQL — schema outline

Served by `apps/router-api` at `/graphql` (Apollo, **code-first** NestJS resolvers).

**The shipped schema is [`apps/router-api/schema.graphql`](../../apps/router-api/schema.graphql).** It is
emitted from the resolvers, committed, and checked on every CI run against both the resolver metadata and
the schema the running application serves; `apps/router-ui` generates its Apollo client from that file
(never edit generated client code by hand). The SDL below is the *design target* this document has carried
since SUP-66 — where the two differ, the committed file wins and the difference is listed under "As
shipped" at the end. Every SDL block under an "As shipped" heading is the opposite: a contract the
committed schema must satisfy verbatim — every type, field, argument, enum value and nullability it names
— and `tools/contract-conformance` fails the pull request that breaks it (SUP-237).
Auth: session cookie (ADR-004); every field is scoped to `viewer`'s workspaces. Money is an integer number of micro-USD
carried as a `String` (the shipped schema has no custom `Micros` scalar — a scalar that serialises to a
string buys nothing a described `String` does not, and costs every client a codegen mapping); every money
field is therefore named `…Micros`. A nullable money input sent as `null` means *no limit*, never zero,
and anything that is not a whole non-negative amount is a `400`, not a server error. IDs are UUIDs;
times are ISO-8601 `DateTime`.

Vocabulary rule (ADR-002): evidence fields say *published / fresh / stale* — there is no `verified`
field anywhere in this schema.

```graphql
scalar DateTime
scalar Micros      # integer micro-USD as string
scalar JSON

# ---------- viewer & workspace ----------
type User { id: ID!, email: String!, name: String, avatarUrl: String, createdAt: DateTime!, preferences: UserPreferences! }
type Workspace { id: ID!, name: String!, slug: String!, role: WorkspaceRole!, balance: Micros!, createdAt: DateTime! }
enum WorkspaceRole { OWNER MEMBER }

type Query {
  viewer: User!
  workspaces: [Workspace!]!
  workspace(id: ID!): Workspace!
}

# ---------- models & endpoints ----------
type Endpoint {
  id: ID!, name: String!, hostname: String!                          # no declared TEE label: the TEE is latestEvidence.tee, read from what the endpoint publishes (SUP-260)
  latestEvidence: EvidenceSnapshot                                   # what the platform currently publishes (may be null)
  evidenceState: EvidenceState!                                      # PUBLISHED | STALE | NOT_PUBLISHED (freshness only)
  tokensRouted30d: Int!
}
enum EvidenceState { PUBLISHED STALE NOT_PUBLISHED }
type EvidenceSnapshot {
  id: ID!, endpointId: ID!, fetchedAt: DateTime!, issuedAt: DateTime!
  quoteAgeSeconds: Int!                                              # now − issuedAt, for "issued 4 min ago"
  evidenceDigest: String!, evidenceDigestHex: String!                 # canonical wire form + the hex the console shows
  certFingerprint: String!, certFingerprintHex: String!
  quoteFormat: String                                                # rootCaTeeQuote.format, e.g. intel-tdx-quote-v5
  tee: String                                                        # TEE the root cert's TeeEvidence branch names, e.g. "AMD SEV-SNP (Azure)"; read, never verified (SUP-270)
  containerImages: [String!]!
  chain: [CertSummary!]!                                             # subject / issuer / notAfter / sha256 per cert
  measurements: [Measurement!]!                                      # MRTD / RTMR* / GPU when present in the snapshot
  jws: String!                                                       # "Copy evidence JWS"
  bundle: JSON!                                                      # raw published bundle for export
}
type CertSummary { subject: String!, issuer: String!, notAfter: DateTime!, fingerprint: String!, fingerprintHex: String!, isRoot: Boolean! }
type Measurement { name: String!, value: String! }
type Model {
  id: ID!, slug: String!, name: String!, contextLength: Int!, capabilities: [ModelCapability!]!
  pricing: Pricing!, endpoint: Endpoint!, tee: String                 # = endpoint.latestEvidence.tee (SUP-260)
}
# What the router serves, derived from the declared routes (SUP-450): COMPLETIONS
# appears for a chat model too, because the surface translates that route, and
# TOOLS / STREAMING are facts about the surface rather than routes.
enum ModelCapability { CHAT COMPLETIONS EMBEDDINGS TRANSCRIPTION TOOLS STREAMING }
# What an operator declares the upstream serves itself; the editable value.
enum RouteCapability { CHAT COMPLETIONS EMBEDDINGS TRANSCRIPTION }
# `audioPerSecond` is micro-USD per *second* of audio and is null on every model
# that does not serve TRANSCRIPTION: that route is metered per second rather than
# per token, so the two per-million figures say nothing about it (SUP-1128).
type Pricing { promptPer1m: Micros!, completionPer1m: Micros!, audioPerSecond: Micros }

type EvidenceDigestChange { evidenceDigest: String!, evidenceDigestHex: String!, firstIssuedAt: DateTime!, lastIssuedAt: DateTime!, snapshots: Int! }
type EvidenceCoverage { requests: Int!, covered: Int!, ratio: Float }   # requests = own-endpoint generations only; ratio is null when that is 0

extend type Query {
  models(tee: String): [Model!]!
  model(id: ID!): Model
  endpoints(workspaceId: ID!): [Endpoint!]!
  evidenceSnapshots(endpointId: ID!, first: Int = 20, after: String): EvidenceSnapshotConnection!
  evidenceDigestHistory(endpointId: ID!, limit: Int = 20): [EvidenceDigestChange!]!   # when a pinned digest would have had to change
  evidenceCoverage(workspaceId: ID!, from: DateTime!, to: DateTime!, endpointId: ID): EvidenceCoverage!
}
extend type Mutation { refreshEvidence(endpointId: ID!): EvidenceSnapshot }   # "Fetch fresh quote" — re-poll only

# ---------- API keys ----------
type ApiKey {
  id: ID!, name: String!, prefix: String!, modelScope: [Model!]              # empty = all models
  spendLimit: Micros, spentTotal: Micros!, requestsPerMinute: Int, tokensPerMinute: Int
  expiresAt: DateTime, lastUsedAt: DateTime, revokedAt: DateTime, createdAt: DateTime!
}
type ApiKeyCreated { key: ApiKey!, secret: String! }                          # secret returned exactly once
input CreateApiKeyInput { workspaceId: ID!, name: String!, modelIds: [ID!], spendLimit: Micros, expiresAt: DateTime, requestsPerMinute: Int, tokensPerMinute: Int }
input UpdateApiKeyInput { name: String, modelIds: [ID!], spendLimit: Micros, expiresAt: DateTime, requestsPerMinute: Int, tokensPerMinute: Int }

extend type Query { apiKeys(workspaceId: ID!): [ApiKey!]! }
extend type Mutation {
  createApiKey(input: CreateApiKeyInput!): ApiKeyCreated!
  updateApiKey(id: ID!, input: UpdateApiKeyInput!): ApiKey!
  revokeApiKey(id: ID!): ApiKey!
}

# ---------- generations (Logs) ----------
type Generation {
  id: ID!, createdAt: DateTime!, model: Model!, endpoint: Endpoint!, apiKey: ApiKey
  promptTokens: Int!, completionTokens: Int!, audioSeconds: Float!, cost: Micros!
  # audioSeconds is the quantity a transcription was billed on, and 0 on every
  # token-metered route (SUP-1128). Logs shows it where it shows tokens.
  latencyMs: Int!, timeToFirstTokenMs: Int, tokensPerSecond: Float, streamed: Boolean!, finishReason: String
  evidenceSnapshot: EvidenceSnapshot                                  # snapshot fresh at generation time, or null
  status: GenerationStatus!                                  # PENDING | OK | ERROR | ABORTED
}
enum GenerationStatus { PENDING OK ERROR ABORTED }   # PENDING: admitted, not closed yet (SUP-423)
input GenerationFilter { from: DateTime, to: DateTime, modelIds: [ID!], apiKeyIds: [ID!], status: GenerationStatus }
extend type Query { generations(workspaceId: ID!, filter: GenerationFilter, first: Int = 50, after: String): GenerationConnection! }

# ---------- activity aggregates ----------
type ActivitySummary { spend: Micros!, requests: Int!, promptTokens: Int!, completionTokens: Int!, coverableRequests: Int!, evidenceCoverage: Float, avgTimeToFirstTokenMs: Int, avgTokensPerSecond: Float, timedRequests: Int!, ratedRequests: Int! }
# evidenceCoverage is null when coverableRequests is 0 — no ratio, not 0%. timedRequests / ratedRequests are the samples the two averages are over; ratedRequests <= timedRequests.
type ActivityPoint { bucket: DateTime!, spend: Micros!, requests: Int!, tokens: Int!, coverableRequests: Int!, evidenceCoverage: Float }
type KeyUsage { apiKey: ApiKey!, spend: Micros!, requests: Int! }
type ModelUsage { model: Model!, spend: Micros!, requests: Int!, tokens: Int! }
enum Bucket { HOUR DAY }
extend type Query {
  activitySummary(workspaceId: ID!, from: DateTime!, to: DateTime!): ActivitySummary!
  activitySeries(workspaceId: ID!, from: DateTime!, to: DateTime!, bucket: Bucket!): [ActivityPoint!]!
  topKeys(workspaceId: ID!, from: DateTime!, to: DateTime!, limit: Int = 5): [KeyUsage!]!
  usageByModel(workspaceId: ID!, from: DateTime!, to: DateTime!): [ModelUsage!]!
  signedResponseDays(workspaceId: ID!, days: Int = 365): [DateTime!]!   # Profile heatmap: days with ≥1 generation with evidence
}

# ---------- credits ----------
type CreditTransaction { id: ID!, createdAt: DateTime!, kind: CreditTransactionKind!, amount: Micros!, reference: String, description: String }
enum CreditTransactionKind { PURCHASE USAGE REFUND ADJUSTMENT AUTO_TOPUP }
type CheckoutSession { url: String! }
extend type Query { creditTransactions(workspaceId: ID!, first: Int = 20, after: String): CreditTransactionConnection! }
extend type Mutation {
  createCheckout(workspaceId: ID!, amount: Micros!): CheckoutSession!   # Stripe Checkout redirect
  setAutoTopUp(workspaceId: ID!, enabled: Boolean!, threshold: Micros, amount: Micros): Workspace!
}

# ---------- the operator credit grant (SUP-406) ----------

enum AdminCreditGrantKind { GRANT ADJUSTMENT }
type CreditGrant {
  creditTransactionId: ID!              # the ledger row it wrote
  workspaceId: ID!
  accountEmail: String                  # set when the workspace was named by its account holder
  kind: AdminCreditGrantKind!
  amountMicros: Micros!                 # signed, as written
  balanceMicros: Micros!                # the balance after the entry
  note: String!                         # the reason recorded — the first call's, on a replay
  replayed: Boolean!                    # this requestId was already recorded; nothing was written
  createdAt: DateTime!
}
# Mutation.grantCredit(input: { accountEmail | workspaceId (exactly one), amountMicros (signed),
#   kind = GRANT, note!, requestId! }): CreditGrant!   # auth.adminEmails only
#
# The only way credit reaches an account that already exists: before it, a balance
# could be raised by a checkout the user paid for or by a code redeemed *at
# sign-up*, and topping up a tester afterwards was impossible. One ledger entry,
# `grant` or `adjustment`, through the same `LedgerService.record` the invitation
# and sign-up grants use — so invariant 3 holds by the same construction.
#
# Three things a hand-written entry needs and an automatic one does not:
#  - `credit_transactions.grantedByUserId` names the operator on the row, not only
#    in a log line that rotates.
#  - `billing.maxCreditGrantMicros` bounds the magnitude of one call the way
#    `maxTopUpMicros` bounds one checkout ($10 000 by default).
#  - A negative amount has to be an ADJUSTMENT, needs `billing.allowCreditDebits`
#    (off by default) and a note; and `adjustment` may not overdraw, so no call
#    can push a balance below zero.
#
# `note` is required in both directions: `grantedByUserId` says who and
# `reference` says it was by hand, so `description` is the only field left that
# says *why*, and an operator entry is the one ledger row with no outside event
# to explain it.
#
# Idempotency is the caller's to name. `requestId` is a UUID the console mints
# when the dialog opens and holds across retries, and the ledger key is
# `operator:<operatorId>:<requestId>` — operator-scoped, so two callers cannot
# collide on the same value. The same submission arriving twice replays the
# first row and answers `replayed: true`; a second *deliberate* grant opens the
# dialog again and sends a new id, so two decisions still make two entries. The
# result is read off the stored row, so a retry carrying an edited amount is
# shown what actually stands, and a replay names the workspace that row credited
# rather than the one the retry pointed at.
#
# `grantedByUserId` is carried by the deployment export and remapped on import
# the way `issuedByUserId` is, so a redeploy does not turn every operator row
# into "nobody granted this". The note reaches the account holder verbatim: the
# Credits screen applies the `description`-carries-the-receipt-link convention
# only to rows a provider wrote, so an incident URL in a note is not a receipt.

# ---------- invitations ----------

type InviteGrant {                      # the viewer's credit, or null
  creditTransactionId: ID!              # the `grant` ledger row it wrote
  grantMicros: String!
  campaign: String!
  redeemedAt: DateTime!
}

type InviteCampaignStats {              # auth.adminEmails only
  campaign: String!
  issued: Int!
  redeemed: Int!
  redemptionRate: Float!
  activated: Int!                       # redeemers that went on to send a request
  codeGrantMicrosMin: String!           # face value: what one redemption grants
  codeGrantMicrosMax: String!           # the high end, when the tag mixes batches
  grantedMicros: String!                # cumulative payout, not a face value
}

enum InviteRefusalReason { NOT_FOUND, EXPIRED, EXHAUSTED, DISABLED, ALREADY_REDEEMED, ERROR }
type InviteGrantStatus {
  grant: InviteGrant                    # null when nothing was credited
  reason: InviteRefusalReason           # null when the grant is this account's and the code matches it
}

type InviteWithdrawal {                 # auth.adminEmails only; the four numbers add up to `matched`
  target: String!                       # the code or campaign, echoed back normalised
  matched: Int!                         # 0 means there is no such code or campaign
  withdrawn: Int!
  alreadyWithdrawn: Int!                # left with their original timestamp
  spent: Int!                           # left in circulation — `unspentOnly` only
}

type InviteRestoration {                # auth.adminEmails only
  target: String!
  matched: Int!
  restored: Int!
  alreadyUsable: Int!                   # matched, but never withdrawn
}

# Query.inviteGrant: InviteGrant        # session; how the console confirms the credit landed
# Query.inviteGrantStatus(code: String): InviteGrantStatus!          # session; the post-sign-up screen
# Query.inviteCampaigns(campaign: String): [InviteCampaignStats!]!   # session + admin
input RestoreInviteCodesInput { code: String, campaign: String }
input DisableInviteCodesInput { code: String, campaign: String, unspentOnly: Boolean = false }

# Mutation.disableInviteCodes(input: DisableInviteCodesInput!): InviteWithdrawal!
# Mutation.restoreInviteCodes(input: RestoreInviteCodesInput!): InviteRestoration!   # both session + admin
#
# There is deliberately no redeem mutation: a code is spent inside account
# creation and nowhere else, so there is nothing here a client could replay.
# Minting was CLI-only until SUP-268; the admin Invitations section below now
# mints too, behind auth.adminEmails.
#
# The two operator mutations run the other way — they only ever *stop* credit —
# and they exist because a deployment whose cluster space is published has no
# `kubectl exec` to reach `invites disable` with (SUP-159). Exactly one of `code`
# and `campaign` is required; naming neither or both is a 400. Withdrawing is
# idempotent and **never touches a grant already made**: `disabledAt` is read when
# a seat is claimed and nowhere else, so balances, `credit_transactions` and
# `invite_redemptions` are untouched (`data-model.md` invariant 6).
#
# `inviteGrantStatus` takes the code because nothing persists a *refusal*: the
# redemption writes a row when it succeeds and deliberately nothing when it does
# not, so the browser that presented the code is the only thing that still knows
# which one it was. Unlike `GET /v1/invites/{code}`, it answers the typed reason —
# the caller holds a session and already holds the code, so there is nothing left
# to leak, and `ALREADY_REDEEMED` (this account has a grant already, from another
# code) is only answerable where the account is known. It spends the same
# `invites.lookupsPerMinute` budget as the public lookup, keyed by account.

# ---------- the admin Invitations section (SUP-268) — all session + admin ----------

enum InviteCodeStatus { ACTIVE, REDEEMED, EXPIRED, WITHDRAWN }   # WITHDRAWN wins; a spent code reads REDEEMED even once expired
enum SignUpOrigin { INVITE, BOOTSTRAP, OPEN }
type AdminInviteCode {
  id: ID!  code: String!  url: String!  campaign: String!  grantMicros: String!
  maxRedemptions: Int!  redemptionCount: Int!  status: InviteCodeStatus!
  createdAt: DateTime!  expiresAt: DateTime  withdrawnAt: DateTime  note: String
  issuedByEmail: String                 # null: minted by the CLI
  redeemers: [InviteCodeRedeemer!]!     # { userId, email, redeemedAt, carried }, oldest first; `carried` is a
                                        # redemption a CSV import brought from another deployment, and its
                                        # `userId` is null until that address has an account here (SUP-272)
}
type AdminSignUp {
  userId: ID!  email: String!  createdAt: DateTime!  origin: SignUpOrigin!
  inviteCodeId: ID  inviteCode: String  campaign: String  redeemedAt: DateTime   # set exactly when origin = INVITE
  apiKeys: AccountApiKeys!              # SUP-454; person-created keys, over every workspace the account is in
  workspaceId: ID  balanceMicros: Micros   # the workspace they own and what it holds; null when they own none.
                                           # Here because this is the console's only account list, so it is also
                                           # where `grantCredit` is reached for — "who has run out" has to be
                                           # answerable without signing in as them (SUP-406)
}
type AccountApiKeys { total: Int!  live: Int!  lastUsedAt: DateTime }
type InviteStatistics { totals: InviteTotals!  daily: [InviteDay!]!  campaigns: [InviteCampaignStats!]! }
# Query.adminInviteCodes(campaign, status, offset = 0, limit = 50 ≤ 200): AdminInviteCodePage!   { totalCount, nodes }
# Query.adminSignUps(origin, holdsLiveApiKey, offset = 0, limit = 50 ≤ 200): AdminSignUpPage!
# Query.inviteStatistics(days = 30 ≤ 366): InviteStatistics!    # daily is every UTC day of the window, zeros included
# Mutation.issueInviteCodes(input: { count ≤ 1000, grantMicros ≤ $10,000, campaign (slug), maxRedemptions = 1,
#   expiresAt?, note? }): IssuedInviteCodes!                     # { campaign, grantMicros, expiresAt, codes { id code url } }
# Mutation.withdrawInviteCode(id: ID!): InviteWithdrawal!        # unspent only, by row id — the code never travels back
#
# BOOTSTRAP is derived, not stored: `/auth/bootstrap` only ever creates an account
# under `auth.bootstrapEmail`, so it is the account carrying that address — by
# address and not by position, which a deployment import would hide (SUP-309).
# Codes are answered in full (issuing them is the section's job); the console
# masks them until revealed, and no resolver logs one.

# ---------- who holds a credential (SUP-454) — session + admin ----------

type ApiKeyPopulation {
  keys: Int!  liveKeys: Int!  accountsHoldingLiveKey: Int!  liveKeysWithoutAccount: Int!
}
# Query.adminApiKeyPopulation: ApiKeyPopulation!   # takes no arguments; deployment-wide
#
# The operator-side read of API-key population. `apiKeys(workspaceId)` calls
# `requireMembership`, so an administrator asking about a workspace they are not a
# member of gets 403 — which is why the SUP-434 rebuild voided eight accounts'
# keys and stayed invisible for a week, with the credit ledger the only trace. Who
# holds what is `AdminSignUp.apiKeys` on the account list; this is the total those
# pages cannot be summed into, because a key in a shared workspace belongs to every
# member of it.
#
# `accountsHoldingLiveKey` is exactly `adminSignUps(holdsLiveApiKey: true).totalCount`
# with no other filter applied — both join `user` — so an operator reads the number
# and then pages the same people. `liveKeysWithoutAccount` is what the list cannot
# speak for: a live key whose workspace has no member resolving to a `user` row.
#
# No code path produces that orphan today: account deletion is not wired, and the
# import refuses a bundle whose memberships name accounts it does not carry. The
# field is justified by the schema, not by a producer — `user` belongs to Better
# Auth, so `workspace_members` carries no foreign key to it and nothing in the
# database prevents the shape. The day anything removes a `user` row, the number
# and the page it promises to match must still reconcile, and this is what makes
# them. Normally zero, and the one number on this surface an operator cannot act
# on.
#
# "Live" is "would authenticate right now": not revoked, and not past `expiresAt`
# — the two conditions `/v1` refuses on. Deliberately stricter than
# `ApiKeyService.countLive`, which looks only at `revokedAt` because the
# `api_key_created` event asks how many keys a workspace has made.
#
# Every count here is of keys a *person* created: `purpose IS NULL`. The console's
# own chat credential is left out, so `keys` is not the row count of `api_keys`
# and deliberately differs from the export bundle's `counts.apiKeys` (SUP-445),
# which carries what is in the table because that is what it has to restore.
# Nobody re-issues a chat key — the Chat screen rotates its own — and counting it
# would put a member who once opened Chat on the announce list, and leave every
# chat session the deployment ever served in `total` for good.
#
# Counts and one timestamp, never key material — not a secret, not a hash, not
# even a prefix: the questions are "how many" and "who must re-issue", and neither
# needs anything that identifies a credential. `adminSignUps(holdsLiveApiKey: true)`
# answers both at once: the page names who, and its `totalCount` is the size.

# ---------- the second grant, for feedback ----------

type FeedbackGrant {                    # the viewer's second credit, or null
  creditTransactionId: ID!              # the `grant` ledger row it wrote
  grantMicros: String!
  appliedAt: DateTime!
}

enum FeedbackIneligibleReason { disabled no_first_grant already_granted balance_healthy no_usage }

type FeedbackOffer {
  eligible: Boolean!
  reason: FeedbackIneligibleReason      # null when eligible
  grantMicros: String!
  formUrl: String                       # null unless eligible; carries a token good for minutes
  granted: FeedbackGrant
}

# Query.feedbackOffer: FeedbackOffer!   # session; takes no arguments on purpose
#
# Eligibility is the server's answer, never the browser's arithmetic: the console
# has the balance in hand and could guess, but a grant a tab can decide is a grant
# anyone can decide. Reading this query is what mints the token in `formUrl`, so it
# is scoped to the session and names no account of its own.
#
# There is no mutation here either. The grant is applied by the signed webhook and
# nowhere else (`POST /v1/webhooks/typeform`).

# ---------- preferences ----------
type UserPreferences {
  archiveEvidence: Boolean!, evidenceRetentionDays: Int!, notifyOnMeasurementChange: Boolean!
  desktopNotifications: Boolean!, emailReceipts: Boolean!
}
input UpdatePreferencesInput { archiveEvidence: Boolean, evidenceRetentionDays: Int, notifyOnMeasurementChange: Boolean, desktopNotifications: Boolean, emailReceipts: Boolean }
type EvidenceExport { url: String!, expiresAt: DateTime! }
extend type Mutation {
  updatePreferences(input: UpdatePreferencesInput!): UserPreferences!
  exportEvidence(workspaceId: ID!, from: DateTime!, to: DateTime!): EvidenceExport!   # zip of bundles referenced by generations in the period
  updateProfile(name: String): User!
  deleteAccount: Boolean!
}

# ---------- connections (Relay-style, cursor = opaque) ----------
type PageInfo { hasNextPage: Boolean!, endCursor: String }
type GenerationConnection { edges: [GenerationEdge!]!, pageInfo: PageInfo!, totalCount: Int! }
type GenerationEdge { cursor: String!, node: Generation! }
type EvidenceSnapshotConnection { edges: [EvidenceSnapshotEdge!]!, pageInfo: PageInfo! }
type EvidenceSnapshotEdge { cursor: String!, node: EvidenceSnapshot! }
type CreditTransactionConnection { edges: [CreditTransactionEdge!]!, pageInfo: PageInfo!, totalCount: Int! }
type CreditTransactionEdge { cursor: String!, node: CreditTransaction! }
```

## As shipped (SUP-75)

Activity, Logs, Credits and Preferences are implemented; the deltas from the SDL above are deliberate
and small:

- **Money fields** are `String` named `…Micros` (see above), and `Bucket`/`GenerationSortField` /
  `SortDirection` are enums on the query rather than free strings.
- **Cross-type references are ids plus a resolved name** — `Generation.modelId` + `modelName`,
  `KeyUsage.apiKeyId` + `name`, `ModelUsage.modelId` + `name` — because the `Model`, `Endpoint` and
  `ApiKey` object types land with SUP-73/SUP-74. Adding the object field later is additive; a name is
  what the Logs and Activity tables render today.
- **`creditBalance(workspaceId)`** replaces reading `workspace.balance`: the Credits screen also needs
  `spendable`, `minTopUpMicros`, `maxTopUpMicros`, `purchasesAvailable` and the automatic top-up settings,
  and one query is one round trip. `purchasesAvailable` is false on a deployment that sells no credit, and
  the screen hides its buy panel rather than offering a button that can only fail (SUP-167).
- **Mutations take one input object** (`createCheckout(input:)`, `setAutoTopUp(input:)`) so the workspace
  id and the payload travel together — that pair is what the membership check reads.
- **`generations` gains `sort:`**, and `usageByModel` an optional `limit:` (which is the "top models by
  spend" list).
- **`activitySummary`/`activitySeries` also return `coveredRequests` and `coverableRequests`**, so a
  client can render the ratio with both of its own halves and without a second query — and
  `evidenceCoverage` is **nullable**. `coverableRequests` is the denominator: generations this
  deployment's own endpoints served. An external-endpoint generation counts in `requests`, tokens and
  spend, and in neither half of the ratio (ADR-008 §4) — it has no bundle of ours to have been covered
  by, and the router verified that upstream itself, which is reported in the other vocabulary. So a
  window with no coverable request has **no ratio** (`null`), never `0`: pairing `coveredRequests` with
  `requests` is what made the console tell a production account "0 of 34 generations were served with
  published evidence" about 34 generations each carrying a verified endpoint's digest (SUP-421).
- **Downloads are REST, not GraphQL**, because a download is a browser navigation with a filename and a
  content type:
  - `GET /activity/generations.csv?workspaceId=&from=&to=&modelIds=&apiKeyIds=&status=` — session
    cookie, same filters as `generations`, oldest first;
  - `GET /admin/invite-codes/export.csv?campaign=&status=` — session cookie + `auth.adminEmails`; the
    Codes tab as a file, same two filters (`status` lower-case), full code values. Its counterpart
    `POST /admin/invite-codes/import[?apply=true&expect=<sha256>]` takes that file as a `text/csv` body
    and answers a JSON report; see `router.md`, "Moving codes between deployments" (SUP-272);
  - `GET /exports/evidence.zip?token=…` — the link `exportEvidence` mints. Signed with `auth.secret` and
    valid for 15 minutes, because the point of the export is that it can be handed to an auditor who has
    no console session. Membership is re-checked when the link is followed. The archive holds
    `manifest.json` plus `snapshots/<id>/{bundle.json,evidence.jws}` per publication, and covers **both
    origins**: a generation this deployment's own endpoint served is reached through its
    `evidenceSnapshotId`, and one an external upstream served through `(externalEndpointId,
    evidenceDigest)` — it carries no snapshot id, because there is no row to stamp when it is recorded
    (SUP-295). Each manifest entry says which with `origin: own | external`, and the manifest's `origins`
    legend says what that means for the reader: who published the document, and what matched it to the
    generations it covers — an `own` entry is this deployment's own publication, matched by the snapshot
    stamped at serve time; an `external` one is the upstream's, matched by the digest the egress leg
    observed when it verified that upstream. Neither is a verdict, which is what `note` says. Digests
    whose bundle this router never retrieved are listed under `unretrieved`, and
    `generations: { served, covered }` is what tells an empty archive apart from a quiet period.
  - `GET /admin/data/export` — the deployment export (SUP-271), a gzipped JSON document. Session cookie
    **and** `auth.adminEmails`; deliberately *not* a signed link, because this file is not for handing on.
    `Cache-Control: no-store`; `X-Export-Sha256` carries the bundle's content hash.
  - `POST /admin/data/import[?apply=true&expect=<sha256>]` — the same file as the request body,
    `Content-Type: application/gzip`. Without `apply` it is a dry run and writes nothing; with it,
    `expect` must be the `contentSha256` the dry run reported. Answers an `ImportReport` (`applied`, `ok`,
    `refusals[]`, per-section `inBundle` / `toCreate` / `alreadyPresent` / `conflicts[]`, `notes[]`) with
    200 whether or not the bundle can be taken, and 400 for a file that is not a readable export. The
    format and the rules are in `docs/router.md`, *Moving a deployment's data across a redeploy*.
- **`updateProfile` and `deleteAccount`** are not implemented yet; they are account lifecycle rather than
  preferences.

Aggregates are computed in SQL over `generations` on every request. `activity_rollups` stays unwritten
until there is a workspace whose log is too large to scan: one source of truth is cheaper to keep correct
than a cache two screens can disagree with, and every query here is a prefix of
`IDX_generations_workspaceId_createdAt`.

Screen → operations: **Overview** `activitySummary + endpoints`; **Models** `models + endpoints`;
**Evidence modal** `endpoint.latestEvidence` / `evidenceSnapshots` + `refreshEvidence`; **API Keys**
`apiKeys` + mutations; **Activity** `activitySummary/activitySeries/topKeys/usageByModel`; **Logs**
`generations`; **Credits** `workspace.balance + creditTransactions + createCheckout + setAutoTopUp`;
**Profile** `viewer + activitySeries + usageByModel + signedResponseDays`; **Preferences**
`viewer.preferences + updatePreferences + exportEvidence`.

## As shipped (SUP-76)

SUP-76 consolidated the console API, emitted the schema and pointed the UI's codegen at it. On top of the
SUP-75 deltas above, these are the differences between this document's outline and the committed
`schema.graphql`:

- **`me`, not `viewer`, and no top-level `workspaces`/`workspace`.** The root field has been `me` since
  SUP-70 and every suite is written against it; renaming it would churn the whole API for a synonym.
  Memberships hang off it (`me { workspaces { … } }`) — the console needs identity and workspaces in the
  same round trip, and a second root field would be a second way to ask one question.
- **`User.avatarUrl`** (the contract's name) over Better Auth's `image`, and **`Workspace.balanceMicros`**
  over `balance`, keeping the `…Micros` rule that every money field follows.
- **`WorkspaceRole` is a real enum** (`OWNER` / `MEMBER`) rather than a string of the stored lower-case
  value, so a client cannot compare it against the wrong casing.
- **`User.preferences` replaces the top-level `preferences` query.** The Preferences screen loads in one
  query, and a setting has exactly one place it can be read from. `updatePreferences` stays a mutation.
- **`updateProfile(input: UpdateProfileInput!)`** takes an input object, like every other mutation here,
  and rejects a blank name. **`deleteAccount` is still not implemented**: deleting an account has to decide
  what happens to an append-only credits ledger and to generations other rows reference, and no ADR covers
  that yet.
- **`models` and `model` are the only public operations.** A router that meters LLM traffic has to be able
  to advertise its catalogue and its prices before anyone signs up. A signed-in caller gets their own
  `tokensRouted30d` on the same query; an anonymous one gets `0`, because there is no workspace to
  attribute usage to.
- **`signInOptions`** — new (SUP-95), and public, like `models`. Which sign-in paths this deployment
  offers: `emailCode` with `emailCodeLength` (SUP-269 — a one-time code mailed to the address, which is
  how accounts sign in and how they are created), `magicLink`, `github`, `google`, `bootstrap` and
  `adminRecovery`. The console asks before it has a session, so it can render only the paths that can
  work — a deployment with no OAuth app and no mailer would otherwise show two buttons and a form that all
  end in an error. `bootstrap` and `adminRecovery` are the two that are not configuration alone:
  `bootstrap` is true while `auth.bootstrapToken` is set *and* the deployment has no user, and
  `adminRecovery` while it is set and the account it created exists — the two states in which
  `POST /auth/bootstrap` does something. The token itself is never reported. `password`,
  `passwordMinLength`, `me.hasPassword` and the `setPassword` mutation were removed with password sign-in
  (SUP-269): there is nothing left for them to describe. `supportEmail` (SUP-556) is `mail.replyTo`, null
  where the deployment configured none: not a sign-in path but the thing to offer when none can work, since
  an address the provider has suppressed can never be mailed a code again and the person holding it has no
  other way to reach the operator.
- **`signInMailState(email)`** — new (SUP-551), and public for the same reason: the code-entry screen asks
  it before there is a session. `state` is `UNKNOWN` | `REJECTING` | `DELAYED` | `DELIVERING`, from what
  the mail provider reported after it accepted the message, and only `REJECTING` changes what the screen
  says — for an address on the provider's suppression list every clause of "check spam, a new code may be
  slow" is false. **Not an account-existence oracle**: the answer is about the mailbox, an address with an
  account and one without answer identically, and the same fact is obtainable by anyone who mails the
  address and reads the refusal. It spends `mail.stateLookupsPerMinute` per source address, which is what
  stops it being walked down a list of addresses.
- **`gatekeeperRelease`** — new, and the Gatekeeper screen's only query. Version, notes URL, checksum
  manifest and one `GatekeeperDownload` per platform, read from GitHub Releases and cached
  (`gatekeeper.*` in the router config). `stale: true` means GitHub could not be reached and these are the
  last known links. It describes a published artefact: there is no registration, instance list or status,
  because the router never learns that a gatekeeper verified anything (ADR-002).

### Error codes

A GraphQL response is `200` whatever happened, so `extensions.code` is what a client branches on. Nest
exceptions are mapped in one place (`src/app/api/graphql/errors.ts`):

| status | `extensions.code` |
| --- | --- |
| 400 / 422 | `BAD_USER_INPUT` |
| 401 | `UNAUTHENTICATED` |
| 402 | `PAYMENT_REQUIRED` |
| 403 | `FORBIDDEN` |
| 404 | `NOT_FOUND` |
| 409 | `CONFLICT` |
| 429 | `TOO_MANY_REQUESTS` |
| 503 | `SERVICE_UNAVAILABLE` |
| anything else | `INTERNAL_SERVER_ERROR` |

`extensions.status` carries the HTTP status alongside it. Apollo's own pre-resolution codes
(`GRAPHQL_VALIDATION_FAILED`, `GRAPHQL_PARSE_FAILED`, …) are kept as they are. With
`graphql.introspection` off — the production default — an `INTERNAL_SERVER_ERROR` loses its message and
its stack trace.

**`extensions.fields`** is present when the global `ValidationPipe` refused the input: a map of the
input property to the first constraint message about it, e.g.
`{ "spendLimitMicros": "spendLimitMicros must match /^\\d{1,15}$/ regular expression" }`. The error's
`message` carries the same messages joined. Both exist because neither used to (SUP-295): the array the
pipe produces lives inside `extensions.originalError`, which production deletes, and
`HttpException.message` for a response object is the literal string *"Bad Request Exception"* — so a
console could not say which field it had got wrong. A client shows each message under the input it
names; a property the client does not render is one it should report outright instead.

`503` is mapped because one refusal is policy rather than a fault (SUP-171): on a deployment with
`billing.provider: disabled`, `createCheckout` answers `SERVICE_UNAVAILABLE` with *"Buying credits is
switched off on this deployment."* — a sentence a client may quote. It was the only 5xx the router raises
deliberately, and while it was unmapped the console saw `INTERNAL_SERVER_ERROR` / *"Internal server
error."* and could not tell a deliberate refusal from an outage.

### Screen → operations, as shipped

**Sign in** `signInOptions` + `signInMailState` (both public); **Overview** `activitySummary + endpoints + creditBalance`; **Models**
`models` (public) `+ endpoints`;
**Evidence modal** `endpoint.latestEvidence` / `evidenceSnapshots` / `evidenceDigestHistory` +
`refreshEvidence`; **API Keys** `apiKeys` + `createApiKey` / `updateApiKey` / `revokeApiKey`; **Activity**
`activitySummary` / `activitySeries` / `topKeys` / `usageByModel`; **Logs** `generations` (+ the CSV
download); **Credits** `creditBalance` / `creditTransactions` / `createCheckout` / `setAutoTopUp`;
**Gatekeeper** `gatekeeperRelease`; **Chat** `chatSettings` (public) `+ models` `+ chatThreads` / `chatThread` `+ chatCredential` / `createChatThread` / `setChatThreadModel` / `appendChatMessage` / `deleteChatThread`; **Profile** `me` (with `createdAt`) `+ activitySeries` /
`usageByModel` / `signedResponseDays` + `updateProfile`; **Preferences** `me { preferences }` +
`updatePreferences` / `exportEvidence`;
**Admin — external endpoints** `externalEndpoints` / `externalEndpoint` / `discoverExternalModels` `+
registerExternalEndpoint` / `updateExternalEndpoint` / `setExternalEndpointEnabled` / `rotateExternalEndpointKey`;
**Admin — trust list** `trustedMeasurements` `+ addTrustedMeasurement` / `updateTrustedMeasurement` /
`removeTrustedMeasurement`.

The two Admin reads are session-scoped and the mutations are not: every screen in the nav is reachable
by any signed-in member, and the Admin entry is reachable by one in `auth.adminEmails` — `me { isAdmin }`
is what the browser gates it on. The reads being wider than the nav entry is deliberate (ruling 3, ADR-008
§7), and the API is where it is enforced; the nav is sidebar hygiene.

## As shipped (SUP-180) — the console chat

Two operations, and deliberately nothing else. The chat's messages do not cross this schema: they go to
`POST /v1/chat/completions` with the key `chatCredential` mints, like any other client (ADR-007).

```graphql
enum ChatHistoryStorage { BROWSER_LOCAL ATTESTED_SERVER }

type ChatSettings {
  enabled: Boolean!
  maxMessageChars: Int!
  maxThreads: Int!
  maxMessagesPerThread: Int!
  historyStorage: ChatHistoryStorage!
  chatModelIds: [String!]!
}

type ChatCredential {
  apiKeyId: ID!
  secret: String!
  expiresAt: DateTime!
  baseUrl: String!
  modelScope: [String!]!
}

type ChatMessage {
  id: ID!
  role: ChatRole!
  "The one documented exception to \"no request content is stored\" (ADR-007 §4)."
  content: String!
  "The gateway's refusal for a turn that ended badly. A failed turn stays in the transcript."
  error: String
  createdAt: DateTime!
}

type ChatThread {
  id: ID!
  title: String!
  modelId: String!
  createdAt: DateTime!
  updatedAt: DateTime!
  "Oldest first. Empty on the thread list, which asks for titles only."
  messages: [ChatMessage!]!
}

extend type Query {
  "Public: the screen needs the limits before a session exists, and none of them is a fact about a viewer."
  chatSettings: ChatSettings!
  "This member's conversations in the workspace, most recently used first."
  chatThreads(workspaceId: ID!): [ChatThread!]!
  chatThread(workspaceId: ID!, threadId: ID!): ChatThread!
}

extend type Mutation {
  "Rotates: this user's own live console_chat key in the workspace is revoked first, and no one else's."
  chatCredential(input: ChatCredentialInput!): ChatCredential!

  createChatThread(input: CreateChatThreadInput!): ChatThread!
  setChatThreadModel(input: CreateChatThreadInput!, threadId: ID!): ChatThread!
  "Records a turn that has already happened. This does not call a model."
  appendChatMessage(input: AppendChatMessageInput!): ChatMessage!
  deleteChatThread(workspaceId: ID!, threadId: ID!): Boolean!
}
```

`historyStorage` exists so the console does not decide for itself what it may promise. Every deployment
now answers `ATTESTED_SERVER`: threads live in `chat_threads` / `chat_messages` inside the attested
boundary, encrypted at rest by the in-TEE LUKS disk. That value licenses a *confidentiality* claim and
emphatically not a durability one — the state disk is ephemeral by design, the durability work was
deferred and the risk accepted (2026-09-30), and every surface that mentions storage says so in the same
breath. `BROWSER_LOCAL` stays in the enum as the honest answer for a deployment with no such storage.

**There is no `sendMessage`, and there will not be.** `appendChatMessage` *records* a turn that has
already happened; the browser calls the model itself over `/v1/chat/completions`. That is what keeps the
metering invariant intact: a mutation that called a model would be a second inference path and would put
prompt text on the surface `generations` is guarded to keep clean. The console calls it twice per
exchange — the question when it is sent, the answer when the stream settles — so a tab that dies
mid-answer leaves the question in the transcript rather than losing the turn.

`maxMessageChars` is enforced on the way in, and not identically for the two roles (SUP-187). A `USER`
turn over the ceiling is refused — the console stores the question before it calls a model, so that
refusal costs nothing. An `ASSISTANT` turn over the ceiling has already been streamed and metered, so it
is stored cut to the ceiling with the cut recorded in `error`; the console drops errored turns from the
next prompt, so a shortened answer is never replayed as though it were whole.

**A corollary worth stating plainly: a client can store an `ASSISTANT` turn the model never produced.**
That follows from recording rather than attesting, and it is by design. The router does not witness the
exchange — that is the whole point of the browser calling `/v1` itself — so it cannot distinguish a
model's answer from a string the caller typed. The reason this costs nothing is who can read the result:
a transcript is scoped to `(workspace, member)`, so the only person a forged turn can mislead is the
person who wrote it. Nothing downstream treats these rows as evidence of anything — they are not
metering, not billing, not attestation, and never leave the boundary. If a surface ever wants a
transcript it can *trust*, the metering record (`generations`) is the witnessed one, and it deliberately
holds no content.

`chatCredential` is a real `/v1` credential reaching a browser, so it is scoped to the chat-capable
catalogue and expires in `chat.credentialTtl` (default 2 h). It is never returned twice: asking again
mints a new key and revokes the previous one, because the plaintext of that one was shown once.

Rotation is narrowed to `(workspaceId, createdByUserId)`. A workspace has members, and revoking every
`console_chat` key in it would mean one member opening the chat breaking the tab another member has
open until their cached secret expired. Clients should still treat a `401` of code `api_key_revoked`,
`api_key_expired` or `invalid_api_key` as "mint again and retry once" — that is what the console does,
and it is the only reason a caller needs to read those codes.

## As shipped (SUP-225, SUP-226) — the admin section

The external-endpoint control plane (ADR-008 §7), split across two issues that code against this
block and nothing else: **SUP-225** implemented the resolvers in router-api, **SUP-226** the console
screens. Both have landed, so the SDL below is now in the committed
[`apps/router-api/schema.graphql`](../../apps/router-api/schema.graphql) and that file is what
router-ui's codegen reads. The overlay the console was built against while the resolvers were in
flight is gone with it; `apps/router-ui/src/components/admin/schema-contract.spec.ts` keeps the two
guards that are about the schema rather than about the overlay — the external vocabulary never
collapses into the own-endpoint one, and nothing readable can carry the upstream key (threat T15).
A contract change still lands **here first**, and both sides follow — and since SUP-237 that rule is
enforced rather than asked: CI fails any pull request whose `schema.graphql` does not satisfy this
block.

Three decisions in this block are worth reading before the SDL:

1. **The vocabulary names the verifying party.** ADR-002 keeps *published / fresh / stale* for the
   router's own endpoints because it never verifies itself. An external upstream is the mirror case —
   there is a verifier, and it is this router — so the enum says `VERIFIED_BY_THIS_ROUTER` /
   `DENIED_BY_THIS_ROUTER` and never a bare `verified` (ADR-008 §1).
2. **`ExternalEndpointEvidence` is what a pinned digest stands for** (SUP-221 ruling 1, as amended by
   SUP-252). Admission was first the measurement check alone, which admits a *cloud* and cannot see
   which deployment on it answered (threat T13); it is now two-factor — the measurement *and* the
   evidence digest an admin pinned for the endpoint — and this summary is what the admin reads before
   pinning. The console renders the upstream's workloads and image digests for every registered
   endpoint, before every approval and on every change — `ExternalEndpointEvent.evidence` is what makes
   "on every change" a field rather than a convention. See [As shipped (SUP-252)](#as-shipped-sup-252--two-factor-endpoint-trust).
3. **The two reads are session-scoped, not admin-scoped** (ruling 3, ADR-008 §7). A non-admin gets the
   same rows with `apiKeyPrefix` and `upstreamModel` null; every mutation is `AdminGuard`. The nav
   entry is admin-only, which is sidebar hygiene and not the access control.

`me { isAdmin }` is new and is the only thing the browser gates on. The connection-link fast path the
register dialog accepts has its own contract: [`connection-link.md`](./connection-link.md), with
shared vectors in [`connection-link-vectors.json`](./connection-link-vectors.json).

```graphql
"""
Where an external upstream stands with the verification *this router* performed.

Deliberately not the own-endpoint vocabulary (`EvidenceState`: published / stale
/ not published). That one is a statement about publication because the router
never verifies itself (ADR-002); here there *is* a verifying party, so every
value names it (ADR-008 §1).
"""
enum ExternalEndpointStatus {
  """
  Registered, no verdict read back yet. Serves nothing (ADR-008 §8).
  """
  PENDING
  VERIFIED_BY_THIS_ROUTER
  DENIED_BY_THIS_ROUTER
  """
  The operator's own switch — not a verdict.
  """
  DISABLED
}

"""
Which anchor vouched for the measurement the verdict saw (SUP-139).
"""
enum MeasurementSource {
  REGISTRY
  OPERATOR_PINNED
}

"""
The timeline's events. `VERIFIED_BY_THIS_ROUTER` / `DENIED_BY_THIS_ROUTER` rather
than a bare `VERIFIED` / `DENIED` for the same reason as `ExternalEndpointStatus`:
the vocabulary rule is absolute, and a timeline entry is exactly where a reader
would otherwise lose track of who reached the verdict.
"""
enum ExternalEndpointEventKind {
  REGISTERED
  VERIFIED_BY_THIS_ROUTER
  DENIED_BY_THIS_ROUTER
  DIGEST_CHANGED
  MEASUREMENT_CHANGED
  DISABLED
  KEY_ROTATED
}

"""
One Kubernetes workload of the upstream's canonical snapshot.
"""
type EvidenceWorkload {
  kind: String!
  name: String!
  namespace: String
  containers: [String!]!
}

"""
What a cloud-level admission actually let in: the upstream's workloads and image
digests. Informational, never gating (SUP-221 ruling 1) — admission is the
measurement check in ADR-008 §3 and nothing here.
"""
type ExternalEndpointEvidence {
  snapshotId: ID!
  fetchedAt: DateTime!
  issuedAt: DateTime!
  evidenceDigest: String!
  evidenceDigestHex: String!
  certFingerprint: String!
  certFingerprintHex: String!
  quoteFormat: String
  """
  Enclave image digests from the upstream's canonical snapshot.
  """
  containerImages: [String!]!
  workloads: [EvidenceWorkload!]!
  measurements: [Measurement!]!
}

"""
One entry of an external endpoint's verdict timeline. History, never input: a
past `VERIFIED_BY_THIS_ROUTER` is not current trust (ADR-008 §8).
"""
type ExternalEndpointEvent {
  id: ID!
  at: DateTime!
  kind: ExternalEndpointEventKind!
  """
  ADR-003 §1 pipeline stage of a refusal: fetch, cert-chain, untrusted-root, jws, tls-fingerprint, policy.
  """
  stage: String
  reason: String
  measurement: String
  evidenceDigest: String
  """
  `evidenceDigest` as 64 hex characters — the spelling every screen shows (SUP-115).
  """
  evidenceDigestHex: String
  """
  The evidence summary in force at this event, so ruling 1's "at registration and
  on every change" is literally what the timeline renders. Null when no snapshot
  was stored for it.
  """
  evidence: ExternalEndpointEvidence
}

type ExternalEndpointModel {
  id: ID!
  name: String!
  """
  The name the upstream knows it by. Admin only — null for a non-admin reader.
  """
  upstreamModel: String
  contextLength: Int!
  pricing: Pricing!
  """
  The declared routes of the upstream — the editable value, not the wider list
  `Model.capabilities` reports (SUP-450).
  """
  capabilities: [RouteCapability!]!
}

"""
A model endpoint in another deployment, registered at runtime by an admin and
attested by this router before any prompt is proxied (ADR-008).
"""
type ExternalEndpoint {
  id: ID!
  """
  Immutable after registration: it is also the sidecar's endpoint key.
  """
  name: String!
  baseUrl: String!
  hostname: String!
  enabled: Boolean!
  status: ExternalEndpointStatus!
  lastCheckedAt: DateTime
  lastStage: String
  lastReason: String
  """
  Normalised mrEnclave hex of the upstream cloud's root, as the verdict observed it.
  """
  measurementSeen: String
  measurementSource: MeasurementSource
  evidenceDigestSeen: String
  """
  The TLS leaf egress is pinned to; no CA bundle is consulted.
  """
  pinnedCertFingerprint: String
  """
  Leading characters of the upstream API key, so the console can identify a
  credential it can never read. Admin only — null for a non-admin reader.
  """
  apiKeyPrefix: String
  models: [ExternalEndpointModel!]!
  """
  Most recent first.
  """
  events: [ExternalEndpointEvent!]!
  latestEvidence: ExternalEndpointEvidence
  createdAt: DateTime!
  updatedAt: DateTime!
}

"""
One VM launch measurement this deployment accepts for an external upstream — the
admin trust list, and the sole authority on admission (ADR-008 §3).
"""
type TrustedMeasurement {
  id: ID!
  measurement: String!
  note: String
  addedByEmail: String
  addedAt: DateTime!
  """
  Registered endpoints this row currently admits — what removing it would drop.
  Computed from the measurement each endpoint's last verdict saw, so it is a
  statement about the last check and not a promise about the next one.
  """
  admits: Int!
}

input ExternalModelInput {
  id: String!
  name: String!
  upstreamModel: String!
  """
  `0` for a TRANSCRIPTION-only model, which has no text window — `GET /v1/models`
  then reports its `context_length` as null (SUP-1128).
  """
  contextLength: Int!
  promptPer1mMicros: String!
  completionPer1mMicros: String!
  """
  Micro-USD per *second* of audio, for a model whose capabilities include
  TRANSCRIPTION. Defaults to `"0"` (SUP-1128).
  """
  audioPerSecondMicros: String
  """
  Which routes the upstream serves itself; defaults to `[CHAT]`. Add
  `COMPLETIONS` when it serves the legacy route natively, which forwards that
  route verbatim instead of translating it (SUP-450). `TRANSCRIPTION` is the
  audio route, metered per second — set `audioPerSecondMicros` with it.
  """
  capabilities: [RouteCapability!]
}

input RegisterExternalEndpointInput {
  name: String!
  baseUrl: String!
  """
  The upstream's ordinary LLM API key (decision 3). Write-only: no read path returns it.
  """
  apiKey: String!
  models: [ExternalModelInput!]!
}

"""
`name` is absent on purpose — see `ExternalEndpoint.name`.
"""
input UpdateExternalEndpointInput {
  baseUrl: String
  models: [ExternalModelInput!]
}

input SetExternalEndpointEnabledInput {
  enabled: Boolean!
}

input RotateExternalEndpointKeyInput {
  apiKey: String!
}

input AddTrustedMeasurementInput {
  measurement: String!
  note: String
}

extend type User {
  """
  Whether this account is in `auth.adminEmails`. Nothing in the browser could
  know before (`viewer.model.ts`), so the admin nav entry had nothing to gate on.
  """
  isAdmin: Boolean!
}

extend type Query {
  """
  Session, not admin: an operator curating external capacity in secret is the
  configuration this product should make impossible to sell as confidential
  (ADR-008 §7, ruling 3). A non-admin reader gets the same rows with
  `apiKeyPrefix` and `upstreamModel` null.
  """
  externalEndpoints: [ExternalEndpoint!]!
  externalEndpoint(id: ID!): ExternalEndpoint
  """
  Session, not admin — same reason.
  """
  trustedMeasurements: [TrustedMeasurement!]!
}

extend type Mutation {
  registerExternalEndpoint(input: RegisterExternalEndpointInput!): ExternalEndpoint!
  updateExternalEndpoint(id: ID!, input: UpdateExternalEndpointInput!): ExternalEndpoint!
  setExternalEndpointEnabled(id: ID!, input: SetExternalEndpointEnabledInput!): ExternalEndpoint!
  rotateExternalEndpointKey(id: ID!, input: RotateExternalEndpointKeyInput!): ExternalEndpoint!
  addTrustedMeasurement(input: AddTrustedMeasurementInput!): TrustedMeasurement!
  """
  Takes effect on the next check, and drops every endpoint it was admitting.
  """
  removeTrustedMeasurement(id: ID!): Boolean!
}
```

## As shipped (SUP-252) — two-factor endpoint trust

Denis's design change superseding ADR-008 §10 ruling 1: an external endpoint is
`VERIFIED_BY_THIS_ROUTER` only while its cloud's launch measurement is on the trust list **and** the
evidence digest it publishes equals the one an admin pinned for it. The additions to the block above:

- **`ExternalEndpoint.pinnedEvidenceDigest`** (+ `…Hex`) — the approved deployment, readable by any
  signed-in user (ruling 3). Null means nothing is approved yet: the endpoint stays `PENDING` with
  `lastStage: digest-not-pinned`. **`pinnedEvidence`** is the summary behind it, for the old-vs-new
  diff. **`evidenceDigestSeenHex`** is the spelling every screen shows and copies (SUP-115).
- **`lastStage`** gains the three factor codes the sidecar reports for a built-in two-factor denial:
  `digest-not-pinned` (`PENDING` — waiting for an approval, not a refusal), `measurement-not-trusted`
  and `digest-mismatch` (both `DENIED_BY_THIS_ROUTER`; the latter is a redeploy nobody approved, and
  fails closed — models dropped, in-flight connections closed).
- **`DIGEST_PINNED`** joins the event kinds (carrying the digest approved); **`DIGEST_CHANGED`** is now
  gating — on an admitted endpoint it arrives with the denial a mismatched pin causes.
- **`latestEvidence`** is filed whenever the last report's cryptography held, admitted or refused only by
  a trust factor, so the summary exists *before* the approval it informs.
- **`pinExternalEndpointDigest`** — `AdminGuard`, one input object like every mutation here. Accepts
  `sha256:<hex>` or `sha256/<base64url>`, stores the canonical form, replaces any earlier pin (approving
  a redeploy is this call with the new digest), records `DIGEST_PINNED`, writes a WARN naming the
  operator, and re-renders the sidecar config so the endpoint is re-checked at once.

```graphql
enum ExternalEndpointEventKind {
  # …as above, plus:
  DIGEST_PINNED
}

extend type ExternalEndpoint {
  evidenceDigestSeenHex: String
  pinnedEvidenceDigest: String
  pinnedEvidenceDigestHex: String
  pinnedEvidence: ExternalEndpointEvidence
}

input PinExternalEndpointDigestInput {
  evidenceDigest: String!
}

extend type Mutation {
  pinExternalEndpointDigest(id: ID!, input: PinExternalEndpointDigestInput!): ExternalEndpoint!
}
```

The console's dossier (`apps/router-ui/src/components/admin/trust-factors.tsx`) is the
TOFU-with-approval loop: *Measurement seen* with the registry-signed badge and "Add to trust list"
(`addTrustedMeasurement`), *Digest seen* with "Pin this digest"; after a redeploy, the approved and the
new digest with the evidence diff and "Approve new digest". The register dialog shows the same two
approvals in the stage that waits for them.

## As shipped (SUP-435) — an edit can carry the approval it would otherwise drop

Re-pointing an endpoint withdraws its pin, which is SUP-252 being fail-closed: the approval was of
the deployment that answered at the old URL. What it was missing is a way to say otherwise, and any
trace of having happened. `UpdateExternalEndpointInput` carried `baseUrl` and `models` only, so the
one mutation an operator reaches for to correct an upstream URL left the endpoint `PENDING` /
`digest-not-pinned` with every model on it answering 503 until someone pinned the same digest again
— on production, 28 minutes of it, and nothing in the response or the timeline said the approval had
gone.

- **`UpdateExternalEndpointInput.evidenceDigest`** — optional, the same value and spellings
  `pinExternalEndpointDigest` takes. Stating it makes the edit and the approval one write, so a
  re-point does not pass through an unapproved endpoint; it also pins on an edit that re-points
  nothing, which is `pinExternalEndpointDigest` reached from inside an edit. Omitting it says nothing
  about the pin: the approval survives an edit that leaves `baseUrl` alone, and a re-point still
  withdraws it. A digest the parser refuses fails the whole mutation before any of it is written.
- **`DIGEST_UNPINNED`** joins the event kinds — an approval an edit withdrew, carrying the digest that
  is no longer approved and the reason (which URL it was re-pointed to from where). The withdrawal is
  also a WARN naming the endpoint, the digest and both URLs, because the mutation itself answers with
  the row it wrote and the refusal only arrives at the next check. An approval *carried* records
  `DIGEST_PINNED` as a pin always does, and re-sending the digest the endpoint already holds records
  nothing: it approves nothing new.

```graphql
enum ExternalEndpointEventKind {
  # …as above, plus:
  DIGEST_UNPINNED
}

input UpdateExternalEndpointInput {
  # …as above, plus:
  evidenceDigest: String
}
```

## As shipped (SUP-249) — model discovery, attest-then-list

The register dialog's primary path is now *paste a URL and a key*, not *type every model*. The
order is the point: the endpoint is registered with `models: []` (which `RegisterExternalEndpointInput`
already allowed), the egress sidecar attests it like any other, and only once the row says
`VERIFIED_BY_THIS_ROUTER` does the API make its first request upstream — `GET /v1/models` through the
endpoint's attested, certificate-pinned loopback listener, with the stored key injected by router-api.
An endpoint that is not verified is refused with `CONFLICT` and nothing is sent; a sidecar that
withdrew its verdict in the meantime answers its fail-closed 503, which comes back as a `CONFLICT`
naming the stage and reason. The admin ticks models and sets prices; the result is registered with
the ordinary `updateExternalEndpoint`, so there is no second write path.

```graphql
"""
One model an attested upstream lists on its own GET /v1/models. Hints only — the operator chooses
the public id, the name and the prices when registering it.
"""
type DiscoveredExternalModel {
  upstreamModel: String!
  name: String
  contextLength: Int
  "Micro-USD per 1M tokens, when the upstream publishes a price (another router does)."
  promptPer1mMicros: String
  completionPer1mMicros: String
  "The public model id this endpoint already publishes it under, or null."
  registeredAs: String
}

extend type Query {
  """
  Admin, not session: the call spends the stored upstream key. Read-only — it writes no row.
  """
  discoverExternalModels(id: ID!): [DiscoveredExternalModel!]!
}
```

The hints are read leniently from the fields the upstreams we know of publish — `context_length` and
`pricing.*_per_1m_micros` (another Confidential Router), `max_model_len` (vLLM). The body is read up to
2 MB and the list capped at 100 entries: it is another operator's answer, and it does not get to size
this process's memory. A `401`/`403` is reported as a refused key, a `404`/`405` as an upstream without a
model list (the dialog offers to type the models instead), and a stored key this deployment's
`CR_API_SECRETS_KEY` can no longer open as `SERVICE_UNAVAILABLE` — not as a network failure worth retrying.
The console's picker re-reads the endpoint's published models immediately before it writes, because
`updateExternalEndpoint` replaces the set and a model another admin published meanwhile must survive. A price hint is a starting point in the form; what this router charges stays
the operator's decision (decision 4). The connection link remains the one-paste fast path; the
dialog tells the two apart by shape (`apps/router-ui/src/lib/endpoint-source.ts`).

## As shipped (SUP-227) — external models on the public catalogue

The user-facing half of ADR-008 §7. The admin section above is where an external endpoint is
*managed*; this is where its models are *offered*, and the surface it changes is the one operation
in this schema that needs no session at all.

Three decisions, and the first two are schema changes to a type that was already public.

1. **One `models` list, with `origin` as the discriminator.** An external model is listed like any
   other — a catalogue that hid them would be a price list that misstates where inference happens.
   What must never be blended is the *attestation* a row carries, so that is enforced by
   nullability rather than by convention: a `CONFIG` row has `endpoint` and no `externalUpstream`,
   an `EXTERNAL` row the reverse. There is no value of `evidenceState` to read off an external row,
   so the console cannot mix the two vocabularies even by accident (ADR-008 §1).
2. **`Model.endpoint` and `Model.tee` are nullable now.** Both were non-null before ADR-008 and
   both are facts about *this* deployment: there is no `endpoints` row for someone else's
   deployment, this router publishes no evidence for its hostname, and reads none for its hardware
   (`Model.tee` is the endpoint's `latestEvidence.tee`, SUP-260). A synthetic endpoint row would
   have carried an `evidenceState` about a hostname this deployment does not publish, which is
   exactly the blend decision 1 forbids; a relayed TEE label would have been this router asserting
   a fact it has no source for. A measurement admits a *cloud* and does not name its silicon.
3. **`Model.externalUpstream` is session-scoped, the whole field** (SUP-221 ruling 3). An anonymous
   caller gets name, price and `available` — no endpoint URLs and no verdict detail — and `null`
   rather than a populated object with nulls in it: "there is an upstream and here is nothing about
   it" is not a statement worth making, and `origin` already says the model is external.
   `available` exists so that the one fact ruling 3 does allow is a field of its own rather than
   something a reader derives from a `status` they cannot see.

`routerEndpoint` is the fourth change and the one that keeps the chat honest. The endpoint the
browser's TLS connection terminates at is always this router; for a built-in model that is also the
endpoint serving it, which is why the chat read it off the model until now. For an external model the
two come apart, so the gate reads `routerEndpoint` and the upstream's own evidence becomes a second,
separately labelled check (`ExternalInspectButton`). Verifying the upstream and unlocking the
composer on the result would gate a message on a document describing a connection the browser never
opens.

```graphql
"""
Where a listed model runs, and therefore which attestation applies to it.

CONFIG is declared in the router config and covered by the canonical snapshot a
user pins. EXTERNAL runs in another deployment, reached through this router's
attesting egress — the pin covers the verifier, not the upstream (ADR-008 §1).
"""
enum ModelOrigin {
  CONFIG
  EXTERNAL
}

"""
The deployment behind an external model, and where this router's verification of
it stands.

Deliberately smaller than `ExternalEndpoint`: no base URL, no key prefix, no
listen port. `name` is here because it is the key of the raw-bundle relay
(`GET /v1/evidence/{endpoint}`), which is how a browser reads the upstream's
published evidence and verifies it itself.
"""
type ExternalUpstream {
  id: ID!
  name: String!
  hostname: String!
  status: ExternalEndpointStatus!
  lastCheckedAt: DateTime
  measurementSeen: String
  evidenceDigestSeen: String
  """
  `evidenceDigestSeen` as 64 hex characters — the spelling every screen shows and
  copies (SUP-115); null when there is no digest or it does not parse.
  """
  evidenceDigestSeenHex: String
}

extend type Model {
  origin: ModelOrigin!
  """
  Whether this router will route to it right now. Always true for CONFIG; for
  EXTERNAL it is false unless the endpoint holds a live verdict admitting it
  (ADR-008 decision 5) — a denied upstream's models stay listed and unavailable,
  because a catalogue that dropped them would leave the external vocabulary with
  nothing to say "denied by this router" about.
  """
  available: Boolean!
  """Null for an EXTERNAL model. Read `externalUpstream` instead."""
  endpoint: Endpoint
  """Null for a CONFIG model, and null for an anonymous caller (ruling 3)."""
  externalUpstream: ExternalUpstream
  """
  The TEE the serving endpoint's published evidence names — `endpoint.latestEvidence.tee`,
  carried here so a list needs no second lookup (SUP-260). Null while nothing recognisable is
  published, and null for an EXTERNAL model: this router reads none for another deployment.
  """
  tee: String
}

extend type Query {
  """
  The endpoint this deployment publishes evidence for — the one a browser's
  connection terminates at, and therefore the one a page can verify. Public, like
  `models`: the chat's tier-1 gate needs it before the composer will open, and
  `GET /v1/evidence` already serves this deployment's own bundle unauthenticated.
  Null when this router cannot tell which of its endpoints is its own
  (`EvidenceService.ownEndpoint` refuses to guess between two).
  """
  routerEndpoint: Endpoint
}
```

A `tee:` argument on `models` excludes every external model, which is the filter being honest rather
than losing rows: it narrows on the TEE this deployment's own endpoints publish evidence from, and
this router reads none for someone else's hardware.

### Screen → operations, SUP-227

| Screen | Operations | Notes |
| --- | --- | --- |
| Models | `models` | One table. The origin badge comes from `origin`; the attestation column renders `EvidenceBadge` for a row with an `endpoint`, `ExternalAttestationBadge` for one with an `externalUpstream`, and `available` alone for an anonymous reader. The two badges share no component and no label. |
| Chat | `chatSettings`, `routerEndpoint`, `models` | `chatModelIds` contains an external model only while its endpoint holds a live admitting verdict, and is also the scope every chat credential is minted with — so the picker and the key cannot disagree. The gate runs on `routerEndpoint`; `externalUpstream` drives the second inspect panel. |

## As shipped (SUP-517) — the failure run beside the verdict

A published upstream lost the gateway route for its hostname at 2026-10-23 06:11 UTC and this router
answered `503 gatekeeper_error` / `attestation_failed` for 30 hours. Every individual behaviour was
right: the verdict flipped to `DENIED_BY_THIS_ROUTER`, the model left `/v1/models`, the public
catalogue carried `available: false`. What no surface could answer was *how long*, *how many checks*
and *did the upstream answer at all* — so a dark upstream and a registration awaiting its first
approval rendered identically, and nobody was told about either.

- **`ExternalEndpoint.liveness`** — the run behind the latest verdict, grouped rather than flattened
  because a console row reads them together: `reachability`, `notServingSince`, `lastSuccessAt`,
  `lastFailureAt`, `consecutiveFailures`, `outage`. Readable by any signed-in user, like the rest of the
  verdict (ruling 3). Every field is a projection of live verification and is reset on boot (ADR-008 §8).
- **`ExternalEndpointReachability`** — `UNREACHABLE` when the sidecar reported that the dial, the
  handshake or the read failed (`Report.unreachable`, SUP-422), `REACHABLE` when something answered and
  verification or policy refused it, `UNKNOWN` before the first check. The distinction the outage turned
  on: `UNREACHABLE` is "go look at the cloud", `REACHABLE`-and-denied is "open this drawer and approve a
  deployment". **Read from the sidecar, not inferred from the stage** — `fetch` is wider than the flag,
  and an upstream whose ingress is up while `/.well-known/swarm-evidence` 502s stops at `fetch` having
  answered. Calling that one `UNREACHABLE` would be this field's own mis-direction pointing the other way.
- **`liveness.consecutiveFailures`** counts *distinct checks*, not polls. The status poll re-reads the
  sidecar every 5 s against a re-attestation every 10 minutes, so counting readings would make the
  threshold a number of seconds wearing a different name.
- **`liveness.outage`** is whether the run has crossed `externalEndpoints.outage.afterFailures` or
  `.afterNoSuccess` and been alerted on. It is always false for an endpoint an operator disabled, and
  for one whose deployment has never been approved (`pinnedEvidenceDigest: null`) — that is a
  registration half-finished, not an upstream that went dark, and the two must not share an alarm.
- **`OUTAGE`** / **`RECOVERED`** join the event kinds, one per run in each direction. They are not
  `DENIED_BY_THIS_ROUTER` / `VERIFIED_BY_THIS_ROUTER` under another name: a denial is one check that
  refused, an `OUTAGE` is this router declaring the run of them worth waking somebody for.
- **`ExternalUpstream.notServingSince`** — the same clock on the public catalogue's reduced upstream
  type, so `available: false` on a fresh registration and `available: false` on a model that has been
  dark for a day are finally different answers. Still null for an anonymous caller, like the rest of
  `externalUpstream`.

```graphql
enum ExternalEndpointEventKind {
  # …as above, plus:
  OUTAGE
  RECOVERED
}

"""
Whether the last check got a document back, as distinct from whether this router
admitted what it got.
"""
enum ExternalEndpointReachability {
  REACHABLE
  UNREACHABLE
  UNKNOWN
}

"""
How long this upstream has been dark, and whether that has passed this router's
outage threshold. A projection of live verification, reset on boot like the
verdict itself.
"""
type ExternalEndpointLiveness {
  reachability: ExternalEndpointReachability!
  """
  Since when it has not been known to serve — a denial, an operator switching it
  back on, or this process starting. Null while it is serving.
  """
  notServingSince: DateTime
  lastSuccessAt: DateTime
  """
  Kept across a recovery, so flapping is visible on the row.
  """
  lastFailureAt: DateTime
  consecutiveFailures: Int!
  outage: Boolean!
}

extend type ExternalEndpoint {
  liveness: ExternalEndpointLiveness!
}

extend type ExternalUpstream {
  notServingSince: DateTime
}
```

The unauthenticated half of the same answer is `GET /health`'s `externalEndpoints` block
(`docs/contracts/router-api.md`), which is counts and a word — no endpoint identity, because ruling 3
holds there too.

## As shipped (SUP-535) — proving the alert reaches a human

The alert above now leaves the process by mail (`docs/router.md`, *Where an alert goes*). The one
thing an operator cannot read off configuration is whether a message actually arrives, so there is a
mutation that sends one.

```graphql
"""
What one test of the alert channel did. `delivered` is a count, not a list: the
operator asking already knows which inbox they are watching, and the addresses
an alert goes to are configuration an authenticated-but-curious reader has no
claim on.
"""
type OperatorAlertTest {
  sent: Boolean!
  delivered: Int!
  """
  Addresses the provider refused. Each one is in the container log.
  """
  failed: Int!
  """
  Why nothing was attempted, when nothing was: NO_PROVIDER or NO_RECIPIENTS.
  """
  skipped: String
}

extend type Mutation {
  """
  Restricted to auth.adminEmails. Sends past alerts.minInterval, to every
  configured recipient, with a body that says nothing is wrong.
  """
  sendOperatorAlertTest: OperatorAlertTest!
}
```

Admin-only, and logged with the name of whoever asked: it writes to every address the deployment
alerts to, which is a thing to be accountable for rather than a read. It exists because the
acceptance criterion for an alerting path is a message that *arrived*, and inducing a real outage on
a live deployment to watch the mail go out is what cost 28 minutes once already.

The unauthenticated half of the same answer is `GET /health`'s `alerts` block — a state and a count
of recipients, never an address.

## As shipped (SUP-462) — a withheld mail the operator can see

```graphql
enum MailProvider { NONE, CONSOLE, RESEND, SMTP }
enum MailState { DISABLED, UNVERIFIED, OK, FAILING }   # the transport, and only the transport
enum MailFailureReason { UNREACHABLE, AUTH_FAILED, ERROR }   # the mailer's own, never a refused recipient

type MailWithheld {                     # aggregate only; never per address
  noInvitation: Int!                    # invite-only, and the request carried no code the gate would admit
  rateLimited: Int!                     # the recipient had already had their `mailsPerAddressPerHour`
  unusedCodeType: Int!                  # a `type` this deployment does not mail — a client bug, not an outage
  lastWithheldAt: DateTime!             # the most recent withheld send — a latest occurrence, not a `since`
}

type MailDelivery {                     # auth.adminEmails only
  provider: MailProvider!
  state: MailState!
  reason: MailFailureReason             # only while FAILING
  since: DateTime                       # when `state` was established
  withheld: MailWithheld                # null until this replica has withheld something
  inviteOnly: Boolean!                  # auth.requireInviteForSignUp
}

# Query.mailDelivery: MailDelivery!     # session + admin
```

"The sign-in mail is not arriving" has three answers with three different remedies — it was sent, it
was deliberately withheld, or the transport is broken — and before this only the third was visible.
A withheld send is invisible to the *caller* by design, because an observable refusal is an
account-existence oracle ([the mail gate](../router.md#what-an-invite-only-deployment-will-not-mail)
exists to deny exactly that), and on a published cluster space, where the log cannot be read, that
made it invisible to everybody. It cost a false production incident: five `200 {"success": true}`
with nothing reaching the mail provider, read as the deployment having stopped sending.

**Why this is behind `AdminGuard` and not on `/health`.** `withheld` moves by one on each refused
request. A caller who can read the count, post an address and read it again learns whether that
address was mailed — on an invite-only deployment, whether it has an account. Aggregate counts are
safe for an operator and are not safe for a stranger, so the surface is what keeps them apart.
`/health` carries `mail.signUpGate` (`invite_only` | `open`) instead: the same fact the public
`signInOptions.inviteRequired` already reports, enough to stop the misread, and configuration rather
than an event, so it moves for nobody.

Read-only and process-local: the counters start at zero on boot and are this replica's own, the same
caveat `/health`'s `mail` block has always had. Nothing here changes the gate's admitting logic, the
send route's status code, or its body — `email-code.e2e.spec.ts` pins the withheld and the sent
response as byte-identical.
