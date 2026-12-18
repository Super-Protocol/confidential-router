import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConfigType } from '@nestjs/config';
import { afterEach, describe, expect, it } from 'vitest';
import type { routerConfig } from '../../config.js';
import { LiteLlmClient } from './litellm.client.js';
import { UpstreamTimeoutError } from './upstream-fetch.js';

/**
 * The in-cluster leg's deadline, and the one request that brings its own
 * (SUP-1143).
 *
 * A transcription is answered in one body, so the configured `connectTimeout +
 * readTimeout` — chosen for a chat completion's first token — would bound a whole
 * decode. The gateway therefore hands this leg a figure derived from the audio,
 * and this is the proof that the figure is the one armed: the same slow backend
 * is abandoned under the configured deadline and served under the override.
 */

const servers: Server[] = [];

/** A backend that answers after `delayMs`, as a slow decode does. */
async function slowBackend(delayMs: number): Promise<string> {
  const server = createServer((request, response) => {
    request.resume();
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ text: 'Hello there.' }));
    }, delayMs).unref();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

function clientFor(baseUrl: string): LiteLlmClient {
  return new LiteLlmClient({
    backends: { litellm: { baseUrl, connectTimeout: 100, readTimeout: 150 } },
  } as ConfigType<typeof routerConfig>);
}

function send(client: LiteLlmClient, responseTimeoutMs?: number): Promise<Response> {
  return client.send({
    path: '/v1/audio/transcriptions',
    body: { model: 'whisper' },
    generationId: 'gen-01J6TEST',
    stream: false,
    signal: AbortSignal.timeout(10_000),
    responseTimeoutMs,
  });
}

describe('the deadline this leg arms', () => {
  it('is the configured one when the caller asks for nothing else', async () => {
    const client = clientFor(await slowBackend(600));

    expect(client.responseDeadlineMs).toBe(250);
    await expect(send(client)).rejects.toBeInstanceOf(UpstreamTimeoutError);
  });

  it('is the caller’s when one is given — the transcription route’s own figure', async () => {
    const client = clientFor(await slowBackend(600));

    const response = await send(client, 5_000);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: 'Hello there.' });
  });
});
