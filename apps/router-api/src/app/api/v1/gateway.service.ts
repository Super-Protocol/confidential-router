import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import type { Response as ExpressResponse } from 'express';
import type { AuthenticatedApiKey } from '../../api-keys/index.js';
import { bridgesCompletions } from '../../catalog/served-capabilities.js';
import { routerConfig } from '../../config.js';
import { audioDurationSeconds } from '../../metering/audio-duration.js';
import { computeCostMicros } from '../../metering/pricing.js';
import { estimatePromptTokens } from '../../metering/token-estimator.js';
import { generationId } from '../../metering/ulid.js';
import { type ApiKeyRequest, apiKeyOf } from './api-key.guard.js';
import { type AudioUpload, parseAudioUpload, type RawUpstreamBody, rewriteUploadFields } from './audio-upload.js';
import { clientOf } from './client-dimension.js';
import { chatBodyForPrompt, textCompletionOf } from './completions-bridge.js';
import { ExternalUpstreamClient } from './external-upstream.client.js';
import type { ExternalRoute, GatewayContext, GenerationOutcome, RoutedModel, RouteKind } from './gateway.types.js';
import { UPSTREAM_PATHS } from './gateway.types.js';
import { GatewayAnalytics } from './gateway-analytics.service.js';
import { GatewayPolicyService } from './gateway-policy.service.js';
import { GenerationRecorder } from './generation-recorder.service.js';
import { LiteLlmClient } from './litellm.client.js';
import { requestedModelSlug, resultOf } from './model-demand.js';
import { OpenAiApiError, openAiErrors } from './openai-error.js';
import {
  readUsage,
  shapeResponse,
  shapeTranscription,
  type TranscriptionFormat,
  upstreamAudioSeconds,
} from './response-shaping.js';
import { formatDataEvent, SSE_DONE } from './sse.js';
import {
  extensionFor,
  HEARTBEAT_INTERVAL_MS,
  openStreamIfSlow,
  type PendingStream,
  relayStream,
  type StreamFailure,
} from './stream-relay.js';
import {
  assertTranscribableLength,
  type TranscriptionLimits,
  transcriptionDeadlineMs,
  transcriptionTimeoutMessage,
} from './transcription-limits.js';
import { describeUpstreamError, readUpstreamError, upstreamFailureOf } from './upstream-failure.js';
import { UpstreamTimeoutError } from './upstream-fetch.js';

/** A model resolved to the external leg, narrowed so `external` is not optional. */
type ExternalModel = RoutedModel & { external: ExternalRoute };

/**
 * The `/v1` request path, end to end: admit, forward, shape, meter.
 *
 * Written as one readable sequence on purpose — the order of admission checks,
 * the point at which a generation id is minted, and the guarantee that every
 * forwarded request produces exactly one metering row are the properties this
 * file exists to make obvious. That row is opened *before* the forward and
 * closed after it, so "exactly one" holds even for the requests this process
 * does not live to finish (SUP-423).
 *
 * There are two forward targets and exactly one seam between them (ADR-008 §4):
 * LiteLLM, in this cluster space, and the attesting egress sidecar for a model in
 * someone else's deployment. Everything else here — rate limits, the generation
 * id, the no-content invariant, the SSE relay, response shaping — runs the same
 * code for both, which is the property the external leg was required not to
 * disturb.
 */
@Injectable()
export class GatewayService {
  private readonly logger = new Logger(GatewayService.name);

  // biome-ignore lint/complexity/useMaxParams: a Nest DI constructor has no call site to keep readable.
  constructor(
    @Inject(routerConfig.KEY) private readonly config: ConfigType<typeof routerConfig>,
    private readonly policy: GatewayPolicyService,
    private readonly recorder: GenerationRecorder,
    private readonly upstream: LiteLlmClient,
    private readonly external: ExternalUpstreamClient,
    private readonly productAnalytics: GatewayAnalytics,
  ) {}

