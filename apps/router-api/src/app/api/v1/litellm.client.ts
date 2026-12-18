import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { routerConfig } from '../../config.js';
import { postToUpstream, type RawUpstreamPayload } from './upstream-fetch.js';

export interface UpstreamRequest {
  /** OpenAI path, forwarded verbatim: `/v1/chat/completions` and friends. */
  path: string;
  body: unknown;
  /**
   * Bytes forwarded verbatim in place of `body` — the transcription route's
   * multipart upload (SUP-1128). The `content-type` below moves with it.
   */
  raw?: RawUpstreamPayload | null;
  /** Correlates the upstream's own logs with our `Generation` row. */
  generationId: string;
  stream: boolean;
  /** Aborted when the client hangs up or the read goes idle. */
  signal: AbortSignal;
  /**
   * Overrides {@link LiteLlmClient.responseDeadlineMs} for this one request.
   *
   * Set by the transcription route and by nothing else (SUP-1143): that route is
   * answered in one body, so its deadline has to cover a whole decode and is
   * derived per request from the audio's own length
   * (`transcription-limits.ts`). Every other route takes the configured one.
   */
  responseTimeoutMs?: number;
}

export { UpstreamUnavailableError } from './upstream-fetch.js';

/**
 * The router's only outbound dependency *inside* the cluster: LiteLLM, over
 * plain HTTP (ADR-002 §4).
 *
 * Bodies are passed through untouched apart from `model`, which the caller has
 * already rewritten to the upstream's name. The router does not inspect
 * `messages` — not here, not anywhere.
 *
 * Models in *another* deployment do not come this way: they go out through
 * `ExternalUpstreamClient`, which is the same POST over a verifying sidecar
 * rather than a trusted cluster hop (ADR-008 §4).
 */
@Injectable()
export class LiteLlmClient {
  private readonly logger = new Logger(LiteLlmClient.name);

  constructor(@Inject(routerConfig.KEY) private readonly config: ConfigType<typeof routerConfig>) {}

  /** Longest the relay waits between upstream chunks; owned here with the rest of the backend config. */
  get readTimeoutMs(): number {
    return this.config.backends.litellm.readTimeout;
  }

  /**
   * The configured deadline for a whole answer on this leg: `connectTimeout +
   * readTimeout`, the figure {@link send} arms when a caller asks for nothing
   * else. Exposed so the transcription route can extend it rather than re-derive
   * it (SUP-1143).
   */
  get responseDeadlineMs(): number {
    const { connectTimeout, readTimeout } = this.config.backends.litellm;
    return connectTimeout + readTimeout;
  }

  async send(request: UpstreamRequest): Promise<Response> {
    const { baseUrl, apiKey, connectTimeout, readTimeout } = this.config.backends.litellm;
    const url = `${baseUrl.replace(/\/+$/, '')}${request.path}`;

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: request.stream ? 'text/event-stream' : 'application/json',
      'x-litellm-metadata': JSON.stringify({ generation_id: request.generationId }),
    };
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }

    return postToUpstream({
      url,
      headers,
      body: request.body,
      raw: request.raw ?? null,
      // `connectTimeout + readTimeout`, because the one deadline `fetch` allows
      // spans both phases: getting the connection, and the backend producing the
      // first byte to answer with — which for a non-streaming completion is the
      // whole generation. See `UpstreamCall.responseTimeoutMs` (SUP-339). A
      // transcription brings its own, longer figure: there the whole generation is
      // a decode whose length the audio decides (SUP-1143).
      responseTimeoutMs: request.responseTimeoutMs ?? connectTimeout + readTimeout,
      signal: request.signal,
      // No `retryProxyFailure` here, deliberately (SUP-917): LiteLLM is in this
      // cluster space with nothing in front of it, so a 5xx from it is its own
      // answer about its upstream — which may have generated — and not a proxy
      // reporting that it could not deliver the request.
      onRetry: (attempt, attempts) =>
        this.logger.warn(`LiteLLM ${url} unreachable (attempt ${attempt}/${attempts}); retrying.`),
    });
  }
}
