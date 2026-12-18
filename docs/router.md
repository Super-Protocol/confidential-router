# Router

`apps/router-api` is the server side: an OpenAI-compatible gateway in front of
models running in a confidential cluster, a token meter, a credits ledger, and
the GraphQL API the console reads.

The one rule that shapes everything here: **the router does not know when,
whether, or by whom it is attested** (ADR-002). It publishes nothing about
verification, stores no verdict, and has no concept of a gatekeeper. It routes,
meters and bills; what it *can* say about evidence is "the platform had this
bundle published for this endpoint when we served your request", which is a fact
about publication, never a verdict.

- [Configuration](#configuration)
- [Models, endpoints and LiteLLM](#models-endpoints-and-litellm)
- [Evidence](#evidence)
- [Auth](#auth)
- [First sign-in on a fresh deployment](#first-sign-in-on-a-fresh-deployment)
- [Sign-in by emailed code](#sign-in-by-emailed-code)
- [Billing and Stripe](#billing-and-stripe)
- [The OpenAI-compatible surface](#the-openai-compatible-surface)
- [Running it](#running-it)

## Configuration

One YAML file, plus `CR_API_*` environment variables for anything a deployment
needs to override. Normative schema: `schemas/router-config.schema.json`; a
fully populated file: `schemas/examples/router-config.example.yaml`.

```
schema defaults → the config file → CR_API_* environment
```

`CR_API_` variables address the document with `__` as the separator:
`CR_API_DATABASE__URL`, `CR_API_SERVER__PUBLIC_BASE_URL`,
`CR_API_BACKENDS__LITELLM__BASE_URL`. The file itself expands `${VAR}` and
`${VAR:-default}`, which is how the committed dev files stay usable both on a
laptop and inside compose.

`conf/router.yaml` is the development file and is also exactly the schema
defaults — deleting it changes nothing. `conf/router.dev-seed.yaml` adds the
eight models and three endpoints of the design prototype, so the console has
something real to render without a cluster.

```yaml
version: 1

server:
  port: 3000
  host: 0.0.0.0
  publicBaseUrl: https://console.tee.swarm.cloud   # what the API builds links against
  validClientOrigins:                              # CORS + Better Auth trusted origins
    - https://console.tee.swarm.cloud
  maxInferenceRequestBytes: 8388608                # /v1 only; the console keeps 1 MiB
  maxConcurrentUploadBytes: 67108864               # audio uploads in flight at once, process-wide
  streamKeepAliveAfter: 15s                        # keep below the ingress read timeout

database:
  type: postgres                # `sqlite` for development
  url: ${CR_API_DATABASE_URL}
  migrationsRun: false          # see "Running it"
```

## Models, endpoints and LiteLLM

Three things, in one file, related by name.

**`backends.litellm`** is where every `/v1` request is forwarded. LiteLLM runs
inside the same confidential cluster, so this is plain HTTP over the cluster
network — the confidentiality boundary is the cluster, not this hop.

```yaml
backends:
  litellm:
    baseUrl: http://litellm.cr-prod.svc.cluster.local:4000
    apiKey: ${CR_API_LITELLM_KEY}     # optional; never forwarded to a client
    connectTimeout: 5s
    readTimeout: 120s
```

The two timeouts add up to the longest the router waits for a backend's response
headers, and for a non-streaming completion those headers *are* the finished
generation — so the sum has to cover a full prefill, not just a handshake. A
262 144-token prompt takes a vLLM worker about eleven seconds before it answers at
all, and a concurrent burst queues behind it; 5 s alone would abort both while the
worker was busy serving them (SUP-339). A deadline that does expire answers `504
upstream_timeout`, never `backend_unavailable` — the backend was reached.

**`transcription`** is what `POST /v1/audio/transcriptions` promises, and it is
stated in seconds of audio because that is what the route is really limited by.

```yaml
transcription:
  maxAudioSeconds: 300        # 5 minutes per request; refused above, not abandoned
  realTimeFactor: 1           # declared worst case, wall seconds per audio second
  startupAllowance: 30s       # fixed cost before the first second is decoded
```

The route is synchronous — there is no stream — so the leg timeouts above bound
the **whole decode** rather than a time to first token, and left at the chat
figure they acted as a duration ceiling nobody had declared: about 245 s of audio
on the deployment SUP-1129 measured, against an upload limit that permits 13
minutes of WAV, and reported to the caller as `504 upstream_timeout` two minutes
in. Now audio longer than `maxAudioSeconds` is refused at admission with `400
audio_too_long`, the ceiling is published as `max_audio_seconds` on every
transcription model in `GET /v1/models`, and what is admitted is given
`startupAllowance + seconds × realTimeFactor`, never less than the leg's own
timeout (SUP-1143).

These three numbers also retune the hop in front of the upstream. The egress
sidecar allows five minutes for an upstream's response headers by default, and a
synchronous transcription flushes its headers with the finished transcript — so
left alone the sidecar would give up first and answer `502` while the model was
still decoding. router-api therefore renders
`defaults.responseHeaderTimeout = startupAllowance + maxAudioSeconds × realTimeFactor`
(floored at the leg timeout) into the gatekeeper config it writes for the sidecar,
on every boot and every admin mutation. Two things follow: the **sidecar image
must come from the same build as router-api** — the gatekeeper config rejects
unknown fields, so an older sidecar refuses to start on the rendered file — and a
**gatekeeper on a user's own machine** is nobody's render: a client transcribing
long recordings sets `responseHeaderTimeout` in its own config
(`docs/gatekeeper.md`).

Raise `maxAudioSeconds` deliberately: the derived deadline is how long one HTTP
request hangs, and every hop has to hold it (the Swarm gateway's openresty holds
3600 s, so the ingress is not the binding one today). The boot refuses a
combination promising more than an hour. Lower `realTimeFactor` only on a
deployment that has *measured* its upstream — the figure on a busy node is worse
than on an idle one, and this number is the one that decides whether an admitted
recording gets enough time.

**`endpoints[]`** are the router's own hostnames — the things a gatekeeper
attests. The platform publishes `/.well-known/swarm-evidence` for each of them;
the router only retrieves what is there.

```yaml
endpoints:
  - name: llama-33-70b                         # referenced by models[].endpoint
    hostname: llama-33-70b.tee.swarm.cloud     # what the bundle must name
    tee: Intel TDX + H100 CC                   # an operator label, never a claim
  - name: deepseek-v3
    hostname: deepseek-v3.tee.swarm.cloud
    tee: Intel TDX + H100 CC
    # Operator-only override for clusters where the public hostname does not
    # resolve from inside. The bundle it serves must still name `hostname`,
    # which is what stops this from becoming a way to file one endpoint's
    # evidence under another.
    evidenceUrl: http://evidence-mirror.cr-prod.svc.cluster.local/deepseek-v3
  - name: qwen25-72b
    hostname: qwen25-72b.tee.swarm.cloud
    tee: AMD SEV-SNP
    # What this endpoint is supposed to run, pinned by digest. The console's
    # attestation panel compares it against the digests in the endpoint's signed
    # deployment evidence and marks anything the list does not cover.
    declaredImages:
      - name: ghcr.io/super-protocol/router-api
        digest: sha256:1111111111111111111111111111111111111111111111111111111111111111
      - name: ghcr.io/berriai/litellm
        digest: sha256:2222222222222222222222222222222222222222222222222222222222222222
```

`declaredImages` is optional and is a statement of intent, never a verdict — the
same kind of thing as `tee`. It exists so the comparison the console makes has
two independent sides: the signed snapshot says what the deployment *runs*, this
list says what it is *supposed to* run, and comparing the snapshot against
digests derived from the same snapshot would prove nothing. Leaving it out is a
distinct answer from declaring an empty list: omitted, the panel reports that
nothing was declared and paints no image green; `declaredImages: []` means the
endpoint is declared to run nothing, under which every image in the evidence is
undeclared. The shape is the one a marketplace AppDefinition pins a component's
images with (`swarm-marketplace-spec` §2.7), so a listing can become the source
later without the field changing.

**`models[]`** is the catalogue `/v1/models` serves and the console renders. It
maps a public model id to a LiteLLM model and to the endpoint that serves it.

```yaml
models:
  - id: meta/llama-3.3-70b-instruct:tdx      # what a client asks for
    name: Llama 3.3 70B Instruct
    litellmModel: vllm/llama-3.3-70b-instruct # what LiteLLM is asked for
    endpoint: llama-33-70b
    contextLength: 131072
    capabilities: [chat, completions]   # or [transcription] for a speech model
    # Micro-USD per 1M tokens: $0.28 / 1M prompt tokens is 280000.
    pricing: { promptPer1mMicros: 280000, completionPer1mMicros: 420000 }
    # A `transcription` model is metered per second of audio instead, and takes
    # `audioPerSecondMicros` in the same block (SUP-1128); `contextLength: 0` is
    # accepted there, since the route has no text window.
```

A model id the catalogue does not list is a `404 model_not_found`, not a
forwarded request: the router never guesses what a backend might answer to.

`capabilities` says which routes the **backend** serves, and is not the list
`/v1/models` publishes: that one is derived from this
(`catalog/served-capabilities.ts`) and is wider. A model declaring `chat` is
published as serving chat, the legacy completions route, streaming and tool
calling, because the surface serves all four for it — it translates
`/v1/completions` into a chat call when the backend has no legacy route of its
own (SUP-450). Declaring `completions` as well is a statement about the backend —
vLLM and SGLang do serve it — and buys a verbatim forward, which is the only
form in which `suffix` infilling works. Omitting it costs infilling and nothing
else.

Rate limits apply per key *and* per workspace, so minting more keys does not
multiply a tenant's budget:

```yaml
rateLimits:
  requestsPerMinute: 600
  tokensPerMinute: 2000000
```

A `generations` row is written when a request is admitted and replaced when it
ends. `metering.incompleteAfter` is how long a row may stay `pending` before it
is closed as `error` / `no_response` — the case where the second write never
happened because the process did not survive the request (SUP-423). It has to
stay longer than the longest generation the deployment serves; `0` disables the
sweep and leaves such rows pending:

```yaml
metering:
  incompleteAfter: 15m
```

## Evidence

```yaml
evidence:
  pollInterval: 5m             # how often each endpoint is retrieved
  freshnessWindow: 24h         # past this, a publication reads as stale
  retentionSweepInterval: 6h   # how often archived bundles past their window are removed
```

The poller fetches each endpoint's bundle, stores the publication and moves on.
It does not verify signatures, does not check the chain against anything, and
never produces a verdict — a gatekeeper does that, on the user's side, with the
user's own trusted roots.

What the console gets out of it:

- **the latest publication** per endpoint, with its `evidenceDigest` (the value
  a gatekeeper user pins), the certificate chain summary, the container images
  from the snapshot and the raw bundle for offline verification;
- **the digest history** — every distinct digest an endpoint has published, and
  when. That is "when would a pinned value have had to change";
- **evidence coverage** — of the generations served in a window, how many were
  served while a fresh bundle was published for the endpoint that served them.
  A fact about publication. Not a verification rate, and the console says so.
  Only this deployment's own endpoints can answer it: a generation routed to an
  external endpoint has no bundle of ours, so it is outside the ratio in both
  numerator and denominator (ADR-008 §4), and a window of nothing but external
  traffic has no coverage figure at all — the tile says so instead of printing
  `0%`, which would report the product's own promise as never kept (SUP-421).
  Those generations are covered by the other vocabulary, *verified by this
  router*.

If the platform publishes nothing, the endpoints read "Not published" and the
screens are empty. That is the honest state, and it is what a laptop shows.

### The retention sweep

`/privacy` publishes a period for archived evidence — *the raw bundle for as long
as your Preferences say (90 days by default); the digests are kept* — and
`Preferences → Evidence` offers the number
(`UserPreferences.evidenceRetentionDays`, 1–3650 days). `retentionSweepInterval`
is what keeps it: every pass removes the `bundle` and the `jws` of publications
past their window, stamps `payloadStrippedAt`, and leaves the row — digests,
certificate fingerprint, container images, measurements — exactly where it was.
Nothing is ever deleted, so an endpoint's digest history is never shortened
(SUP-498).

Three rules decide a row, and all three are there to avoid doing harm:

- **Whose window.** The published period is per account; the table is per
  publication, and on a one-model deployment the same publication is the archived
  evidence of everyone it served. A bundle is removed only once it is past the
  *longest* window of every account that holds it — a generation of that
  account's workspace having been served under it — so no account's setting is
  quietly shortened by somebody else's. A publication no account holds is swept on
  the 90-day default.
- **Who is holding at all.** `Preferences → Evidence` also offers *Keep archived
  quotes* (`UserPreferences.archiveEvidence`), and an account with it off is not
  one of the holders: it contributes nothing to that maximum rather than its
  window, so a publication only such accounts hold is past its window the moment
  it is published and goes on the next pass (SUP-525). One an opted-in account
  also holds stays until *that* window closes — a row is the archived evidence of
  everyone served under it, and one account's switch cannot remove a document
  others are still promised, which is why the switch is an opt-out of holding
  rather than a delete button — though it *is* destructive, and the console says
  so: within one sweep interval it empties every bundle no other account holds,
  for good. It does not reach the poller either: every bundle is still fetched
  and filed, because the live publication's bundle is what `GET /v1/evidence`
  relays. One opt-out anywhere widens the candidate range to the whole unstripped
  table, since no row is too young to be past nobody's window, and that does not
  settle: every row inside an opted-in holder's open window stays a candidate on
  every pass, so the steady state is a full ordered read rather than a shrinking
  one. The write stays capped per pass, and `IDX_generations_evidenceSnapshotId`
  / `IDX_generations_externalEndpointId_evidenceDigest` are what keep the holder
  lookup in between off a sequential scan of `generations`. `MIN_RETENTION_DAYS`
  is 1, so one account picking a one-day window already put the cutoff within a
  day of `now`; this widens an edge that was always one setting away.
- **What is never removed.** The publication a live surface still hands out:
  the newest one per own endpoint (`GET /v1/evidence`, `GET /v1/models`, the
  console's badge) and, for an external upstream, the one carrying the digest an
  admin pinned and a verdict saw — which can be *older* than one that superseded
  it. Those readers answer "what is running now", not "what was archived".

**Check that it is running rather than that it is configured.** `/health` carries
`evidenceRetention: { status, lastSweepAt, stripped, failed }`, and every pass
logs its counts including the quiet ones — `evidenceRetentionDays` was published
as a period and offered as a setting for a whole preview while nothing read it,
and nothing in the running system could have said so. Setting
`retentionSweepInterval: 0ms` switches the sweep off, which makes the deployment
publish a period it does not keep; the service says so at `warn` on every boot
and `/health` reports `disabled`.

**A deploy train resets the record, not the promise.** `EvidenceSnapshot` is
`notCarried` in the migration bundle (`data-migration/bundle-coverage.ts`) — a
snapshot from the old deployment describes containers that no longer run — so
`payloadStrippedAt` does not cross a rebuild, and neither does anything a
previous deployment swept. The new one re-fetches its own evidence within a poll
of boot and starts its own windows from those publications, which is the right
outcome for a privacy period and a silent one for an auditor: after a rebuild the
only evidence that a sweep has ever run is `/health` and the log line, both
process-lifetime. Read them on the new deployment rather than looking for
stripped rows.

## When an external upstream goes dark

An external model endpoint lives in somebody else's deployment and is reached
through the egress sidecar, which attests it before any prompt is proxied
(ADR-008). It is the one dependency whose failure stops completions working while
every other part of the router keeps answering — so it is also the one that can
fail for a long time without anyone finding out. Once: a published upstream lost
the gateway route for its hostname at 2026-10-23 06:11 UTC and the router answered
`503 attestation_failed` for 30 hours before a human noticed.

```yaml
externalEndpoints:
  outage:
    afterFailures: 3      # distinct failed checks in a row; 0 disables
    afterNoSuccess: 15m   # since last known to serve; 0 disables
```

Each check is a re-attestation (`reattestInterval`, 10 minutes), not a status poll
(`statusPollInterval`, 5 seconds) — counting the poll's re-readings of the same
verdict would make `afterFailures` a number of seconds wearing a different name.
Both thresholds are there because they miss different failures: the count is the
honest unit while checks are happening, and sees nothing at all when the checking
itself has stopped. A sidecar that never answers leaves every endpoint at
`pending`, serving nothing, with no counter moving; only `afterNoSuccess` notices
that, and it notices out loud — the check runs on the status poll's error path
too, from the rows alone, precisely because a wedged sidecar is the failure that
produces no verdict to notice it by.

Crossing either threshold does four things, once per run:

- **writes one message to the operators** — the outbound path, and the only one of
  the four that reaches somebody who is not already looking (SUP-535). It carries
  the endpoint, how long it has been dark, how many checks failed and whether the
  upstream answered at all, and its closing line sends the reader to the upstream's
  cloud when the upstream did not answer and to the console when it answered and
  was refused. A recovery sends its counterpart. See *Where an alert goes* below.
- **writes one `ERROR` log line** naming the endpoint, how long it has been dark,
  how many checks have failed, whether the upstream answered at all and the
  sidecar's own reason. `error` is the severity a log sink matches on, and the line
  carries everything needed to act without opening a console. A recovery logs its
  counterpart at `log` level.
- **appends an `outage` row** to that endpoint's timeline, which the admin
  section renders; `recovered` closes it.
- **flips `GET /health`'s `externalEndpoints.status` to `outage`.** That block is
  counts, two timestamps and one word — never an endpoint name, hostname, stage or
  reason, because `/health` is unauthenticated. It never changes the overall
  `status`, for the same reason mail and analytics do not: the process still serves
  every built-in model and the whole console, and dropping it from the
  load-balancer rotation would turn one dark upstream into a dark deployment.

### Configuring the sink that listens

**Until something matches that line, the behaviour change is zero.** "This is the
alert" is only true once something is listening, so the matcher is part of
deploying this, not an afterthought. Two stable handles, either of which is
enough:

| Match on | Value |
| --- | --- |
| Logger name (pino `context`) | `ExternalEndpointStatusService` |
| Level | `error` (pino `level: 50`) |
| Message prefix | `External endpoint "` … `" has not served for ` |

The recovery line is the same logger at `log` level (pino `info`) and contains
`is serving again after`. A rule on *name + level* is the one to prefer: the
message wording is for a human and may be improved, while the logger name is
structural. Polling `GET /health` for `externalEndpoints.status == "outage"` is
the equivalent black-box rule for a sink that cannot read logs — it crosses at
the same instant, by construction, because both come out of the same pass.

### Where an alert goes

An `ERROR` line is an alert only where something watches the log, and this
deployment has nothing watching it — both production outages so far were found by
a person stumbling over them. So the alert also leaves the process, by the one
channel this deployment proves every day: the mail provider the sign-in codes go
out through (SUP-535). Nothing new to keep working; if mail breaks, sign-in breaks
first and much more loudly.

| Setting | Default | What it does |
| --- | --- | --- |
| `alerts.emails` | `[]` | Who to write to. **Empty falls back to `auth.adminEmails`**, which every deployment with an admin section already sets — so the channel works on the deployment that is already running, which is the one the outage happens on. Name a shared inbox or an on-call alias here to override. |
| `alerts.email` | `true` | Switches the outbound path off and nothing else. The log line, the timeline row and the `/health` block are the record and are unaffected. Off is for a deployment whose log sink already pages. |
| `alerts.minInterval` | `15m` | Least gap between two outbound alerts, whatever raised them. The per-run latch already sends one message per outage; this is the second belt against a flapping upstream, because a mailbox flooded once grows a filter and then the next alert is lost for good. What was suppressed is counted and named in the next message that goes out. The interval is armed by a message that **landed**, not by one that was attempted: a send that reached nobody put nothing in a mailbox, and arming on it would spend the next quarter-hour's alerting budget on a message that does not exist. A **recovery is sent past this interval** — an operator who was woken is owed the "it is back" line. |

What the message does *not* carry: the upstream hostname, the pinned digest, the
sidecar's verdict detail. Mail is forwarded, quoted and left open on screens, and
SUP-221 ruling 3 keeps upstream identity behind a session — the endpoint's own
name is the one identifier, and it is the operator's own label. The full verdict
is in the console.

**The sidecar's own sentence is the sharp edge of that rule**, and the first
version of this mail got it wrong. `lastReason` is free text written by the
sidecar — `text` since SUP-243, because the denial worth reading runs 332
characters and `varchar(255)` cut it mid-sentence — and it routinely embeds the
very things the paragraph above keeps behind a session: a denial names the
measurement hex (the router-api e2e suite asserts the whole sentence, clause for
clause), and a `fetch` refusal names the URL it could not read. So the mail carries the **stage** — `policy`, `fetch`,
`untrusted-root` — which is the same fact bounded, and which is what decides
whether the operator goes to the upstream's cloud or to the console. The sentence
itself stays in the `ERROR` log line and on the endpoint's timeline, both of
which need being inside the deployment or holding a session.

**`GET /health` reports the channel, not just the outage.** The `alerts` block
carries a state and a count of recipients — never an address:

| `alerts.state` | Means |
| --- | --- |
| `disabled` | `alerts.email` is off, or `mail.provider` is `none`. |
| `unconfigured` | Enabled with nobody to write to. **This is the state that looks exactly like quiet**: the deployment is detecting outages and telling no one. `externalEndpoints.status: outage` beside this pair is the reading that says nobody has been told. |
| `ready` | Enabled, with recipients, nothing raised yet. |
| `ok` / `failing` | Whether the last alert reached anybody. |

**Proving it works:** the admin mutation `sendOperatorAlertTest` sends one message
now, past the rate limit, to every configured recipient. Its body says in so many
words that nothing is wrong. That exists because the acceptance criterion for an
alerting path is a message that *arrived*, and inducing a real outage on a live
deployment to watch the mail go out is what cost 28 minutes once already.

Two endpoints are deliberately exempt, and both exemptions are about keeping the
alert worth believing rather than keeping it quiet: one an operator **disabled**
(nothing is expected of a row taken out of service) and one whose deployment has
**never been approved** — `pinnedEvidenceDigest` null, so it is `pending` with
`digest-not-pinned` by design (SUP-252). That is a registration half-finished, not
an upstream that went dark. An endpoint whose pin stopped matching after an
unapproved redeploy is *not* exempt: the router was serving it a moment ago.

Reachability — "did the upstream answer at all" — is read from the sidecar's own
`unreachable` flag, never inferred from the stage. The `fetch` stage is wider than
the flag: a non-2xx answer to the bundle fetch, an over-sized bundle and a
hostname the gatekeeper refuses all stop there while the upstream demonstrably
answered. An ingress that serves completions while `/.well-known/swarm-evidence`
502s reads as `REACHABLE`, denied at `fetch` — which sends the operator to the
evidence route rather than to a cloud that is fine.

Per endpoint, the full answer is `ExternalEndpoint.liveness` in the console schema
— reachability, since when, how many checks, whether an outage was declared. All
of it is a projection of live verification and is cleared on boot, so a router
restarted mid-outage reports the outage as starting at the restart; the timeline's
`outage` row keeps the true start. A dead upstream's models are absent from
`/v1/models` either way (fail-closed, ADR-008 decision 5) and carry
`available: false` plus `notServingSince` on the console catalogue.

## Auth

A one-time code mailed to the address, OAuth, and the deployment's own bootstrap
token. There are no passwords, and no hash is stored (SUP-269). Sessions live in
the database. Better Auth owns four
tables and its own migration (ADR-004).

```yaml
auth:
  baseUrl: https://console.tee.swarm.cloud
  secret: ${CR_API_AUTH_SECRET}          # required in production
  github: { clientId: ${CR_API_GITHUB_CLIENT_ID}, clientSecret: ${CR_API_GITHUB_CLIENT_SECRET} }
  google: { clientId: ${CR_API_GOOGLE_CLIENT_ID}, clientSecret: ${CR_API_GOOGLE_CLIENT_SECRET} }
  sessionMaxAge: 2160h                   # 90 days, rolling
  magicLink:
    enabled: false                       # a link beside the code; default: while `mail` has a provider

mail:
  provider: smtp                         # none | console | resend | smtp
  from: no-reply@tee.swarm.cloud
  smtp: { host: smtp.example.com, port: 587, security: starttls, user: …, password: ${CR_API_SMTP_PASSWORD} }
```

[Sign-in by emailed code](#sign-in-by-emailed-code) is on wherever
[mail](#mail) can be sent. A one-time *link* is offered beside it unless
`magicLink.enabled: false`, which is what the marketplace listing sets. With
`mail.provider: none` both are off altogether — their routes are not mounted —
and the deployment signs in by OAuth, if configured, and the bootstrap token.

A session lasts `auth.sessionMaxAge` without being used and is extended while it
is: ninety days by default, as a persistent cookie, so closing the browser does
not sign anyone out.

Every new user gets a personal workspace on first sign-in. `/v1` takes no
cookies and no query parameters — a `Bearer sk-tee-v1-…` key, and nothing else.
Only `sha256(key)` is stored; the plaintext exists for the length of one GraphQL
response.

The console asks `signInOptions` — the one public query it makes before there is
a session — for which of these paths this deployment actually offers, and renders
only those: `emailCode` (with `emailCodeLength`), `magicLink`, `github`,
`google`, `bootstrap` and `adminRecovery`. A "Continue with GitHub" button on a
deployment with no GitHub app can only end in an error.

## Mail

Every transactional mail — the sign-in code, the sign-in link where one is
offered, the welcome mail after a sign-up — is rendered from one template set
(`apps/router-api/src/app/mail/templates.ts`: Super Protocol logo, inline CSS,
a dark-mode block, and a plain-text part with the same content) and sent through
one provider (SUP-269):

| `mail.provider` | Sends through | Notes |
|---|---|---|
| `none` | nothing | No sign-in by code or link — the deployment is bootstrap-token-only; no welcome mail. |
| `console` | the log | Development only: refused in production, because a code in a log is a sign-in for anyone with the log. |
| `resend` | the Resend HTTP API | Needs `mail.resendApiKey`. |
| `smtp` | any SMTP server | `mail.smtp`: `host`, `port`, `security` (`starttls` — the default, upgrade required; `tls` — port 465; `none`), `user`, `password`. |

Where a mail names the console — the welcome mail's button, the footer of every
mail — it is `mail.consoleUrl`, by default the first entry of
`server.validClientOrigins`, never the API. The sign-in code mail carries no
link at all: the code is typed into the page that asked for it.

`mail` is new; before it the provider lived in `auth.magicLink`
(`mailer`, `from`, `resendApiKey`). Those keys are still read whenever
`mail.provider` is unset, so an older config boots unchanged.

**Deliverability is the operator's.** Mail from `mail.from` reaches an inbox only
if that domain publishes SPF and DKIM records that cover the provider sending it
(and ideally DMARC). That is DNS this deployment cannot write.

**Reachability is reported, not assumed.** With `smtp`, the API connects and
authenticates once at boot without sending anything, and `/health` carries the
outcome as `mail: { provider, state, reason, signUpGate }` — `ok`, or `failing`
with `unreachable` (no connection at all), `auth_failed` or `rejected`. Every
later send updates it. It never makes `/health` itself fail: a lost welcome mail
is not an outage. On a deployment, read it through `GET /admin/health` —
`/health` itself is the kubelet's and is not published (SUP-479). The log line
says which host and port, and never the password.

`signUpGate` is `invite_only` or `open`, and it is there so the rest of the
block is not read wrong: on an invite-only deployment a healthy `state` and a
`200` from the send route are both compatible with nothing having been sent, so
"mail is not arriving" has three answers — sent, withheld, or the transport is
broken — with three different remedies. `state` only ever describes the
transport. The *counts* are on the console API's `mailDelivery`, behind
`auth.adminEmails`, and deliberately not on `/health`: a number a stranger could
read before and after naming an address would tell them by subtraction whether
that address was mailed, which is the account-existence oracle
[the mail gate](#what-an-invite-only-deployment-will-not-mail) exists to deny.
`signUpGate` is configuration, so it moves for nobody.

On a Swarm cluster space, outbound connections to public addresses are open and
private ranges are not, so the SMTP host has to resolve to a public address;
some clouds also block outbound port 25, which is what 587 and 465 are for.

### What happens after the relay accepts a message

`state` above only ever knows whether the hand-off to the provider worked, and
that is not the same question as whether the mail arrived. A single bounce puts
an address on the provider's suppression list, and from then on every message to
it is accepted at SMTP time and **silently discarded**: the send succeeds, the
console tells the person a code is on its way, and nothing arrives — not late,
not in spam, never (SUP-551).

The outcome exists only in the provider's event stream, so the deployment reads
it from there:

```yaml
mail:
  webhookSecret: ${CR_API_MAIL__WEBHOOK_SECRET}   # the provider's signing secret, `whsec_…`
  webhooksPerMinute: 120                          # per source address; the signature is the authority
  stateLookupsPerMinute: 30                       # per source address, for `signInMailState`
```

- **`POST /v1/webhooks/resend`** takes the provider's notifications, verified by
  HMAC over the raw bytes and by nothing else. Unset `webhookSecret` and the
  route is a `404` — the state every deployment before this was in. Register the
  endpoint in the provider's dashboard for `email.bounced`, `email.complained`,
  `email.suppressed`, `email.failed`, `email.delivery_delayed`,
  `email.delivered` and the two `suppression.*` events. It is read whatever
  `mail.provider` is: the events belong to the mail account, not to the
  transport, so an SMTP deployment sending through the same provider gets them
  too.
- **An address that is being dropped is written down** (`mail_address_states`)
  and reported at `error` in the log, naming the provider's own words and
  whether an account here holds the address — a stranger's typo and a user
  locked out of their account are different emergencies.
- **`mail.undeliverable`** on `/health` and `/admin/health` counts the addresses
  in that state. Like `mail.state` it never decides the overall status.
- **The code-entry screen stops lying.** `signInMailState(email)` is a public
  query answering whether mail to an address is being dropped, and the console
  replaces "check spam, it may be slow" with the truth when it is. It is a fact
  about the mailbox and not about any account: an address with an account and
  one without answer identically, so it is not an existence oracle.
- **It names somewhere else to write.** `signInOptions.supportEmail` is
  `mail.replyTo`, and the only screen that renders it is the one saying the
  address is being rejected (SUP-556). Set `mail.replyTo` to a mailbox someone
  reads: it is the single channel a locked-out person has left, since the one
  they would otherwise use is the one that is broken.

What this does **not** do is retry or re-route anything. Clearing a suppression
is the operator's — the runbook below.

### Clearing a suppression

Read this before an invitation campaign goes out, because on this deployment a
suppression is a lockout and not an inconvenience (SUP-555, SUP-556).

**What puts an address on the list.** Three origins, and the provider treats
them alike: `bounce`, `complaint` — the recipient pressed "report spam" — and
`manual`. The list is the *account's*, so a suppressed address is skipped
across every domain and subdomain the account sends from, transactional mail
included. A single complaint is enough, and it needs no repeat.

**Why that locks someone out.** Sign-in here is a mailed code and nothing else
(ADR-004 §1) — no passwords, and OAuth only where a deployment configured it.
An invitation code is redeemable only inside sign-up, so an account that
already exists cannot be credited by re-issuing one. Two windows follow:

| when it happens | consequence | way back |
|---|---|---|
| before sign-up | the invitation is still unredeemed, so a second address works — provided the person is told the first one is rejecting our mail, which is what the code-entry screen and `mail.replyTo` are for | a second address |
| after sign-up | no sign-in code can ever arrive, and the credit is bound to that account | clearing the suppression |

**Finding out.** `mail.undeliverable` on `GET /admin/health` counts the
addresses in `rejecting`, and each one is in the log at `error` with the
provider's own words. Both are fed by the webhook above: with no
`mail.webhookSecret` configured and no endpoint registered, the count stays `0`
by construction and says nothing. Until that is in place, read the list
straight from the provider instead — it is short enough to read by eye, and one
call per campaign is the whole check:

```bash
curl -s -H "authorization: Bearer $RESEND_API_KEY" https://api.resend.com/suppressions
```

**Clearing one.** The provider's dashboard has a Suppressions page, and the API
does the same:

```bash
curl -s -X DELETE -H "authorization: Bearer $RESEND_API_KEY" \
  https://api.resend.com/suppressions/someone@example.com
```

It needs the account credential, so it is the operator's action and nobody
else's — which is why the owner has to be a named person rather than "whoever
notices". The provider's own precondition: *address the reason for the
suppression first, or the address is re-suppressed automatically.* That cuts
differently per origin:

- **`complaint`** — the reason was a button press, which does not recur by
  itself. Clearing it is sound, and it is the only thing that gets an existing
  account its sign-in back.
- **`bounce`** — the address did not accept mail. Clearing it changes nothing
  unless the mailbox itself was fixed; for the usual cause, a mistyped
  invitation, there is nothing to fix and the person needs a second address.

A cleared address produces `suppression.removed`, which the webhook consumes and
which returns the row to `delivering` — so the console's code-entry screen stops
warning on its own, with no deployment step.

**What it does not restore.** Clearing a suppression restores *access*, and the
account's balance was never touched. It cannot move credit between accounts: if
someone signed up again on a second address, granting them the first account's
credit needs an audited admin grant and not a second invitation code.

## Sign-in by emailed code

How an account signs in, and how one is created (SUP-269). On wherever
`mail.provider` is not `none`.

```yaml
auth:
  emailCode:
    ttl: 10m                      # single-use either way
    attempts: 3                   # wrong guesses before a code is void
    requestsPerMinute: 10         # per source address; asking and trying counted apart
    mailsPerAddressPerHour: 10    # per recipient; beyond it, nothing is sent
```

1. `POST /auth/email-otp/send-verification-otp {"email": …, "type": "sign-in"}`
   answers `200 {"success": true}` for every address, account or not, and mails
   it a six-digit code. Only a digest of the code is stored. On an
   [invite-only](#invite-only-registration) deployment the request may also
   carry `inviteCode`, and for an address with no account it has to — see
   [what it will not mail](#what-an-invite-only-deployment-will-not-mail).
2. `POST /auth/sign-in/email-otp {"email": …, "otp": …}` answers with the
   session cookie. The code is consumed: a second use, a wrong code and an
   expired one are all a 400 (`INVALID_OTP`, `OTP_EXPIRED`), and after `attempts`
   wrong guesses the code is void (`TOO_MANY_ATTEMPTS`).

**Sign-up is the same two requests.** An address with no account is created when
its code comes back; the second request may carry `name`, and `inviteCode` for
[an invitation](#invitation-codes). On an
[invite-only](#invite-only-registration) deployment that is the whole rule: an
unknown address needs a valid, unredeemed invitation *and* the code — on **both**
requests, because the first will not mail a code without one — and an existing
account needs only the code. A refused sign-up has still spent its code, so the
console checks the invitation before it asks for one.

**What it does not tell anyone.** The send route answers identically for every
address and is rate-limited per source (429). One recipient is mailed at most
`mailsPerAddressPerHour` codes — past that the answer is the same 200 and
nothing is sent, so the limit cannot be used to learn or to silence anything. A
send an invite-only deployment withheld is the same 200 again, for the same
reason. So is a request for a code `type` this deployment does not mail.

**What it tells the operator.** Each of those is a `200` with nothing sent, and
they have different remedies, so each is counted on `mailDelivery`
(`auth.adminEmails`, per replica, since it started): `withheld.noInvitation`,
`withheld.rateLimited`, `withheld.unusedCodeType`, and a failing transport as
`state`/`reason`. Counts only — never which address — because a queryable list
would say which addresses have accounts (SUP-462).

**A send that failed is not a 200.** While the mailer is down — `/health`
reports `mail.state: failing` — both mail routes answer
`503 {"code": "MAIL_SEND_FAILED"}` (SUP-460). This matters because a deployment
with `emailCode` on and `magicLink` off has no other way in but the
[bootstrap token](#first-sign-in-on-a-fresh-deployment), so a mail outage
reported as success would be every account locked out while the router says
everything is fine.

The refusal is decided from the **mailer's** state as the request found it, and
not from what happened to that request, which is what keeps it from saying
anything about who asked. Deciding it per request would not: the invitation gate
above returns before the send for an uninvited address, so during an outage an
account holder would get the 503 and a stranger the 200, and the difference
would be unauthenticated account enumeration. Decided this way, a withheld send,
a recipient past their allowance and an attempted send all answer alike. The
send is still attempted, so the first one that works puts `mail.state` back to
`ok` and the route recovers on its own — at the cost of one 503 for a code that
did reach the inbox, whose retry succeeds.

**A recipient the server will not take is not the mailer being down.** That one
refusal is logged, leaves `mail.state` alone, and is answered exactly as a
withheld send is — a 200 with nothing behind it. Nothing else is treated that
way: a relay refusing our *sender*, one refusing the body, and anything the
provider does not classify are all the mailer, and make `mail.state` `failing`.
The line is drawn at the recipient and defaults the other way on purpose. A
false `failing` costs one uniform refusal that the next good send clears; a
false `ok` would leave `/health` reporting a healthy mailer through a
misconfiguration that can send nothing for anybody — an unverified sender
domain, say — while the send route went back to answering an account holder
differently from a stranger.

It also keeps `mail.state` from being something an outsider can set. While any
refusal flipped it, a sign-up to a bogus address was enough to put the whole
deployment into `failing` and have every sign-in refused with it.

**Passwords are gone.** `/auth/sign-up/email`, `/auth/sign-in/email`,
`/auth/change-password`, `/auth/request-password-reset` and
`/auth/reset-password` are 404 on every deployment. `auth.password` is still
accepted in the configuration and ignored, with a warning at boot, so a config
written for an older version loads. The password hashes older versions stored
are deleted right after the auth migrations — at boot where migrations run at
boot, and by `router-api-migrate` otherwise. The accounts themselves are
untouched: the same address signs in with a mailed code, and the first time it
does its address becomes a verified one, which it never was under a password.

## First sign-in on a fresh deployment

A deployment can be brought up with no mailer and no OAuth app — a marketplace
install is exactly that — and then none of the paths above can produce the first
account. `auth.bootstrapToken` is the way in:

```yaml
auth:
  bootstrapToken: ${CR_API_BOOTSTRAP_TOKEN}   # at least 16 characters; blank counts as unset
  bootstrapEmail: admin@example.com           # default: admin@confidential-router.local
mail:
  provider: none                              # no mail on this deployment
```

While that token is set **and** the `user` table is still empty, the console's
sign-in screen offers "Have a bootstrap token?", and posting the token creates
the first account, its personal workspace and a session.

By hand, against **the API's own origin** — `auth.baseUrl`, where `/auth/*` is
mounted. That is usually not the console's hostname: a deployment that puts the
console and the API on separate names (as the marketplace listing does, with
`consoleHostname` and `apiHostname`) has to use the latter here.

```bash
curl -i -X POST https://api.example.com/auth/bootstrap \
  -H 'content-type: application/json' \
  -H 'origin: https://console.example.com' \
  -d '{"token":"…"}'
# 200, Set-Cookie: cr_session=…
```

The `origin` header is only needed when you send one at all — a browser always
does, and it must be listed in `server.validClientOrigins` or the request is
refused with 403.

What the endpoint promises:

- **One account.** The token creates an account exactly once, on an empty
  deployment, at `bootstrapEmail`. `user.email` is unique, so two simultaneous
  requests cannot make two.
- **Break-glass afterwards (SUP-269).** Once that account exists, the same token
  signs back into it — into that account and no other, and it creates nothing.
  Sign-in is otherwise a code mailed to the address, so this is the
  administrator's way in when no code can be delivered: a deployment with
  `mail.provider: none`, or one whose mail server is down. The console offers it
  as "Administrator: use the first-sign-in token" while
  `signInOptions.adminRecovery` is true. Unset `bootstrapToken` to close it.
- **404, not 403.** With no token configured the endpoint is not mounted at all;
  on a deployment that has users but not the bootstrap account it answers 404.
  Neither state confirms to an anonymous caller that a bootstrap token exists. A
  *wrong* token where the token could do something answers 401, because at that
  point availability is already public (`signInOptions`) and a typo deserves a
  retry.
- **Constant-time, and never logged.** The token is compared through SHA-256
  digests, so neither its value nor its length leaks through timing, and it is
  not written to the log, echoed in a response or exposed by any query.
- **Rate-limited** to five attempts a minute per source, in production.

Afterwards the account is an ordinary one: it owns its workspace and it is the
account a code mailed to `bootstrapEmail` signs into — so `bootstrapEmail` should
be a mailbox somebody reads on any deployment that has a mailer. It is also the
*only* account the token can make or open: everyone else gets in through
[an emailed code](#sign-in-by-emailed-code) or OAuth. There is no separate
"admin" role in the workspace model — the operator-only screens are gated on
`auth.adminEmails`.

**A deployment with `mail.provider: none` is bootstrap-token-only.** Nobody but
the bootstrap account can sign in unless an OAuth app is configured, because
there is no other credential: no code can be mailed and there are no passwords.
That is a workable evaluation setup for one person and nothing more; configure
[mail](#mail) to let anyone else in.

## Billing and Stripe

Credits are an append-only ledger; `workspaces.balanceMicros` is its running
sum, written only in the same transaction as the row that moved it. A correction
is a new row with a negative amount, never an edit. Every write carries an
idempotency key, so a redelivered webhook or a retried debit cannot charge
twice.

```yaml
billing:
  provider: auto                       # auto | stripe | manual | disabled
  minTopUpMicros: 5000000              # $5
  maxTopUpMicros: 10000000000          # $10 000, the ceiling on one checkout
  allowOverdraftMicros: 0              # how far a generation may push a balance negative
  signupGrantMicros: 0                 # credit granted to every new account (ledger `grant`, reference `signup`); 0 disables
  maxCreditGrantMicros: 10000000000    # $10 000, the ceiling on one operator grantCredit call
  allowCreditDebits: false             # whether grantCredit may also remove credit (a negative adjustment)
  checkoutReturnUrl: https://console.example.com/credits
  autoTopUpCooldown: 1h                # floor between two automatic top-ups of one workspace
  stripe:
    secretKey: ${CR_API_STRIPE_SECRET_KEY}
    webhookSecret: ${CR_API_STRIPE_WEBHOOK_SECRET}
    currency: usd
```

The payment provider sits behind an interface (ADR-005), and `billing.provider`
says which one binds. Stripe is the only one that takes money, and there are no
crypto payments.

On a developer's machine the module binds a **manual provider** instead:
`createCheckout` hands back a link, following the link *is* the payment, and the
redirect credits the ledger — the same redirect-then-confirm sequence Stripe
drives, without a card or a network. Because that is credit out of nothing, two
independent conditions have to hold before it binds: `NODE_ENV` is not
`production`, **and** `server.publicBaseUrl` is a loopback address. Either one
failing is a refusal to boot. `NODE_ENV` alone used to be the test, and a
deployment that set it to `development` shipped an unbounded free-credit button
to every account holder (SUP-167).

A deployment that does not sell credit sets `provider: disabled`. Checkout is
then refused outright, the console hides its buy panel, and credit arrives the
way it was meant to — invitation codes, the feedback grant, and an operator's
`credits grant`, none of which go through a provider.

`maxTopUpMicros` bounds one checkout. It is not a business rule but a blast
radius: whatever the mutation accepts is what a single call can ask for.

A top-up flow, end to end: `createCheckout` → the provider's URL → Stripe's
webhook (or the manual confirm endpoint) → one `purchase` ledger row → the
balance moves. Auto top-up charges a saved card when the balance falls below a
threshold, no more often than `autoTopUpCooldown`.

## The OpenAI-compatible surface

```
POST /v1/chat/completions      streaming and not
POST /v1/completions           legacy; forwarded, or translated into a chat call
GET  /v1/models
GET  /v1/generation?id=…       what one request cost, after the fact (`status: pending` = not yet)
```

Full contract: `docs/contracts/router-api.md`, and Swagger at `/docs` when
`swagger.enabled`.

The meter is exact rather than estimated: the router always asks the backend for
`stream_options.include_usage`, and strips the extra chunk again if the client
did not ask for it. **Prompt and completion content is never stored** — the
generation row holds token counts, cost, latency and status, and nothing you
sent.

## Sign-up credit

`billing.signupGrantMicros` credits every new account at registration — a ledger
`grant` with `reference` `signup` and `idempotencyKey` `signup:<userId>`, written
by `SignUpGrantService` in the same account-creation hook as the invitation grant
(SUP-249). `0`, the schema default, turns it off; the marketplace listing exposes
it as `signupGrantUsd` with its own default of 20. It **stacks** with an
invitation: a visitor with a $100 code on a deployment granting $20 at sign-up
starts at $120. Like the invitation grant it never fails a registration, and each
account gets it once however often the hook runs. It is an operator's deploy-time
decision and not a purchase, so none of the billing provider's no-minting rules
(SUP-167) are touched. A production launch that wants credit to come only from
invitations sets it to `0`. See `docs/contracts/data-model.md` invariant 8.

**Mind what it costs on an open deployment.** An emailed code proves a mailbox, and
mailboxes are free, so with registration open each throwaway address collects the credit:
the grant is once per *account*, not per person. Pair a non-zero value with
invite-only registration (`auth.requireInviteForSignUp`) where that matters, or
keep it small enough to be an evaluation allowance rather than a prize.

## Crediting an account that already exists

Everything above puts credit on an account *as it is created*, or sells it. The
one thing missing was the ordinary request: top up the testers who already signed
up. `grantCredit` is that operation (SUP-406) — an admin mutation restricted to
`auth.adminEmails`, with a button beside every account on the console's
**Invitations → Sign-ups** tab, where each row now also shows what that account
holds.

```graphql
mutation {
  grantCredit(
    input: {
      accountEmail: "tester@example.com"
      amountMicros: "100000000"
      note: "SUP-389: topped up after the verification grant"
      requestId: "3f1c8c6e-6f1a-4a2f-9a0e-0d6a9f2b7c41"
    }
  ) {
    amountMicros
    balanceMicros
    replayed
  }
}
```

Name the account by `accountEmail` or by `workspaceId` — exactly one. The call
writes **one** ledger entry through the same path as every other grant, so the
Credits screen renders it and the balance moves by exactly that amount. Four
things make it an operator's operation rather than a back door:

- `credit_transactions.grantedByUserId` carries the operator, and the reason goes
  on the row, so the ledger says who granted it and why without a log search.
  Both survive a redeploy: the export bundle carries the operator and remaps it
  to the id that account has on the new deployment.
- The reason is **required**, in both directions. It is the only field that says
  why an entry nobody paid for exists.
- `billing.maxCreditGrantMicros` ($10 000) is the ceiling on **one** call — the
  same kind of blast-radius bound `billing.maxTopUpMicros` puts on a checkout,
  and the same number that bounds the credit per invitation code.
- Taking credit *away* is a separate decision. It has to be `kind: ADJUSTMENT`
  and it needs `billing.allowCreditDebits`, which is **off** by default. Even
  switched on it cannot push a balance below zero: `adjustment` may not overdraw.

`requestId` names the decision and is required. The ledger entry is keyed on
`operator:<operator>:<requestId>`, so the same submission arriving twice — a
proxy timeout, then the obvious retry — replays the first row and answers
`replayed: true` instead of crediting again; the console says *already recorded*
rather than reporting a second success. A second deliberate grant is a second
decision and carries a new `requestId`, so it lands as a second row. The console
mints one UUID when the dialog opens and keeps it across retries.

One decision moves credit on **one** account: the same `requestId` sent against a
different account is refused rather than answered, because the alternative is
telling an operator that somebody was credited who was not. That is the mistake a
hand-written mutation makes — copy the call for the next person, change the
address, forget the `requestId`. The composed key has to fit
`credit_transactions.idempotencyKey` (`varchar(128)`), so a `requestId` and an
operator id that together overflow it are refused too; PostgreSQL would answer
`22001` where SQLite would not, and the refusal makes the two agree.

A correction is a new row, never an edit — the ledger has no update path at all
(`docs/contracts/data-model.md` invariant 3).

The reason reaches the account holder **as the operator wrote it**. That needs
saying because `description` is not free text anywhere else in the ledger: it
"carries the receipt link when there is one", and the Credits screen pulls the
first `https://…` out of it to render a **Receipt** link. A goodwill note citing
an incident would otherwise arrive as a truncated sentence next to a Receipt
pointing at a status page, so the screen scopes that convention by `reference`
and leaves an operator's row alone (`credits/amounts.ts`).

## Invitation codes

A mailed campaign hands out credit without the recipient ever typing a code
(SUP-140). The invitation is a link — `https://router.superprotocol.com/?invite=ABCD-EFGH-JKMN&utm_…` —
the landing page carries the code to sign-up, and creating the account is what
spends it.

```yaml
invites:
  landingBaseUrl: https://router.superprotocol.com   # where generated links point (CLI and console)
  lookupsPerMinute: 30                               # per source address on the public lookup
auth:
  adminEmails: [ops@example.com]                     # who may issue, withdraw and see invitations
```

Nothing switches the feature on: with no codes generated it is inert.

**Generating a campaign.** Two surfaces, one generator. The CLI is for a large
mailing; the console's **Administration → Invitations** section (SUP-268) is for
the deployment that is published and invite-only, where there is no shell to run
the CLI in. The console mints behind `auth.adminEmails`, at most 1,000 codes and
$10,000 per code per call (a fat-finger guard, not a policy), and records the
operator on each row (`invite_codes.issuedByUserId`; null means the CLI). It shows
the batch once with copy-all and the same `code,url` CSV the CLI writes, lists
every code — masked until revealed — with who redeemed it, lists every account
with its origin (invitation / bootstrap / open sign-up), and charts sign-ups and
redemptions from this database. No code value is ever logged: the audit lines name
the operator, the campaign and the row id.

The statistics tab keeps a campaign's **face value** and its **payout** apart
(SUP-390): *Per code* is what one redemption grants — a span when the tag collects
batches issued at different grants — and *Paid out* (the *Credit paid out* tile) is
the cumulative total redemptions have actually written. A mailed campaign nobody has
redeemed yet has paid out $0 and is still worth every dollar it was issued for; the
column that used to say "Credit granted" reported only the second and was read as the
first.

**Moving codes between deployments** (SUP-272). A redeploy starts from an empty
database, and codes that were already mailed have to keep working on it. The Codes
tab has **Export CSV** and **Import CSV** for that — both behind
`auth.adminEmails`, both audit-logged with the operator and the counts, neither
ever logging a code. The file holds live codes: handle it like the mailing itself.

- *Export* writes every code, or the ones the tab's campaign / status filter
  shows: `code` (full value), `url`, `campaign`, `grantUsd`, `status`
  (`active` / `redeemed` / `expired` / `withdrawn`), `redeemedByEmail`,
  `redeemedAt`, `createdAt`, then `expiresAt`, `withdrawnAt`, `maxRedemptions`
  and `note` — the four a code needs to mean the same thing on the other side. A
  shared code lists each redemption, `;`-separated, in the two `redeemed…` columns.
- *Import* takes that file and nothing else — another header is refused. It runs
  as a **dry run first**: per-status counts, duplicates, malformed rows by row
  number, nothing written. Confirming sends the file's SHA-256 back, so what is
  imported is the file that was looked at. The write is one transaction; a file
  with a single malformed row writes nothing.
- An unredeemed code arrives live with its exact value, credit, seats and expiry.
  A redeemed or withdrawn one arrives **already spent** — it can never be
  redeemed on the new deployment — and who redeemed it is kept on the code,
  matched to an account by email whenever that address exists here. No credit is
  granted for a carried redemption, and nobody's balance moves.
- The **Statistics** tab counts a carried redemption as a redemption (SUP-396):
  `redeemed`, `redemptionRate` and `activated` include it, and a campaign row names
  the imported share — `3 (1 imported)` — so the two tabs cannot disagree about
  whether a code was used. `activated` picks up a carried redeemer once their
  address has an account here that sent a request. `grantedMicros` stays this
  deployment's ledger only, because the credit was paid on the other one.
- A code already present is skipped and reported, never overwritten.
- `url` is rebuilt from this deployment's `invites.landingBaseUrl` on every
  export; the import does not read it. Who issued a code does not travel — the
  operator's account is the other deployment's.

The same two routes without a browser, with an operator's session cookie:

```bash
curl -b "$COOKIE" -o codes.csv "$API/admin/invite-codes/export.csv"
curl -b "$COOKIE" -H 'Content-Type: text/csv' --data-binary @codes.csv "$API/admin/invite-codes/import"
curl -b "$COOKIE" -H 'Content-Type: text/csv' --data-binary @codes.csv \
  "$API/admin/invite-codes/import?apply=true&expect=<sha256 from the dry run>"
```

```bash
node apps/router-api/dist/cli/invites.js generate \
  --count 5000 --grant 100 --campaign launch-2026-10-devs \
  --expires 2026-12-31 --out codes.csv
node apps/router-api/dist/cli/invites.js stats --campaign launch-2026-10-devs
```

`--grant` is USD, not micros. `--expires 2026-12-31` means "valid through the
31st". `--out` refuses to overwrite an existing file unless `--force` is given:
the CSV is the only copy of the codes outside the database. The two columns are
`code,url`, which is what the mailing tool consumes.

**Redeeming.** The code is spent inside account creation — Better Auth's
`user.create.after` hook — and nowhere else. There is no redeem endpoint and no
redeem mutation, so there is nothing a client can replay, call for someone else's
account, or call twice. In one transaction: a seat is claimed on the code, a
`grant` row is appended to the ledger, and the redemption is recorded.

Because redemption lives in the creating request, the code has to be recovered
from whichever request created the user, and the sign-in paths carry different
things. Four sources are read, in order:

| Source | The path it covers |
| --- | --- |
| `inviteCode` in the request body | `POST /auth/sign-up/email` — the console's own request |
| `?invite=` on the request | the same, with the code appended to the URL |
| `invite` inside `callbackURL` | magic link: `callbackURL` is the only thing of ours the verify request keeps |
| the `cr_invite` cookie | OAuth: the provider builds the callback URL, so nothing of ours survives it except a cookie **scoped to cover both hosts** — see below |

**A code that cannot be used never fails the registration** — unless the
deployment asked for the opposite; see *Invite-only registration* below. The
account is created, the grant is not, and the console finds out by asking: `inviteGrant`
answers `null`, and `inviteGrantStatus(code:)` answers *why* — `EXPIRED`,
`EXHAUSTED`, `DISABLED`, `NOT_FOUND`, `ALREADY_REDEEMED` or `ERROR`, one sentence
each on the screen the sign-up lands on. Anything else would mean a mailing-list
mistake costing a visitor their account.

It takes the code as an argument because nothing persists a refusal: the
redemption writes a row when it succeeds and deliberately nothing when it does
not, so the browser that presented the code is the only thing that still knows
which one it was. Unlike the public lookup it gives the typed reason — the caller
holds a session and already holds the code, so there is nothing left to leak.

Three database constraints make a double grant impossible, and none of them is a
check in application code: the relative `UPDATE … WHERE redemptionCount <
maxRedemptions`, the unique index on `invite_redemptions.userId` ("one grant per
account, ever"), and the ledger's unique `idempotencyKey`,
`invite:<codeId>:<userId>`. See `docs/contracts/data-model.md` invariant 6.

The grant is an ordinary ledger entry, so it shows up on the Credits screen with
its campaign in `reference` — a campaign's spend is answerable from the ledger
alone.

**In the console** (SUP-145) the code is never typed. `/signup` reads `?invite=`,
keeps a copy in `localStorage` so it survives the console's own navigations, and
appends it to whichever sign-up path the deployment offers — the request body for
an emailed-code sign-up, `callbackURL` for a magic link, the `cr_invite` cookie before
an OAuth redirect.

That cookie's `Domain` attribute is load-bearing rather than optional. A cookie
written with no `Domain` is *host-only* (RFC 6265 §5.3): the browser returns it to
the exact host that set it and to nothing else. The console and the API are
different hosts on every real deployment, so a host-only `cr_invite` never reaches
`/auth/callback/<provider>` and the grant is lost with no error anywhere. The
console therefore scopes it to the longest suffix the two hosts share —
`router.superprotocol.com` for `console.…` and `api.…` — which is the tightest
scope both can be reached at. Where there is no such suffix (unrelated registrable
domains, or an IP literal) the cookie stays host-only, OAuth sign-up carries no
code, and the post-sign-up screen says so; emailed-code and magic-link sign-up are
unaffected, because they carry the code in the request itself. This is the one
attribute no local topology can check — compose and the e2e stack share a host,
the single arrangement where host-only crosses — so it is pinned by a unit test on
the cookie string and by a two-host Playwright case. The form shows what the code is worth before the visitor
commits to anything, and keeps a small "have a code?" input for the one person who
forwarded the mail to their work address and lost the link. After registration the
browser lands on `/credits?welcome=invite`, where the balance is already there and
the grant is the `Invitation credit` row naming the campaign.

### Invite-only registration

A campaign running grants-only wants the stronger rule: **an account must not be
creatable without a valid, unredeemed code** (SUP-173). One setting, off
everywhere by default:

```yaml
auth:
  requireInviteForSignUp: true
```

While it is on, every sign-up path — emailed code, magic link, OAuth callback — is
refused before the `user` row exists unless the request carries a code that is
usable at that moment. The check runs in Better Auth's
`databaseHooks.user.create.before`, which is the one seam all three paths pass
through and the only one that can tell a sign-up from a sign-in on the two where a
single request does both. Two things it deliberately does **not** change: signing
in to an existing account, which is untouched, and `POST /auth/bootstrap`, which
is the operator claiming their own deployment and could never have been mailed a
code.

#### What an invite-only deployment will not mail

The gate holds the account. It does not, by itself, hold the **mail** — and the
two requests that send some are one step in front of it, so until SUP-410 a
stranger could post any address to `/auth/email-otp/send-verification-otp` (or
to `/auth/sign-in/magic-link`) and have a sign-in credential delivered to it on
a deployment that then refused the account one request later. Nothing was
created; the mail had gone out, which made the deployment's verified sender an
open relay for whoever found the hostname.

So on an invite-only deployment both mail steps ask the same question the insert
asks, before they send:

- the address **has an account** → a sign-in, mailed as always. The invitation
  requirement is about accounts coming into existence and has nothing to say
  about this request;
- it **does not** → the mail goes out only while the request carries a code the
  gate would admit: `inviteCode` in the body of the code request, or `invite` on
  the `callbackURL` of the magic-link request, which is where the console puts
  it on both.

**Asked at the mail, not in front of the route.** The check lives in the one
statement that hands a credential to the outside world — Better Auth's
`sendVerificationOTP` / `sendMagicLink` callback — rather than in a hook that
answers the request early. A hook would have to say which requests it covers,
and every answer to that is a list: list the code `type`s that can mail and an
upstream default quietly adds one outside the list; list the paths and the one
request that slips the list is answered by *us* instead of by the route, so our
200 for an unknown address differs from the route's 400 for a known one — an
account-existence oracle inside the fix meant to prevent one. From the mail
callback there is no list: every send of every type on both routes passes
through it. One `before` hook remains, and it decides nothing — it moves an
`inviteCode` from the body, which the code route's schema is about to drop, into
the query, which it does not validate.

A withheld send is therefore **indistinguishable from a sent one**: the route
runs to completion and answers exactly as it always did — `200 {"success":
true}`, or `{"status": true}` for the link, or whatever 400 the body earned —
and the only difference is that nothing left the process. The reason is in the
log (`Sign-up mail withheld: …`) and, since SUP-462, in `mailDelivery` on the
console API — `withheld { noInvitation, rateLimited, unusedCodeType,
lastWithheldAt }`, counted since this replica started, behind
`auth.adminEmails`. That is the whole of what changed:
the caller still cannot tell a refusal from a send, and the deployment's own
operator no longer has to read a log inside a cluster space they cannot enter to
tell a withheld send from a dead mail server. Aggregate counts only — a
queryable list of withheld addresses would rebuild the oracle. A sign-in code is still
*generated* and stored hashed for a withheld send, as it is for every other type
the route accepts; it was never delivered, and the sign-up it would belong to is
refused by the gate in any case.

One consequence worth knowing: an unusable invitation can no longer buy a mailed
code, so on this deployment the typed refusals below are reached only by a
sign-up that was actually attempted — an OAuth callback, or a code that went bad
between the mail and its use. The console therefore holds its submit while the
invitation has not passed the live lookup, and says both of the things an
`unavailable` answer can mean rather than guessing one (which was the point of
SUP-176; what it no longer does is promise that submitting will reveal which).

The refusal is typed, because "you need an invitation" and "yours has been used"
send a person to two different places:

| Code | When | HTTP |
| --- | --- | --- |
| `invite_required` | the request carried no code at all | 403 |
| `invite_already_claimed` | the code exists and its seats are gone | 403 |
| `invite_expired_or_unknown` | never issued, expired, or withdrawn | 403 |

Three and not five. `already_claimed` is the one refusal that confirms a code was
real, and a spent code is worth nothing to whoever confirmed it; merging expired,
withdrawn and never-issued keeps the endpoint from telling a guessed code from a
real one, and keeps a withdrawal from announcing itself. The public lookup
`GET /v1/invites/:code` is unchanged and still collapses every unusable code into
one `unavailable`.

An emailed-code sign-up reads the refusal out of the 403 body (`{ code, message }`). The
other two finish as navigations and cannot be answered with a body, so Better Auth
redirects to the error callback the console named, with `?error=<code>` on it —
the same three values either way, which is what lets the console have one set of
copy. `signInOptions { inviteRequired }` reports the setting, so the sign-up screen
says "registration is by invitation", keeps the code input open, and renders each
refusal as its own alert.

**What the console says when it cannot know** (SUP-176, as SUP-410 left it). The
screen's pre-check calls the public lookup, which answers one `unavailable` for a
spent code and for one that was never issued alike, and the copy it renders used
to fill that gap with "it may already have been claimed" — which told the one
visitor whose link really had been spent that they had probably mistyped it. The
sentence now names both outcomes and neither first. For a while the screen also
submitted an `unavailable` code, because the router's typed 403 was the only
place the two came apart; a submit needs a mailed code, an invite-only deployment
no longer mails one for a code it would refuse, so the button is held in every
state but a confirmed invitation and the free `GET /v1/invites/:code` stays
collapsed.

**One window the check does not cover.** The pre-check is a read, and the seat is
still claimed by the atomic `UPDATE` inside the grant that follows the insert. It
has to be: Better Auth holds an open read transaction across the hook, and a write
from a second connection inside it is refused with `SQLITE_BUSY` immediately — in
WAL as well as in the default journal mode, because a read snapshot cannot be
upgraded past another connection's commit. So two sign-ups submitted within
milliseconds of each other **on the same code** both get an account and only one
gets the credit. Every other way of presenting an unusable code is refused before
anything is created, and the loser of that race is logged by
`SignUpProvisioning` — on an invite-only deployment that WARN is the only way an
account without credit can come into being.

**Withdrawing a code.** A code that turns up on a mailing list, a forum or a
screenshot has to be retractable in one command, and a campaign that was mailed by
mistake has to be retractable whole (SUP-159):

```bash
node apps/router-api/dist/cli/invites.js disable --code ABCD-EFGH-JKMN
node apps/router-api/dist/cli/invites.js disable --campaign launch-2026-10-devs --unspent-only
node apps/router-api/dist/cli/invites.js restore --campaign launch-2026-10-devs
```

Each prints how many codes it changed — `withdrew 4996 of 5000 codes (2 already
withdrawn, 2 spent and left in circulation)` — and exits `1` when the target
matched nothing, so a script can tell a closed leak from a mistyped code. Running
`disable` twice is not an error and does not move the timestamp that records when
the code was retired.

`restore --campaign` clears **every** withdrawal in the campaign, including a code
retired on its own for a leak earlier: the column records that a code is withdrawn,
not why. Read the counts before running it — `restored 4998 of 5000` on a campaign
you only meant to un-disable wholesale is the leak back in circulation — and
withdraw that code again by `--code` afterwards if it was one of them.

**A withdrawal never touches credit already granted.** `disabledAt` is read when a
seat is claimed and nowhere else, so no balance, no `credit_transactions` row and
no `invite_redemptions` row is affected: retiring a campaign mid-flight stops the
*next* sign-up and leaves every account that already redeemed exactly as it was.
`--unspent-only` is about tidiness rather than safety — it keeps `disabledAt`
meaning "an operator retired this", so a campaign's disabled count stays readable
afterwards.

**On a cluster whose space is published there is no shell**, which is why the same
two operations are also console mutations:

```graphql
mutation { disableInviteCodes(input: { code: "ABCD-EFGH-JKMN" }) { target matched withdrawn } }
mutation { restoreInviteCodes(input: { campaign: "launch-2026-10-devs" }) { restored } }
```

Both are behind `auth.adminEmails`, like `inviteCampaigns`, and both write a WARN
naming the operator — on a frozen deployment the container log is the audit trail.
Withdrawal has an API where *minting* deliberately does not, and the asymmetry
runs in the safe direction: generating codes creates credit and stays a CLI behind
database access, while this only ever stops it. A kill switch that cannot be pulled
on the cluster the codes were mailed for is not a kill switch.

## Product analytics

The launch campaign is measured, and the console still makes **no third-party
request** (ADR-006; the taxonomy is `docs/contracts/analytics-events.md`).

```yaml
analytics:
  posthog:
    host: https://eu.i.posthog.com   # POSTHOG_HOST
    requestTimeout: 3s
  ingestPerMinute: 60                # per source address on POST /v1/console-events
```

`analytics.posthog.projectKey` is normally set from `POSTHOG_PROJECT_KEY` — a
write-only ingest key, not a secret — which `loadRouterConfig` maps into this
section as its lowest-precedence layer. With no key every event is discarded and
the boot says so once, which is the state of every developer machine and every
test.

**Whether it is alive is reported, not assumed.** The key is a deployment
environment value rather than an image build argument, so nothing stops a rebuild
from leaving it out — and a deployment that lost it looks exactly like a working
one, since the ingest answers `202` either way and both sinks swallow what they
lose. `/health` therefore carries `analytics: { status, dropped }`:
`configured` or `disabled` for the sink the process actually built, and a
monotonic count of events lost since boot, whether the disabled sink discarded
them, PostHog refused them or the host could not be reached (SUP-464). Like
`mail`, it never makes `/health` itself fail: a missing chart is not an outage.
`/health` is unauthenticated, so that is all it says — no key, no key prefix, no
host. The chart does not publish `/health`, so on a deployment the place to read
this is `GET /admin/health`, the same document behind the operator's session
(SUP-479): `curl -b "$COOKIE" "$API/admin/health"`.
`configured` answers "did the variable arrive", not "do events land": a key that
is present and wrong also reads `configured`, since PostHog accepts a capture for
a project that does not exist.

**Six of the eight events are captured server-side**, at the boundary where the
fact they report is committed: `signup_completed` and `invite_redeemed` from the
sign-up hook, `api_key_created` from the mutation, `first_request_sent` from the
meter, and SUP-146/SUP-149's two from theirs. Each carries a `uuid` derived from
the row it reports, so a retried hook cannot show as two conversions. Nothing is
ever captured that the database does not already hold: no email, no name, no IP,
no free text, and `$ip: null` on every event.

**The other two are posted by the browser** to `POST /v1/console-events`, this
service's own ingest, and validated against the taxonomy's allow-list before they
leave. The path avoids every word a blocklist's path rules are written with — the
first spelling, `/v1/analytics/events`, matched EasyPrivacy's default rule and was
cancelled in the browser (SUP-463), and it still answers for one release so a
split deploy drops nothing. A browser SDK would have bought those two and written a persistent
identifier to the visitor's device — which is what needs a consent banner, and a
banner in front of the campaign we are measuring costs more than two events are
worth. `signup_started` is captured anonymously and is a volume, never a funnel
step; the two halves of the funnel are joined on `campaign`.

## The second grant, for feedback

When the first $100 runs out the console offers another one in exchange for
telling us how it went (SUP-149). The timing is the whole design: the only moment
an account is demonstrably engaged is the moment it has burned through the grant
and wants more, and feedback collected at any other time is politeness rather
than a roadmap.

```yaml
feedback:
  grantMicros: 100000000        # what a completed form credits
  offerBelowMicros: 5000000     # offer below $5 — before the wall, not after
  minMeteredTokens: 1000        # the account must actually have used the first grant
  tokenTtl: 30m                 # how long the link in the console stays good
  webhooksPerMinute: 60
  form:
    provider: typeform
    url: https://superprotocol.typeform.com/to/XXXXXX
    webhookSecret: ${CR_FEEDBACK_WEBHOOK_SECRET}
```

Without `form` the feature is inert end to end: no offer is made and the webhook
is a hard 404.

**Eligibility is decided in the backend, never in the browser.** All four
conditions have to hold: the account redeemed a first grant, its balance has
fallen below `offerBelowMicros`, it has actually sent requests
(`minMeteredTokens`, so the grant cannot be farmed by an account that never used
the first one), and it has not already taken a feedback grant. The console asks
`feedbackOffer` and renders what it is told; it never computes eligibility from
the balance it happens to be holding.

**The form is a third party's, so the link carries a signed statement rather than
an identity.** `feedbackOffer` returns the form URL with a hidden field `t`: an
HMAC over user id, workspace id and issue time, valid for `tokenTtl` — minutes,
not days, because its only job is to survive the walk from the console to the
submit button. A raw user id there would be a way to mint $100 into a stranger's
account by typing theirs into a public form.

**The submission comes back through `POST /v1/webhooks/typeform`**, which
verifies the provider's own HMAC over the raw bytes *and* our token before
anything is written, then applies the grant through the same ledger path an
invitation uses — `kind: grant`, `idempotencyKey` `feedback:<userId>`,
`reference` `feedback` so the Credits screen can name its origin. Everything is
replay-safe: a webhook delivered twice grants once, and a token used twice grants
once. See `docs/contracts/data-model.md` invariant 7.

**The answers are stored here too, not only at the provider.** A question asked
in a form we might stop paying for should not take its answers with it, so every
verified submission is kept — credited or refused — in `feedback_submissions`.
The hidden token is not: a credential in an analytics table is a credential in
every backup of it.

**Setting the form up.** No agent and no laptop holds the Typeform credentials.
`.github/workflows/typeform-setup.yml` is a `workflow_dispatch` job that creates
or updates the form from `docs/feedback-form.json`, mints a fresh
`TYPEFORM_WEBHOOK_SECRET`, registers the webhook against this deployment's URL,
and writes the secret back as a repository secret and into the deployment
environment. Re-running it rotates the secret and re-points the webhook; the form
itself is matched by title, so the questions can be edited in Typeform's own
editor without the job undoing them.

## Moving a deployment's data across a redeploy

A published deployment is replaced, not upgraded in place, and its database goes
with it. What carries the small dataset that matters across is an **export** from
the old deployment and an **import** into the new one, both in the console under
**Administration → Export & import** and both restricted to `auth.adminEmails`
(SUP-271).

The export is one gzipped JSON document, `router-export-<date>-<host>.json.gz`,
built for the request that asked for it and kept nowhere on the server:

| Section | What it carries |
| --- | --- |
| `users` | id, address, name, `emailVerified`, sign-up date; plus `origin` (invite / bootstrap / open), `invitedByCodeId` and `role`, which are informational |
| `workspaces`, `workspaceMembers` | every workspace with its balance, Stripe customer id and auto top-up settings, and who belongs to it |
| `creditLedger` | the whole append-only ledger — grants and usage debits alike — with its idempotency keys. Per-request debits are the one thing not copied row for row: each names the generation it charged for, the generation log stays behind, and a charge for a request the new deployment has no row for is a bill nobody can check (SUP-446). They are carried as **one usage entry per workspace per calendar month** for exactly the same total, described as carried over and naming no generation |
| `inviteCodes`, `inviteRedemptions` | **every** code, the unredeemed ones included, and which account spent which |
| `inviteCarriedRedemptions` | who spent a code on a deployment this one is not — carried in by a codes CSV import (SUP-272) and carried on from here, so a code that arrives already spent still names its redeemers. A redemption whose account this deployment no longer has travels as one of these rather than being dropped |
| `apiKeys` | every `/v1` credential as it is stored — `sha256(key)`, display prefix, name, model scope, spend limit and the spend counted against it, rate limits, expiry, last use and revocation |
| `externalEndpoints`, `trustedMeasurements` | the registered upstreams with their models and pinned digest, and the trust list |

`counts`, `totalBalanceMicros` and `integrity.contentSha256` (SHA-256 over the
canonical JSON of `data`) are derived from the data; `source` names the
deployment that wrote the file — its `server.publicBaseUrl`, router version and
the evidence digest it last published for itself. Ids are the rows' own, instants
are ISO-8601 UTC, money is integer micro-USD as a decimal string.

`contentSha256` is a **checksum, not a signature**: it catches a truncated,
damaged or half-written file, and the import re-derives it and refuses a
mismatch — but nothing in the bundle proves who wrote it. The file is trusted
because of where it was downloaded from and who carried it, not because of what
it contains. Do not describe an export as signed.

**Left behind, by design:** chats and messages, generations and activity (see
`creditLedger` above for what that means for the spend they were charged for),
evidence snapshots, feedback answers, preferences; sessions and every credential
Better Auth holds (the `account`, `session` and `verification` tables are never
read); and the upstream API key of an external endpoint, which is sealed under
the old deployment's `CR_API_SECRETS_KEY`. Which table is in which half is not a
matter of reading this page: `data-migration/bundle-coverage.ts` records the
decision for every entity in the schema, and a spec fails the build when a new
one is in neither list — a table nobody classifies is a table the next rebuild
drops in silence, which is what happened to the API keys (SUP-445).

**The API-key hashes are the one thing in the file worth a paragraph.** A `/v1`
key is stored as `sha256(secret)` over 32 bytes of CSPRNG entropy, so the stored
form has no feasible preimage: carrying it moves the ability to *recognise* a
key, never the ability to present one, and the file still cannot be used as a
credential against any deployment. That is what lets a key configured into a
Gatekeeper, an IDE or a script keep working across a redeploy — before SUP-445
every rebuild revoked all of them, and the only symptom was a bare
`401 invalid_api_key` on an account that otherwise looked untouched. The file
therefore holds **no secret**, and it does hold personal data, invitation codes
that can still be redeemed and those hashes: keep it private, and delete it once
the new deployment is verified. A bundle with any *other* credential-shaped field
in it is refused on both sides — the export will not write one and the import
will not read one; the exact paths excused are listed, with their reasons, in
`CARRIED_NON_CREDENTIAL_PATHS`. An older build handed a file that carries the new
section refuses it on that guard rather than importing it without the keys.

**Import into a build at least as new as the one that wrote the file.** A
version this build does not know is refused outright, but a *section* it does
not know is dropped in silence — that is what makes a new section additive, and
it is also how an older build would read a newer file: everything it knows, and
nothing of what it does not. Across a redeploy that direction never comes up;
if you have to take an export into an older build, check the section list above
against that build first.

The import takes the file into a deployment that holds **nobody else's data** —
a fresh one, or one this same source was already imported into (SUP-481) — and
always in two steps:

1. **Check file** — a dry run. It shows where and when the file was exported, its
   SHA-256 (compare it with the value the export screen showed), the total credit
   balance, and per section how many rows are in the file, would be created, are
   already here, or collide. Nothing is written.
2. **Import** — enabled only after a clean check, and only for the file that was
   checked (the request carries the hash the check reported).

It refuses, writing nothing, when: an account exists here that is neither in the
file nor an operator's own (`auth.bootstrapEmail`, `auth.adminEmails`) **and**
nothing here came from this file's deployment; the file's schema version is not
this build's; its contents do not match its own
hash, counts or total; a workspace balance does not equal the sum of its ledger
entries; or a row collides with a different one here (a taken slug, an invitation
code already issued here under another id, an API key whose credential is already
registered here under another id, a taken endpoint name or model id).

Three things about what it writes:

- **The operator who claimed the new deployment is merged, not duplicated.** The
  bootstrap account gets a new id on every deployment, so the exported account of
  the same address is mapped onto it: its ledger and attribution land in the
  workspace the operator owns here. A grant the new deployment already made to
  that account (the sign-up credit) is not credited twice.
- **Balances are re-summed from the imported ledger**, never copied — the same
  invariant every other balance obeys (`contracts/data-model.md`, invariant 3).
- **API keys arrive usable.** The hash is written exactly as exported, which is
  what `ApiKeyService.authenticate` looks a presented key up by, so nobody has to
  re-issue anything; the spend limit arrives with the counter it is measured
  against, so a key that had $0.50 of its cap left still has $0.50; and a revoked
  key arrives revoked. The report says how many came across and how many of them
  are still live.
- **Spend made before the migration arrives as one ledger entry per month.**
  The money is identical to the micro-dollar; what is gone is the per-request
  breakdown, which lived in the generation log the file does not carry — the
  monthly shape survives, so a bill for a month before the migration is still
  answerable. Activity and Logs on the new deployment therefore count only the
  traffic it has served itself, and the Credits screen says in words where the
  rest was spent. A file from a build before SUP-446 still carries the
  per-request debits: the dry run reports how many, and the import collapses
  them on the way in.
- **External endpoints arrive switched off, with no key.** Enter each upstream
  key again under Administration → External endpoints, then enable the endpoint;
  it is attested before it serves, like any other. The trust list is live at once.

Accounts are created without any credential, so nobody is signed in by the
import: each person proves their address again on the new deployment, and finds
their workspace, balance and attribution there. Operators are still named by the
*new* deployment's `auth.adminEmails` — the `role` in the file is not read.

Importing the same file twice is safe. Accounts are written through Better Auth's
connection and everything else in one transaction, so an import interrupted
between the two is completed by running it again: rows already present are
counted as such and skipped.

**Importing a *later* export of the same deployment is the normal last step of a
cutover** (SUP-481). The old deployment keeps serving while the new one is
imported and verified, so by the time the hostname moves the new one is a few
rows behind — and the only way to close that gap is to export again and import
again. That second import is allowed on a deployment that has been signed up to
in the meantime, because the deployment remembers where its data came from: a
`data_imports` row from the same `source.publicBaseUrl`, or a row here under an
exported row's own id (which is the evidence left on a deployment imported by an
older build, or when the source was renamed between the two exports).

A later export says two kinds of new thing, and the import does both:

- **Rows this deployment does not have** are created, as always.
- **Rows it does have are brought up to date**, because a row of the bundle is
  that row one export later. Without this a seat spent on the old deployment
  arrived unspent — the gate is `invite_codes.redemptionCount`, so a single-use
  launch code could be redeemed a second time here — and a key revoked there
  arrived live. Three rules bound it: never through a mapping (the operator's own
  account and workspace are folded into the ones they have here, and those keep
  this deployment's name); never a column another row could already hold (a
  workspace slug, an endpoint name, a sidecar port — a rename must not be able to
  refuse the catch-up import); and never backwards, so a key's spend counter and
  last use take the larger of the two values, a revocation or a withdrawal the
  earlier, and a code's seat count the seats actually spent on *both*
  deployments. The ledger and the redemptions are never rewritten — they are
  records of things that happened — and neither are accounts: Better Auth owns
  that table, and an address held here by a different account is a conflict, not
  an update.

What the file is *not* the authority on, even for a row it carries, is anything
this deployment's operator set by hand. An imported external endpoint arrives
switched off and keyless, and runbook step 6 is where somebody enters the key,
enables it and approves a deployment of that upstream — so `enabled`, the sealed
key, a model's own switch and the **pinned evidence digest** stay as they are
here. The pin travels in exactly one case: a `baseUrl` that has moved, because
that is the shape SUP-435 requires of an edit which re-points an endpoint — one
that states an approval of its own, or withdraws the pin by stating none. What
does follow the file is what the source's catalogue says a model *is*: its name,
its upstream name, its context length, its capabilities and its prices.

Anything here that the file does not carry is left exactly as it is: the account
that verified the deployment, its workspace, its balance and its keys. The report
counts both halves per section — **updated** and **kept here** —
and names the export already taken; the dry run shows all of it before anything
is written. One thing an import never does is *remove*: a trust-list entry
withdrawn on the source has to be withdrawn here by hand, and the report says so
when there is a local-only entry to think about.

Two things still refuse: an exported address that a *different* account here
holds (merging two identities is not something an import may guess at), and a
deployment whose own accounts came from some other source. And one thing it
allows that is worth knowing: two deployments imported from one export share its
ids, so a bundle from a *sibling* rebuild reads as "this dataset" too. Nothing
can stumble into that — every id elsewhere is a fresh UUID — but merging two
siblings that have diverged is guesswork of the kind the refusal above exists to
prevent, so do it deliberately or not at all.

Both actions leave an audit line (`warn`) naming the operator, the bundle's hash
and its row counts, and never an address or a code:

```
Deployment export downloaded by admin@example.com — sha256 8135…0659: 42 account(s), 42 workspace(s), 118 ledger entr(y/ies), 50 invitation code(s) (31 unredeemed), 37 API key(s) (29 live), 2 external endpoint(s), 3 trusted measurement(s).
Deployment import by admin@example.com — applied; from https://api.old.example.com, sha256 8135…0659: users +41, workspaces +41, …
```

### Redeploy runbook

**The old deployment stays alive until the new one is verified serving.** It is
the rollback: repointing hostnames back to a deployment that still holds the data
takes a minute, restoring a deleted one is not possible at all. A deployment with
real users on it is never deleted first — the rehearsal this procedure comes from
is SUP-305.

#### Phase 0 — before the window

- The new listing is published and the charts its version pins are live on the
  chart repository. Check the repository index rather than the listing.
- The upstream API key of every registered external endpoint is to hand: they
  arrive switched off and keyless, and only an operator can re-enter them.
- One person writes the DNS records for the hostnames, and only one. Two writers
  chasing a rotating verification token is how a deployment ends up unreachable.
- The users are told, in advance, what a migration costs them: **chat history is
  lost**; API keys, balances, invitation codes and signing in by emailed code are
  unaffected — the bundle carries the key hashes, so a key configured into an
  agent keeps working (SUP-445).

#### Phase 1 — export first, while nothing has been touched

1. **Export** on the old deployment (Administration → Export & import → Download
   export), and the codes CSV too if the deployment issues invitations.
2. **Verify the file before relying on it:** its `integrity.contentSha256` equals
   the SHA-256 the screen showed, and its `counts` match what the console shows —
   accounts in Sign-up statistics, rows in the Codes tab, a couple of balances,
   and the seat count of any multi-seat code.
3. Keep **two copies off the cluster**. The file holds personal data and live
   redeemable codes: not an issue attachment, not a chat, not a shared bucket.

**Go / no-go:** the export downloads, opens, and its counts match the live
console. If not, stop — nothing has been touched and nobody has noticed.

#### Phase 2 — build the new install beside the old one

4. **Deploy the new version on temporary hostnames**, with the old deployment's
   parameters copied exactly. Both deployments serve at once; users stay on the
   old one throughout this phase.
5. **Claim it** with its own bootstrap token (see *First sign-in on a fresh
   deployment*), using the **same address** as the old operator so the two
   accounts merge, and make sure that address is in `auth.adminEmails`. Nobody
   else signs up on it: one stranger account makes the import refuse.
6. **Check file** → confirm the source deployment, the SHA-256 and the counts,
   and read the notes. Then **Import**.
7. **Re-enter the upstream API key** of each external endpoint and enable it. It
   re-attests within seconds; the pinned evidence digest survived the import, so
   nothing has to be approved again.
8. **Verify on the temporary names:** every code with its status and remaining
   seats, Sign-up statistics, two or three balances, a real user signing in by
   emailed code, one generation with a freshly issued key — and **a key issued
   before the export still authenticating**,
   `curl -H "Authorization: Bearer sk-tee-v1-…" https://<temp-host>/v1/models`,
   with API Keys listing the same keys and the same spend used against them.
   Chat history is empty; that is expected. The real sign-up this step asks for
   is part of it and does **not** spoil the second import in Phase 3: a row this
   deployment grew on its own is kept rather than overwritten.

**Go / no-go:** every check in step 8 matches Phase 1. If not, stop and delete
the new install — the old deployment is still serving its own hostnames and
nothing has changed for anyone.

#### Phase 3 — cutover

9. **Announce the window and freeze use, then catch up the drift.** Anything
   that happens on the old deployment after the Phase 1 export is not in that
   file, so export it again now, **Check file**, and import it into the install
   built in Phase 2. The check reports what the first import already brought as
   *already here*, the rows whose state has moved since — a seat spent, a key
   revoked — as *updated*, whatever this deployment grew during Phase 2 as *kept
   here*, and only the rows served in between as new (SUP-481). Before that, a
   second import added rows it did not have and did not update the ones it did,
   so the only safe answer was to delete the install and redo Phase 2 from a
   fresh export.
10. **Park the old deployment** on spare hostnames: unpublish → reconfigure the
    hostnames → publish. A published deployment refuses to be reconfigured, which
    is why every rename is that three-step; the real hostnames go dark here.
11. **Move the new deployment onto the real hostnames** the same way, write or
    refresh the verification records the platform asks for, and wait for both
    hostnames to read verified and for the certificate.
12. **Smoke test on the real names:** the console and the API answer, a user
    signs in by emailed code and sees their balance, a code redeems, a generation
    runs.
13. **Withdraw the temporary records** by hand — a renamed deployment can leave
    its old DNS records behind (SUP-310).
14. Tell the group it is back, and name the one re-do again: chats are gone.
    Keys are not — anyone who was told otherwise before SUP-445 can stop
    re-issuing.

**Budget 10–20 minutes of dark window, not one.** Each rename is an unpublish and
a publish, hostname verification goes through the platform's own resolver with a
cache, and a hostname it has never seen may need a fresh certificate issuance.
The measured steps on a platform-managed zone were 7 s to reconfigure, ~60 s to
serving; a hand-written zone is slower.

#### Rollback, and afterwards

- **Rollback is repointing:** move the real hostnames back to the parked
  deployment — unpublish → reconfigure → publish. Its data is exactly as the
  export left it.
- Keep the bundle and the codes CSV until the new deployment has served for a
  day; they are what makes a second attempt possible.
- Delete the old deployment only then, and withdraw its parked records with it.
- **Delete the export files** once they are no longer the rollback.

#### What does not survive, whatever the procedure

- Chats and generation history. Nothing carries them.
- The upstream API key of an external endpoint (step 7) — it is sealed under the
  old deployment's `CR_API_SECRETS_KEY`, so only an operator can re-enter it.
  Users' own `/v1` keys *do* survive (SUP-445).
- The deployment's own evidence digest changes, as on any redeploy: anyone who
  pinned the old one — a gatekeeper, a tenant — has to approve the new one.

### Taking the export on a schedule

The export step above is the one that is not there when it matters: production
lost its data on 2026-10-13 because the only copy lived inside the deployment
that died, and nobody had run an export (SUP-308, SUP-313). An export taken when
somebody remembers is not a backup.

[`tools/scheduled-export/`](../tools/scheduled-export/README.md) is a systemd
timer for an operator's own machine that takes the bundle and the codes CSV once
a day, verifies both against what the deployment declared, copies them to object
storage, and says so loudly when a run fails or comes back empty. It signs in
with `auth.bootstrapToken` — the only credential that works unattended, since
every other sign-in path is a code mailed to a mailbox — so each run leaves a
`Break-glass sign-in` line in the log.

It is operator tooling and not part of the router: nothing in it deploys, and the
deployment does not know it exists. Because that credential belongs to one
deployment and a redeploy mints a new one, the timer reads it off the current
deployment at run time — from the marketplace that made it, the same value its
credentials dialog shows — rather than keeping a copy that a redeploy turns into
a 401 (SUP-438). A stored `ROUTER_BOOTSTRAP_TOKEN` is still honoured, as the
fallback for a marketplace that cannot be reached and as the whole credential
for a deployment that was not made by one; a run that falls back says so on the
alert issue, because a backup quietly back on a deployment-scoped secret is the
defect re-arming itself.

**A redeploy re-arms it or kills it.** The credential is one deployment's, so
the old deployment's token is a 401 the moment the new one serves. With
`MARKETPLACE_ORIGIN` configured the timer host finds the new token by itself and
there is nothing to do — confirm it with one manual run. Without it, paste the
new token into `ROUTER_BOOTSTRAP_TOKEN` in `~/.config/router-export/env` on the
timer host and run `router-export.sh --local-only` to prove it. **A redeploy that
skips this leaves the backup dead until the next failed run is noticed**, which
is how the 2026-10-20 export came to 401 (SUP-438). Do it in the same window as
the cutover, not afterwards.

The right version of this is the router
pushing its own bundle to an export target given as a deployment parameter, the
way the SMTP password is given, so the file never transits an operator's machine
at all. Until that exists, the timer is what stands between an incident and a
rebuild from an empty database.

### A parked rollback is not finished until it serves a completion

A deploy train ends by parking the previous deployment on its own hostnames so
there is something to fall back to. Parking is `unpublish → reconfigure →
publish`, which is a full pod bring-up, so the parked deployment comes up from
its stored configuration rather than from the sequence that built it — and that
is a path worth checking rather than assuming.

**The acceptance check is a generation, not a health page.** Published, evidence
200, console 200 and a working sign-in are all things a deployment that cannot
serve anything will report. After the hostnames move, take a key on the parked
deployment and complete once through it:

```bash
curl -s -X POST https://<parked-api-host>/v1/chat/completions \
  -H "Authorization: Bearer sk-tee-v1-…" -H 'content-type: application/json' \
  -d '{"model":"<model>","messages":[{"role":"user","content":"ping"}],"max_tokens":8}'
```

A 503 with `"type":"gatekeeper_error"` means the external endpoint is not
serving, whatever the rest of the deployment says. Administration → External
endpoints names the reason; `lastCheckedAt` empty means no verification has been
attempted at all, which is a listener that is not up rather than an upstream
that is refusing.

**If the endpoint is not serving**, first establish which sidecar you have, from
the **gatekeeper image digest the deployment pulled** — that is readable from the
marketplace without reaching the cluster, which is the situation this section is
written for. (`gatekeeper version` inside the container answers too, but it needs
an exec you most likely do not have. There is no `--version` flag.) A sidecar
carrying SUP-537 — the first gatekeeper release after it — brings its own
listeners back within seconds and reports a bind it cannot make as `broken` with
the reason, so on those builds this is a state to read rather than to repair.

On an older sidecar, the recovery that needs no cluster access is to make the
endpoint's *spec* change, because that is the only thing that has the sidecar
rebuild it — and the spec is the **rendered `upstream`, which is scheme and
authority only**:

1. `updateExternalEndpoint` with a `baseUrl` whose **host or port differs**, and
   `evidenceDigest` set to the digest the endpoint already holds, so the approval
   survives the re-point (SUP-252).
2. A second `updateExternalEndpoint` putting the original `baseUrl` back, again
   stating the digest.

**A path or query edit does nothing at all** — not "less", nothing. `baseUrl` is
canonicalised to scheme-and-authority on the way into the row, so appending `/v1`
is not even recorded as a change: no re-render, no reload, no rebuild, and the
mutation returns success. It is the first thing most people try, because changing
the host of a production-adjacent endpoint feels like the risky option. It is
also the one edit that cannot work.

Toggling `enabled`, re-pinning the digest and editing a price are no-ops for this
purpose too, for a different reason: they do re-render, but they do not touch the
upstream, the listen address or the tuning, which are the only fields the sidecar
compares when deciding whether to rebuild an endpoint.

Do this to a parked deployment, never to the one serving traffic — and verify the
recipe on a test stand before using it on the only fallback you have.

**If you have to go back to an older build**, know what its import will say. A
file written by a build that carries the `apiKeys` section is refused by any
build that predates it, with:

```
The export carries credential-shaped fields (apiKeys, apiKeys[].keyHash, apiKeys[].tokensPerMinute). A router export never does, so this file is refused.
```

The message blames the file; the cause is the build, and the file is perfectly
valid one version forward. Nothing is written on either side — the refusal
happens while the file is being read, before the dry run plans anything — so the
way back is a file the older build wrote itself, or a build at least as new as
the file (verified against the parked 0.18.3 deployment, SUP-445).

## Running it

```bash
pnpm nx run @confidential-router/router-api:build       # → apps/router-api/dist
node apps/router-api/dist/main.js                        # serve
node apps/router-api/dist/cli/run-migrations.js          # apply the schema
```

SQLite applies migrations at boot (`database.migrationsRun: true`, the
development default). PostgreSQL deployments run the migration CLI **once**,
from a job or an init container, and leave `migrationsRun` off — otherwise
every replica races the others at startup.

**The migration runs before the new image serves, not after.** TypeORM writes
every column the entities declare, so an image started against a schema it is
newer than fails on *writes it did not change*. The current example is
`credit_transactions.grantedByUserId` (SUP-406): a router booted before that
migration lands rejects every ledger write — purchases and usage debits
included, not merely the operator grants the column was added for. Order the
rollout `router-api-migrate` → router, and treat any release that adds a column
to a hot table as one that cannot go image-first.

Container image: `router-api.dockerfile`, published to ghcr by the release
workflow. `docker/docker-compose.yml` runs the API, the console and PostgreSQL
together; `--profile demo` adds the two stand-ins that make it answer real
generations. `docker/README.md` first — the credentials in it are committed.

## See also

- [`docs/quickstart.md`](quickstart.md) — the whole product in ten minutes
- [`docs/gatekeeper.md`](gatekeeper.md) — the other side of the connection
- [`docs/contracts/router-api.md`](contracts/router-api.md) — the `/v1` and GraphQL contracts
- [`docs/contracts/data-model.md`](contracts/data-model.md) — the tables
- [`docs/adr/`](adr/) — attestation topology, auth, billing
- [`apps/router-api/README.md`](../apps/router-api/README.md) — building and hacking on it