  async handle(request: ApiKeyRequest, response: ExpressResponse, kind: RouteKind): Promise<void> {
    const auth = apiKeyOf(request);
    // A transcription arrives as `multipart/form-data`, parsed here rather than
    // by a body parser: `configureApp` hands this route the raw bytes precisely
    // so the audio part can be forwarded as the bytes the client sent. The form's
    // text fields stand in for `body` everywhere below — admission resolves
    // `model` from them and the parameter checks read them — and the bytes ride
    // the context as `upload`.
    const upload = kind === 'transcription' ? parseAudioUpload(contentTypeOf(request), rawBodyOf(request)) : null;
    if (upload && !upload.file) {
      // Refused here rather than forwarded: a form with no file part is a request
      // the client has to fix, and sending it on would spend an upstream round
      // trip to be told the same thing in somebody else's wording.
      throw openAiErrors.missingField('file');
    }
    const body = upload ? { ...upload.fields } : bodyOf(request);
    const model = this.resolveAndReport(kind, body, auth);
    // Read once, here, and carried on the context, because three things need the
    // same figure and none of them is here: the admission ceiling just below, the
    // deadline derived for this request (SUP-1143), and the meter's fallback for
    // an upstream that answered without a `duration` — which runs after
    // `releaseUploadBytes` has dropped the bytes it was read from (SUP-1142).
    // Container headers only, a few dozen reads of a fixed-size structure
    // (`audio-duration.ts`), so paying for it on every transcription rather than
    // only on the ones that end up needing it costs nothing measurable.
    const uploadAudioSeconds = upload?.file ? audioDurationSeconds(upload.file.bytes, upload.file.filename) : null;
    if (upload) {
      // Beside the `stream` and subtitle-format refusals in order and in spirit:
      // before `admit`, so audio this router cannot finish costs no rate-limit
      // slot and leaves no metering row, and with a reason the caller can act on
      // rather than a deadline expiry that reads as a backend fault.
      assertTranscribableLength(uploadAudioSeconds, this.config.transcription);
    }
    // The legacy route for a chat-only model is served here rather than refused
    // (SUP-450): the prompt becomes a chat request, and the answer is translated
    // back on the way out. Beside `resolve` and before `admit`, because an
    // untranslatable legacy parameter is a request shape the router rejects —
    // the same class of 400 as `n > 1`, and it should cost no rate-limit slot
    // and leave no metering row.
    const bridged = kind === 'completions' && bridgesCompletions(model.capabilities);
    const upstreamBody = bridged ? chatBodyForPrompt(body) : body;
    const rateLimitHeaders = await this.policy.admit(auth);

    const start = await this.recorder.prepare(model);
    // Neither route that answers one body streams, and they say so differently.
    // Embeddings *ignores* `stream: true` — it has always answered one JSON body
    // whatever was asked for. A transcription *refuses* it at admission
    // (`gateway-policy.service.ts`), because the field would otherwise travel to
    // an upstream that honours it and come back as a stream this path reads as
    // one body. Both are absent from `servedCapabilities`' `streaming`, which
    // reports what is honoured. The guard covers both regardless: there is no
    // relay code path for a one-body route.
    const stream = kind !== 'embeddings' && kind !== 'transcription' && body.stream === true;
    const clientWantsUsage = usageRequested(body);

    const context: GatewayContext = {
      kind,
      generationId: start.id,
      model,
      auth,
      body: upstreamBody,
      upload,
      uploadAudioSeconds,
      stream,
      upstreamPath: bridged ? UPSTREAM_PATHS.chat : UPSTREAM_PATHS[kind],
      bridged,
      suppressUsageChunk: stream && !clientWantsUsage,
      coverage: start.coverage,
      evidenceDigest: start.evidenceDigest,
      rateLimitHeaders,
      requestId: headerOf(request, 'x-request-id'),
      clientIp: request.ip ?? null,
      client: clientOf(request.headers),
      startedAt: Date.now(),
    };

    // The row before the request, not after it. Everything below this line can
    // end without reaching `finish` — the upstream can hang until something in
    // front of this process gives up on it, and the process itself can be
    // restarted or evicted mid-generation. Before SUP-423 all of those were
    // indistinguishable from a request that was never made.
    await this.recorder.open(context);

    for (const [header, value] of Object.entries(rateLimitHeaders)) {
      response.setHeader(header, value);
    }
    if (context.requestId) {
      response.setHeader('X-Request-Id', context.requestId);
    }

    const leg = externalOf(model);
    const abort = new AbortController();

    // The one route that sets its own deadline. Everywhere else the configured
    // `connectTimeout + readTimeout` bounds the wait for response *headers*, which
    // a stream delivers early; a transcription has no stream, so that same number
    // would bound the whole decode and cut off audio this route had already
    // accepted (SUP-1143).
    const responseTimeoutMs = upload
      ? transcriptionDeadlineMs({
          legTimeoutMs: leg ? this.external.responseDeadlineMs : this.upstream.responseDeadlineMs,
          audioSeconds: uploadAudioSeconds,
          limits: this.config.transcription,
        })
      : undefined;

    // A streamed request that waits too long gets its stream opened anyway, so
    // the router rather than an impatient proxy decides how this request ends.
    // The cadence is shared with the relay that takes over: an operator who
    // tunes the delay down for a tight ingress tunes the whole stream's silence
    // down with it.
    const keepAliveAfterMs = this.config.server.streamKeepAliveAfter;
    const heartbeatIntervalMs = Math.min(HEARTBEAT_INTERVAL_MS, keepAliveAfterMs);
    const pending = stream
      ? openStreamIfSlow({ context, response, openAfterMs: keepAliveAfterMs, heartbeatIntervalMs })
      : null;

    // The client's socket is watched from here, not from `relayStream`: the
    // window SUP-449 lives in is the one *before* the upstream answers, and a
    // hang-up there left the fetch running with nothing watching it.
    //
    // Streamed requests only. A non-streamed completion that is cancelled
    // mid-flight is still finished and metered as it always was: its tokens were
    // produced whether or not anyone is left to read them, and `aborted` is
    // defined in streaming terms (`docs/contracts/router-api.md`).
    let clientLeft = false;
    const onClose = (): void => {
      if (response.writableEnded) {
        return;
      }
      clientLeft = true;
      abort.abort(new Error('Client closed the connection.'));
    };
    if (stream) {
      response.on('close', onClose);
    }
    /** Hands the socket back to whoever runs next — the relay, or nobody. */
    const releaseSocket = (): void => {
      pending?.stop();
      response.off('close', onClose);
    };

    let upstreamResponse: Response;
    try {
      const raw = upstreamUploadFor(context);
      // The client's own bytes are dropped the moment the upstream's copy exists
      // (SUP-1142). Two full copies of a 25 MiB upload used to stay live for the
      // whole upstream wait — a minute and a half for a three-minute recording on
      // a CPU transcriber — and the one nobody needs any more is the one that
      // arrived. Everything read off it has already been read: the form's text
      // fields are in `context.body`, the duration fallback in
      // `context.uploadAudioSeconds`, and the audio itself is inside `raw`.
      releaseUploadBytes(context, request);
      upstreamResponse = leg
        ? await this.external.send({
            model: leg,
            path: context.upstreamPath,
            body: raw ? null : upstreamBodyFor(context),
            raw,
            stream,
            signal: abort.signal,
            responseTimeoutMs,
          })
        : await this.upstream.send({
            path: context.upstreamPath,
            body: raw ? null : upstreamBodyFor(context),
            raw,
            generationId: context.generationId,
            stream,
            signal: abort.signal,
            responseTimeoutMs,
          });
    } catch (error) {
      releaseSocket();
      if (clientLeft) {
        return this.recordAbandoned(context);
      }
      // Nothing was forwarded, and which failure this was decides who the caller
      // is told to look at — see `transportFailureOf`.
      return this.endBeforeTokens(
        { context, response, pending },
        transportFailureOf(error, context, this.config.transcription),
      );
    }
    releaseSocket();
    if (clientLeft) {
      // The hang-up and the upstream's headers crossed. Nothing failed and
      // nobody is left to tell, so this is the same `aborted` as a hang-up one
      // tick earlier — not the `error` the relay would read off a body the
      // abort has already torn down.
      void upstreamResponse.body?.cancel().catch(() => undefined);
      return this.recordAbandoned(context);
    }

    if (!upstreamResponse.ok) {
      const error = leg
        ? await this.external.mapFailure(leg, upstreamResponse)
        : await this.mapUpstreamFailure(upstreamResponse);
      return this.endBeforeTokens({ context, response, pending }, error);
    }

    const outcome =
      kind === 'transcription'
        ? await this.completeTranscription(context, upstreamResponse, response)
        : stream
          ? await relayStream({
              context,
              upstream: upstreamResponse,
              response,
              readTimeoutMs: leg ? this.external.readTimeoutMs : this.upstream.readTimeoutMs,
              abort,
              heartbeatIntervalMs,
              failureMapper: leg
                ? (failure): Promise<StreamFailure> => this.external.classifyStreamFailure(leg, failure)
                : undefined,
            })
          : await this.completeOnce(context, upstreamResponse, response);

    // The meter first, the rate limiter second. `settle` writes to a store that
    // can be unavailable, and a throw there used to lose the row of a request
    // that had already been served in full; now it would leave a `pending` row
    // for the sweeper to label `no_response` — which is a false statement about
    // a request the client got every token of, and a worse one than the silence
    // SUP-423 is about. `finish` swallows its own failures, so the settle below
    // still runs whatever the meter did.
    await this.recorder.finish(context, outcome);
    await this.policy.settle(auth.key, outcome.promptTokens + outcome.completionTokens);
  }

