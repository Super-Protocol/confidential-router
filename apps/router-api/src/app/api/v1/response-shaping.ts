import type { GatewayContext } from './gateway.types.js';

/**
 * Turning an upstream OpenAI response into the router's.
 *
 * Two rules, from `docs/contracts/router-api.md`. The identity fields become
 * the router's — `id` is the generation id a client can look up, `model` is the
 * router's slug and not LiteLLM's internal name. And the extension fields live
 * *inside* `usage`, exactly as OpenRouter does it, so an OpenAI SDK that
 * validates the envelope ignores them instead of failing on them.
 */

export interface UsageCounts {
  promptTokens: number;
  completionTokens: number;
}

export interface UsageExtension {
  costMicros: number;
  endpoint: string;
  evidenceDigest: string | null;
}

/**
 * The response formats `POST /v1/audio/transcriptions` serves (SUP-1128).
 *
 * The upstream is always asked for `verbose_json`, whatever the client chose:
 * it is the only shape that carries the `duration` the per-second meter is
 * built on. What the client asked for is honoured on the way back out, here.
 *
 * `srt` and `vtt` are deliberately absent. Subtitles cannot be reconstructed
 * from a `verbose_json` the router asked for on its own behalf without inventing
 * cue boundaries, so they are refused at admission with the reason named rather
 * than served approximately — see `gateway-policy.service.ts`.
 */
export const TRANSCRIPTION_FORMATS = ['json', 'verbose_json', 'text'] as const;

export type TranscriptionFormat = (typeof TRANSCRIPTION_FORMATS)[number];

/** A shaped transcription: a JSON body, or the plain transcript for `text`. */
export interface ShapedTranscription {
  json: Record<string, unknown> | null;
  text: string | null;
}

/**
 * What a transcription's `usage` says: the identity half every route reports,
 * plus the quantity this one is billed on.
 *
 * One object rather than a seconds argument beside the extension, because the
 * two are one statement — `cost_micros` is `audio_seconds` priced, and a caller
 * that could pass them apart could pass them inconsistently.
 */
export interface TranscriptionUsage extends UsageExtension {
  audioSeconds: number;
}

export function readUsage(payload: unknown): UsageCounts | null {
  const usage = asRecord(asRecord(payload)?.usage);
  if (!usage) {
    return null;
  }
  const promptTokens = asCount(usage.prompt_tokens);
  const completionTokens = asCount(usage.completion_tokens);
  if (promptTokens === null && completionTokens === null) {
    return null;
  }
  return { promptTokens: promptTokens ?? 0, completionTokens: completionTokens ?? 0 };
}

/** The assistant text in one streaming chunk, for the tokeniser fallback. */
export function deltaTextOf(chunk: unknown): string {
  const choices = asRecord(chunk)?.choices;
  if (!Array.isArray(choices)) {
    return '';
  }
  return choices
    .map((choice) => {
      const record = asRecord(choice);
      const delta = asRecord(record?.delta) ?? asRecord(record?.message);
      const content = delta?.content ?? record?.text;
      return typeof content === 'string' ? content : '';
    })
    .join('');
}

/**
 * Whether one streaming chunk carries assistant output yet.
 *
 * Separate from `deltaTextOf` because the two questions have different answers:
 * the tokeniser fallback only cares about text, while the first-token clock has
 * to start on anything the model produced. A turn that calls a tool streams its
 * arguments in `delta.tool_calls` and never sets `delta.content`, so a clock
 * that watched text alone left every tool-call turn with no time to first token
 * at all — half the streamed rows in Logs (SUP-424).
 *
 * The opener OpenAI sends before the model has produced anything — `role` with
 * an empty `content` — is deliberately not output.
 */
