# Router API contract — OpenAI-compatible REST subset

Base URL: `https://<endpoint-hostname>/v1` (direct) or `http://127.0.0.1:<port>/v1` (through the
gatekeeper — same paths, same bodies; the gatekeeper is a transparent forward proxy). Implemented by
`apps/router-api` (SUP-73); the contract is the OpenAI API where specified and silent where not.

## Authentication

- `Authorization: Bearer sk-tee-v1-<43 chars base64url>` on every `/v1/*` request. No cookies, no query
  params. Missing/invalid → `401 invalid_api_key`; revoked/expired → `401 api_key_revoked` /
  `api_key_expired`.
- Key format: prefix `sk-tee-v1-` + 32 random bytes base64url. Stored as `sha256(key)` + first 12 chars
  (`sk-tee-v1-4f`) for display. Shown in full exactly once, at creation.
- Optional `X-Request-Id` (echoed) and `X-Confidential-Router-Generation-Id` (response) headers.

## Endpoints

| Method & path | Status | Notes |
| --- | --- | --- |
| `POST /v1/chat/completions` | required | non-stream and `stream: true` (SSE) |
| `GET /v1/models` | required | OpenAI list shape + extension fields |
| `GET /v1/models/{id}` | required | single model |
| `POST /v1/completions` | required | legacy text completions, same streaming rules. Served for **every** model with a chat route — forwarded when the backend serves it, translated otherwise |
| `POST /v1/embeddings` | optional | only if the model's `capabilities` include `embeddings` |
| `POST /v1/audio/transcriptions` | optional | only if the model's `capabilities` include `transcription`. **`multipart/form-data`**, synchronous only — no streaming, and `POST /v1/audio/translations` is not served |
| `GET /v1/generation?id=` | required | metering record of one generation (OpenRouter-style) |
| `GET /v1/evidence` | required | raw passthrough of **this deployment's** latest published bundle; no key |
| `GET /v1/evidence/{endpoint}` | required | the same, for a named endpoint — or for a registered external upstream; no key |
| `GET /v1/invites/{code}` | extension | **not OpenAI**: what an invitation code grants. No key, rate-limited per source address |
| `POST /v1/console-events` | extension | **not OpenAI**: the console's first-party event ingest. No key; session-optional. Also answers on the superseded `/v1/analytics/events` for one release |
| `POST /v1/webhooks/typeform` | extension | **not OpenAI**: feedback form submissions. No key; two signatures instead |
| `POST /v1/webhooks/resend` | extension | **not OpenAI**: what the mail provider says became of a message. No key; the provider's signature instead |
| `GET /.well-known/swarm-evidence` | platform | served by the platform ingress, not by router-api — **and with no CORS headers**, so a browser cannot read it cross-origin |
| `GET /health` | operational | **not** under `/v1` and not OpenAI: what an orchestrator's probe reads, and the one place a subsystem that has quietly stopped working is visible. No key. In-cluster only — the chart does not publish it |
| `GET /admin/health` | operational | the same document from outside the cluster, behind the operator's session and `auth.adminEmails` (SUP-479) |

Unsupported OpenAI paths return `404 {"error":{"type":"invalid_request_error","code":"not_found"}}`.

### `GET /v1/invites/{code}`

The one path under `/v1` that is neither OpenAI-compatible nor key-authenticated, because its caller has
not got an account yet: the landing page and the sign-up form use it to say "your $100 credit is ready"
before the visitor commits to anything. Answers Nest's ordinary JSON, not the OpenAI envelope. Always
`Cache-Control: no-store` — a grant that has just been spent must stop reading as available.

The code is matched case-insensitively with separators ignored, so `abcd-efgh-jkmn`, `ABCDEFGHJKMN` and
`ABCD EFGH JKMN` are one code.

```json
{ "valid": true, "grantMicros": "100000000", "campaign": "launch-2026-10-devs" }
{ "valid": false, "reason": "unavailable" }
```

`unavailable` is the **only** reason it ever gives. Expired, exhausted, withdrawn and never-existed are one
answer here on purpose: distinguishing them would confirm to an anonymous caller that a guessed code is a
real one, which is most of the work of stealing a grant. Operators get the real reason from
`node dist/cli/invites.js stats` and the `inviteCampaigns` query.

`429` with `Retry-After` past `invites.lookupsPerMinute` per source address, on a budget of its own — a
tenant's `/v1` traffic and the landing page's lookups do not spend each other's.

Redemption is **not** on this surface, and there is no endpoint for it: a code is spent inside account
creation (`docs/router.md`, "Invitation codes"), which is what makes a grant unreplayable.

### `POST /v1/console-events`