  /**
   * Admission, with the one thing it refuses reported as demand (SUP-542).
   *
   * The refusals are the point. `unknown_model` — somebody asked for a model we
   * do not serve — is the whole roadmap signal, and it is the one outcome that
   * leaves no row anywhere else: `resolve` throws before a generation id exists,
   * so without this the request is invisible to everything but the caller's own
   * 404. An event emitted only on the success path would answer "which of our
   * models is popular" and nothing about demand we are missing.
   *
   * Reported from the error the admission path threw rather than re-derived, so
   * the chart and the status code the caller received cannot disagree about why a
   * request was refused. `void`, never awaited: a refusal must not be answered
   * more slowly because of a chart.
   */
  private resolveAndReport(kind: RouteKind, body: Record<string, unknown>, auth: AuthenticatedApiKey): RoutedModel {
    const slug = requestedModelSlug(body);
    const at = new Date();
    try {
      const model = this.policy.resolve(kind, body, auth.key);
      if (slug) {
        void this.productAnalytics.modelRequested({
          workspaceId: auth.workspace.id,
          // Its own id: the generation the recorder is about to open has not been
          // minted yet, and the event is about the request rather than the row.
          generationId: generationId(),
          modelSlug: slug,
          result: 'served',
          route: kind,
          at,
        });
      }
      return model;
    } catch (error) {
      const result = slug ? resultOf(error) : null;
      if (slug && result) {
        void this.productAnalytics.modelRequested({
          workspaceId: auth.workspace.id,
          generationId: generationId(),
          modelSlug: slug,
          result,
          route: kind,
          at,
        });
      }
      throw error;
    }
  }

