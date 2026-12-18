import { booleanish, durationMs, integerish, numberish, stringArrayish } from '@confidential-router/server-common';
import { z } from 'zod';
import { MAX_OPERATOR_CREDIT_MICROS } from './billing/money.js';

/**
 * Runtime shape of `conf/router.yaml`. It is the Zod mirror of
 * `schemas/router-config.schema.json`; `config.spec.ts` parses the committed
 * example against this schema so the two cannot drift.
 *
 * Two deliberate differences from the JSON Schema:
 *  - durations (`5s`, `24h`) are parsed into milliseconds here, because nothing
 *    downstream should have to know the string grammar;
 *  - `endpoints` and `models` default to empty. The JSON Schema requires at
 *    least one of each because a *deployment* with none is a mistake; a
 *    developer running `nx serve` with no config at all is not.
 *
 * Every section is a `strictObject`, matching the JSON Schema's
 * `additionalProperties: false`: a typo such as `CR_API_SERVER__PROT=4000` has
 * to fail the boot rather than be silently dropped while the real setting keeps
 * its default.
 */

const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'must be a lowercase kebab-case name');

/** Bounds on `externalEndpoints.reattestInterval` — Denis's ruling 6, ADR-008 §3. */
export const MIN_REATTEST_INTERVAL_MS = 60_000;
export const MAX_REATTEST_INTERVAL_MS = 3_600_000;

/**
 * How old a bundle may be before the verifiers that read one reject it: the
 * console's chat gate (`evidence-gate.ts`, `MAX_BUNDLE_AGE_MS`), the browser
 * extension and the Gatekeeper all draw the line at 24 hours.
 *
 * Not a knob — it is somebody else's rule, restated here because
 * `externalEndpoints.evidenceStaleAfter` is only an *alert* if it fires on the
 * near side of it (SUP-615).
 */
export const RELAYED_EVIDENCE_REJECTED_AFTER_MS = 24 * 60 * 60 * 1000;

const ServerSchema = z
  .strictObject({
    port: integerish().pipe(z.number().int().min(1).max(65535)).prefault(3000),
    host: z.string().prefault('0.0.0.0'),
    publicBaseUrl: z.url().prefault('http://localhost:3000'),
    validClientOrigins: stringArrayish().prefault([]),
    /**
     * Largest `/v1` request body the router accepts, in bytes.
     *
     * Its own limit, well above the 1 MiB the console surfaces keep, because the
     * two carry different things: a console mutation is a form, and a prompt that
     * fills the context window `GET /v1/models` advertises is megabytes of JSON.
     * Sharing the console's 1 MiB is what made the advertised `context_length` a
     * figure no client could spend (SUP-339): prod advertises 262 144 tokens and
     * serves them, and at the ~6 bytes per token prose measures that is ~1.6 MiB
     * of body — refused by the parser before any model saw it.
     *
     * 8 MiB by default: five times the window prod advertises today, which leaves
     * room for JSON escaping, long tool schemas and a bigger window later, while
     * still bounding what one request can buffer. Raise it for a deployment
     * serving a larger context or base64 attachments, and keep the arithmetic in
     * mind — this number times the concurrency the deployment expects is memory.
     */
    maxInferenceRequestBytes: integerish().pipe(z.number().int().min(1_048_576).max(268_435_456)).prefault(8_388_608),
    /**
     * How many bytes of uploaded audio this process may be holding at once, across
     * all in-flight `POST /v1/audio/transcriptions` requests (SUP-1142).
     *
     * The other `/v1` bodies are prompts, bounded by
     * {@link maxInferenceRequestBytes} and released as soon as they are parsed.
     * An audio upload is a file: it is buffered whole, because the audio part has
     * to leave this process as the exact bytes the client sent, and it stays
     * buffered for as long as the upstream takes — which for a three-minute
     * recording on a CPU transcriber is a minute and a half. Nothing bounded how
     * many of those could be alive at once, and three concurrent 5.5 MiB uploads
     * — each one well inside the route's documented 25 MiB — were enough to have
     * the kubelet `OOMKill` a 1 GiB container and take the deployment down for
     * every caller.
     *
     * 64 MiB by default, and the arithmetic behind it: a request costs roughly
     * twice its upload while it is being re-emitted (the bytes as they arrived
     * plus the copy with `model` and `response_format` rewritten), so this ceiling
     * is about 128 MiB of buffers at the worst instant. That fits beside the heap
     * in the 1 GiB the chart asks for and leaves room in the 2 GiB it asks for
     * now. Raise it for a deployment that serves many concurrent uploads and has
     * the memory to hold them; what cannot be raised is the kernel's opinion.
     *
     * It is a ceiling on *concurrency*, not on one upload — an otherwise idle
     * process serves an upload of any in-contract size whatever this says
     * (`upload-admission.ts`). The route's own 25 MiB ceiling is fixed and lives
     * in `audio-upload.ts`, because it is part of the API contract rather than a
     * deployment's choice.
     */
    maxConcurrentUploadBytes: integerish()
      .pipe(z.number().int().min(1_048_576).max(4_294_967_296))
      .prefault(67_108_864),
    /**
     * How long a *streaming* `/v1` request may wait in silence before the router
     * opens its event stream and starts heart-beating into it.
     *
     * It has to stay below the read timeout of the ingress in front of this
     * deployment. Seven of 97 agent turns measured against production waited
     * exactly 60 s on a stalled model endpoint, and in three of them the ingress
     * gave up first and answered an openresty HTML page — not the router's error
     * envelope, with no `x-request-id`, and with no row in Logs, because the
     * request never came back through the code that writes one (SUP-449). nginx
     * and OpenResty default to 60 s, so 15 s leaves room for an ingress tuned
     * tighter and matches the heartbeat interval the stream then keeps.
     *
     * The cost of opening early is the status line: past this point a failure
     * before the first token is delivered as a `data:` error event rather than a
     * 502. Everything that fails faster — all but those seven of 169 measured
     * requests — is unaffected.
     *
     * Floored at 1 s, because `durationMs` would otherwise accept `0s` and that
     * value is two bugs at once: `setInterval` on a zero delay is a write loop
     * per concurrent stream, and opening the stream before the backend has had
     * any chance to answer costs *every* streamed failure its status line —
     * including a `429` and its `Retry-After`. A deployment that wants the old
     * behaviour raises this above its ingress's timeout rather than lowering it
     * to nothing.
     */
    streamKeepAliveAfter: durationMs('15s').pipe(
      z
        .number()
        .int()
        .min(
          1_000,
          'server.streamKeepAliveAfter must be at least 1s: a shorter delay opens the event stream before the ' +
            'backend could plausibly have answered, which costs every streamed failure its status code, and 0s ' +
            'turns the heartbeat into a busy loop.',
        ),
    ),
  })
  .prefault({});

