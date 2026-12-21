# Gatekeeper

The gatekeeper is a forward proxy you run on your own machine. It verifies what
a Confidential Router endpoint publishes about itself, and only then lets your
traffic through. Verification happens here, on your side: the router never
learns whether, when, or by whom it was attested (ADR-002).

One base-URL swap is the whole integration:

```python
client = OpenAI(api_key=KEY, base_url="http://127.0.0.1:8787/v1")
```

- [Install](#install)
- [The commands, in the order you need them](#the-commands-in-the-order-you-need-them)
- [Configuration](#configuration)
- [What a verdict is made of](#what-a-verdict-is-made-of)
- [Denials](#denials)
- [Policies](#policies)
- [Operating it](#operating-it)

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/Super-Protocol/confidential-router/main/tools/installer/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"   # only if the installer says it is needed
```

The script installs into the first writable directory your shell already
searches, and otherwise into `~/.local/bin` — which a stock macOS zsh does not
search. When that happens it adds the directory to your startup file, for the
terminals you open next, and prints the `export` line above for the one you are
in. `--no-modify-path` leaves your dotfiles alone and prints the line only.

Or take a static binary and its checksum from
[Releases](https://github.com/Super-Protocol/confidential-router/releases).
From a clone: `pnpm nx run gatekeeper:build` → `apps/gatekeeper/bin/gatekeeper`.

## The commands, in the order you need them

```bash
gatekeeper init                                             # write a starter config
gatekeeper endpoint add <name> --listen 127.0.0.1:8787 \
                               --upstream https://<host>    # add a listener
gatekeeper endpoint discover <name>                         # look at what it publishes
gatekeeper endpoint trust add <name> --from-upstream        # pin it, after review
gatekeeper config validate                                  # ready to run?
gatekeeper run                                              # dashboard, or --headless

gatekeeper trust roots add <cloud> --pem-file root.pem      # optional: pin one cloud
gatekeeper trust measurements add --from-upstream <name>    # optional: accept an
                                                            # unsigned image yourself
```

There is no `trust roots add` in the usual path, because a Swarm cloud's
certificate authority proves what it is: it runs in a TEE, its certificate
carries that hardware evidence, and the gatekeeper checks it (below). Add a root
by hand to accept exactly one cloud and nothing else, or to trust a CA that
publishes no evidence.

`init` writes a file that is deliberately **not runnable**: no trusted roots, no
endpoints, no pins. There is no trust-on-first-use anywhere in this product, and
`config validate` will keep telling you what is still missing.

`--from-upstream` is not an exception to that. It runs the full pipeline, prints
the report, and asks before writing; a bundle that fails any stage is never
pinned. What it does *not* check is whether the deployment it found is one you
want — that is the question you are answering by saying yes.

An unfinished file is not a broken one. Every command above except `run` reads
it happily — that is how the file gets finished, and `endpoint add` writes an
endpoint with no pins on purpose so that `endpoint trust add --from-upstream`
can supply the first one. Only `run` insists the configuration is complete,
because only `run` can admit traffic.

Every command takes `--json`, and every one exits with a meaningful status:

| Exit | Meaning |
| --- | --- |
| 0 | fine |
| 1 | something went wrong |
| 2 | you typed it wrong |
| 3 | verified, but not admitted (`verify`, `endpoint trust add --from-upstream`) |
| 4 | the configuration is missing, invalid or unfinished |
| 69 | the capability is not wired into this build (`EX_UNAVAILABLE`) |

## Configuration

`confidential-gatekeeper/config.yaml` under your user configuration directory
by default — Go's `os.UserConfigDir()`, so `$XDG_CONFIG_HOME` or `~/.config` on
Linux, `~/Library/Application Support` on macOS and `%AppData%` on Windows.
**`gatekeeper config path` prints the one this machine resolves**, and every
command that writes the file prints it back; `--config` or
`$CR_GATEKEEPER_CONFIG` override it. Normative schema:
`schemas/gatekeeper-config.schema.json`. The `trust` and `endpoint` commands
edit this file in place and keep your comments.

```yaml
version: 1

# "Trusted Clouds". A bundle is accepted if its certificate chain ends in one of
# these, matched by the SHA-256 of the root's DER — a root identifies a cloud,
# not a deployment. May be empty, because of `attestedRoots` below.
trustedRoots:
  - name: swarm-cloud-prod
    pemFile: ./roots/swarm-cloud-prod.pem     # or an inline `pem:` block

# ...or the root proves it is a Swarm root on its own. On by default; these are
# the defaults written out.
attestedRoots:
  enabled: true
  requireNetworkType: any   # `trusted` also requires the root to say so
  cacheTtl: 10m             # how long one root's verdict is reused
  checkRevocations: false   # also consult the CPU vendor's CRLs (needs network)
  trustedMeasurements: []   # measurements you accept yourself; see "Roots that
                            # prove what they are" below

# Rego modules, ANDed with the built-in pin policy. A policy can narrow trust,
# never widen it.
policies:
  - name: images-from-our-registry
    file: ./policies/images.rego

# Inherited by every endpoint unless it overrides them.
defaults:
  failMode: closed          # `open` is an explicit, per-endpoint opt-in
  reattestInterval: 5m      # background re-verification
  verdictCacheTtl: 60s      # how long an on-demand re-check reuses a verdict
  maxBundleAge: 24h         # a bundle older than this is stale
  initialTimeout: 15s       # how long the first request waits for a verdict
  responseHeaderTimeout: 5m # how long a proxied request waits for the upstream's headers

endpoints:
  - name: llama-33-70b
    listen: 127.0.0.1:8787
    upstream: https://llama-33-70b.tee.swarm.cloud
    # What this endpoint requires before it admits anything. `evidence-digest`
    # is the default and what every command writes; `cloud-measurement` is the
    # weaker alternative below, and it pins no digest at all.
    trust: evidence-digest
    trustedEvidence:
      # The form every gatekeeper command prints and writes back; the canonical
      # `sha256/<base64url>` spelling still loads.
      - sha256:c1e31dc829f754d528b15d0cc5fe8fd43f225865d5c9367f77ee6f116e10f6ab
    # Any `defaults` key may be repeated here for this endpoint alone.
    reattestInterval: 2m

log:
  level: info
  format: text            # `json` for a log shipper

# Local status API, so `gatekeeper status` in one terminal can report on a
# `gatekeeper run` in another. Loopback or unix socket only: it carries verdicts.
admin:
  listen: unix:/run/user/1000/gatekeeper.sock

# One JSON object per line: every verdict and every blocked request. Request and
# response bodies are never written to it.
audit:
  file: ~/.local/state/confidential-gatekeeper/audit.log

# Prometheus, off unless set.
metrics:
  listen: 127.0.0.1:9464
```

Every tuning knob also has an environment override, globally
(`CR_GATEKEEPER_REATTEST_INTERVAL`) or per endpoint
(`CR_GATEKEEPER_ENDPOINT_LLAMA_33_70B_FAIL_MODE`). Precedence, weakest first:

```
built-in defaults → the file → CR_GATEKEEPER_* → command-line flags
```

### `responseHeaderTimeout` — the one knob that is not about verdicts

How long a proxied request waits for the upstream's **response headers** before
the gatekeeper gives up on it and answers `502`. Five minutes by default, which
is generous for a completion — it flushes its headers as soon as the first token
exists — and is a hard ceiling for an answer that arrives in one piece.

`POST /v1/audio/transcriptions` is that kind of answer: the router asks the
speech engine for the whole transcript and the headers come with it, so an
upload whose decode takes longer than this dies here, however patient the router
and the ingress are (SUP-1143). The egress sidecar inside a router deployment no
longer has to be retuned by hand — router-api renders `defaults.responseHeaderTimeout`
from its own `transcription` settings — but **a gatekeeper on your own machine
does**: if you transcribe long recordings through one, raise it to at least the
router's own ceiling, which `GET /v1/models` publishes as `max_audio_seconds`
multiplied by however long your endpoint takes per second of audio.

```yaml
defaults:
  responseHeaderTimeout: 10m        # or per endpoint, like every other knob
```

Equivalently `CR_GATEKEEPER_RESPONSE_HEADER_TIMEOUT=10m`, or
`--response-header-timeout 10m`. It bounds the headers only: nothing here ever
puts a deadline on a response body, because a streamed completion legitimately
takes minutes.

### `trustedEvidence` — what you are actually pinning

An `evidenceDigest` is the SHA-256 of the canonical deployment snapshot: the
images, their digests and the measurements that make up one deployment. Pinning
one says "this exact deployment, and no other".

**One digest, two spellings.** Everything you read or type is hex —
`sha256:<64 hex chars>`. That is what every command prints, what the dashboard
shows, what the router console displays and copies, what the browser extension
shows, and what `endpoint trust add` writes into this file. The canonical
`sha256/<base64url>` form is the wire form: it is what the producer signs into
the bundle and what a pin is compared as, and it surfaces only in the
`*Canonical` fields of `--json`. Input is generous — `sha256:<hex>`,
`sha256/<base64url>`, `sha256/<hex>` and bare hex all load, and an existing
config full of canonical pins keeps working untouched.

The list is plural so a **rollout can be pre-approved**: pin the new digest next
to the old one, deploy, then unpin the old one. Nothing is refused in between.
An endpoint with an empty list can never admit anything, and says so.

### `trust: cloud-measurement` — the weaker mode, and who it is for

> **A measurement admits a cloud, never a deployment.** This mode gives up the
> one guarantee the rest of this document is about. Do not reach for it to avoid
> the work of pinning a digest.

Everything above assumes you can approve each upstream once, by digest. A caller
that registers upstreams **at runtime** cannot: it learns of a new model endpoint
and has to decide about it without a human in the loop. For that case — and only
that case — an endpoint can declare a different question:

```yaml
endpoints:
  - name: external-llama
    listen: 127.0.0.1:8787
    upstream: https://llama.other-cloud.example
    trust: cloud-measurement   # admits any deployment on an accepted cloud
    trustedEvidence: []        # must be empty: nothing here would be enforced
```

with the clouds you accept listed once, globally:

```yaml
attestedRoots:
  trustedMeasurements:
    - 842c…   # the VM measurement of a cloud's root CA, from `gatekeeper verify`
```

Admission then means: the bundle verified through the whole pipeline **and** the
upstream's root CA passed the attested-root check **and** the measurement that
check derived is on that list. What it does *not* mean is anything about *which
workload* answered. Every deployment in that cloud — including one that was
compromised or stood up by someone else with access to it — satisfies this
endpoint. The rest of the chain is untouched: the hardware report and its vendor
chain, the `reportData`↔key binding, the measurement rebuild,
`requireNetworkType`, the JWS, freshness and the observed channel binding all
still have to pass, and every user policy still runs.

**The list is the sole authority here.** Unlike the user-side semantics of
`trustedMeasurements` (which *add to* the registry's signatures — see below), a
`cloud-measurement` endpoint admits only measurements on your list. A cloud Super
Protocol's registry signed but you did not list is **denied**;
`measurementSource` still reports the registry signature, and a user policy may
read it, but it admits nothing on its own. Digest-pinned endpoints keep the
original semantics exactly.

Three more properties worth knowing:

- `gatekeeper init`, `endpoint add` and `endpoint trust add` never write this
  mode or produce it by default. It is set by editing the config file, which is
  how a programmatic driver — the router's attested egress, ADR-008 §5 — renders
  its config. `endpoint trust add` refuses to put a pin on such an endpoint
  rather than writing one that would not be enforced.
- The two modes are mutually exclusive, and the config refuses a file that
  declares both or neither. `trust: cloud-measurement` with no
  `attestedRoots.trustedMeasurements`, or with `attestedRoots.enabled: false`,
  is also refused: it could never admit anything.
- It needs the **attested-root** path, not merely a measurement that matches.
  `trustedRoots` wins when both apply, and a root taken from that list derives
  no measurement at all — so a cloud-measurement endpoint whose root you also
  pinned by certificate is denied, and says so.

A denial names which half is missing:

```
DENIED — policy: the built-in pin policy (gatekeeper.default) denied (measurement
842c… is not listed in attestedRoots.trustedMeasurements — the Super Protocol
registry does sign it, but in this mode the list is the sole authority and a
registry signature admits nothing on its own)
```

### `trust: measurement-and-digest` — both, approved as they are seen

The mode the router's attested egress renders since SUP-252. It asks both
questions at once: the cloud's measurement must be on
`attestedRoots.trustedMeasurements` **and** the deployment's evidenceDigest must
be pinned in this endpoint's `trustedEvidence`. A trusted cloud therefore no
longer admits every deployment on it.

```yaml
endpoints:
  - name: external-llama
    listen: 127.0.0.1:8787
    upstream: https://llama.other-cloud.example
    trust: measurement-and-digest
    trustedEvidence: []        # nothing approved yet — legal in this mode
```

What sets it apart from the other two is that **neither factor has to be
configured for the file to run**. It exists for a control loop that approves
what it has *seen* — trust on first use with an operator in the loop — so the
first verification has to happen before anything is approved. Until both
factors hold the endpoint admits nothing, and the verdict says which factor is
missing with a `refusal` code beside the usual stage and reason:

| `refusal` | Means | Fix |
| --- | --- | --- |
| `digest-not-pinned` | no evidenceDigest is pinned at all | approve the digest the report shows |
| `measurement-not-trusted` | the cloud's measurement is not on the list (or there is none to compare) | add the measurement, if you trust that cloud |
| `digest-mismatch` | a digest is pinned, and the deployment now publishes another — a redeploy | approve the new digest after reading what changed |

The first that applies is the code; the reason names every missing factor. Like
`cloud-measurement`, it needs the attested-root path and is never written by the
CLI's own commands.

## What a verdict is made of

```
fetch → cert-chain → untrusted-root → jws (+ freshness) → tls-fingerprint → policy
```

1. **fetch** — `GET https://<host>/.well-known/swarm-evidence`, HTTP/1.1 only,
   no redirects, no connection reuse.
2. **cert-chain** — the bundle's `certChain` is validated leaf → root.
3. **untrusted-root** — the root must be one of your `trustedRoots`, by
   fingerprint, **or** it must prove it is a Super Swarm root (see below).
4. **jws** — the payload's signature (RS256 or ES256K) is checked against the
   chain leaf, and `issuedAt` against `maxBundleAge`.
5. **tls-fingerprint** — the signed `certFingerprint` is compared with the leaf
   the gatekeeper **observed on the very connection the bundle arrived over**.
   That is what binds the deployment's claim to this channel; the gatekeeper
   never accepts a producer-asserted binding.
6. **policy** — the built-in pin policy and every user policy must allow.

The handshake deliberately does not consult your system trust store: trust is
decided by that chain terminating at a root you configured or the gatekeeper
attested, plus the fingerprint comparison. Swarm Cloud roots are not publicly
trusted, and a system-pool check would reject every healthy endpoint while
adding nothing.

## Roots that prove what they are

A Super Swarm Root CA runs inside a confidential VM, and its certificate carries
what that VM attested. When the chain ends in a root you never listed, the
gatekeeper checks that evidence rather than giving up:

1. the hardware report has to verify against the CPU vendor's own root — AMD's
   ARK for SEV-SNP, Intel's chain for TDX — with the certificates the evidence
   carries;
2. the report's `reportData` has to commit to *this* certificate's public key,
   so the attestation is about this CA and not merely about some VM;
3. the VM's launch measurement is rebuilt from the published `sp-vm` build
   artefacts, has to reproduce the measurement the hardware signed, and is then
   normalised to a value that does not depend on vCPU count or RAM size;
4. that measurement has to carry a Super Protocol signature, checked against a
   key **pinned in the gatekeeper binary**. Step 4 is what makes the chain
   closed: without it, any tenant of any AMD host could produce steps 1–3.

Roots enrolled on **Azure confidential VMs** (evidence types `Intel TDX (Azure)`
and `AMD SEV-SNP (Azure)`) are checked the same way, with one layer added. The
hardware report there belongs to Microsoft's paravisor, so the image is
measured by the VM's vTPM instead: the hardware report has to commit to the
paravisor's runtime data, Microsoft's certificate chain has to vouch for the
vTPM key that data names, that key's quote over PCR4 and PCR9 has to replay
from the firmware event log, and the runtime data's `user-data` has to commit to
this certificate's key. The measurement is
`SHA-256(vm-config flags ‖ PCR4′ ‖ PCR9′)` — the same value the browser
extension derives. Microsoft Azure Attestation is not consulted; the check stays
offline.

`gatekeeper verify` prints all of it:

```
Root certificate TEE evidence
  Verdict             attested (registry) — this is a Super Swarm root
  Evidence type       AMD SEV-SNP (QEMU)
  Report integrity    ok
  Chain revocation    not checked
  CPU generation      Genoa
  SNP firmware TCB    27
  Debug mode          disabled
  Ciphertext hiding   disabled
  Page swap disabled  disabled
  Network type        untrusted
  Measurement         842c5f2e… (in trusted registry)
  Key binding         676553c0… (matches the report data)
```

Two things the gatekeeper deliberately does **not** decide for you. The TEE
flags — debug, ciphertext hiding, page-swap — are reported, never enforced;
require what you want in Rego, through
`input.attestation.rootAttestation.teeFlags`. And "network type", which is the
platform's own trusted/untrusted network split rather than a judgement about the
CA: today's Swarm Cloud root says `untrusted`, so the default accepts either and
tells you which. Set `attestedRoots.requireNetworkType: trusted` to insist.

The check fails closed. A registry that cannot be reached, artefacts that cannot
be downloaded, an evidence type this build does not know: all deny, with the
reason appended to the untrusted-root denial. Manually pinned roots keep working
with no network at all, which is the offline escape hatch —
`attestedRoots.enabled: false` turns the whole path off.

### When the registry has never heard of the image

Step 4 is the one leg that is not a property of the VM in front of you. It is a
statement Super Protocol published, in `sp-vm/signatures`, about an image it
built. That is exactly what makes it valuable — nobody can forge it and nobody
can mint it locally — and exactly why a stand built outside that flow has nothing
to find there. The denial reads:

```
DENIED — … not in trusted store (attested-root check: measurement bb6962eb… is
not in the Super Protocol trusted registry, and it is not listed in
attestedRoots.trustedMeasurements — the hardware report verified, so this is
what an unsigned or test build looks like (see "Optional: test or unsigned
builds" in the setup guide); pin it with `gatekeeper trust measurements add
--from-upstream router`, or add the cloud's root with `gatekeeper trust roots add`)
```

The console's setup block keeps both commands in that collapsed "Optional: test
or unsigned builds" section, out of the default sequence.

A running gatekeeper does not need either if the image is signed later: the
verdict is cached for `attestedRoots.cacheTtl` (10 minutes by default), a denial
included, and the next re-attestation after that asks the registry again — so a
newly signed cloud is admitted within `cacheTtl + reattestInterval` (15 minutes
by default) without a restart, or at once on `SIGHUP`.

The second fix is the older one and it is worse: you fetch that cloud's
certificate out of band, trust it, and repeat the whole ritual the next time the
stand is rebuilt with a new CA. The first is to accept the *measurement*:

```bash
gatekeeper trust measurements add --from-upstream router
```

It fetches the bundle, runs the whole attested-root check, prints the panel above
— report integrity, TCB, the TEE flags, network type, the measurement — and asks
before writing. `--yes` skips the question for a script. `list` and `rm` are the
other two verbs, and `rm` takes the hex the reports print.

**What a pin replaces.** One leg, step 4: "Super Protocol signed this image"
becomes "I accept this image".

**What it does not.** Steps 1–3 and everything around them:

- the hardware report still has to verify against the CPU vendor's own root, with
  the certificates the evidence carries — `trust measurements add` refuses to pin
  a report that does not, and `verify` refuses the root;
- the report's `reportData` still has to commit to *that* certificate's public
  key, so a sound report about some other VM cannot be borrowed;
- the measurement is still rebuilt from published artefacts and still has to
  reproduce what the hardware signed — a pin accepts one image, and the value it
  is compared against is derived, not asserted;
- `attestedRoots.requireNetworkType` still applies;
- every policy still runs, and the endpoint's own `trustedEvidence` pin still has
  to match. A measurement admits a *cloud*; it never admits a deployment. (The
  one endpoint that drops this last requirement declares it explicitly, with
  `trust: cloud-measurement` — see above.)

**What it means.** A pinned measurement is your signature where Super Protocol's
would have been. It says "I looked at this image's identity and I accept it", and
it is only as good as that look. So the gatekeeper never lets it pass for the
stronger claim: reports, the dashboard and the audit line say
`attested (operator-pinned)` rather than `attested (registry)`, and Rego sees
`input.attestation.rootAttestation.measurementSource`. A deployment that wants
the closed chain and nothing else writes one rule:

```rego
package user.registryonly

import rego.v1

default allow := false

# `rootAttestation` is absent entirely for a root you listed in `trustedRoots` —
# that anchor is your own decision too, and a rule that only named the registry
# would refuse every manually pinned cloud.
allow if not input.attestation.rootAttestation

allow if input.attestation.rootAttestation.measurementSource == "registry"
```

A measurement that *is* in the registry is always reported as `registry`, even if
you pinned it too, so adding a belt-and-braces pin cannot quietly demote a
legitimate cloud and trip that rule.

## Denials

A request that arrives without a valid verdict, under the default
`failMode: closed`, is answered by the gatekeeper itself. Nothing reaches the
upstream, and any connection the previous verdict admitted is closed.

```jsonc
// HTTP 503
{
  "error": {
    "message": "policy: the built-in pin policy (gatekeeper.default) denied",
    "type": "gatekeeper_error",
    "code": "attestation_failed"
  },
  "stage": "policy",
  "reason": "the built-in pin policy (gatekeeper.default) denied",
  "checkedAt": "2026-10-19T20:05:00Z"
}
```

`error` is OpenAI-shaped so a client library surfaces the message rather than a
bare status. `stage` and `reason` sit beside it because "which check failed" is
the operational question, and it should not require parsing prose. The same
string is on every response as `X-Gatekeeper-Verdict`.

`checkedAt` is when the verdict being reported was taken, and it is also on the
response as `X-Gatekeeper-Checked-At`. Read it before you go looking: the
refusal is answered from the verdict in force, so the reason describes the
moment of that check and not the moment you read it.

`code` is `attestation_failed` for every check that ran and said no, and
`attestation_unreachable` when the gatekeeper could not reach the endpoint to
run one at all — a refused dial, a failed handshake, a truncated read. The
second is a statement about the network between you and the endpoint, not about
the endpoint. A request arriving against a denial also re-runs the check
immediately (at most one every two seconds), so a blip that has already passed
clears on your next request rather than on the next `reattestInterval` — and
while the endpoint stays denied the background loop re-checks on the same
backoff, so it recovers even with no traffic at all.

| `stage` | What happened |
| --- | --- |
| `fetch` | the endpoint did not serve a usable bundle, or could not be reached at all |
| `cert-chain` | its chain is malformed, expired or does not chain up |
| `untrusted-root` | the chain ends somewhere you never trusted |
| `jws` | bad signature, wrong payload, or a stale/future bundle |
| `tls-fingerprint` | the signed certificate is not the one on this connection |
| `policy` | verified, but a policy said no — usually an unpinned digest |

`failMode: open` proxies anyway, logs at warn, and marks the response. It is a
per-endpoint opt-in and it is not a default for a reason.

Only the gatekeeper's *own* refusals look like this. A status the upstream
itself answered — a `401` for a key the router does not know, a `403`, a `429` —
is forwarded untouched: same status, same body, same `Retry-After`. The one
addition is `X-Gatekeeper-Verdict`. The gatekeeper writes a status of its own in
exactly two cases: the 503 above, and a `502 upstream_unavailable` when the
request never got an answer at all. Restating someone else's refusal in its own
vocabulary would tell a client the router was unreachable when it had in fact
replied — and turn a `401` nobody should retry into a 5xx every SDK does
(SUP-326).

### When something in front of the router answers instead

A `502`, `503` or `504` does not always come from the router. A gateway, an
ingress or a load balancer between you and it answers in its own vocabulary when
it cannot reach what is behind it, and for the nginx family that is a page of
`text/html` ending in a version string — nothing a client reading `error.code`
can parse, and nothing a user can quote beyond "Bad Gateway".

The gatekeeper gives those a body. Which body depends on what the status says
happened, because the two answers differ in what you should do next:

```json
{"error":{"message":"A hop in front of the confidential router answered this request instead of the router itself, and gave no reason a client can read. The request did not reach the router, so nothing was generated or charged for. Sending it again is usually all that is needed.","type":"upstream_error","code":"gateway_unavailable"}}
```

`gateway_unavailable` is a `502` or `503`: the hop could not get the request to
the router, so nothing was generated and nothing was charged. Send it again.

```json
{"error":{"message":"A hop in front of the confidential router gave up waiting for this request and answered instead of the router itself, with no reason a client can read. The router may still be working on it, so check your Logs before sending it again — a retry can be charged as a second request.","type":"upstream_error","code":"gateway_timeout"}}
```

`gateway_timeout` is a `504`: the hop *delivered* the request and stopped waiting
for the answer. The router may be generating right now and will meter the
generation when it finishes, so a blind retry can cost you a second one. Look at
Logs first.

**The status is not changed** — only the body, and only when there is nothing of
anyone's own to lose:

- Just those three statuses. A `4xx` is somebody refusing the request, and a
  `500` is something that read it and failed, whose own message is the better one.
- Only a body that is **not** already an envelope. A `503` carrying
  `error.code` — the egress sidecar's fail-closed denial, the router's own
  `backend_unavailable` — is forwarded byte for byte, as SUP-326 says. So is a
  structured JSON media type such as `application/problem+json`.
- Only for a client that reads JSON: `Accept` naming `application/json` or
  `text/event-stream`, a JSON request body, or a path under `/v1/`. A browser
  opening the console keeps the page the gateway wrote.

`X-Gatekeeper-Upstream-Error` carries the status it was rendered for, so this
envelope is never mistaken for one the router wrote. The request is **not** sent
again: the gatekeeper cannot know whether the router received it, and a replay
could run — and charge for — a second generation.

One thing this cannot give you: a `502` or `503` leaves no row in the router's
Logs, because the router never saw the request. The gatekeeper logs a `warn`
line with the status, method and path, and that is the only record of it
anywhere.

## Policies

The gatekeeper generates a trust module from your configuration and loads a
built-in policy over it. Every user policy is **ANDed** with that, so a policy
can only narrow what is admitted:

```
admitted ⇔ pipeline verified ∧ gatekeeper.default.allow ∧ every user allow
```

A package without `allow` fails to load; an error or an undefined result is a
deny. The full `input` document is `docs/contracts/rego-input.md`.

### The built-in policy

One clause per trust mode; each endpoint is in exactly one of them.

```rego
package gatekeeper.default

default allow := false

allow if {
  input.attestation.verified == true
  endpoint := data.gatekeeper.trust.endpoints[input.endpoint]
  endpoint.trust == "evidence-digest"
  some digest in endpoint.evidence_digests
  digest == input.evidence.evidenceDigest
}

# See "`trust: cloud-measurement` — the weaker mode" above. A measurement admits
# a cloud, never a deployment, and `data.gatekeeper.trust.measurements` is the
# sole authority: a registry signature alone does not admit here.
allow if {
  input.attestation.verified == true
  endpoint := data.gatekeeper.trust.endpoints[input.endpoint]
  endpoint.trust == "cloud-measurement"
  input.attestation.rootAttestation.attested == true
  some measurement in data.gatekeeper.trust.measurements
  measurement == input.attestation.rootAttestation.measurement
}

# See "`trust: measurement-and-digest`" above: the two clauses at once.
allow if {
  input.attestation.verified == true
  endpoint := data.gatekeeper.trust.endpoints[input.endpoint]
  endpoint.trust == "measurement-and-digest"
  input.attestation.rootAttestation.attested == true
  some measurement in data.gatekeeper.trust.measurements
  measurement == input.attestation.rootAttestation.measurement
  some digest in endpoint.evidence_digests
  digest == input.evidence.evidenceDigest
}
```

### Multiple digests, one endpoint

Nothing extra is needed for the common case — `trustedEvidence` is already a
list, and the built-in policy accepts any member of it. A policy is worth
writing when the *rule* is more than a list. For example, accepting a rollout
only while it is in flight:

```rego
package user.rollout

import rego.v1

# The digest we are migrating to, and the one we are migrating from. Both are
# pinned in the config; this narrows the old one to a deadline.
#
# Compared against `evidenceDigestHex`, so the constants are the strings you
# copied out of the console or off a `gatekeeper verify` report, minus the
# scheme. `input.evidence.evidenceDigest` carries the canonical
# `sha256/<base64url>` form for a policy that would rather compare that.
current := "911f92f6905a69dc8e5f65bffb439785eae72b5d3663b3fe37479efdf0c0f635"
previous := "c1e31dc829f754d528b15d0cc5fe8fd43f225865d5c9367f77ee6f116e10f6ab"
previous_accepted_until := time.parse_rfc3339_ns("2026-09-15T00:00:00Z")

default allow := false

allow if input.evidence.evidenceDigestHex == current

allow if {
  input.evidence.evidenceDigestHex == previous
  time.parse_rfc3339_ns(input.attestation.verifiedAt) < previous_accepted_until
}
```

### Image digests

`input.evidence.containerImages` is every `image` string in the deployment
snapshot, flattened and deduplicated. This is the policy most operators
actually want:

```rego
package user.images

import rego.v1

default allow := false

# Every image must come from our registry and be pinned by digest. A tag is not
# an identity: `:latest` can mean something different tomorrow.
allow if {
  count(input.evidence.containerImages) > 0
  every image in input.evidence.containerImages {
    startswith(image, "ghcr.io/super-protocol/")
    contains(image, "@sha256:")
  }
}
```

Or an allow-list of exact images, which is what a regulated deployment tends to
end up with:

```rego
package user.images_allowlist

import rego.v1

approved := {
  "ghcr.io/super-protocol/router-api@sha256:1111111111111111111111111111111111111111111111111111111111111111",
  "ghcr.io/berriai/litellm@sha256:2222222222222222222222222222222222222222222222222222222222222222",
}

default allow := false

allow if {
  count(input.evidence.containerImages) > 0
  every image in input.evidence.containerImages { approved[image] }
}
```

### Matching into the snapshot

`custom.tree_match(pattern, actual)` is true when every key in `pattern` is
present in `actual` with an equal value; keys only in `actual` are ignored. It
exists because deployment snapshots are deep and mostly irrelevant to any one
rule, and writing "these few fields must look like this" with `walk()` is
verbose and easy to get subtly wrong.

```rego
package user.measurements

import rego.v1

default allow := false

allow if {
  custom.tree_match(
    {"measurements": {"mrtd": "6b1f9c04…"}},
    input.evidence.evidence,
  )
}
```

### Testing a policy offline

```bash
gatekeeper policy test --bundle ./bundle.json --config ./config.yaml --endpoint llama-33-70b
```

Same evaluation, no network, per-package results. `gatekeeper verify <endpoint>
--json` gets you a bundle to feed it.

It cannot run the attested-root check — that needs a hardware report and the
firmware to rebuild a measurement from, neither of which is in a saved bundle.
For a `trust: cloud-measurement` endpoint that is not a shortcut but the whole
question, so the run says so in its warnings and its denial means nothing about
your measurement list. `gatekeeper verify <endpoint>` is what answers for one.

## Operating it

- **`gatekeeper run`** opens the dashboard when it has a terminal; `--headless`
  streams log lines, which is what a container or a systemd unit wants.
- **SIGHUP** reloads the configuration in place. A reload that fails to load or
  validate changes nothing — a typo must not take the proxy down.
- **Every endpoint the configuration declares is kept listening.** The
  supervisor re-checks that, a few times a minute, against what is actually
  bound, and starts whatever is missing: an endpoint that arrived in a reload, an
  address that was taken a moment ago, a listener that died on its own. Binding
  opens nothing — a fresh listener admits no traffic until its own verification
  completes — so the only state this will not override is a stop you asked for
  from the dashboard. A bind that keeps failing shows up as `broken` with the
  reason, rather than as a `stopped` endpoint nothing is retrying (SUP-537).
- **SIGINT / SIGTERM** drain the listeners (`--drain-timeout`, 30s) and exit.
- **`gatekeeper status`** reports on a gatekeeper running in another process,
  through the `admin` socket. Without an `admin:` section there is nothing to
  report on, and it says so rather than looking broken.
- **The audit log** is one JSON object per line: every verdict and every blocked
  request, never a request or response body. Each verdict line carries
  `rootAnchor` — `trustedRoots`, `attested (registry)` or
  `attested (operator-pinned)` — so a review can tell what admitted a cloud
  without reconstructing the configuration that was in force at the time.

### In a cluster

What a person installs is a binary from a GitHub Release. The other packaging is
a container image, for a pod that runs the gatekeeper as an **attested egress**
next to the process it serves (ADR-008 §2):

```
ghcr.io/super-protocol/confidential-router/gatekeeper:<version>
```

It holds the same `CGO_ENABLED=0` binary the archives do, runs as uid 65532 on a
read-only root filesystem, and writes nothing — so pin it by digest and give it
nothing it does not need:

```bash
docker run --rm --read-only --user 65532 \
  -v ./config.yaml:/etc/gatekeeper/config.yaml:ro \
  -p 8787:8787 ghcr.io/super-protocol/confidential-router/gatekeeper@sha256:…
```

The entrypoint is not the gatekeeper itself but a supervisor, because in this
shape the configuration is **rendered** rather than edited: it waits for
`$GATEKEEPER_CONFIG` (default `/etc/gatekeeper/config.yaml`) to hold a
configuration the gatekeeper will run, runs `gatekeeper run --headless`, and
sends SIGHUP whenever the file's contents change — so an edit by whoever renders it is applied in place, without
`shareProcessNamespace` and without restarting endpoints that did not change.
`$GATEKEEPER_WATCH_INTERVAL` (default `2s`) tunes the poll. SIGTERM is passed
through, so the gatekeeper drains its own listeners and the container exits with
the gatekeeper's status.

It waits for a *runnable* configuration rather than for any readable file
because `gatekeeper run` refuses an incomplete one — no endpoints, or a
`trust: cloud-measurement` endpoint with nothing on the measurement list — and
that is the right answer for a person who typed it. A control loop renders
exactly that document before anything has been registered, so the container
would exit at once and back off over a deployment that has done nothing wrong.
Instead the supervisor keeps waiting and logs what is missing:

```
sidecar: waiting for /etc/gatekeeper/config.yaml — invalid …: endpoints: at least one endpoint is required
```

The reverse case is a reload, and there the rule inverts: a rendered
configuration that admits nothing is an *instruction* — somebody withdrew their
last trusted cloud — so SIGHUP applies it and every endpoint is denied. Keeping
the previous configuration would leave the listeners and the verdicts being
revoked in place, which is the opposite of fail-closed. Malformed values are
still refused on reload; those are not an instruction.

Two things it will not forward, both of them normal for a rendered file:

- **identical bytes.** A control loop that rewrites the file on every unrelated
  mutation is the expected caller, and a reload would re-attest every endpoint
  for nothing.
- **a render that is not a configuration.** A writer that truncates before it
  writes — which the obvious implementation does — is briefly observable as an
  empty file. The gatekeeper would refuse that reload and keep running, but the
  signal and the error in its log are noise, so the bytes are parsed first and
  the rejection is logged by the sidecar instead. Render to a temporary file and
  rename, and the window does not exist at all.

One-shot commands skip the supervisor:
`--entrypoint /usr/local/bin/gatekeeper`.

## See also

- [`docs/quickstart.md`](quickstart.md) — the whole flow in ten minutes
- [`docs/threat-model.md`](threat-model.md) — what a verdict does and does not mean
- [`docs/adr/ADR-003-gatekeeper-trust-model.md`](adr/ADR-003-gatekeeper-trust-model.md) — why it is shaped this way
- [`docs/contracts/rego-input.md`](contracts/rego-input.md) — the `input` document, field by field
- [`apps/gatekeeper/README.md`](../apps/gatekeeper/README.md) — building and hacking on it
