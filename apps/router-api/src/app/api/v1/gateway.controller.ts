import { Controller, Post, Req, Res, UseFilters, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { ApiKeyGuard, type ApiKeyRequest } from './api-key.guard.js';
import { GatewayService } from './gateway.service.js';
import { OpenAiExceptionFilter } from './openai-exception.filter.js';

/**
 * The OpenAI-compatible inference routes.
 *
 * `@Res()` on every handler because the router writes the response itself: a
 * streaming completion is bytes on the wire long before the handler returns,
 * and Nest's automatic serialisation has nothing useful to do with it.
 *
 * Excluded from Swagger: this surface is the OpenAI API and is documented as
 * such in `docs/contracts/router-api.md`; a half-transcribed copy in the
 * console's own schema would only go stale.
 */
@ApiExcludeController()
@ApiBearerAuth()
@Controller('v1')
@UseFilters(OpenAiExceptionFilter)
@UseGuards(ApiKeyGuard)
export class GatewayController {
  constructor(private readonly gateway: GatewayService) {}

  @Post('chat/completions')
  async chatCompletions(@Req() request: ApiKeyRequest, @Res() response: Response): Promise<void> {
    await this.gateway.handle(request, response, 'chat');
  }

  @Post('completions')
  async completions(@Req() request: ApiKeyRequest, @Res() response: Response): Promise<void> {
    await this.gateway.handle(request, response, 'completions');
  }

  @Post('embeddings')
  async embeddings(@Req() request: ApiKeyRequest, @Res() response: Response): Promise<void> {
    await this.gateway.handle(request, response, 'embeddings');
  }

  /**
   * The one route under `/v1` whose request is not JSON: a `multipart/form-data`
   * upload of up to 25 MiB (SUP-1128).
   *
   * `configureApp` gives this path `express.raw` ahead of the `/v1` JSON parser,
   * so `request.body` arrives here as the bytes the client sent and the gateway
   * re-emits them with two fields rewritten. Synchronous only — no streaming —
   * and `POST /v1/audio/translations` is not served.
   */
  @Post('audio/transcriptions')
  async transcriptions(@Req() request: ApiKeyRequest, @Res() response: Response): Promise<void> {
    try {
      await this.gateway.handle(request, response, 'transcription');
    } finally {
      // The upload is dropped on the way out of every path, refusals included
      // (SUP-1142). The gateway already releases it the moment the upstream's
      // copy exists, so for a forwarded request this is a no-op; what it adds is
      // the request that never got that far — `audio_too_long`, a form with no
      // file, a model that serves no audio. Those used to carry up to 25 MiB of
      // buffer through the response and out the other side, where the log line
      // pino writes when a request completes reads the request object: a
      // `Buffer` is an object with one key per byte, and walking it cost 190
      // bytes of heap per byte of body. A single refused 9.5 MiB upload was
      // enough to take this process past the heap limit of a 2 GiB container.
      //
      // `redact` no longer walks a buffer at all, which is the fix; this is the
      // other half of the same statement — nothing downstream of a refusal has
      // any use for the bytes, so nothing downstream should be handed them.
      // Last code of ours to run before the exception filter writes the answer.
      request.body = undefined;
    }
  }
}