const DatabaseSchema = z
  .discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('sqlite'),
      /** Relative paths resolve against the process working directory. */
      file: z.string().min(1).prefault('data/router-api.sqlite'),
      migrationsRun: booleanish().prefault(true),
      logging: booleanish().prefault(false),
    }),
    z.strictObject({
      type: z.literal('postgres'),
      url: z.string().min(1),
      /**
       * Off by default: a PostgreSQL deployment runs `router-api-migrate` once,
       * from one place, rather than racing every replica at boot.
       */
      migrationsRun: booleanish().prefault(false),
      logging: booleanish().prefault(false),
    }),
  ])
  .prefault({ type: 'sqlite' });

const LiteLlmSchema = z
  .strictObject({
    baseUrl: z.url().prefault('http://127.0.0.1:4000'),
    apiKey: z.string().optional(),
    connectTimeout: durationMs('5s'),
    readTimeout: durationMs('120s'),
  })
  .prefault({});

const BackendsSchema = z.strictObject({ litellm: LiteLlmSchema }).prefault({});

/**
 * The longest synchronous transcription this deployment will hold a connection
 * open for, expressed in the unit the route is actually limited by.
 *
 * Not a knob — a bound on the three below. `POST /v1/audio/transcriptions` is
 * answered in one body, so the deadline derived here is wall-clock time one HTTP
 * request spends waiting, and every hop in front of this process has a read
 * timeout of its own. An hour is already past any ingress default by an order of
 * magnitude: a deployment that configures a promise longer than this has
 * configured a `504` from the proxy instead of an answer, and should be told at
 * boot rather than by a caller.
 */
export const MAX_TRANSCRIPTION_DEADLINE_MS = 60 * 60 * 1000;

/**
 * What `POST /v1/audio/transcriptions` promises, in seconds of audio (SUP-1143).
 *
 * The route is synchronous by decision (SUP-1126), so the deadline around its
 * upstream call is not the time-to-first-token it is on every other route: it is
 * the time to the *whole* transcript. A chat default therefore becomes a duration
 * ceiling nobody declared — on the 0.21.0 deployment SUP-1129 measured, the 125 s
 * the external leg allows worked out at about 245 s of audio, against an upload
 * limit that permits 13 minutes of 16 kHz WAV and hours of MP3. Two limits
 * contradicting each other, and only the size one was written down.
 *
 * These three numbers are the contract instead, and they are all about audio:
 *
 * - `maxAudioSeconds` is the promise. Audio the router can read a longer duration
 *   out of is refused at admission, naming the limit, rather than accepted and
 *   abandoned two minutes later with an error that blames the backend.
 * - `realTimeFactor` is the declared worst case: wall-clock seconds an upstream
 *   may spend per second of audio. Measured on the SUP-1129 cloud at 0.50-0.64 on
 *   CPU (the listing quotes 0.29-0.37 from a kind cluster), so `1` is a little
 *   over 1.5x the worst figure anybody has seen.
 * - `startupAllowance` is the fixed cost of a request before any audio is
 *   processed, which is why decode time is not proportional to duration: 10 s of
 *   audio measured 15.9 s and 240 s measured 119.0 s on the same endpoint.
 *
 * `transcription-limits.ts` derives the per-request deadline from them, so the
 * ceiling and the deadline cannot disagree again: whatever this route admits, the
 * upstream has been given time to finish.
 *
 * The *size* ceiling stays where it is (`MAX_AUDIO_UPLOAD_BYTES`, 25 MiB) and
 * keeps its own job — bounding what one request buffers. It was never a statement
 * about duration: 25 MiB is 13 minutes of 16 kHz WAV and the better part of an
 * hour of MP3, so no deadline can be derived from it without assuming a bitrate.
 */
const TranscriptionSchema = z
  .strictObject({
    /** Longest recording one request may carry, in seconds of audio. */
    maxAudioSeconds: integerish().pipe(z.number().int().min(1).max(86_400)).prefault(300),
    /** Declared worst case, in wall-clock seconds per second of audio. */
    realTimeFactor: numberish().pipe(z.number().positive().max(100)).prefault(1),
    /**
     * The fixed part of a transcription's cost — model warm-up, feature
     * extraction, the round trip — before the first second of audio is decoded.
     *
     * Also the floor under a short clip's deadline together with the leg's own
     * timeout, which is what keeps a voice note from being abandoned while the
     * upstream works through a queue.
     */
    startupAllowance: durationMs('30s'),
  })
  .check((ctx) => {
    const { maxAudioSeconds, realTimeFactor, startupAllowance } = ctx.value;
    const worstCaseMs = startupAllowance + maxAudioSeconds * realTimeFactor * 1000;
    if (worstCaseMs > MAX_TRANSCRIPTION_DEADLINE_MS) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        path: ['maxAudioSeconds'],
        message:
          'transcription.{maxAudioSeconds, realTimeFactor, startupAllowance} promise a synchronous request of ' +
          `${Math.round(worstCaseMs / 1000)}s, which is past the 1h no ingress in front of this deployment will ` +
          'hold open: the caller would get a proxy timeout instead of a transcript. Lower the ceiling, or the ' +
          'declared real-time factor if this deployment has measured a faster one.',
      });
    }
  })
  .prefault({});

/**
 * One entry of an endpoint's image allow-list: the same `{ name, digest }` pair a
 * marketplace AppDefinition pins a component's images with
 * (`swarm-marketplace-spec` §2.7), so when listings land the source can move
 * without the shape changing.
 */
const DeclaredImageSchema = z.strictObject({
  name: z.string().min(1),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});