  /**
   * A request that reached the backend and came back whole. The body is parsed
   * only to rewrite the identity fields and attach the usage extension — the
   * choices themselves are passed through as the backend produced them.
   */
  private async completeOnce(
    context: GatewayContext,
    upstream: Response,
    response: ExpressResponse,
  ): Promise<GenerationOutcome> {
    const raw = await upstream.text();
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw await this.fail(context, openAiErrors.backendError('The backend returned a body that is not JSON.'));
    }
    if (!payload || typeof payload !== 'object') {
      throw await this.fail(context, openAiErrors.backendError('The backend returned an unexpected body.'));
    }

    const counts = readUsage(payload) ?? { promptTokens: estimatePromptTokens(context.body), completionTokens: 0 };
    // Translated before shaping, so the identity rewrite and the usage extension
    // land on the object the client will actually read.
    const body = context.bridged
      ? textCompletionOf(payload as Record<string, unknown>)
      : (payload as Record<string, unknown>);
    const shaped = shapeResponse(body, context, extensionFor(context, counts));

    response.setHeader('X-Confidential-Router-Endpoint', context.model.endpoint.hostname);
    response.setHeader('X-Confidential-Router-Generation-Id', context.generationId);
    response.status(200).type('application/json').send(shaped);

    return {
      ...counts,
      audioSeconds: 0,
      status: 'ok',
      errorCode: null,
      finishReason: finishReasonOfBody(payload),
      timeToFirstTokenMs: null,
    };
  }

  /**
   * A transcription that came back whole: metered in seconds, shaped into
   * whichever of the three formats the client asked for (SUP-1128).
   *
   * The seconds come from the upstream's own `verbose_json.duration` — which is
   * why the router asks for that shape whatever the client wanted — and from a
   * container-header read of the upload when the upstream gave none. The
   * fallback is an estimate and is recorded as plainly as an estimated token
   * count is: the row holds the seconds, and nothing claims they came from the
   * model. An upload this router cannot read a duration out of is metered at
   * zero rather than at a guess, the same way `estimatePromptTokens` keeps its
   * estimate low rather than invented.
   *
   * `finishReason` stays null: a transcription has no `finish_reason`, and
   * putting `stop` there would invent an OpenAI field for a shape that has none.
   */
  private async completeTranscription(
    context: GatewayContext,
    upstream: Response,
    response: ExpressResponse,
  ): Promise<GenerationOutcome> {
    const raw = await upstream.text();
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw await this.fail(context, openAiErrors.backendError('The backend returned a body that is not JSON.'));
    }
    if (!payload || typeof payload !== 'object') {
      throw await this.fail(context, openAiErrors.backendError('The backend returned an unexpected body.'));
    }

    const audioSeconds = upstreamAudioSeconds(payload) ?? context.uploadAudioSeconds ?? 0;
    const format = transcriptionFormatOf(context.body);
    const shaped = shapeTranscription(payload as Record<string, unknown>, format, {
      audioSeconds,
      costMicros: computeCostMicros({ promptTokens: 0, completionTokens: 0, audioSeconds }, context.model),
      endpoint: context.model.endpoint.name,
      evidenceDigest: context.evidenceDigest,
    });

    response.setHeader('X-Confidential-Router-Endpoint', context.model.endpoint.hostname);
    response.setHeader('X-Confidential-Router-Generation-Id', context.generationId);
    // The one route whose body may have nowhere to carry the digest: a
    // `response_format=text` answer is the transcript and nothing else. The
    // header is set for all three formats rather than only that one, so a client
    // that reads it does not have to know which shape it asked for — the trust
    // claim is the same claim either way (`docs/contracts/router-api.md`).
    if (context.evidenceDigest) {
      response.setHeader('X-Confidential-Router-Evidence-Digest', context.evidenceDigest);
    }
    if (shaped.text !== null) {
      response.status(200).type('text/plain; charset=utf-8').send(shaped.text);
    } else {
      response.status(200).type('application/json').send(shaped.json);
    }

    return {
      promptTokens: 0,
      completionTokens: 0,
      audioSeconds,
      status: 'ok',
      errorCode: null,
      finishReason: null,
      timeToFirstTokenMs: null,
    };
  }

  /**
   * Maps a backend failure onto the router's error table — see
   * `upstream-failure.ts`, which holds the table both legs read.
   *
   * Still conservative about whose fault a failure is: a misconfigured LiteLLM key
   * or a crashed worker stays a 502, because telling the caller it made a bad
   * request would be a lie. What changed with SUP-448 is the converse — a 4xx
   * LiteLLM raised *about the request body* is now reported as a 4xx, with its
   * wording, because nothing else in the chain knows which field is wrong.
   *
   * That wording reaches the caller and not the log: a refusal quotes the field
   * it refused, so the line carries `describeUpstreamError`'s content-free
   * summary instead (SUP-497).
   */
  private async mapUpstreamFailure(upstream: Response): Promise<OpenAiApiError> {
    const body = await readUpstreamError(upstream);
    this.logger.warn(`LiteLLM answered ${upstream.status}: ${describeUpstreamError(body)}`);
    return upstreamFailureOf('The model backend', upstream, body);
  }

  /**
   * Ends a request that failed before a single token, by whichever channel is
   * still open.
   *
   * Normally that is the status line, and the error is thrown for the filter to
   * render as a 502/503/504. Once the keep-alive stream has been opened there is
   * no status line left, so the error goes where a mid-stream failure already
   * goes: one last `data:` event carrying the OpenAI error object, then the
   * terminator the client is waiting for. Either way exactly one metering row is
   * written, which is the half of SUP-423 the router owns.
   */
  private async endBeforeTokens(
    ending: { context: GatewayContext; response: ExpressResponse; pending: PendingStream | null },
    error: OpenAiApiError,
  ): Promise<void> {
    const { context, response, pending } = ending;
    if (!pending?.opened) {
      throw await this.fail(context, error);
    }
    // The stream is closed before the row is written, not after: a metering
    // failure must not leave the client with a truncated stream carrying neither
    // the error object nor the terminator it is waiting for.
    if (!response.writableEnded) {
      response.write(formatDataEvent(JSON.stringify(error.toBody())));
      response.write(SSE_DONE);
      response.end();
    }
    await this.fail(context, error);
  }

  /**
   * Meters a request whose client hung up before the upstream answered.
   *
   * `aborted` with no `errorCode`, the same thing the relay records for a client
   * that leaves mid-stream (`docs/contracts/router-api.md`): nothing failed, the
   * caller simply stopped waiting. Without this the request left Logs with no row
   * at all — the reporting gap three of the seven SUP-449 stalls fell into, once
   * the ingress had closed the socket under a request the router was still
   * serving.
   */
  private async recordAbandoned(context: GatewayContext): Promise<void> {
    await this.recorder.finish(context, {
      promptTokens: 0,
      completionTokens: 0,
      audioSeconds: 0,
      status: 'aborted',
      errorCode: null,
      finishReason: null,
      timeToFirstTokenMs: null,
    });
  }

  /**
   * Closes a request that never produced tokens, then hands the error back to
   * be thrown. A failed generation still belongs in the Logs screen — with
   * `status: error` and a cost of zero.
   */
  private async fail(context: GatewayContext, error: OpenAiApiError): Promise<OpenAiApiError> {
    await this.recorder.finish(context, {
      promptTokens: 0,
      completionTokens: 0,
      audioSeconds: 0,
      status: 'error',
      errorCode: error.code,
      finishReason: null,
      timeToFirstTokenMs: null,
    });
    return error;
  }
}

