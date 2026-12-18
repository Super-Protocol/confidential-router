import { Inject, Injectable } from '@nestjs/common';
import type { AuthenticatedApiKey } from '../../api-keys/index.js';
import { CatalogService } from '../../catalog/catalog.service.js';
import { type RouteCapability, servedCapabilities, servesRoute } from '../../catalog/served-capabilities.js';
import type { ApiKey } from '../../db/entities/api-key.entity.js';
import { ExternalCatalogService, type UnadmittedExternalModel } from '../../external-endpoints/index.js';
import { CREDITS_GATEWAY, type CreditsGateway } from '../../metering/credits.gateway.js';
import type { RoutedModel, RouteKind } from './gateway.types.js';
import { type OpenAiApiError, openAiErrors } from './openai-error.js';
import { RateLimitService } from './rate-limit.service.js';
import { TRANSCRIPTION_FORMATS } from './response-shaping.js';
import { routedConfigModel, routedExternalModel } from './routed-model.js';

/** Which capability each route needs the model to serve. */
const REQUIRED_CAPABILITY: Record<RouteKind, RouteCapability> = {
  chat: 'chat',
  completions: 'completions',
  embeddings: 'embeddings',
  transcription: 'transcription',
};

/**
 * Everything that decides whether a request is served, before a byte goes
 * upstream: does the model exist, may this key call it, is its endpoint attested,
 * is there credit, is the caller within its budget.
 *
 * Kept apart from the forwarding path so the order of those checks — and the
 * exact status code each produces — is readable in one place and testable
 * without an upstream.
 */
@Injectable()
export class GatewayPolicyService {
  // biome-ignore lint/complexity/useMaxParams: a Nest DI constructor has no call site to keep readable.
  constructor(
    private readonly catalog: CatalogService,
    private readonly externalCatalog: ExternalCatalogService,
    @Inject(CREDITS_GATEWAY) private readonly credits: CreditsGateway,
    private readonly rateLimits: RateLimitService,
  ) {}

  /** Resolves `body.model` to a routable model, or throws the contract's error. */
  resolve(kind: RouteKind, body: Record<string, unknown>, key: ApiKey): RoutedModel {
    const requested = body.model;
    if (typeof requested !== 'string' || requested.length === 0) {
      throw openAiErrors.missingField('model');
    }

    const found = this.lookUp(requested);
    if (!found) {
      throw openAiErrors.modelNotFound(requested);
    }
    // Scope before everything else: a key that may not see the model should not
    // learn what the model can do — nor, now, what its endpoint's verdict is.
    if (key.modelScope && !key.modelScope.includes(found.id)) {
      throw openAiErrors.modelNotInKeyScope(requested);
    }
    if (found.kind === 'unadmitted') {
      throw refusalFor(found.unadmitted);
    }

    const model = found.model;
    // `servesRoute`, not `capabilities.includes`: the declared list is what the
    // *upstream* serves, and the router serves more than that — the legacy
    // completions route for a chat-only model among it (SUP-450). One function
    // answers this and `GET /v1/models`, so the gate and the catalogue cannot
    // drift apart.
    if (!servesRoute(model.capabilities, REQUIRED_CAPABILITY[kind])) {
      const served = servedCapabilities(model.capabilities);
      throw openAiErrors.unsupportedParameter(
        'model',
        `Model "${model.id}" does not support ${kind} requests; it serves ${
          served.length > 0 ? served.join(', ') : 'nothing — its catalogue entry declares no route'
        }.`,
      );
    }
    assertSupportedParameters(body);
    if (kind === 'transcription') {
      assertSupportedTranscriptionFormat(body);
      assertSynchronousTranscription(body);
    }
    return model;
  }

  /**
   * Credit and budget checks, in the order the client can act on: no credit is
   * a billing problem, a spend limit is a key setting, a rate limit resolves by
   * waiting.
   */
  async admit(auth: AuthenticatedApiKey): Promise<Record<string, string>> {
    const balance = await this.credits.balanceOf(auth.workspace.id);
    if (!balance.spendable) {
      throw openAiErrors.insufficientCredits();
    }
    if (auth.key.spendLimitMicros !== null && auth.key.spentTotalMicros >= auth.key.spendLimitMicros) {
      throw openAiErrors.keySpendLimitReached();
    }
    const grant = await this.rateLimits.admit(auth.key);
    return grant.headers;
  }

  /** Charges the token budget once the real usage is known. */
  async settle(key: ApiKey, totalTokens: number): Promise<void> {
    await this.rateLimits.settle(key, totalTokens);
  }

  /**
   * What `GET /v1/models` lists: config models in config order, then the external
   * models a live verdict currently admits.
   *
   * An external model whose endpoint is not `verified` is absent — decision 5's
   * fail-closed drop, and the reason this method and {@link resolve} read the same
   * map rather than each applying the rule themselves.
   */
  listModels(key: ApiKey): RoutedModel[] {
    return [
      ...this.catalog.list(key.modelScope).map(routedConfigModel),
      ...this.externalCatalog.list(key.modelScope).map(routedExternalModel),
    ];
  }