const EndpointSchema = z.strictObject({
  name,
  hostname: z.string().min(1),
  /**
   * Accepted and ignored. Until SUP-260 this was the operator-declared TEE label
   * the console printed beside the endpoint, and the chart's one default
   * ("Intel TDX + H100 CC") reached deployments running on AMD SEV-SNP. Every
   * surface now names the TEE from the evidence the endpoint publishes
   * (`evidence/evidence-tee.ts`), so the key carries nothing — it stays accepted
   * only so an image from this change on boots against a chart that still
   * renders it; the listing drops the key in its own release.
   */
  tee: z.string().optional(),
  evidenceUrl: z.url().optional(),
  /**
   * What the operator says this endpoint runs. Compared in the console against
   * the digests the endpoint's *signed* evidence carries, which is the only
   * comparison worth making: both sides of it come from different places.
   *
   * Absent is a distinct state from empty, and both are honest: `undefined`
   * means nothing was declared, and the console says so rather than painting an
   * unchecked image green.
   */
  declaredImages: z.array(DeclaredImageSchema).optional(),
  enabled: booleanish().prefault(true),
});

const ModelSchema = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(:[a-z0-9-]+)?$/, 'must look like "vendor/model[:variant]"'),
  name: z.string().min(1),
  litellmModel: z.string().min(1),
  endpoint: name,
  /**
   * Zero is accepted since SUP-1128: a `transcription`-only model has no text
   * window, and `GET /v1/models` reports its `context_length` as `null` rather
   * than as whatever integer the config had to invent. Still required, so a chat
   * model cannot omit the figure its callers size prompts against.
   */
  contextLength: integerish().pipe(z.number().int().nonnegative()),
  /**
   * Which OpenAI routes the *backend* serves for this model, which is not the
   * same list `/v1/models` reports: that one is derived, and includes the
   * streaming and tool calling the surface has always done plus the legacy
   * completions route it serves for a chat model by wrapping the prompt
   * (`catalog/served-capabilities.ts`, SUP-450).
   *
   * So `completions` here is a statement about the backend — vLLM and SGLang
   * serve `/v1/completions` themselves — and what it buys is a verbatim forward
   * rather than a translation, which is what keeps `suffix` infilling working.
   * Dropping it costs infilling and nothing else.
   */
  capabilities: z
    .array(z.enum(['chat', 'completions', 'embeddings', 'transcription']))
    .prefault(['chat', 'completions']),
  pricing: z.strictObject({
    promptPer1mMicros: integerish().pipe(z.number().int().nonnegative()),
    completionPer1mMicros: integerish().pipe(z.number().int().nonnegative()),
    /**
     * Micro-USD per second of audio, for a model that declares `transcription`
     * (SUP-1128). Defaulted to zero so every existing config still validates —
     * and zero is what a model that serves no audio route costs on one.
     */
    audioPerSecondMicros: integerish().pipe(z.number().int().nonnegative()).prefault(0),
  }),
  enabled: booleanish().prefault(true),
});

const EvidenceSchema = z
  .strictObject({
    pollInterval: durationMs('5m'),
    freshnessWindow: durationMs('24h'),
    /**
     * How often the retention sweep removes the bundle and JWS of publications
     * past their holders' `evidenceRetentionDays` (SUP-498).
     *
     * Six hours rather than daily: the window is measured in days, so the pass
     * only has to be frequent enough that a deployment restarted at an awkward
     * hour still runs one, and often enough that a first-ever pass drains its
     * backlog in a day rather than a week. `0ms` switches the sweep off, which
     * makes the deployment publish a period it does not keep — the service says
     * so at `warn` on every boot.
     */
    retentionSweepInterval: durationMs('6h'),
  })
  .prefault({});

/**
 * The meter's one tunable: how long a generation may stay `pending` before
 * `IncompleteGenerationSweeper` calls it `no_response`.
 *
 * Fifteen minutes is deliberately far longer than any generation this router
 * serves. The cost of being late is that a request the process died under takes
 * that long to turn from `pending` into an error row; the cost of being early is
 * marking a live stream failed, which is the mistake SUP-339 was about in a
 * different place. Set it to `0` to disable the sweep.
 */
const MeteringSchema = z
  .strictObject({
    incompleteAfter: durationMs('15m'),
  })
  .prefault({});

const RateLimitsSchema = z
  .strictObject({
    requestsPerMinute: integerish().pipe(z.number().int().positive()).prefault(600),
    tokensPerMinute: integerish().pipe(z.number().int().positive()).prefault(2_000_000),
  })
  .prefault({});

const OAuthClientSchema = z.strictObject({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
});

/**
 * A secret a deployment is allowed to leave unset.
 *
 * Blank means unset, not "a zero-length secret": a Helm chart renders an
 * optional value as an empty string rather than as an absent key, and failing
 * the boot on that would turn an optional feature into a mandatory one.
 */
function optionalSecret(minLength: number) {
  return z
    .string()
    .transform((value) => value.trim())
    .refine((value) => value.length === 0 || value.length >= minLength, `must be at least ${minLength} characters`)
    .transform((value) => (value.length === 0 ? undefined : value))
    .optional();
}