/** Narrows a resolved model to the external leg, or null for the LiteLLM one. */
function externalOf(model: RoutedModel): ExternalModel | null {
  return model.external ? ({ ...model, external: model.external } as ExternalModel) : null;
}

/**
 * The transcription route's body as `express.raw` left it.
 *
 * A `Buffer` is what the parser was given; anything else means the route was
 * reached with a content type the raw parser did not claim — a client posting
 * JSON to the audio path, most likely — and the multipart refusal is the honest
 * answer to that.
 */
function rawBodyOf(request: ApiKeyRequest): Buffer {
  const body = request.body;
  if (!Buffer.isBuffer(body)) {
    throw openAiErrors.invalidMultipart('The request must be multipart/form-data with a boundary parameter.');
  }
  return body;
}

function contentTypeOf(request: ApiKeyRequest): string | undefined {
  const value = request.headers['content-type'];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Which of the three shapes the client asked a transcription back in.
 *
 * Anything else has already been refused at admission
 * (`gateway-policy.service.ts`), so an unrecognised value here can only be the
 * absent one — and OpenAI's default is `json`.
 */
function transcriptionFormatOf(body: Record<string, unknown>): TranscriptionFormat {
  const format = body.response_format;
  return format === 'verbose_json' || format === 'text' ? format : 'json';
}

function bodyOf(request: ApiKeyRequest): Record<string, unknown> {
  const body = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw openAiErrors.invalidJson();
  }
  return body as Record<string, unknown>;
}