The console's first-party event ingest. Unauthenticated or session-authenticated, `Cache-Control:
no-store`, answers `202` with an empty body.

```json
{ "event": "signup_started", "properties": { "has_invite": true, "campaign": "launch-2026-10-devs", "entry": "landing_cta" } }
```

It exists so the console makes **no third-party request**: `posthog-js` in the bundle would have bought two
events and written a persistent identifier to the visitor's device, which is what ePrivacy Art. 5(3)
attaches consent to (ADR-006 §3). The other six console events are facts the database already holds and are
captured server-side.

**The path is part of the contract, and this one is spelled the way it is on purpose.** Being first-party
escapes a blocker's *domain* rules, not its *path* rules. This ingest shipped as `POST /v1/analytics/events`
and matched EasyPrivacy's unanchored `/analytics/event` — enabled by default in uBlock Origin, Brave Shields
and AdGuard — so `signup_started` never left the browser for much of a developer audience (SUP-463).
`analytics`, `/event`, `track`, `collect`, `telemetry`, `pixel`, `beacon` and `stats` must not appear in it;
`console-events-path.spec.ts` fails the build if one does. `/v1/analytics/events` still answers identically
for one release, so a console deploy and an API deploy that do not land together drop nothing; removing it
is a follow-up.

- `event` must be one of `CONSOLE_INGEST_EVENTS` — `signup_started`, `feedback_form_opened`. Anything else
  is `400`: an event the server can derive is one a client must not assert.
- `properties` are dropped unless the taxonomy declares them for that event, and unless they are short
  scalars. The allow-list is what keeps a public endpoint from being a way to write arbitrary rows into our
  analytics.
- `distinct_id`, the timestamp and the event `uuid` are the server's. `signup_started` is captured
  anonymously whatever session the request carries; `feedback_form_opened` needs one and answers `401`
  without it.
- `429` with `Retry-After` past `analytics.ingestPerMinute` per source address, on a budget of its own.
- The `202` does not wait on PostHog. Validation, the `401` and the rate limit all happen in front of the
  response; the capture itself is started and not awaited, so a stalled analytics host costs a dropped
  event and never a slow sign-up screen (ADR-006: emission never blocks a request).

### `POST /v1/webhooks/typeform`

Where the feedback form posts a submission, and the only way the second $100 is ever applied
(`docs/router.md`, "The second grant"). Like the invitation lookup it lives under `/v1` without being
OpenAI-compatible or key-authenticated, and is registered before the `/v1` fallback.

Authenticated by **two** signatures and by nothing else:

- `Typeform-Signature: sha256=<base64>`, an HMAC over the exact bytes of the body — which is why the raw
  body parser is mounted on this path ahead of the JSON one, as it is for the Stripe webhook;
- our own short-lived token in the submission's hidden field `t`, an HMAC over user id, workspace id and
  issue time. It says *which account* to credit. Without it a public form would be a way to mint $100 into
  a stranger's account by typing their id into it.

Either one missing, forged or expired answers `401` and grants nothing; the response says which of the two
failed to nobody, because the only callers are the provider, which does not read it, and someone probing.

Once both check out the answer is always `200`, whatever it decided — a provider that does not read a 2xx
redelivers for days:

```json
{ "outcome": "granted" }
{ "outcome": "replayed" }                              // the same submission, delivered again
{ "outcome": "refused", "reason": "already_granted" }  // or not_eligible / unknown_account / error
{ "outcome": "ignored" }                               // an event that is not a form submission
```

A hard `404` where `feedback.form` is unset: an endpoint that answered would be telling a prober that this
deployment has a grant to give away. `429` with `Retry-After` past `feedback.webhooksPerMinute` per source
address — the signature is the authority, and the budget only stops an unsigned flood from spending the
service's time verifying HMACs.

### `POST /v1/webhooks/resend`

Where the mail provider posts what became of a message after the relay accepted it (SUP-551). Same shape
as the form webhook above: under `/v1` because that is the prefix the chart publishes, registered before
the `/v1` fallback, and authenticated by the provider's signature and by nothing else.

- `svix-id`, `svix-timestamp`, `svix-signature: v1,<base64>` — HMAC-SHA256 over `<id>.<timestamp>.<body>`
  under the base64-decoded `mail.webhookSecret`, which is why the raw body parser is mounted on this path
  ahead of the JSON one. The header may carry several versioned signatures, so a secret rotation overlaps
  rather than drops deliveries; a timestamp more than five minutes from this clock is refused, which is
  what stops a captured delivery being replayed back.
- `401` for any delivery that does not verify, `404` where `mail.webhookSecret` is unset, `429` with
  `Retry-After` past `mail.webhooksPerMinute` per source address.
- `200 {"recorded": n}` once it verifies, whatever it decided — `n` is how many addresses the delivery
  said something about, and `0` for the events this deployment does not act on (`email.sent`,
  `email.opened`, every `domain.*`). A provider that does not read a 2xx redelivers for days, and a
  redelivery of a message already applied changes nothing: `svix-id` is the idempotency key.

Acted on: `email.bounced` (a verdict on the address only when `bounce.type` is `Permanent` — a full
mailbox arrives through the same event and will be retried), `email.complained`, `email.suppressed`,
`suppression.added`, `email.failed`, `email.delivery_delayed`, `email.delivered`, `suppression.removed`.
The last two are the only good news, and they clear a row rather than create one.

### `POST /v1/chat/completions`

Request: OpenAI schema. Honoured fields: `model`, `messages`, `stream`, `stream_options.include_usage`,
`max_tokens` / `max_completion_tokens`, `temperature`, `top_p`, `stop`, `n` (=1 only), `seed`,
`response_format`, `tools`, `tool_choice`, `user`. Unknown fields are forwarded to LiteLLM unchanged;
the router never inspects or stores `messages`.

Response (non-stream): OpenAI `chat.completion` object. `id` is the router's generation id
(`gen-<ulid>`), `model` echoes the router model id, `usage` is authoritative (from the backend when
present, otherwise tokenised by the router) and extended:

```json
{
  "id": "gen-01J6…",
  "object": "chat.completion",
  "created": 1756550000,
  "model": "meta/llama-3.3-70b-instruct:tdx",
  "choices": [ { "index": 0, "message": { "role": "assistant", "content": "…" }, "finish_reason": "stop" } ],
  "usage": {
    "prompt_tokens": 5454,
    "completion_tokens": 362,
    "total_tokens": 5816,
    "cost_micros": 5450,
    "endpoint": "llama-33-70b",
    "evidence_digest": "sha256/6b1f…9c04"
  }
}
```

Extension fields live inside `usage` (as OpenRouter does) so OpenAI SDKs ignore them: `cost_micros`
(integer micro-USD debited), `endpoint` (router endpoint name that served it), `evidence_digest` (the
digest the platform had published for that endpoint at generation time, `null` if none — this is
"evidence coverage", a fact about publication, never a verdict).

Streaming: `Content-Type: text/event-stream`, one `data: <chat.completion.chunk JSON>` per event, a final
usage-only chunk (empty `choices`) when `stream_options.include_usage` is true, then `data: [DONE]`.
Heartbeat comment lines (`: ping`) every 15 s while waiting for the first token. The router forwards
chunks as they arrive from LiteLLM (no buffering); through the gatekeeper this is byte-streamed as well
(SUP-71). Errors after the stream started are sent as a last `data:` event with an `error` object, then
`[DONE]`.

The heartbeat covers the wait for the *upstream* too, not only the wait for the first token. If the
backend has not answered within `server.streamKeepAliveAfter` (15 s by default) the router writes the 200
and the SSE preamble anyway and starts pinging — so a slow prefill never looks like a dead socket to the
proxies on the path. Seven of 97 agent turns measured against production stalled for exactly 60 s, and in
three of them the ingress in front of the router gave up first and answered its own HTML `502`: no error
envelope, no `x-request-id`, and no row in Logs, because the request never came back through the code that
writes one (SUP-449). The price of opening early is the status line — past that point a failure *before*
the first token is delivered the way a mid-stream failure is, as a last `data:` event with an `error`
object followed by `[DONE]`, rather than as a 502/503/504. Anything that fails faster keeps its status
code, and a non-streaming request is never pre-empted: there is nothing to heartbeat into, so it waits.
One header is lost with the status line: a `429` the backend raises *after* the stream was opened arrives
as an in-stream `rate_limit_error` without its `Retry-After`. A deployment whose backend regularly takes
longer than `streamKeepAliveAfter` to say "busy" should raise the setting towards its ingress's timeout.

`[DONE]` is also where the generation *ends*, for metering: a client that closes the connection once it
has read the terminator has the whole answer and the row is `ok`. Only a client that leaves before it is
metered `aborted` with no `errorCode`, and only a verdict withdrawn under a running stream is metered
`aborted` with `attestation_revoked` (ADR-008, ruling 5). The distinction is load-bearing in both
directions — the official SDK closes the response the instant it sees `[DONE]`, so calling that an abort
would both misprice the Logs screen and leave `aborted` unable to mean "policy cut this short".

### `POST /v1/completions`

Request: the legacy OpenAI schema — `model`, `prompt`, and the generation parameters of the chat route.
Response: a `text_completion` object, with `choices[].text` in place of `choices[].message` and the same
`usage` extension; streaming is the same SSE contract with `text_completion` chunks.

**Served for every model whose `capabilities` include `completions`, which is every model with a chat
route** — and the two ways it gets served are invisible to the client bar one parameter:

- The backend declares `completions` (`models[].capabilities`, `ExternalModelInput.capabilities`): the
  request is forwarded verbatim to the backend's own `/v1/completions`. vLLM and SGLang serve it, and
  this is the only form in which `suffix` (infilling) works, because the prompt reaches the model with
  no chat template around it.
- The backend declares `chat` alone: the router serves the route itself, wrapping `prompt` in one user
  message and translating the answer back (`api/v1/completions-bridge.ts`). Metering, rate limits, the
  SSE relay and the `usage` extension are the chat route's own code — the translation is at the edges.

In the translated form four legacy-only parameters are refused by name with `400 unsupported_parameter`
rather than dropped: `suffix`, `echo`, `logprobs` and `best_of > 1`. Silently ignoring `suffix` is the
dangerous one — a client doing *parameter* infilling sends the text after the cursor there, and prose
written as if the file ended at the cursor would be pasted into the middle of it. A batch `prompt` (more
than one string) and a pre-tokenised one are refused for the same reason `n > 1` is: one metered
completion per request, and no tokeniser to turn token ids back into text.

Which clients those are is narrower than it looks, and the distinction is worth stating because it is
easy to get backwards. Cursor completion comes in two forms. A client doing *template* infilling puts
both sides of the cursor inside `prompt`, between the model's own FIM markers
(`<|fim_prefix|>…<|fim_suffix|>…<|fim_middle|>`), and sends no `suffix` at all — that is an ordinary
completions request and it is served on **any** model, translated or not. Continue with
`provider: openai` is one of these (verified on the wire, SUP-450 QA). Only a client that sends `suffix`
as a parameter meets the refusal above. What the native route buys either of them is quality rather than
admission: the prompt reaches the model with no chat template around it.

Until SUP-450 the route answered `400 unsupported_parameter` for any model that had not declared
`completions`, which is the default registration — so the production catalogue's only model refused a
path this table calls required. Continue prompts `/v1/completions` for its *apply* and *autocomplete*
roles, so the refusal surfaced as `Failed to edit <file>`, a retry of the same edit, and eventually a
dead session (SUP-447, SUP-448).

### `POST /v1/audio/transcriptions`

Speech to text, OpenAI-compatible and **synchronous** (SUP-1128). The one path under `/v1` whose request
body is not JSON: `multipart/form-data`, parsed under its own 25 MiB ceiling, with the audio part
forwarded to the upstream as the bytes the client sent.

Request: the OpenAI form. `file` (required) and `model` (required); `language`, `prompt`, `temperature`
and `timestamp_granularities[]` are forwarded unchanged, as are fields this router has never heard of.
`response_format` is honoured for `json` (default), `verbose_json` and `text`; **`srt` and `vtt` are
refused** with `400 unsupported_parameter`, because the router asks every upstream for `verbose_json` —
that is the only shape carrying the `duration` the per-second meter is built on — and subtitles cannot be
rebuilt from it without inventing cue boundaries.

**`stream` is refused, not ignored**: a truthy field — and any value this router cannot read as false —
is `400 unsupported_parameter` on `stream`, before anything is forwarded and with no generation row. An
absent field and an explicit false are served, because a false is a client asking for exactly what this
route does. Refused rather than dropped because the upstreams this route exists for honour the field: a
speaches-style server answers `text/event-stream` for it, and a stream read as one body comes back to the
caller as a `502` about a request that was valid by both contracts. Synchronous only is the decision for
v1 (SUP-1126), and a 400 naming the field is how a client learns it.

Only two fields are rewritten on the way out: `model` becomes the name the upstream knows it by, and
`response_format` becomes `verbose_json`. The file part is byte-identical to the one that arrived.

```console
$ curl https://<router>/v1/audio/transcriptions \
    -H 'Authorization: Bearer sk-tee-v1-…' \
    -F file=@sample.wav \
    -F model=openai/whisper-large-v3-turbo:snp