// No `.prefault({})` on this one: `auth.secret` has no default, and the config
// loader guarantees the section exists before this schema ever runs.
const AuthSchema = z.strictObject({
  baseUrl: z.url().prefault('http://localhost:3000'),
  /**
   * Signs session cookies and magic-link tokens. Never defaulted: `loadConfig`
   * mints an ephemeral one outside production and refuses to boot without it
   * in production, so a deployment cannot silently run on a guessable secret.
   */
  secret: z.string().min(32, 'must be at least 32 characters'),
  /**
   * How long a session lives without being used. Rolling: a session in use is
   * extended, so this is "signed out after this long away", not a hard cap.
   * Ninety days, because sign-in is a code mailed to an inbox (SUP-269) and
   * asking for one every few weeks would be a cost with no security in it.
   */
  sessionMaxAge: durationMs('2160h'),
  github: OAuthClientSchema.optional(),
  google: OAuthClientSchema.optional(),
  magicLink: z
    .strictObject({
      /**
       * Whether a one-time sign-in *link* is offered beside the one-time code.
       * Unset means "while this deployment can send mail at all", which is what
       * every deployment has done so far; `false` leaves the emailed code as
       * the only mail sign-in, which is what the marketplace listing ships
       * (SUP-269).
       */
      enabled: booleanish().optional(),
      /**
       * The mail provider, from before `mail` had a section of its own. Still
       * read when `mail.provider` is unset, so a chart that predates SUP-269
       * renders a config this image boots on unchanged.
       *
       * `none` disables magic-link sign-in altogether. It exists for the
       * deployment that has no mail provider at all — a marketplace install,
       * say — which would otherwise be unable to boot in production, because
       * `console` is refused there and `resend` needs a key.
       */
      mailer: z.enum(['none', 'console', 'smtp', 'resend']).prefault('console'),
      /** Legacy twin of `mail.from`, read the same way `mailer` is. */
      from: z.email().prefault('no-reply@confidential-router.local'),
      /** Never implemented and never read; accepted so an old config still parses. */
      smtpUrl: z.string().optional(),
      /** Legacy twin of `mail.resendApiKey`. */
      resendApiKey: z.string().optional(),
    })
    .prefault({}),
  /**
   * Sign-in by a one-time code mailed to the address (SUP-269) — the one way in
   * besides OAuth and the bootstrap token. On wherever the deployment can send
   * mail; with `mail.provider: none` it is off and the routes are not mounted.
   */
  emailCode: z
    .strictObject({
      /** How long a code stays usable. It is single-use either way. */
      ttl: durationMs('10m'),
      /** Wrong guesses a code survives before it is void and a new one has to be asked for. */
      attempts: integerish().pipe(z.number().int().min(1).max(10)).prefault(3),
      /**
       * Requests one source address may make per minute, counted separately
       * for asking for a code and for trying one. A request never says whether
       * the address has an account, so this budget is what stands between the
       * endpoint and someone using it to mail-bomb or to guess.
       */
      requestsPerMinute: integerish().pipe(z.number().int().positive()).prefault(10),
      /**
       * Codes one recipient can be mailed per hour, whoever asks. Beyond it the
       * request is answered exactly as before and nothing is sent — a refusal
       * that differed would be a way to silence somebody else's sign-in.
       */
      mailsPerAddressPerHour: integerish().pipe(z.number().int().positive()).prefault(10),
    })
    .prefault({}),
  /**
   * Deprecated and ignored (SUP-269): password sign-in is gone, and with it
   * every stored hash. The key is still accepted — and `loadRouterConfig` says
   * so once at boot — because every chart before 0.12 renders it, and a strict
   * schema that refused it would turn an image upgrade into a crash loop.
   */
  password: z
    .strictObject({
      enabled: booleanish().optional(),
      minLength: integerish().optional(),
    })
    .optional(),
  /**
   * Invite-only registration: no account is created without a code that is
   * valid and unredeemed at that moment (SUP-173).
   *
   * Off by default, which is the behaviour every deployment has had so far and
   * the one the demo stand keeps: a wrong code never fails a registration, it
   * only fails the grant (SUP-142). A launch running grants-only turns it on,
   * and then every sign-up path — password, magic link, OAuth callback — refuses
   * before the `user` row exists rather than creating an account that can never
   * be credited.
   *
   * It gates *sign-up* only. An existing account signs in exactly as before,
   * code or no code, and `POST /auth/bootstrap` is exempt: that path is the
   * operator claiming their own deployment, not a campaign sign-up, and an
   * invitation it could never have been mailed must not lock them out.
   */
  requireInviteForSignUp: booleanish().prefault(false),
  /**
   * Lets the first admin in on a deployment that has neither a mailer nor an
   * OAuth app. While it is set *and* no user exists, `POST /auth/bootstrap`
   * trades this token for the first account and a session; the endpoint is a
   * hard 404 the rest of the time. Unset it after first sign-in if you like —
   * nothing else reads it.
   */
  bootstrapToken: optionalSecret(16),
  /** The address the bootstrapped account is created under. */
  bootstrapEmail: z.email().prefault('admin@confidential-router.local'),
  /**
   * Who may read the operator-only parts of the console schema — today the
   * invitation-campaign aggregates.
   *
   * Addresses rather than a role column because the `user` table belongs to
   * Better Auth (ADR-004 §2) and this codebase may not add a column to it. Empty
   * by default: an admin query that answered before the deployment had named
   * anybody would be a grant nobody made.
   */
  adminEmails: stringArrayish().prefault([]),
});

/**
 * Outbound mail (SUP-269): sign-in links, password reset, the welcome mail.
 *
 * Every key is optional because the section is new and `auth.magicLink` already
 * carries a provider: `resolveMailSettings` reads this first and falls back to
 * that, so a deployment that has said nothing here behaves exactly as it did.
 */
const MailSchema = z
  .strictObject({
    /**
     * `none` sends nothing and hides every flow that would need it; `console`
     * writes each message to the log and is refused in production; `resend` is
     * the Resend HTTP API; `smtp` is any mail server.
     */
    provider: z.enum(['none', 'console', 'resend', 'smtp']).optional(),
    /** The sender address. Its domain needs SPF and DKIM for mail to land in an inbox. */
    from: z.email().optional(),
    /** The display name in front of `from`. */
    fromName: z.string().trim().min(1).max(100).prefault('Confidential Router'),
    /**
     * Where a reply goes (SUP-409). `from` is a no-reply address on a domain
     * that need not receive mail at all, so without this a reply — or a bounce
     * a human sends back by hand — lands nowhere. Set it to a mailbox someone
     * reads; unset leaves the message with no `Reply-To`, which is what every
     * deployment before this had.
     */
    replyTo: z.email().optional(),
    /**
     * The console's own origin, which every link in a mail points at. Defaults
     * to the first entry of `server.validClientOrigins` — the console a chart
     * renders there — so it only needs setting when that list says `*`.
     */
    consoleUrl: z.url().optional(),
    resendApiKey: optionalSecret(1),
    /**
     * Signs the provider's delivery notifications (SUP-551).
     *
     * Unset, `POST /v1/webhooks/resend` is a 404 and this deployment learns
     * nothing about what happened to a message after the relay took it — which
     * is the state every deployment before this was in. It is the Svix signing
     * secret the provider shows when the endpoint is created (`whsec_…`), and
     * it is read whatever `provider` is set to: production sends through the
     * same provider's SMTP relay, and the events are the account's rather than
     * the transport's.
     */
    webhookSecret: optionalSecret(16),
    /**
     * Provider deliveries accepted per minute per source address.
     *
     * The signature is the authority, not this; the budget exists so that an
     * unsigned flood cannot spend the service's time on HMAC verification.
     */
    webhooksPerMinute: integerish().pipe(z.number().int().positive()).prefault(120),
    /**
     * How often one source address may ask whether an address is being
     * rejected (`signInMailState`).
     *
     * The console asks once per code-entry screen. The budget is what stops the
     * query being used to walk a list of addresses looking for the ones the
     * provider has suppressed.
     */
    stateLookupsPerMinute: integerish().pipe(z.number().int().positive()).prefault(30),
    smtp: z
      .strictObject({
        host: z.string().trim().min(1),
        /** Defaults by `security`: 587 for STARTTLS, 465 for implicit TLS, 25 for none. */
        port: integerish().pipe(z.number().int().min(1).max(65535)).optional(),
        /**
         * `starttls` upgrades a plain connection and refuses to continue if the
         * server cannot; `tls` is TLS from the first byte (port 465); `none` is
         * cleartext, for a relay inside the operator's own network.
         */
        security: z.enum(['starttls', 'tls', 'none']).prefault('starttls'),
        /** Blank means no authentication. */
        user: z
          .string()
          .trim()
          .optional()
          .transform((value) => (value ? value : undefined)),
        password: optionalSecret(1),
        connectTimeout: durationMs('10s'),
      })
      .optional(),
  })
  .prefault({});