export function hasAssistantOutput(chunk: unknown): boolean {
  const choices = asRecord(chunk)?.choices;
  if (!Array.isArray(choices)) {
    return false;
  }
  return choices.some((choice) => {
    const record = asRecord(choice);
    const delta = asRecord(record?.delta) ?? asRecord(record?.message);
    return (
      isPresent(delta?.content) ||
      isPresent(record?.text) ||
      isPresent(delta?.refusal) ||
      // A thinking model streams its reasoning before any answer, under either
      // of the two spellings in the wild.
      isPresent(delta?.reasoning_content) ||
      isPresent(delta?.reasoning) ||
      isPresent(delta?.tool_calls) ||
      isPresent(delta?.function_call)
    );
  });
}

export function finishReasonOf(chunk: unknown): string | null {
  const choices = asRecord(chunk)?.choices;
  if (!Array.isArray(choices)) {
    return null;
  }
  for (const choice of choices) {
    const reason = asRecord(choice)?.finish_reason;
    if (typeof reason === 'string') {
      return reason;
    }
  }
  return null;
}

/**
 * Rewrites identity and enriches `usage` in place.
 *
 * In place because the payload is the upstream's own object, already parsed:
 * copying it would only add a second full-size allocation per chunk on the hot
 * streaming path.
 */
export function shapeResponse(
  payload: Record<string, unknown>,
  context: GatewayContext,
  extension: UsageExtension | null,
): Record<string, unknown> {
  if ('id' in payload) {
    payload.id = context.generationId;
  }
  if ('model' in payload) {
    payload.model = context.model.id;
  }
  const usage = asRecord(payload.usage);
  if (usage && extension) {
    usage.total_tokens ??= (asCount(usage.prompt_tokens) ?? 0) + (asCount(usage.completion_tokens) ?? 0);
    usage.cost_micros = extension.costMicros;
    usage.endpoint = extension.endpoint;
    usage.evidence_digest = extension.evidenceDigest;
  }
  return payload;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Output, not an empty placeholder: a non-empty string, list or object. */
function isPresent(value: unknown): boolean {
  if (typeof value === 'string' || Array.isArray(value)) {
    return value.length > 0;
  }
  return asRecord(value) !== null;
}

function asCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null;
}

/**
 * The transcript as the client asked for it, with the router's `usage` on it.
 *
 * Three shapes out of the one shape in. `verbose_json` is the upstream's own
 * object, segments and all, with `usage` replaced; `json` is reduced to the
 * `{ text }` OpenAI documents, because a client that asked for the small shape
 * should not be handed the large one; `text` is the transcript alone, and has
 * nowhere in its body to carry a digest — which is why the caller puts it in
 * `X-Confidential-Router-Evidence-Digest` instead (`gateway.service.ts`).
 *
 * `usage` is the extension the chat route puts there, with `audio_seconds` in
 * place of the token counts: the identity half — `cost_micros`, `endpoint`,
 * `evidence_digest` — is deliberately spelled the same, because it is the same
 * claim about the same endpoint and a client that already reads it on a
 * completion should not need a second reader for a transcription.
 */
export function shapeTranscription(
  payload: Record<string, unknown>,
  format: TranscriptionFormat,
  usage: TranscriptionUsage,
): ShapedTranscription {
  const text = typeof payload.text === 'string' ? payload.text : '';
  if (format === 'text') {
    return { json: null, text };
  }
  const body: Record<string, unknown> = format === 'verbose_json' ? payload : { text };
  body.usage = {
    audio_seconds: usage.audioSeconds,
    cost_micros: usage.costMicros,
    endpoint: usage.endpoint,
    evidence_digest: usage.evidenceDigest,
  };
  return { json: body, text: null };
}

/**
 * The duration the upstream reported, in seconds — or null when it reported
 * none this router would bill on.
 *
 * A `verbose_json` body names it as `duration`; the defensiveness is because an
 * external endpoint is somebody else's model server, and a negative, infinite or
 * string duration is a figure the meter must not take. `null` sends the caller to
 * the container-header fallback rather than billing zero.
 */
export function upstreamAudioSeconds(payload: unknown): number | null {
  const duration = asRecord(payload)?.duration;
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) {
    return null;
  }
  return Number(duration.toFixed(3));
}