```

```json
{
  "text": "Hello there, this is a test recording.",
  "usage": {
    "audio_seconds": 3.52,
    "cost_micros": 352,
    "endpoint": "whisper-cloud",
    "evidence_digest": "sha256/6b1f…9c04"
  }
}
```

`usage` carries the same identity half as a completion's — `cost_micros`, `endpoint`, `evidence_digest`,
with the same meanings — and `audio_seconds` in place of the token counts, because a transcription has no
tokens to count. `verbose_json` is the upstream's own object (`task`, `language`, `duration`, `segments`)
with that same `usage` attached; `json` is reduced to `{ text, usage }`.

`response_format=text` answers `text/plain` with the transcript alone, so the digest has nowhere in the
body to go: it is sent as **`X-Confidential-Router-Evidence-Digest`** instead. That header is set on all
three formats rather than only on `text`, so a client that reads it does not have to know which shape it
asked for — the trust claim is the same claim either way. `X-Confidential-Router-Endpoint` and
`X-Confidential-Router-Generation-Id` are as on every other route.

**Limits.** Two of them, and they bound different things. The upload ceiling is **25 MiB**, its own and
not `server.maxInferenceRequestBytes`; over it the answer is `413 request_too_large` naming the ceiling,
with no generation row. The ceiling that decides whether a recording can actually be transcribed is a
**duration**: `transcription.maxAudioSeconds`, **300 s by default**, published as `max_audio_seconds` on
every transcription model in `GET /v1/models`. Audio the router reads a longer duration out of is
`400 audio_too_long` with `param: "file"`, before anything is forwarded and with no generation row.

The two are not interchangeable and neither can be derived from the other, which is the whole of SUP-1143.
25 MiB is 13 minutes of 16 kHz mono WAV and the better part of an hour of MP3, so bytes imply a duration
only once a bitrate is assumed; and a route answered in one body is bounded by time, not by size. Until
this was written down the size limit was the published one and the duration limit was an accident — the
leg's `connectTimeout + readTimeout`, a figure chosen for a chat completion's *first token*, which on the
deployment SUP-1129 measured worked out at about **245 s of audio** and moved with the model, the thread
count and the node. A caller who respected the published 25 MiB got `504 upstream_timeout` after two
minutes, with a message about a backend that was working perfectly.

So the deadline is derived from the audio instead, per request:

```
deadline = max(connectTimeout + readTimeout,
               transcription.startupAllowance + audioSeconds × transcription.realTimeFactor)