const BillingSchema = z
  .strictObject({
    /**
     * Which payment provider binds (SUP-167).
     *
     * `auto` is the historical rule — Stripe when `stripe` is configured, the
     * manual provider otherwise — and the manual provider mints credit from a
     * signed link, so it is refused on anything but a loopback deployment. The
     * decision deliberately does not rest on `NODE_ENV` alone: a chart that sets
     * that variable to `development` must not be able to turn a public
     * deployment into a money printer.
     *
     * `disabled` is the setting for a deployment where credit arrives from grants
     * and invitations and nothing is for sale: checkout is refused outright and
     * the console stops offering it, rather than falling back to a provider that
     * creates money out of nothing.
     */
    provider: z.enum(['auto', 'stripe', 'manual', 'disabled']).prefault('auto'),
    minTopUpMicros: integerish().pipe(z.number().int().nonnegative()).prefault(5_000_000),
    /**
     * Ceiling on a single top-up. Not a business rule but a blast radius:
     * whatever `createCheckout` accepts is what one call — from a stolen session,
     * or from a provider that turns out to mint — can be asked for. $10 000.
     */
    maxTopUpMicros: integerish().pipe(z.number().int().positive()).prefault(10_000_000_000),
    allowOverdraftMicros: integerish().pipe(z.number().int().nonnegative()).prefault(0),
    /**
     * Credit every new account receives at registration, as a ledger `grant`
     * referenced `signup` (SUP-249). Stacks with an invitation grant.
     *
     * Zero here, so a bare config grants nothing; the marketplace listing sets
     * its own default (`signupGrantUsd`). It is an operator's deploy-time
     * decision, not a purchase: nothing a user can call reaches it, and each
     * account gets it at most once (idempotency key `signup:<userId>`).
     */
    signupGrantMicros: integerish().pipe(z.number().int().nonnegative()).prefault(0),
    /**
     * Ceiling on the magnitude of one operator credit grant or adjustment
     * (SUP-406), the same kind of bound `maxTopUpMicros` puts on a checkout:
     * not a policy on what an operator may grant in total, but the blast radius
     * of a single call — from a fat finger, or from a stolen operator session.
     * Defaults to {@link MAX_OPERATOR_CREDIT_MICROS}, the one definition of that
     * bound, which the console's invitation-issuing guard reads too (SUP-398).
     */
    maxCreditGrantMicros: integerish().pipe(z.number().int().positive()).prefault(MAX_OPERATOR_CREDIT_MICROS),
    /**
     * Whether `grantCredit` may also *remove* credit — a negative `adjustment`
     * (SUP-406).
     *
     * Off, so the operation a deployment gets by default can only ever add. A
     * grant that is too large is visible and reversible by the account holder
     * spending it; a debit is the one direction that takes something away, and a
     * deployment that wants that available says so rather than arriving at it by
     * omission. It stays bounded by `maxCreditGrantMicros` and, because
     * `adjustment` may not overdraw, can never push a balance below zero.
     */
    allowCreditDebits: booleanish().prefault(false),
    /** Where Stripe (or the manual provider) sends the browser back after a checkout. */
    checkoutReturnUrl: z.url().prefault('http://localhost:4200/credits'),
    /**
     * Floor between two automatic top-ups of the same workspace. A charge that
     * fails, or a balance that stays under the threshold, must not turn into a
     * charge per request (ADR-005 §4).
     */
    autoTopUpCooldown: durationMs('1h'),
    stripe: z
      .strictObject({
        secretKey: z.string().min(1),
        webhookSecret: z.string().min(1),
        currency: z
          .string()
          .regex(/^[a-z]{3}$/)
          .prefault('usd'),
      })
      .optional(),
  })
  .check((ctx) => {
    if (ctx.value.maxTopUpMicros < ctx.value.minTopUpMicros) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        path: ['maxTopUpMicros'],
        message: 'billing.maxTopUpMicros is below billing.minTopUpMicros, which leaves no amount a top-up may be.',
      });
    }
  })
  .prefault({});

/**
 * Invitation codes that grant credit (SUP-142).
 *
 * Nothing here switches the feature on or off: with no codes generated it is
 * inert, and a deployment that never runs `invites generate` never sees it.
 */
const InvitesSchema = z
  .strictObject({
    /**
     * Where the landing page is served. The generation CLI builds the mailed
     * `?invite=` links against it, so it is the campaign's public origin and not
     * necessarily this service's own.
     */
    landingBaseUrl: z.url().prefault('https://router.superprotocol.com'),
    /**
     * Lookups per minute per source address on the public `GET /v1/invites/:code`.
     * Low on purpose: the landing page makes one call per visit, and a code is 59
     * bits, so anything higher only helps someone enumerating a campaign.
     */
    lookupsPerMinute: integerish().pipe(z.number().int().positive()).prefault(30),
  })
  .prefault({});

/**
 * Product analytics (ADR-006).
 *
 * The credential names are `POSTHOG_PROJECT_KEY` and `POSTHOG_HOST` rather than
 * `CR_API_ANALYTICS__*`, because they are the deployment-wide names SUP-143 fixed
 * for both repositories; `loadRouterConfig` maps them into this section as the
 * lowest-precedence layer, so a `router.yaml` or a `CR_API_*` variable still wins.
 *
 * With no project key the whole thing is inert and every event is dropped — which
 * is the state of every developer machine and every test.
 */
