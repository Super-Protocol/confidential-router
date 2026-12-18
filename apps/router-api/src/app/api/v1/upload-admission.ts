import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { bearerTokenOf } from '../../api-keys/index.js';
import { openAiErrors } from './openai-error.js';
import { writeOpenAiError } from './openai-exception.filter.js';

/**
 * What `POST /v1/audio/transcriptions` is allowed to be holding at one time
 * (SUP-1142).
 *
 * Every other `/v1` body is a prompt: `express.json` parses it, the gateway
 * re-serialises it, and `server.maxInferenceRequestBytes` bounds it at 8 MiB.
 * The audio route is the one that carries a *file* — 25 MiB of it — and it is
 * buffered whole, because the audio part has to leave this process as the exact
 * bytes the client sent (`audio-upload.ts`). Nothing bounded how many of those
 * buffers could be alive at once.
 *
 * What that cost: a `router-api` container with a 1 GiB limit, three concurrent
 * 5.5 MiB uploads — a three-minute voice note each, well inside the documented
 * ceiling — and the kubelet `OOMKill`ing the process. For the minute the pod
 * takes to come back, *every* caller gets nginx's `502`/`503` HTML page, which
 * is not even this surface's error vocabulary: a client cannot tell it from the
 * endpoint having been deleted. Any key holder could do it to every other key
 * holder, with no malice and no oversized payload.
 *
 * So this middleware is mounted ahead of the raw body parser, and it decides
 * whether this process has room for the upload *before* a byte of it is read
 * off the socket. Over budget is `503 upload_capacity` with `Retry-After: 1` —
 * the router's own vocabulary, retried by every OpenAI-compatible SDK, and the
 * request that is shed is the one that arrived last rather than all of them.
 *
 * It is deliberately not a rate limit. `GatewayPolicyService` already bounds
 * what a *key* may spend per minute; this bounds what the *process* may hold at
 * one instant, which is a different quantity and the one the kernel kills for.
 */

/**
 * The counter behind the ceiling, as its own object so a test can assert that a
 * request gave its reservation back.
 *
 * Reserved at admission and released when the response closes — not when the
 * body finishes parsing. The bytes are live for the whole request: the rewritten
 * copy is what `postToUpstream` is still writing to the socket while a
 * three-minute transcription runs for ninety seconds upstream.
 */
export class UploadBudget {
  private reserved = 0;

  constructor(private readonly maxInFlightBytes: number) {}

  /** Bytes currently reserved by uploads this process has admitted. */
  get inFlightBytes(): number {
    return this.reserved;
  }

  /**
   * Takes `bytes` out of the budget, or answers false when there is no room.
   *
   * An idle process always has room, whatever the ceiling is. The budget exists
   * to bound *concurrency*, and refusing the only upload in flight would refuse a
   * request inside the route's documented limit for no one's benefit — the same
   * mistake, in a smaller way, as the restart this replaces. So the invariant is
   * "at most one upload may exceed the ceiling, and only when nothing else is
   * holding any of it": a lone 25 MiB upload is served on a 1 MiB budget, and the
   * next one waits.
   */
  tryReserve(bytes: number): boolean {
    if (this.reserved > 0 && this.reserved + bytes > this.maxInFlightBytes) {
      return false;
    }
    this.reserved += bytes;
    return true;
  }

  release(bytes: number): void {
    // Never below zero: a double release would otherwise lend the next request
    // capacity that is still in use.
    this.reserved = Math.max(0, this.reserved - bytes);
  }
}

export interface UploadAdmissionOptions {
  /** `server.maxConcurrentUploadBytes` — the ceiling {@link UploadBudget} enforces. */
  maxInFlightBytes: number;
  /** One upload's own ceiling (`MAX_AUDIO_UPLOAD_BYTES`); what a body of unstated length is charged. */
  maxUploadBytes: number;
  /** Shared so a test can read the counter; one per process otherwise. */
  budget?: UploadBudget;
}

/**
 * The admission middleware for the transcription path, mounted in
 * `configureApp` immediately before `express.raw`.
 *
 * Two refusals, both of them before the body is read:
 *
 *  - **No credential at all.** `ApiKeyGuard` is a Nest guard and therefore runs
 *    *after* the body parser, so until now an anonymous caller could make this
 *    process buffer 25 MiB per request and be told `401` afterwards. The header
 *    is parsed with the guard's own `bearerTokenOf` and refused with the guard's
 *    own `missingApiKey`, so the two cannot drift; everything else about the
 *    credential — placeholder, revoked, expired, unknown — is still the guard's
 *    to decide, on a body that by then is small enough to be worth reading.
 *  - **No room.** See {@link UploadBudget}.
 *
 * An over-ceiling body is *not* refused here: `express.raw` answers `413
 * request_too_large` with the limit in it, and there is one story about the
 * route's ceiling rather than two.
 */
export function uploadAdmission(options: UploadAdmissionOptions): RequestHandler {
  const budget = options.budget ?? new UploadBudget(options.maxInFlightBytes);
  return (request: Request, response: Response, next: NextFunction): void => {
    if (request.method !== 'POST') {
      next();
      return;
    }
    if (!bearerTokenOf(request.headers.authorization)) {
      writeOpenAiError(response, openAiErrors.missingApiKey());
      return;
    }
    const declared = declaredBytes(request);
    if (declared !== null && declared > options.maxUploadBytes) {
      next();
      return;
    }
    // A body with no `Content-Length` is charged the route's ceiling: what it
    // will actually cost is unknown until it has been read, and reading it is
    // the thing being decided. `express.raw` stops it at the same ceiling.
    const reserved = declared ?? options.maxUploadBytes;
    if (!budget.tryReserve(reserved)) {
      writeOpenAiError(response, openAiErrors.uploadCapacity());
      return;
    }
    // `close` and not `finish`: a client that hangs up mid-upload ends the
    // response without finishing it, and a reservation that leaked there would
    // shrink the budget permanently.
    response.once('close', () => budget.release(reserved));
    next();
  };
}

/** The declared body size, or null when the header is absent or not a count. */
function declaredBytes(request: Request): number | null {
  const header = request.headers['content-length'];
  if (typeof header !== 'string' || !/^\d+$/.test(header.trim())) {
    return null;
  }
  const bytes = Number(header.trim());
  return Number.isSafeInteger(bytes) ? bytes : null;
}
