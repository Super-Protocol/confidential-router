import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { ApiKeyRequest } from './api-key.guard.js';
import { GatewayController } from './gateway.controller.js';
import type { GatewayService } from './gateway.service.js';
import { openAiErrors } from './openai-error.js';

/**
 * That the transcription upload is let go of on the way out of *every* path
 * (SUP-1142).
 *
 * The gateway already drops it the moment the upstream's copy exists, so a
 * forwarded request was never the problem. A refused one — `audio_too_long`, a
 * form with no file, a model that serves no audio — returned through this
 * controller still holding up to 25 MiB, and what reads the request afterwards
 * is the log line pino writes when a request completes. A `Buffer` walked as an
 * object is one entry per byte; a single refused 9.5 MiB upload took
 * `router-api` past the heap limit of a 2 GiB container and killed it tens of
 * seconds after the client had its `400`.
 *
 * `redact` no longer walks bytes at all and that is the fix; this is the other
 * half of the same statement, and the half that is this file's business.
 */

function requestWithBody(): ApiKeyRequest {
  return { method: 'POST', headers: {}, body: Buffer.alloc(1024) } as unknown as ApiKeyRequest;
}

const response = {} as Response;

describe('GatewayController.transcriptions', () => {
  it('releases the upload after a request that was served', async () => {
    const request = requestWithBody();
    const gateway = { handle: vi.fn().mockResolvedValue(undefined) } as unknown as GatewayService;

    await new GatewayController(gateway).transcriptions(request, response);

    expect(request.body).toBeUndefined();
  });

  it('releases the upload after a request that was refused, and still refuses it', async () => {
    const request = requestWithBody();
    const error = openAiErrors.audioTooLong('too long');
    const gateway = { handle: vi.fn().mockRejectedValue(error) } as unknown as GatewayService;

    await expect(new GatewayController(gateway).transcriptions(request, response)).rejects.toBe(error);

    // The refusal still reaches the exception filter — the release is a `finally`
    // and not a `catch`, so it cannot swallow the answer the client is owed.
    expect(request.body).toBeUndefined();
  });

  it('hands the gateway the bytes before releasing them', async () => {
    const request = requestWithBody();
    let seen: unknown;
    const gateway = {
      handle: vi.fn().mockImplementation((given: ApiKeyRequest) => {
        seen = given.body;
        return Promise.resolve();
      }),
    } as unknown as GatewayService;

    await new GatewayController(gateway).transcriptions(request, response);

    expect(Buffer.isBuffer(seen)).toBe(true);
  });
});