const AnalyticsSchema = z
  .strictObject({
    posthog: z
      .strictObject({
        /**
         * PostHog's `phc_…` project key. A write-only ingest key, not a secret:
         * it can add events to the project and read nothing back.
         */
        projectKey: optionalSecret(8),
        /** EU cloud by default; a self-hosted project sets its own origin. */
        host: z.url().prefault('https://eu.i.posthog.com'),
        /**
         * Short on purpose. Every caller has already committed its database work
         * and is holding a request open, so a slow analytics host has to cost a
         * dropped event rather than a slow response.
         */
        requestTimeout: durationMs('3s'),
      })
      .prefault({}),
    /**
     * Console events per minute per source address on the first-party ingest.
     * Higher than the invite lookups' budget because one visitor legitimately
     * produces several events a minute, and nothing expensive is behind it.
     */
    ingestPerMinute: integerish().pipe(z.number().int().positive()).prefault(60),
  })
  .prefault({});

/**
 * The second $100, earned by telling us how the first one went (SUP-149).
 *
 * Inert until `form` is configured: with no form there is nothing to offer and
 * no webhook to accept, so a deployment that never sets it never sees the
 * feature. The three eligibility numbers are here rather than in code because
 * they are a marketing decision that will be tuned between campaigns, and
 * because eligibility is decided in the backend — a browser that could choose
 * its own threshold would be choosing its own grant.
 */
const FeedbackSchema = z
  .strictObject({
    /** What a completed form credits, in micro-USD. $100 is `100000000`. */
    grantMicros: integerish().pipe(z.number().int().positive()).prefault(100_000_000),
    /**
     * Offer the form once the balance falls below this.
     *
     * $5 rather than $0 on purpose: the offer has to arrive before the user is
     * blocked in the middle of an experiment, not after — someone who has
     * already been refused a request has stopped listening.
     */
    offerBelowMicros: integerish().pipe(z.number().int().nonnegative()).prefault(5_000_000),
    /**
     * Metered tokens the workspace must have actually spent first.
     *
     * The floor is what stops the second grant being farmable by an account that
     * never used the first one: a balance can be low for reasons that are not
     * usage, and only usage earns the right to be asked how it went.
     */
    minMeteredTokens: integerish().pipe(z.number().int().nonnegative()).prefault(1_000),
    /**
     * How long the signed token in the form's hidden fields stays valid.
     *
     * Minutes, not days: its only job is to survive the walk from the console to
     * the submit button.
     */
    tokenTtl: durationMs('30m'),
    /**
     * Webhook deliveries accepted per minute per source address.
     *
     * The signature is the authority, not this; the budget exists so that an
     * unsigned flood cannot spend the service's time on HMAC verification.
     */
    webhooksPerMinute: integerish().pipe(z.number().int().positive()).prefault(60),
    /**
     * The hosted form. Optional, like `billing.stripe`, and for the same reason:
     * a development or demo deployment must be able to boot without it.
     *
     * `webhookSecret` is generated by the `typeform-setup` workflow and stored as
     * a deployment secret — no agent and no laptop ever holds it.
     */
    form: z
      .strictObject({
        provider: z.enum(['typeform']).prefault('typeform'),
        /** Where the console sends the user. The token is appended as a hidden field. */
        url: z.url(),
        webhookSecret: z.string().min(16),
      })
      .optional(),
  })
  .prefault({});

/**
 * The console's Chat screen (SUP-180) — the demo surface for someone who will
 * not install a gatekeeper.
 *
 * Nothing here is an inference setting: the chat calls the same
 * `/v1/chat/completions` as any other client, with a real workspace key, and is
 * metered and billed the same way. These are the sanity limits that stop a demo
 * surface turning into free storage or a way to post a megabyte per keystroke,
 * and they are config because they are a product judgement that will be tuned
 * between campaigns.
 *
 * `enabled: false` removes the screen and refuses the credential mutation — for
 * a deployment that wants the API and nothing else.
 */
const ChatSchema = z
  .strictObject({
    enabled: booleanish().prefault(true),
    /**
     * Longest single message the composer accepts.
     *
     * A ceiling on one message, not on the conversation: the model's own context
     * window is the real limit on the thread, and it is per model, so the screen
     * reads it from the catalogue rather than from here. It is also one of the
     * three factors in the per-member storage bound — see `maxThreads` below.
     *
     * It reaches the two roles differently, and has to (SUP-187). A **question**
     * over it is refused, which is the point of publishing it: the console stores
     * the question before it calls a model, so the refusal lands before any
     * inference is paid for. An **answer** over it is kept and cut short, with
     * the cut recorded on the turn — by then the tokens have been spent and the
     * reader has watched the answer arrive, so throwing it away would be the
     * expensive mistake, not the safe one.
     */
    maxMessageChars: integerish().pipe(z.number().int().min(1).max(1_000_000)).prefault(8_000),
    /**
     * How many threads one member may keep, and how many messages one thread may
     * hold. Both are enforced in `ChatService` before the insert, and both are
     * published to the browser, so the screen prunes and shows a counter rather
     * than failing at the edge.
     *
     * **These three numbers multiply into the storage a single member can
     * occupy**, which is the thing to look at when tuning a deployment:
     * `maxThreads × maxMessagesPerThread × maxMessageChars`. At the defaults that
     * is 50 × 200 × 8 000 ≈ **80 MB per member**, on a state disk shared with the
     * database. Bounded, which is the point of having the caps at all — but a
     * demo cloud sizing its volume for a mailing wave should do that arithmetic
     * rather than read the individual numbers as small.
     */
    maxThreads: integerish().pipe(z.number().int().min(1).max(1_000)).prefault(50),
    maxMessagesPerThread: integerish().pipe(z.number().int().min(2).max(10_000)).prefault(200),
    /**
     * How long the key the chat mints for itself stays valid.
     *
     * Hours, not days: its only job is to survive one sitting at the screen. It
     * is a real workspace credential that reaches the browser, so the window in
     * which a copy is worth anything is the thing to keep small.
     */
    credentialTtl: durationMs('2h'),
  })
  .prefault({});