```

`realTimeFactor` is the deployment's declared worst case in wall-clock seconds per second of audio
(`1` by default; `whisper-large-v3-turbo` int8 on four CPU threads measured 0.50–0.64), and
`startupAllowance` is the fixed cost of a request before any audio is decoded (`30s` by default; about
12 s measured, which is why 10 s of audio took 15.9 s and 240 s took 119.0 s on the same endpoint). The
`max` is the floor and it matters: a short clip keeps the leg's full patience, because a CPU upstream
serves a few threads and a voice note queued behind a long recording waits for the long one. The three
together may not promise a request longer than an hour — the boot refuses that, because no ingress in
front of this deployment would hold the connection.

**Every hop in front of the upstream is derived from the same three numbers**, or the deadline above
never gets to fire and the caller is answered by whichever hop gave up first. The one that did was the
**egress sidecar**: its transport allowed five minutes for an upstream's response headers
(`apps/gatekeeper/pkg/proxy/upstream.go`), which is a deadline on the whole decode for an answer that
arrives in one piece, so a transcription past five minutes came back as `502 backend_unavailable` while
the upstream was still working. `responseHeaderTimeout` is therefore a gatekeeper tuning knob (default
unchanged, `5m`), and `sidecar-config.ts` renders `defaults.responseHeaderTimeout` as the worst case this
route ever waits — `startupAllowance + maxAudioSeconds × realTimeFactor`, floored at the leg timeout — so
retuning the `transcription` section retunes the sidecar with it. A **gatekeeper on a user's own machine**
is not rendered by anything and has the same default: a client transcribing recordings longer than five
minutes of decode raises `responseHeaderTimeout` in its own config (`docs/gatekeeper.md`). The ingress is
not the binding hop — the Swarm gateway's openresty holds 3600 s.

The audio's duration is read from the upload's container header, the same read the meter falls back on
(**Metering** below) — WAV, MP3, Ogg/Opus, FLAC and MP4/M4A. A container this router has no reader for,
WebM among them, is **served**, not refused: turning a reader gap into a 400 would refuse uploads this
route handles today. Such a request gets the deadline the declared ceiling would need, which is the most
this route ever waits — so `maxAudioSeconds` is enforced at admission for every format the router can
measure, and for the rest it is the deadline rather than a refusal that bounds the request. A long
recording in an unreadable container therefore still ends in `504 upstream_timeout`, with a message that
names the ceiling. A deadline that does
expire answers `504 upstream_timeout` whose message names this router's own limit and what was uploaded,
rather than a backend that "did not start answering" — a true sentence about a chat completion and a
misleading one about a route whose answer is a single body.

A caller that hangs up mid-transcription is not watched, exactly as on the other route that answers one
body: the request is finished and metered, because the decode happened whether or not anyone is left to
read it — `aborted` is defined in streaming terms. The deadline is therefore also how long the upstream's
copy of the upload can stay alive with nobody waiting for it, which is the other half of **Capacity**
below: `maxConcurrentUploadBytes` bounds how much audio one process holds at once and `maxAudioSeconds`
bounds how long each of those holds may last, so raising either is a decision about the container's
memory (SUP-1142).

A body that is not `multipart/form-data`, or whose parts this router cannot read, is
`400 invalid_multipart`; so is a form with more than 64 parts. A form with no `file` part is
`400 missing_field` with `param: "file"`, refused here rather than forwarded — nothing is sent upstream
and no generation row is written.

**Capacity.** An upload is buffered whole and stays buffered until the upstream answers, so the router
also bounds how much uploaded audio one process may hold *at once*
(`server.maxConcurrentUploadBytes`, 64 MiB by default). An upload that does not fit is answered
`503 upload_capacity` with `Retry-After: 1`, before its body is read, and no generation row is written;
a request already in flight is unaffected. It is not a rate limit — nothing about the key is at fault and
no part of its budget was spent — and it is not a ceiling on one upload: an otherwise idle process serves
an upload of any in-contract size whatever the figure says. What it replaces is the process being
`OOMKill`ed by concurrent in-contract uploads, which answered *every* caller with the ingress's own HTML
error page until the container came back (SUP-1142). Because the route is the only `/v1` body that is not
JSON, it is also the only one whose `401` is decided before the body is read: a request with no bearer
credential at all is refused without being buffered.

**Metering.** Seconds of audio, not tokens: `audio_seconds × pricing.audio_per_second_micros`, rounded up
once to the next micro-USD (see **Metering** below). The seconds are the upstream's own
`verbose_json.duration` whenever it reports one. When it does not, the router reads the duration out of
the uploaded file's **container header** — WAV, MP3, OGG/Opus, FLAC and MP4/M4A, header fields only, never
a decode — and bills that; an upload it cannot read a duration out of is billed at zero. The fallback
figure is the router's best effort rather than a receipt from the model, exactly as an estimated token
count is, and is not marked on the row.

The fallback is bounded by the upload's own size: a header duration implying less than 2 kbit/s of audio
is refused and the request is billed at zero. The header fields it reads — FLAC's sample count, Ogg's
granule position, MP3's frame count — are chosen by whoever posted the file, so without that bound a
one-kilobyte upload could declare nine hours and be invoiced for them. The bound is far below any real
encoding, so an honest file is never refused; what it can cost is a transcription of near-silence being
metered at zero, which is the safe direction.

### `GET /v1/models`

```json
{ "object": "list", "data": [ {
  "id": "meta/llama-3.3-70b-instruct:tdx", "object": "model", "created": 1756550000, "owned_by": "confidential-router",
  "name": "Llama 3.3 70B Instruct", "context_length": 131072,
  "pricing": { "prompt_per_1m_micros": 280000, "completion_per_1m_micros": 420000 },
  "endpoint": { "name": "llama-33-70b", "hostname": "llama-33-70b.tee.swarm.cloud", "tee": "Intel TDX (GCP)" },
  "capabilities": ["chat", "completions", "tools", "streaming"]
}, {
  "id": "openai/whisper-large-v3-turbo:snp", "object": "model", "created": 1766000000, "owned_by": "confidential-router",
  "name": "Whisper large-v3-turbo", "context_length": null, "max_audio_seconds": 300,
  "pricing": { "prompt_per_1m_micros": 0, "completion_per_1m_micros": 0, "audio_per_second_micros": 100 },
  "endpoint": { "name": "whisper-cloud", "hostname": "whisper-cloud.swarm.superprotocol.dev" },
  "capabilities": ["transcription"]
} ] }
```

Only models within the key's scope are listed.

`capabilities` is **what this router serves for the model, derived from what the operator declared** —
never the declared list itself (`catalog/served-capabilities.ts`). An operator declares routes the
*backend* serves (`chat`, `completions`, `embeddings`); the catalogue reports what the `/v1` surface
will accept, which is wider:

| Value | Means |
| --- | --- |
| `chat` | `POST /v1/chat/completions` is accepted |
| `completions` | `POST /v1/completions` is accepted — forwarded or translated, see above |
| `embeddings` | `POST /v1/embeddings` is accepted |
| `transcription` | `POST /v1/audio/transcriptions` is accepted. Never brings `streaming` or `completions` with it: the route is synchronous — it *refuses* `stream` rather than ignoring it — and there is no prompt to wrap |
| `tools` | `tools` / `tool_choice` are forwarded untouched and `tool_calls` deltas relayed untouched. A statement about this surface, not a promise that the model chooses tools well |
| `streaming` | `stream: true` is honoured. Absent for the two routes that answer one body, which say so differently: embeddings *ignores* `stream: true`, a transcription *refuses* it. So the value states what is honoured rather than what is accepted |

So `chat` alone is reported as `["chat", "completions", "tools", "streaming"]`, an embeddings-only
model as `["embeddings"]` — no streaming, which that route never does — and a transcription-only model as
`["transcription"]`. A model whose only route is `transcription` has no text window, so its
`context_length` is **`null`** rather than a figure, and `pricing.audio_per_second_micros` is present
beside the two per-million fields; on a model that serves no audio route the audio field is **absent**
rather than zero, for the same reason `endpoint.tee` is omitted rather than blank. Such a model also
carries **`max_audio_seconds`** — what `context_length` is for a text model, in the unit this route is
metered and bounded in: the longest recording one request may carry (`transcription.maxAudioSeconds`,
refused at admission for every container whose duration the router can read). It is published because the
alternative is the one SUP-1143 found: a client learning the real ceiling from a `504` it cannot act on. The admission gate and this list read
the same function, so a route is accepted **exactly** when it is listed; `test/v1-completions.e2e.spec.ts`
asserts that over HTTP for every declarable shape. The declared list stays visible to operators as
`ExternalEndpointModel.capabilities` / `RouteCapability` in the console schema.

Before SUP-450 this field was the declared list, so production advertised `["chat"]` for a model that
streams native tool calls all day — and a client that gates agent mode on an advertised capability had
no way to learn otherwise.

`endpoint.tee` is the TEE the endpoint's **published evidence** names: the hardware branch of the
`TeeEvidence` in the root certificate of its chain, e.g. `AMD SEV-SNP (Azure)`, read from the latest
bundle this router stored and never verified (ADR-002) — the same value the console shows as
`EvidenceSnapshot.tee`. It is **absent** while the endpoint has published nothing this router
recognises, and absent for a model served by an external upstream (ADR-008): this router reads no
evidence for an upstream's hardware, and the admin API has no field to declare it
(`console-graphql.md`, `ExternalModelInput`). What it *can* say about an upstream is the measurement
a verdict saw, which the console reads from `ExternalEndpoint.measurementSeen` rather than from the
model. Until SUP-260 the field was the operator-declared `endpoints[].tee` label from the router
config; that key is accepted and ignored now.

### `GET /v1/evidence` and `GET /v1/evidence/{endpoint}`

`{endpoint}` is an endpoint **name** or **hostname** from the router config, or the **name** of a
registered external endpoint (ADR-008; name or hostname there too). Without one, the route answers for
**this deployment's own** endpoint: the one whose `hostname` is the host of `server.publicBaseUrl`, or —
where that names no endpoint and there is only one — that one. With two or more endpoints and no match
it answers `404` rather than guessing, and the caller names the endpoint it means.

Our own endpoints are resolved first. The two name spaces are separate tables on purpose — a collision
between "a host we publish evidence for" and "a host we verify" would be a trust confusion — so a value
matching both is a misconfiguration, and the safe reading of it is the one where this deployment answers
for itself.

Either way the response is the most recently issued `/.well-known/swarm-evidence` bundle this router has
fetched **from the hostname that endpoint answers on today**, **byte for byte as published**
(`schemas/swarm-evidence-bundle.schema.json`) — the stored copy is
the publisher's own document, member order included, so hashing this response and hashing what the
platform's gateway serves for the same publication gives the same digest. `Cache-Control: no-store`: a
bundle is re-signed every few minutes and a reader is comparing freshness and digests against the live
host.

A hostname is part of that answer, not a detail of it. An endpoint keeps its identity across a
reconfigure that renames it, so the bundles stored for it can span two hostnames; only those of the
name it answers on now are served, and until that name has published something the route answers `503`
`evidence_not_fetched` rather than handing out what the previous name published (SUP-437). A request in
that state asks the publisher once, with a short budget, so the state normally resolves within the first
call rather than at the next poll.

For an external endpoint it is specifically the publication **that endpoint's last verdict named**
(`ExternalEndpoint.evidenceDigestSeen`), not merely the newest row the poller holds. Two rules meet
there and both are needed: a fetched upstream bundle is *filed* only when the TLS leaf it claims is the
leaf the egress sidecar pinned, and it is *served* only for the digest a verdict actually observed. A
document from anyone but that upstream was never filed; a real but superseded publication of that
upstream is never handed out. The upstream may well be publishing something newer — that is what the
`503` below covers until the next verdict catches up.

Refusals, told apart on purpose:

| HTTP | Body | Means |
| --- | --- | --- |
| `404` | Nest's shape, `{"statusCode":404,"message":…}` | no such endpoint — or, on the bare path, this router cannot tell which is its own |
| `503` | `{"statusCode":503,"reason":"evidence_not_fetched","message":…}` | the endpoint exists and nothing has been retrieved for it yet |
| `503` | `{"statusCode":503,"reason":"evidence_expired","message":…}` | the document was removed by the retention sweep; this router keeps only its digests |

`evidence_expired` is a different instruction to a caller than `evidence_not_fetched` — "ask the
publisher" rather than "wait a few seconds" — and in a healthy deployment it does not occur here at all:
the sweep exempts the publication every live surface relays (SUP-498). It is a named reason rather than a
`500` because this is the surface the whole product rests on.

They used to be one `404`, which read on the chat's locked composer as the router denying an endpoint it
in fact has (SUP-191). Never an empty `200`: a caller that verifies what it is handed must not have to
tell a bundle from the absence of one.

For an external endpoint the `503` covers three situations and tells a caller none of them apart, on
purpose: no verdict yet, a verdict whose publication this router has not managed to retrieve, and an
upstream that republished between the verdict and the fetch. All three are "there is nothing here this
router is entitled to call current", and none is a statement about the upstream.

An external endpoint's **status does not change what this route does.** A `denied` or `disabled`
upstream's last admitted publication is still relayed, and that is not a claim that the router would
route there now: this surface has never carried a verdict in either direction (ADR-002), and the screens
that do carry one say *denied by this router* in so many words (ADR-008 §1). Refusing here would make
the relay the third place a verdict is expressed and the least legible of the three.

Deliberately unauthenticated: the platform serves the same document publicly on the endpoint's own
hostname, and a user comparing the two should not need an API key. Just as deliberately, the response is
the bundle and nothing else — the router never validates a signature and never reports a verdict
(ADR-002).

That holds for an external upstream too, and the reasoning is the same document-shaped one rather than
an oversight. What is relayed is a JWS the *upstream* publishes at its own public well-known path; this
router adds nothing to it and asserts nothing about it. Ruling 3 on SUP-221 keeps endpoint URLs and
verdict detail out of the anonymous **catalogue**, and that holds — `Model.externalUpstream` is null
without a session. A caller here must already know the endpoint name, and what it learns is a document
its publisher serves to the world.

**This is also the only copy of the document a browser can read.** `/.well-known/swarm-evidence` is
served by the platform's own gateway, which sits below this service's CORS layer and sends no
`Access-Control-Allow-Origin` at all, so a console on `console.…` cannot read the evidence of an API on
`api.…`. These routes are `/v1/*` on the API host and go through `server.validClientOrigins`. Nothing
about authenticity rests on that: the document is a JWS over its own bytes and the browser checks the
signature whichever copy it got.

### `GET /v1/generation?id=gen-…`

Returns the `Generation` record (tokens, cost, model, endpoint, timings, `evidence_digest`) for a
generation owned by the key's workspace. Never any content.

**`status` may be `pending`, and then the record is not final.** A row exists from the moment the
request is admitted (see *Metering*), so a client that polls this route while the generation is still
running — or in the window between the last byte of a stream and the close, which is exactly when a
client polls — gets `200` with `status: "pending"`, `cost_micros: 0`, `total_tokens: 0`, `latency_ms: 0`.
Those zeros are "not known yet", not "free". **Reconcile only on `ok`, `error` or `aborted`**; on
`pending`, poll again. Before SUP-423 this route answered `404` until the meter had settled, so a client
written against the old behaviour must treat `pending` the way it used to treat that `404`.

### `GET /health`

Liveness, a real database round-trip, and the state of the three subsystems that can fail without anyone
noticing. `200` when `status` is `ok`, `503` when it is `error` — the body says which dependency is down,
the status code is what a probe reads.

```json
{
  "status": "ok",
  "version": "0.3.2",
  "uptimeSeconds": 4821,
  "database": { "status": "up" },
  "mail": {
    "provider": "smtp",
    "state": "ok",
    "since": "2026-10-21T09:12:04.000Z",
    "undeliverable": { "addresses": 1, "lastAt": "2026-10-20T16:04:15.000Z" }
  },
  "analytics": { "status": "disabled", "dropped": 412 },
  "externalEndpoints": {
    "status": "outage",
    "registered": 1,
    "serving": 0,
    "routable": 0,
    "failing": 1,
    "unreachable": 1,
    "pending": 0,
    "since": "2026-10-23T06:11:12.000Z",
    "verdictsReadAt": "2026-10-24T12:41:03.000Z"
  },
  "alerts": { "state": "ok", "recipients": 2, "lastAttemptAt": "2026-10-23T06:41:30.000Z" },
  "evidenceRetention": {
    "status": "enabled",
    "lastSweepAt": "2026-10-24T06:00:11.000Z",
    "stripped": 134,
    "failed": 0
  }
}
```

**Only `database` decides `status`.** A process that cannot reach PostgreSQL cannot meter a single
generation and must leave the rotation. `mail` (SUP-269), `analytics` (SUP-464), `externalEndpoints`
(SUP-517) and `evidenceRetention` (SUP-498) are reported and never promoted: a deployment whose mail server
is down, whose analytics key went missing, whose external upstream is dark or whose retention sweep is
switched off still serves every built-in model and the whole console, and taking it out of rotation over any
of those would be the worse bug.

- `mail`: `provider` (`none` | `console` | `resend` | `smtp`), `state` (`disabled` | `unverified` | `ok` |
  `failing`), `reason` while failing (`unreachable` | `auth_failed` | `rejected` | `error`), `since`. From
  the boot-time check or the most recent send, whichever is later. Never the SMTP password.
- `mail.undeliverable` (SUP-551): `addresses`, how many the provider is currently dropping every message
  to, and `lastAt`, when the most recent of those was reported. A different question from `state`, which
  only ever knows whether the hand-off to the provider worked — a suppressed send succeeds. Fed by
  `POST /v1/webhooks/resend`, so it stays `0` on a deployment that configured no `mail.webhookSecret`,
  and never the addresses themselves: `/health` is unauthenticated.
- `analytics`: `status` is `configured` once the process has built a sink that can deliver, `disabled` when
  it has not — which is what a rebuild that forgot `POSTHOG_PROJECT_KEY` looks like, since that key is a
  deployment environment value rather than an image build argument
  (`docs/contracts/analytics-events.md`). It is read from the sink the process actually built, not from
  configuration. `dropped` counts events lost since boot — discarded by the disabled sink, refused by
  PostHog, or undeliverable — and is monotonic: read it twice and subtract.
- `evidenceRetention`: `status` is `enabled` while this process has a sweep timer, `disabled` when
  `evidence.retentionSweepInterval` is `0ms` — which means archived evidence bundles are kept past the
  period `/privacy` publishes, so it is a disclosure problem rather than an availability one.
  `lastSweepAt` is when the last pass finished (null until the first one does, which is within seconds of
  boot), `stripped` counts snapshots whose `bundle` and `jws` this process removed since boot — digests
  are kept — and `failed` counts passes that threw. Both counters are monotonic: read them twice and
  subtract. All four are process-lifetime values and no query, so a public probe cannot turn `/health`
  into a table scan; the durable record is `evidence_snapshots.payloadStrippedAt`.

**`configured` is not `verified`.** It says a key was present and a sink was built, not that events land in
a project: PostHog's `/capture/` answers `200` for an `api_key` that belongs to nothing, so a mistyped key
reads `configured` with `dropped: 0` forever. `configured` rules out the failure that has no other symptom
(the variable never arrived); a key that is present and wrong is still found by looking for the events.

- `externalEndpoints`: registered external upstreams, aggregated (ADR-008). `status` is `none` (nothing
  registered), `unknown` (registered, and no status pass has completed — a boot, polling switched off, or a
  sidecar that has never answered), `ok` (every enabled upstream holds an admitting verdict), `degraded`
  (one or more does not, below the thresholds) or `outage` (a run has passed
  `externalEndpoints.outage.afterFailures` or `.afterNoSuccess`, or `routable` has been behind `serving`
  for two consecutive passes).
  **`outage` is the value to alert on**, and a threshold crossing writes one `error` log line and one
  `outage` row on the endpoint's timeline.
  `registered` counts enabled rows; `serving` / `failing` / `pending` are their verdicts; `unreachable` is
  the subset of `failing` the *sidecar* reported as unreachable — the dial, the handshake or the read
  failed, so nothing arrived. It is read from `Report.unreachable` and never inferred from the `fetch`
  stage, which is wider: an upstream that answers the bundle fetch with a 502 is `failing` and **not**
  `unreachable`, because it answered — badly — and that sends an operator to the evidence route rather
  than to a cloud that is up. `since` is when the longest-running
  outstanding "not serving" began, and `verdictsReadAt` is when the sidecar's verdicts were last read: a
  timestamp that has stopped moving says the counts are stale, which is the one failure the counts cannot
  show by themselves.
- `externalEndpoints.routable` (SUP-600): how many enabled upstreams the in-memory catalogue the gateway
  resolves against will actually route to — admission's own answer, derived independently of the rows' and
  in the same unit, so the two are meant to be equal. **`routable` short of `serving` for two consecutive
  passes makes `status` `outage`**: a model whose row says it is admitted is being refused with a 503
  `attestation_failed`. Two passes rather than one because the counts come from two reads — the rows at the
  start of a pass, the catalogue rebuild at its end — so a write landing between them makes a single pass
  disagree with nothing wrong. The pod booting beside this one does exactly that on every rolling update,
  which is also the window an operator watches `routable == serving` in. It exists because that pair happened — a
  cold pod start left a row saying `verified` next to an empty catalogue, and `status: ok` / `serving: 1`
  was the whole answer this document gave while production's `/v1` was dark. The cause is fixed (the
  catalogue is re-derived from the rows on every status pass), and the comparison stays, because "what the
  row says" and "what admission will do" are different facts and reporting one as the other is how that
  outage stayed invisible. Recovery by either route: cycle the endpoint, or restart the pod.

**Why `externalEndpoints` is here at all.** A published upstream lost the gateway route for its hostname at
2026-10-23 06:11 UTC and this router answered `503 gatekeeper_error` / `attestation_failed` to every caller
for 30 hours. Every individual behaviour was correct — the verdict flipped to `denied`, the model left
`/v1/models`, each refusal named its stage — and none of it was anywhere an operator looks. `/health` is the
one unauthenticated call that answers "what is deployed", so it is where "and is it serving" belongs. The
same crossing writes an `ERROR` log line, and it is produced by the status pass — including the pass that
runs from the rows alone when the sidecar itself cannot be read, which is the one failure mode that
produces no verdict to notice it by. `docs/router.md` carries the matcher a log sink needs.

- `alerts` — whether an outage above can leave this deployment (SUP-535). `state` is `disabled`
  (`alerts.email` off, or no mail provider), `unconfigured` (enabled with nobody to write to —
  **the state that looks exactly like quiet**), `ready` (nothing raised yet) or `ok` / `failing` by
  whether the last alert reached anybody. `recipients` is a count; the addresses are never reported.
  Like `mail`, `analytics` and `externalEndpoints`, it never decides the overall `status`:
  a deployment that cannot alert still serves every model. `externalEndpoints.status: outage` beside
  `alerts.state: unconfigured` is the pair that says nobody has been told.

`/health` is public and unauthenticated, so `analytics` carries a two-value enum and a count and nothing
else: no project key, no key prefix, no `POSTHOG_HOST`. `externalEndpoints` is bounded the same way and for
the stronger reason — ruling 3 on SUP-221 keeps upstream identity and verdict detail behind a session — so
it is counts, two timestamps and a word: **no endpoint name, hostname, stage or reason**. Nothing in it is
new to an anonymous caller either, since the public `models` query already reports `available` per model;
what the block adds is the aggregate, the clock and the word `outage`. The per-endpoint answer is
`ExternalEndpoint.liveness` in the console schema.

One thing it does leak, knowingly: while `status` is `disabled` the counter rises once per captured event,
so polling `/health` measures the deployment's event rate — and `signup_started` comes from the public
ingest, which makes part of that rate a sign-up volume. Accepted rather than overlooked: a `disabled`
deployment is collecting nothing to correlate it against, the resolution is whatever the poller's interval
is, and `/health` already publishes the version, the uptime and the mail provider. Should that trade ever
stop being worth it, the fix is to stop serving `dropped` without a session, not to stop counting.

### `GET /admin/health`

The same document, for a caller outside the cluster. Session cookie **and** `auth.adminEmails`, exactly as
the other two `/admin` routes (`/admin/data`, `/admin/invite-codes`) are.

`/health` is the kubelet's, and the chart deliberately leaves it off `ingress.paths` — so on a published
deployment nginx answers `404` for `/health`, and a published cluster space has no exec and no
port-forward to reach it another way. That made `mail` and `analytics`, the two reports `/health` exists to
carry, readable only from inside the pod (SUP-479). Publishing `/health` itself was the other option and
is the wrong one: the document carries the database's error text and the mail provider, which is why it
has never been on a public hostname. `/admin` is already routed, so this needs no chart change.

**Always `200`**, even when `status` is `error` — unlike `/health`, where `503` is what a probe reads.
This is not a probe, and a monitor that found this route must not be able to use it as one; the body is
what an operator reads. A deployment that genuinely cannot reach PostgreSQL will not authenticate the
session either, so `/health` on the kubelet stays the answer for that case.

`401` without a session, `403` for a session that is not an operator — including on a deployment that has
named no operators, since `auth.adminEmails` is empty by default and `AdminGuard` refuses an empty list.

## Errors

OpenAI shape, always JSON, always `Content-Type: application/json`:

```json
{ "error": { "message": "human readable", "type": "invalid_request_error", "code": "model_not_found", "param": "model" } }
```

| HTTP | `type` | `code` |
| --- | --- | --- |
| 400 | `invalid_request_error` | `invalid_json`, `invalid_multipart`, `missing_field`, `unsupported_parameter`, `context_length_exceeded`, `audio_too_long` |
| the upstream's own 4xx (`400`, `422`, …) | `invalid_request_error` | `upstream_invalid_request` — see below |
| 401 | `authentication_error` | `invalid_api_key`, `api_key_placeholder`, `api_key_revoked`, `api_key_expired` |
| 402 | `insufficient_credits` | `insufficient_credits`, `key_spend_limit_reached` |
| 403 | `permission_error` | `model_not_in_key_scope` |
| 404 | `invalid_request_error` | `model_not_found`, `not_found` |
| 413 | `invalid_request_error` | `request_too_large` |
| 429 | `rate_limit_error` | `rate_limit_exceeded` (+ `Retry-After`, `X-RateLimit-Limit/Remaining/Reset`) |
| 502 | `upstream_error` | `backend_unavailable`, `backend_error` |
| 503 | `gatekeeper_error` | `attestation_failed`, `attestation_revoked` — see below |
| 503 | `server_error` | `upload_capacity` (+ `Retry-After`) — the audio route only, see below |
| 504 | `upstream_error` | `upstream_timeout` |
| 500 | `server_error` | `internal` |

`/v1` bodies are parsed under their own ceiling, `server.maxInferenceRequestBytes` (8 MiB by default), not
the 1 MiB the console surfaces keep: a prompt that fills the `context_length` a model advertises is
megabytes of JSON, and a client that trusts the advertised figure has to be able to spend it. Over the
ceiling the answer is `413 request_too_large`, and its message names the ceiling — the only way a client
learns a deployment's value. `POST /v1/audio/transcriptions` has a ceiling of its own, a fixed **25 MiB**,
because what it carries is a file rather than a prompt sized against a context window.

`audio_too_long` is that route's *other* ceiling, and a 400 rather than a 413 because this one is about
time: the upload declares more audio than `transcription.maxAudioSeconds`, and the fix is to split the
recording rather than to compress it. Its message names the limit in the same units the catalogue
publishes it in (SUP-1143).

`upload_capacity` is the transcription route's own 503 and the only one on this surface that is not a
gatekeeper refusal: the process is already holding as much uploaded audio as
`server.maxConcurrentUploadBytes` allows, so this request was not read. It carries `Retry-After: 1`,
which with the status is what makes an OpenAI-compatible SDK wait and send it again rather than surface
an outage — see **Limits** under the transcription route.

`invalid_multipart` is the transcription route's own 400 and the one body shape under `/v1` that is not
JSON: a form with no boundary, a body that ends inside a part, more than 64 parts. Its own code rather
than `invalid_json`, because the two name different mistakes and only one of them is fixable by looking
at the JSON.

`upstream_invalid_request` is the one 4xx the router does not decide itself: the upstream read the
request, called it invalid, and said why. **It is the only code whose HTTP status is not fixed by this
table** — the status is the upstream's own, `400`, `422`, whatever it answered, except for `408`, `409`
and `425`, which collapse to `400` because an OpenAI-compatible SDK retries those by itself and a
request the upstream has already refused does not become valid on a second send.

Its `message` carries the upstream's wording and its `param` the field the upstream named, which is a
deliberate exception to this surface's rule of not forwarding upstream text: a 4xx body is about *the
caller's request*, and nothing else in the chain knows which field is wrong. The exception is exactly
that wide and no wider — only a message the upstream put in an error field (`error.message`, or the
flat `message` vLLM uses) is forwarded. A raw body is not: an intermediary's HTML error page or a
`{"detail":[…]}` validation dump says nothing about the request, so it goes to the log and the client
is told the upstream gave no reason. A 4xx the upstream raised about the **router's** credential or
account — `401`, `402`, `403`, `407` — is not forwarded either and stays `502 backend_error`; the key
the caller sent was accepted here.

This used to be `502 backend_error`, and SUP-448 is what that cost: `502` means "transient, retry" to
every OpenAI-compatible SDK, the message that upset the upstream was already in the conversation
history, so each retry rebuilt the identical invalid request. One truncated
`tool_calls[].function.arguments` from a client killed the session permanently and the user read it as
the platform being down.

Every `message` is written to stand on its own, because the status does not always reach the user. An
IDE that reaches the router through a local bridge can lose it: VS Code's agent host forwards a BYOK
model failure as a bare message and re-stamps it `502 api_error`, which reads as a model outage and
earns a client-side retry storm on a request that can never succeed (SUP-326). So every 401 message
says that nothing was sent to a model, and names the fix; the causes read differently, and none of
them quotes `sk-tee-v1-…` as the example of a key — that literal is the placeholder the console and
the docs put in a config file, and quoting it back makes a wrong value look right.

`invalid_api_key` therefore covers two sentences rather than one. **No credential arrived** — no
header, another scheme, or `Bearer` with nothing after it — is the one a config file produces, and
it is told as itself: *"No API key was provided"*, naming a secret reference that resolved to
nothing as the usual reason. A client that holds a key it cannot find sends an empty bearer rather
than failing locally, so this is what the user sees while being certain they configured a key. **A
credential arrived and matches nothing** keeps the *"Incorrect API key provided"* wording. The code
is shared because a caller branching on it is asking one question.

**`api_key_placeholder`** is a credential that was never a key: `sk-tee-v1-…` as it stands in a
pasted command, or a `${…}` reference forwarded verbatim by a client with no substitution of its
own. It is *not* the config-file case — the two IDEs these docs wire up both resolve an unknown
reference to an empty string, and land on `invalid_api_key` above.

The two 5xx upstream codes name different parties, and the difference is the point. **`backend_unavailable`**
means the backend could not be reached — refused, reset, unresolvable — or answered 5xx itself.
**`upstream_timeout`** means the router stopped waiting: the upstream took the request and may be generating
right now, it is simply slower than `connectTimeout + readTimeout` allowed. Retrying the second as-is once
the queue drains is reasonable; reading it as a sick deployment is not.

**A proxy's 5xx the router retries for the caller, once** (SUP-917). On the **external** leg only, an
upstream answer of `502`, `503` or `504` in the status line is a proxy in front of the model saying it
could not deliver the request, so the request goes again before the caller is told anything. Those three
carry no `usage`, so no retry of them can bill a caller twice; the cost of being wrong is one duplicate
generation on the serving GPU. `500` is excluded — the model server read the request and failed on it —
and so is every 4xx (SUP-448). The sidecar's own fail-closed `503 gatekeeper_error` is excluded too: an
attestation refusal is never retried. The LiteLLM leg is excluded entirely, because nothing proxies it
and a 5xx there is its own answer about its own upstream.

The retry is bounded. It shares the two-attempt budget with the connection-failure retry, it is armed
with what remains of the first attempt's `connectTimeout + readTimeout` rather than a fresh one, and it
is not started unless that remainder can fit another attempt as long as the one that just failed — so a
retry can never convert a `502` the caller could act on into an `upstream_timeout` that says less. One
client request still produces exactly one `Generation` row, with the usage counted once; the retry shows
up in the deployment's log, not in the ledger. A caller who still receives `502 backend_unavailable` has
therefore had it twice, which is worth knowing before blaming one bad node.

`gatekeeper_error` used to be emitted by the **gatekeeper** and never by the router. That changed with
ADR-008: for a model on an **external endpoint** — one in another deployment, registered by an admin at
runtime — the router *is* a gatekeeper, and says so in the same vocabulary a client already branches on.

- **`attestation_failed`** — nothing was sent. Raised when no live verdict admits the endpoint serving
  the requested model, either by the router's own admission check (the model is registered but its
  endpoint is `pending` or `denied`) or by the egress sidecar's fail-closed 503 one hop later, which
  covers the window between a verdict flip and the status poll that projects it. The message names the
  endpoint and the stage that denied. `Cache-Control: no-store`, because a cached refusal would outlive
  the verdict that caused it.
- **`attestation_revoked`** — the request was admitted and then policy changed: the verdict was
  withdrawn while the generation was streaming, so the sidecar closed the connection under it. The
  stream ends with this error as its last `data:` event followed by `[DONE]`, and the generation is
  metered `aborted` with the tokens already delivered. A client retrying a flaky backend should not
  retry this until an admin acts.

A model whose endpoint holds no verdict is also **absent** from `GET /v1/models` and answers 404 on
`GET /v1/models/{id}` — it is not listed-but-broken (ADR-008, decision 5). The console schema makes the
opposite choice deliberately: `models` keeps listing it with `available: false`, because a Models page that
dropped a row could not render "denied by this router" and an operator's switch would look identical to a
failed attestation. Since SUP-517 the row also says *since when* — `Model.externalUpstream.notServingSince`
— so `available: false` on a fresh registration and `available: false` on an upstream that has been dark
for a day are finally different answers. Everything else about an
external model's request is identical to a built-in's: the same rate-limit buckets, the same metering
row, the same SSE relay, the same response shape. `usage.endpoint` names the external endpoint and
`usage.evidence_digest` carries the upstream digest the admitting verdict observed.

Rate limits are four minute buckets, checked on admission in this order: requests per key, requests per
workspace, tokens per key, tokens per workspace. `requestsPerMinute` / `tokensPerMinute` come from the key
where it sets them and from `rateLimits.*` otherwise; the workspace buckets always use `rateLimits.*`, so
minting more keys does not buy a tenant more budget. Token cost is unknown until the model answers, so the
token buckets are only checked for being empty on admission and debited with the real usage afterwards — a
request may overshoot by its own size, never by more.

## Metering

Every accepted request creates a `Generation` (see `data-model.md`), in two writes:

1. **At admission**, before anything is forwarded: `status: pending`, zero tokens, zero cost.
2. **At completion** (or at abort, with what was counted): the row is replaced with the outcome, and the
   debit is written.

Debit = `prompt_tokens × pricing.prompt_per_1m_micros / 1e6 + completion_tokens ×
pricing.completion_per_1m_micros / 1e6 + audio_seconds × pricing.audio_per_second_micros`, rounded up to
1 micro-USD, written as one `CreditTransaction` (`kind: usage`, `reference: generationId`). Only the
second write bills; a `pending` row is never charged.

The audio term is the transcription route's, and it is the one quantity not priced per million: a
transcription has no tokens, and mapping minutes into them would put a figure in the ledger and on the
Logs screen that nothing counted. The seconds are a measurement and are stored as one —
`generations.audioSeconds`, to the millisecond — so the rounding happens once, over the whole price, and a
3.2-second clip is never billed as four seconds *and* reported as four. The frozen price rides the row as
`audioPerSecondMicros`, beside the two per-million ones.

A request refused *before* admission — bad key, no credit, unknown model, rate limit, a body over the
ceiling — creates no row at all. The client was told synchronously and nothing was forwarded.

The first write is why a request the router does not live to finish is still visible. Before SUP-423 the
row was written only at completion, so a restart, an eviction, or an edge that answered the client 502 and
tore the connection down left no trace whatsoever: on prod, a stream that burned 60 s and failed was
absent from Logs, from the ledger and from the Activity counters, and the account that paid for the agent
time had nothing to point at. A row left `pending` longer than `metering.incompleteAfter` (default 15 m)
is closed by the sweeper as `status: error`, `errorCode: no_response` — the one `errorCode` that is
metering-only and never appears in an HTTP body, because by definition no response was written.

`no_response` is still not a complete answer to "the platform answered me 502". A 502 raised by a proxy
*in front of* router-api — an ingress with no healthy endpoint behind it — never reaches this process and
so cannot be metered by it; that gap is an infrastructure one and lives with SUP-366.

## Router ↔ LiteLLM

`router.yaml → backends.litellm.{baseUrl, apiKey}`; the router forwards `/v1/chat/completions`,
`/v1/completions`, `/v1/embeddings` and `/v1/audio/transcriptions` to LiteLLM with `model` rewritten to
`models[].litellmModel`, adds
`Authorization: Bearer <litellm key>` and `x-litellm-metadata` with the generation id; timeouts
`backends.litellm.{connectTimeout, readTimeout}`, whose sum bounds the wait for the response headers —
for a non-streaming completion that is the whole generation, so it has to be the generous figure rather
than the connect one. Plain HTTP inside the cluster (ADR-002 §4). For CI a mock
LiteLLM (`docker/mock-litellm`) implements the same three routes with canned streaming output.

One exception to the path mapping: a `/v1/completions` request for a model that declares `chat` alone is
forwarded to `/v1/chat/completions` with a translated body (SUP-450). The target path is on
`GatewayContext.upstreamPath` rather than derived from the route, which is the only thing downstream of
admission that is told about the translation.

## Router ↔ an external endpoint

The other forward target, for a model in someone else's deployment (ADR-008 §4). The router posts the
same four routes to `http://127.0.0.1:<listenPort>` — the egress sidecar's loopback listener for that
endpoint, recorded on its `external_endpoints` row — with `model` rewritten to the registered upstream
name and `Authorization: Bearer <upstream API key>` **injected by router-api** from the sealed envelope;
the sidecar passes that header through untouched and holds no credential of its own. Timeouts
`externalEndpoints.{connectTimeout, readTimeout}` — except on the transcription route, which derives a
longer deadline from the audio it carries, because its answer is one body rather than a stream that
starts early (SUP-1143; see `POST /v1/audio/transcriptions` above). The same override applies on the
LiteLLM leg.

The sidecar has a deadline of its own on the same request, and router-api writes it: the rendered
gatekeeper config carries `defaults.responseHeaderTimeout` equal to the worst case the transcription route
allows. Two consequences worth knowing. The sidecar image and the router-api image **ship as one set** —
the gatekeeper config decoder rejects unknown fields, so a sidecar built before this key existed refuses
to start on the rendered file, fail-closed. And a deployment that retunes `transcription` gets a sidecar
retuned with it on the next render, which is every admin mutation and every boot.

`POST /v1/audio/transcriptions` is the one that does not carry `content-type: application/json`: the
client's own `multipart/form-data` content type travels with it, boundary included, and the body is the
re-emitted form rather than a serialised object — the file part byte-identical to the one that arrived.
The sidecar parses neither (`pkg/proxy/handler.go` proxies bytes), so nothing about the egress changes.

No `x-litellm-metadata` and no generation id go out: LiteLLM gets one because its logs are inside this
cluster space, and another operator's are not. The sidecar dials the upstream over TLS verified against
the pinned leaf only, never a CA bundle, and it is the only process here that holds a certificate.

## Compatibility promise

`v1` paths and response shapes are stable; extension fields only ever get added. Breaking changes → `/v2`.