  /**
   * One model id against both catalogues, plus the third answer the external one
   * makes possible: registered, but not admitted.
   */
  private lookUp(id: string): Resolution | null {
    const config = this.catalog.find(id);
    if (config) {
      return { kind: 'routable', id, model: routedConfigModel(config) };
    }
    const external = this.externalCatalog.find(id);
    if (external) {
      return { kind: 'routable', id, model: routedExternalModel(external) };
    }
    const unadmitted = this.externalCatalog.findUnadmitted(id);
    return unadmitted ? { kind: 'unadmitted', id, unadmitted } : null;
  }
}

/** What a model id resolves to: something routable, or something refused on purpose. */
type Resolution =
  | { kind: 'routable'; id: string; model: RoutedModel }
  | { kind: 'unadmitted'; id: string; unadmitted: UnadmittedExternalModel };

/**
 * The router's own half of fail-closed: a model whose endpoint holds no verdict is
 * refused here, before a connection is opened, with the same 503 the sidecar would
 * answer one hop later (ADR-008 §4).
 *
 * Both refusals exist on purpose. This one keeps the request off the wire and
 * names the stage that denied; the sidecar's covers the window between a verdict
 * flip and the status poll that projects it.
 */
function refusalFor(unadmitted: UnadmittedExternalModel): OpenAiApiError {
  const because =
    unadmitted.status === 'pending'
      ? 'the router has not yet verified it'
      : `the router denied it${unadmitted.stage ? ` at stage ${unadmitted.stage}` : ''}${
          unadmitted.reason ? `: ${unadmitted.reason}` : ''
        }`;
  return openAiErrors.attestationFailed(
    `Model "${unadmitted.id}" is served by external endpoint "${unadmitted.endpointName}", and ${because}. ` +
      'Nothing was sent to it.',
  );
}

/**
 * The two subtitle formats `POST /v1/audio/transcriptions` refuses by name
 * (SUP-1128).
 *
 * Refused rather than served approximately, and refused *here* so it costs no
 * rate-limit slot and leaves no metering row — the same class of 400 as `n > 1`.
 * The router asks every upstream for `verbose_json`, because that is the only
 * shape carrying the `duration` the per-second meter is built on, and `srt` /
 * `vtt` cannot be rebuilt from it without inventing cue boundaries. Silently
 * answering JSON to a client that asked for subtitles would be the worse
 * failure: a caption pipeline would write the envelope into a `.srt` file and
 * find out much later.
 */
function assertSupportedTranscriptionFormat(body: Record<string, unknown>): void {
  const format = body.response_format;
  if (format === undefined || format === null || format === '') {
    return;
  }
  if (!TRANSCRIPTION_FORMATS.includes(format as (typeof TRANSCRIPTION_FORMATS)[number])) {
    throw openAiErrors.unsupportedParameter(
      'response_format',
      `This router serves ${TRANSCRIPTION_FORMATS.join(', ')} for a transcription; ` +
        `"${String(format)}" is not one of them.`,
    );
  }
}

/**
 * Everything a transcription form may say about `stream` and still be served.
 *
 * Absent is the common case; an explicit false is a client asking for exactly
 * what this route does, and refusing it would break an SDK that always sends the
 * field. The spellings are the ones form encoders produce — Python's `requests`
 * writes `True`/`False` from a bool, JavaScript writes `true`/`false`, and `1`
 * and `0` turn up from shell clients. Compared lower-case.
 */
const SYNCHRONOUS_STREAM_VALUES = new Set(['', 'false', '0', 'no', 'off']);

/**
 * `stream` on `POST /v1/audio/transcriptions`, refused rather than forwarded
 * (SUP-1128, CTO review of PR #202).
 *
 * The router's own streaming flag was already forced off for this route, which
 * is not the same thing as the field being handled: the form part travelled to
 * the upstream untouched, and the upstream this route exists for — a
 * speaches-style server — honours it with `text/event-stream`. OpenAI documents
 * the field on its own transcription endpoint too, so an SDK user sends it. The
 * path was then: upstream streams, `completeTranscription` reads it as one body,
 * `JSON.parse` fails, and a request that was valid by both contracts came back
 * `502 backend_error` with an `error` row against it.
 *
 * Refused here, where `srt` and `vtt` are refused, so it costs no rate-limit
 * slot, leaves no metering row and spends no round trip to be told no. Synchronous
 * only is the parent epic's decision for v1, and a 400 naming the field is how a
 * client learns that rather than inferring it from a 502.
 *
 * **Anything this router cannot read as false is refused**, not only the
 * recognised true spellings. That is the only rule that keeps the promise: a
 * value like `yes` forwarded on the chance that the upstream ignores it is the
 * same bug one hop further away.
 */
function assertSynchronousTranscription(body: Record<string, unknown>): void {
  const stream = body.stream;
  if (stream === undefined || stream === null) {
    return;
  }
  if (typeof stream === 'string' && SYNCHRONOUS_STREAM_VALUES.has(stream.trim().toLowerCase())) {
    return;
  }
  throw openAiErrors.unsupportedParameter(
    'stream',
    'This router serves transcriptions synchronously; `stream` must be absent or false. ' +
      'Remove it and read the whole transcript from the response body.',
  );
}

/**
 * The handful of OpenAI parameters the router cannot honour. Everything else —
 * including fields this router has never heard of — is forwarded unchanged.
 */
function assertSupportedParameters(body: Record<string, unknown>): void {
  const n = body.n;
  if (n !== undefined && n !== null && n !== 1) {
    throw openAiErrors.unsupportedParameter(
      'n',
      'Only n = 1 is supported; the router meters one completion per request.',
    );
  }
}