/**
 * The egress sidecar that attests external model endpoints (ADR-008 §5).
 *
 * Nothing here is per-endpoint: the endpoints themselves live in
 * `external_endpoints`, registered by an admin at runtime, and router-api renders
 * them into the sidecar's own config file. What this section configures is the
 * seam between the two processes — where the file goes, where the status API is,
 * and the one tuning value Denis fixed a default and bounds for.
 *
 * Notably absent: the upstream API keys. They are sealed in the database and
 * injected by router-api on the egress leg, never written into the rendered file
 * and never handed to the sidecar's config (ADR-003 §8, ADR-008 §4).
 */
const ExternalEndpointsSchema = z
  .strictObject({
    /**
     * Where the rendered sidecar config is written — the shared `emptyDir` both
     * containers mount. The sidecar's entrypoint watches this path and SIGHUPs
     * its own process on change.
     */
    configFile: z.string().min(1).prefault('/var/run/gatekeeper/config.yaml'),
    /**
     * The sidecar's admin API, which router-api polls for verdicts. Loopback or a
     * unix socket only — it answers with verdicts, and that is the whole of its
     * access control (`schemas/gatekeeper-config.schema.json`, `adminListenAddr`).
     */
    adminListen: z
      .string()
      .regex(
        /^(unix:.+|(localhost|127(\.\d{1,3}){3}|\[::1]):\d{1,5})$/,
        'must be unix:<path> or a loopback host:port, e.g. 127.0.0.1:9465',
      )
      .prefault('127.0.0.1:9465'),
    /**
     * First loopback port the per-endpoint listeners are allocated from. Shared
     * only within the pod — no Service, no cluster traffic, no exposure.
     */
    listenPortBase: integerish().pipe(z.number().int().min(1024).max(65535)).prefault(19000),
    /** How many consecutive ports the allocator may use, and therefore the endpoint ceiling. */
    listenPortRange: integerish().pipe(z.number().int().positive().max(4096)).prefault(256),
    /**
     * Background full re-verification period for every external endpoint.
     *
     * 10 minutes by default and bounded to [1 minute, 1 hour] — Denis's ruling 6.
     * The upper bound is the point of the range: "hourly" was named as the
     * acceptable worst case, so a value above it is refused at boot rather than
     * accepted as a preference.
     */
    reattestInterval: durationMs('10m'),
    /** How often router-api reads the sidecar's `/status` and `/verdicts` back. */
    statusPollInterval: durationMs('5s'),
    /**
     * When a run of failed checks against a registered upstream stops being noise
     * and becomes an outage worth waking somebody for (SUP-517).
     *
     * A threshold rather than a constant because what counts as an outage is a
     * property of the deployment, not of the code: a stand that re-points
     * endpoints all afternoon wants a looser one than production, where a model
     * that has not served for a quarter of an hour is the only thing anybody
     * cares about.
     *
     * Both halves, because they miss different failures. `afterFailures` is the
     * honest unit while checks are happening on schedule and says nothing at all
     * when the checking itself has stopped — a sidecar that never answers leaves
     * every row at `pending` and increments no counter. `afterNoSuccess` notices
     * that, and is what the 30-hour outage this comes from would have tripped
     * within fifteen minutes. `0` disables either.
     */
    outage: z
      .strictObject({
        /**
         * Distinct failed checks in a row. Three, against a 10-minute
         * re-attestation, is roughly half an hour of a model refusing every
         * request — long enough that one bad fetch does not page, short enough
         * that nobody finds out from a user.
         */
        afterFailures: integerish().pipe(z.number().int().min(0).max(1_000)).prefault(3),
        /** Since the endpoint was last known to serve, however little has been checked in between. */
        afterNoSuccess: durationMs('15m'),
      })
      .prefault({}),
    /**
     * How often router-api fetches a verified upstream's published bundle, so the
     * admin section can render what a cloud-level admission let in (SUP-221
     * ruling 1, ADR-008 §7).
     *
     * Livelier than `evidence.pollInterval` because the ruling is "at
     * registration and on every change", and a digest that changed is a change an
     * operator is meant to see rather than discover. `0ms` turns the summary off
     * and leaves the field null, which is how the console renders an upstream it
     * has no snapshot for anyway.
     */
    evidencePollInterval: durationMs('1m'),
    /**
     * How old this router's filed copy of an upstream's publication may get
     * before a pass fetches that upstream again — even though its digest has not
     * changed (SUP-615).
     *
     * The digest is a statement about *what* is deployed and it does not move
     * while a deployment stands; `issuedAt` is a statement about *when* the
     * upstream last said so, and it moves every time it republishes. Polling on
     * the digest alone therefore files one copy on the day an upstream is
     * approved and relays that same copy for as long as the deployment lives —
     * which is what made the console report for 37 hours that a production
     * upstream's evidence did not check out, every verifier having correctly
     * refused a bundle signed the day before while that upstream was publishing
     * a one-minute-old one.
     *
     * An hour against a 24-hour rejection window
     * ({@link RELAYED_EVIDENCE_REJECTED_AFTER_MS}) leaves 23 attempts' worth of
     * headroom and costs one HTTPS fetch per upstream per hour. `0` re-fetches
     * on every pass, which is `evidencePollInterval` and is a stand's setting,
     * not production's.
     */
    evidenceRefreshAfter: durationMs('1h'),
    /**
     * When the copy the relay hands out has aged enough to wake somebody
     * (SUP-615).
     *
     * Deliberately far inside the 24 hours at which the verifiers refuse it: the
     * alert exists so that an operator hears about a relay that stopped
     * advancing *before* the console starts reporting that an upstream's
     * evidence did not check out, rather than from whoever read that sentence.
     * Six hours is five failed refreshes at the default, which no longer reads
     * as one bad fetch.
     *
     * `0` turns the alert off, like `outage.afterNoSuccess`.
     */
    evidenceStaleAfter: durationMs('6h'),
    /**
     * How long the egress leg waits for the sidecar's loopback listener to accept
     * a connection. Its own value rather than LiteLLM's: a refusal here means the
     * sidecar has not started that listener yet, which is a different fault with a
     * different fix.
     */
    connectTimeout: durationMs('5s'),
    /**
     * Longest gap between chunks from an external upstream before the stream is
     * abandoned. Separate from `backends.litellm.readTimeout` because the patience
     * an external model deserves is a property of that model and of the network
     * between two clouds, not of this deployment's own workers.
     */
    readTimeout: durationMs('120s'),
  })
  .check((ctx) => {
    const { evidenceRefreshAfter, evidenceStaleAfter } = ctx.value;
    if (evidenceStaleAfter > 0 && evidenceStaleAfter >= RELAYED_EVIDENCE_REJECTED_AFTER_MS) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        path: ['evidenceStaleAfter'],
        message:
          'externalEndpoints.evidenceStaleAfter must be below 24h: that is when every verifier rejects a relayed ' +
          'bundle outright, so an alert at or past it reports a console that is already locked (SUP-615).',
      });
    }
    if (evidenceStaleAfter > 0 && evidenceRefreshAfter >= evidenceStaleAfter) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        path: ['evidenceStaleAfter'],
        message:
          'externalEndpoints.evidenceStaleAfter must be greater than evidenceRefreshAfter: otherwise the alert ' +
          'fires on copies this router has not yet tried to refresh, and every upstream pages once an hour.',
      });
    }
    const { reattestInterval } = ctx.value;
    if (reattestInterval < MIN_REATTEST_INTERVAL_MS || reattestInterval > MAX_REATTEST_INTERVAL_MS) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        path: ['reattestInterval'],
        message:
          'externalEndpoints.reattestInterval must be between 1m and 1h (ADR-008 §3): below that the router ' +
          "re-attests harder than it serves, and above it an admin's trust-list removal could take longer than " +
          'the hour Denis accepted as the worst case.',
      });
    }
  })
  .prefault({});