function headerOf(request: ApiKeyRequest, name: string): string | null {
  const value = request.headers[name];
  return typeof value === 'string' && value.length > 0 ? value.slice(0, 64) : null;
}

/** Did the client itself ask for the usage chunk? */
function usageRequested(body: Record<string, unknown>): boolean {
  const options = body.stream_options;
  return Boolean(options && typeof options === 'object' && (options as { include_usage?: unknown }).include_usage);
}

/**
 * The body the upstream receives — LiteLLM's or an external endpoint's, the rule
 * is the same: the client's, with `model` rewritten to the name *that* upstream
 * knows, and — when the client streams without asking for usage — a usage chunk
 * requested on the router's behalf so the meter is exact rather than estimated.
 * The relay drops that chunk again before the client sees it.
 */
function upstreamBodyFor(context: GatewayContext): Record<string, unknown> {
  const body: Record<string, unknown> = { ...context.body, model: context.model.upstreamModel };
  if (context.suppressUsageChunk) {
    const existing = (body.stream_options ?? {}) as Record<string, unknown>;
    body.stream_options = { ...existing, include_usage: true };
  }
  return body;
}

/**
 * The upload the upstream receives, or null on every JSON route.
 *
 * Two fields are rewritten and nothing else is: `model` becomes the name *that*
 * upstream knows — the same rewrite {@link upstreamBodyFor} makes on a JSON body
 * — and `response_format` becomes `verbose_json`, because the meter needs the
 * `duration` only that shape carries. The client's own choice of format is
 * honoured on the way back out instead (`shapeTranscription`).
 *
 * The audio part is not touched, by construction: `rewriteUploadFields` rebuilds
 * the body from the parts `parseAudioUpload` produced, and the file part's body
 * is a view onto the bytes the client sent.
 */