/**
 * Where an alert goes so that a human reads it (SUP-535).
 *
 * The router already had alerts; what it did not have was an outbound path. An
 * `ERROR` line is an alert only for a deployment with a log sink somebody has
 * wired an alarm to, and this one has none — two production outages were found
 * by a person stumbling over them. So the alert leaves the process by the one
 * channel this deployment demonstrably has: the mail provider the sign-in codes
 * already go out through.
 *
 * `emails` is empty by default and **falls back to `auth.adminEmails`**, which
 * every deployment with an admin section already sets. That default is the point:
 * a channel nobody had to configure is a channel that works on the deployment
 * that is already running, and the failure this exists to catch is exactly the
 * one nobody got round to configuring for.
 */
const AlertsSchema = z
  .strictObject({
    /**
     * Who to write to. Empty means `auth.adminEmails`; a deployment that wants a
     * shared inbox or an on-call alias instead names it here, and `['']`-style
     * emptiness is not expressible — an address that is not an address is a
     * configuration error at boot rather than a silent non-delivery.
     */
    emails: stringArrayish()
      .pipe(z.array(z.email('must be an email address')))
      .prefault([]),
    /**
     * Off switches the outbound path only. The log line, the `/health` block and
     * the endpoint timeline are unchanged, because they are the record; this is
     * the thing that wakes somebody, and a deployment with a real pager wired to
     * its log sink may legitimately not want a second one.
     */
    email: booleanish().prefault(true),
    /**
     * The least time between two outbound alerts, whatever raised them.
     *
     * The latch in `ExternalEndpointStatusService` already sends one message per
     * outage run. This is the second belt: a flapping upstream is a run that ends
     * and begins again, and the honest answer to twenty of those in an hour is
     * one mail and a line in the log saying how many it stood for. A mailbox that
     * has been flooded once is a mailbox with a filter on it.
     *
     * Armed by a message that *landed*, not by one that was attempted: a send
     * that reached nobody put nothing in a mailbox, and arming on it would spend
     * the next interval's budget on a message that does not exist.
     */
    minInterval: durationMs('15m'),
  })
  .prefault({});

const LogSchema = z
  .strictObject({
    level: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).prefault('info'),
    /** Human-readable output; defaults to on outside production. */
    pretty: booleanish().prefault(process.env.NODE_ENV !== 'production'),
  })
  .prefault({});

const GraphqlSchema = z
  .strictObject({
    path: z.string().prefault('/graphql'),
    introspection: booleanish().prefault(process.env.NODE_ENV !== 'production'),
  })
  .prefault({});

/**
 * Where the console's Gatekeeper screen gets its download links.
 *
 * The binaries are published by GoReleaser to this repository's GitHub Releases
 * (ADR-001), so the router only has to read that release and cache it. Nothing
 * here is a secret: `token` exists purely because the anonymous GitHub API is
 * rate-limited per source IP, and a busy console behind one NAT would hit it.
 */
const GatekeeperSchema = z
  .strictObject({
    repo: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/, 'must look like "owner/repo"')
      .prefault('Super-Protocol/confidential-router'),
    apiBaseUrl: z.url().prefault('https://api.github.com'),
    /** How long a fetched release is served before the next call is made. */
    cacheTtl: durationMs('15m'),
    requestTimeout: durationMs('5s'),
    token: z.string().optional(),
  })
  .prefault({});

const SwaggerSchema = z
  .strictObject({
    enabled: booleanish().prefault(process.env.NODE_ENV !== 'production'),
    path: z.string().prefault('docs'),
  })
  .prefault({});

export const RouterConfigSchema = z.strictObject({
  version: z.literal(1).prefault(1),
  server: ServerSchema,
  database: DatabaseSchema,
  backends: BackendsSchema,
  transcription: TranscriptionSchema,
  endpoints: z.array(EndpointSchema).prefault([]),
  models: z.array(ModelSchema).prefault([]),
  evidence: EvidenceSchema,
  externalEndpoints: ExternalEndpointsSchema,
  metering: MeteringSchema,
  rateLimits: RateLimitsSchema,
  auth: AuthSchema,
  mail: MailSchema,
  billing: BillingSchema,
  invites: InvitesSchema,
  analytics: AnalyticsSchema,
  feedback: FeedbackSchema,
  chat: ChatSchema,
  alerts: AlertsSchema,
  log: LogSchema,
  graphql: GraphqlSchema,
  gatekeeper: GatekeeperSchema,
  swagger: SwaggerSchema,
});

export type RouterConfig = z.infer<typeof RouterConfigSchema>;
export type DatabaseConfig = RouterConfig['database'];
export type AuthConfig = RouterConfig['auth'];
export type MailConfig = RouterConfig['mail'];
export type ExternalEndpointsConfig = RouterConfig['externalEndpoints'];
export type AlertsConfig = RouterConfig['alerts'];