function upstreamUploadFor(context: GatewayContext): RawUpstreamBody | null {
  const upload: AudioUpload | null = context.upload;
  if (!upload) {
    return null;
  }
  return rewriteUploadFields(upload, { model: context.model.upstreamModel, response_format: 'verbose_json' });
}

/**
 * Lets go of the bytes the client uploaded, now that the upstream's copy exists
 * (SUP-1142).
 *
 * Both references have to go. `context.upload` holds views onto the request
 * buffer — the parts and the audio are subarrays, by design, so that the audio
 * is never copied — and a view keeps the whole buffer alive; `request.body` is
 * the buffer itself, and it stays reachable for as long as the handler's own
 * parameter is in scope, which is the entire request.
 *
 * Nothing reads either afterwards: the discriminator for the transcription path
 * is `kind`, and the duration fallback was taken at admission.
 */
function releaseUploadBytes(context: GatewayContext, request: ApiKeyRequest): void {
  if (!context.upload) {
    return;
  }
  context.upload = null;
  request.body = undefined;
}

function finishReasonOfBody(payload: unknown): string | null {
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) {
    return null;
  }
  const reason = (choices[0] as { finish_reason?: unknown } | undefined)?.finish_reason;
  return typeof reason === 'string' ? reason : null;
}

/**
 * Which party a failure before the response headers belongs to.
 *
 * Three answers, and keeping them apart is the whole point (SUP-339). A leg that
 * already decided — the egress sidecar's refusal, an unopenable envelope — keeps
 * its own; wrapping that would turn "this router is misconfigured" into "the
 * backend is down". A deadline expiry says the router stopped waiting, so it must
 * not read "unreachable": the upstream took the request and may be generating, and
 * calling that unreachable is what sent operators to inspect a model deployment
 * that was answering the same prompt fine one hop over. Only a genuine transport
 * failure — refused, reset, unresolvable — is `backend_unavailable`.
 */
function transportFailureOf(
  error: unknown,
  context: GatewayContext,
  transcription: TranscriptionLimits,
): OpenAiApiError {
  if (error instanceof OpenAiApiError) {
    return error;
  }
  if (error instanceof UpstreamTimeoutError) {
    // The generic sentence is about a backend that has not started answering,
    // which is a true description of every route but this one: a transcription is
    // answered in one body, and the deadline it ran out of is this route's own
    // promise rather than a chat default (SUP-1143).
    return openAiErrors.upstreamTimeout(
      context.kind === 'transcription'
        ? transcriptionTimeoutMessage(
            {
              audioSeconds: context.uploadAudioSeconds,
              deadlineMs: error.timeoutMs,
              limits: transcription,
            },
            context.model.id,
          )
        : error.message,
    );
  }
  return openAiErrors.backendUnavailable(
    `The model backend is unreachable: ${error instanceof Error ? error.message : String(error)}`,
  );
}
