import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MAX_AUDIO_UPLOAD_BYTES } from '../src/app/api/v1/audio-upload.js';
import { CreditTransaction } from '../src/app/db/entities/credit-transaction.entity.js';
import { ExternalEndpoint } from '../src/app/db/entities/external-endpoint.entity.js';
import { Generation } from '../src/app/db/entities/generation.entity.js';
import { Model } from '../src/app/db/entities/model.entity.js';
import { Workspace } from '../src/app/db/entities/workspace.entity.js';
import { ExternalCatalogService } from '../src/app/external-endpoints/index.js';
import { SecretEnvelopeService } from '../src/app/secrets/index.js';
import { createHarness, type Harness } from './app-harness.js';
import { bearer, createKey, routerConfigFor, seedWorkspace } from './gateway-fixture.js';
import { MockLiteLlm } from './mock-litellm.js';
import { MockEgressSidecar, TRANSCRIPTION_BODY } from './mock-sidecar.js';

/**
 * `POST /v1/audio/transcriptions`, end to end (SUP-1128).
 *
 * Three claims, and they are the ones the parent epic is about. The audio leaves
 * this router as the bytes the client sent, through the attesting egress sidecar
 * like any other model. The generation is metered in **seconds of audio** and the
 * ledger is debited `seconds × audioPerSecondMicros`. And the answer carries the
 * same `usage.evidence_digest` a chat completion does — in the body for the JSON
 * shapes, and in a response header for `response_format=text`, which has nowhere
 * in its body to put it.
 *
 * Run against an *external* endpoint because that is where the model actually
 * lives: the Whisper listing is deployed into the router's own Swarm cloud and
 * registered as an external endpoint, so this is the leg a production
 * transcription takes.
 */

/** One micro-USD per second, so every assertion about cost is exact. */
const AUDIO_PER_SECOND_MICROS = 1_000;
const UPSTREAM_DIGEST = 'sha256/whisper-bundle';
const UPSTREAM_KEY = 'sk-whisper-upstream-0123456789';
const START_BALANCE = 10_000_000;
const MODEL_ID = 'openai/whisper-large-v3-turbo:snp';
const UPSTREAM_MODEL = 'Systran/faster-whisper-large-v3-turbo';
/** A chat model on the same endpoint, for the capability refusal. */
const CHAT_MODEL_ID = 'partner/chat:snp';
/** This deployment's transcription ceiling, in seconds of audio (SUP-1143). */
const MAX_AUDIO_SECONDS = 60;

const litellm = new MockLiteLlm();
const sidecar = new MockEgressSidecar();

let harness: Harness;
let secret: string;
let workspaceId: string;
let configDir: string;
let endpointName: string;

/** A WAV header with two seconds of silence — the container-header fallback's subject. */
function wav(seconds: number): Buffer {
  const sampleRate = 16_000;
  const dataBytes = sampleRate * 2 * seconds;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.alloc(dataBytes)]);
}

const SAMPLE = wav(2);

/**
 * The process-wide upload ceiling this suite runs under — the smallest the
 * config schema allows, so the shed can be provoked with two recordings rather
 * than two files the size of the route's own limit (SUP-1142).
 *
 * It changes nothing for the rest of the suite: the ceiling bounds concurrency
 * and never a lone upload, and every other test here sends one two-second clip
 * at a time.
 */
const UPLOAD_BUDGET_BYTES = 1024 * 1024;

/** Two of these do not fit under {@link UPLOAD_BUDGET_BYTES}; one does. */
const LONG_SAMPLE = wav(22);

beforeAll(async () => {
  const litellmUrl = await litellm.start();
  const adminListen = await sidecar.adminApi();
  configDir = mkdtempSync(join(tmpdir(), 'cr-whisper-'));

  harness = await createHarness({
    env: { CR_API_SECRETS_KEY: Buffer.alloc(32, 9).toString('base64url') },
    config: routerConfigFor(litellmUrl, {
      externalEndpoints: {
        adminListen,
        configFile: join(configDir, 'gatekeeper.yaml'),
        statusPollInterval: 0,
        // A two-second leg deadline, which is the figure every other route is
        // bounded by — and the one a transcription has to be allowed to exceed
        // (SUP-1143). Scaled down from production's `5s + 120s` so the proof
        // costs a few seconds instead of minutes.
        connectTimeout: '1s',
        readTimeout: '1s',
      },
      server: { maxConcurrentUploadBytes: UPLOAD_BUDGET_BYTES },
      // A minute, so the duration refusal (SUP-1143) is exercised by a 90-second
      // WAV rather than by the 13 minutes the 25 MiB size ceiling would need, and
      // a derived deadline of `3s + 0.1 x seconds` for the same reason.
      transcription: { maxAudioSeconds: MAX_AUDIO_SECONDS, realTimeFactor: 0.1, startupAllowance: '3s' },
    }),
  });
  workspaceId = (await seedWorkspace(harness.app, START_BALANCE)).id;
  secret = (await createKey(harness.app, workspaceId)).secret;
  endpointName = await registerWhisper();
}, 60_000);

afterAll(async () => {
  await harness?.close();
  await sidecar.stop();
  await litellm.stop();
  rmSync(configDir, { recursive: true, force: true });
});

beforeEach(async () => {
  litellm.reset();
  sidecar.reset();
  sidecar.transcriptions.clear();
  sidecar.transcriptionDelays.clear();
  await dataSource().getRepository(Generation).clear();
  await dataSource().getRepository(CreditTransaction).delete({ workspaceId });
  await dataSource().getRepository(Workspace).update({ id: workspaceId }, { balanceMicros: START_BALANCE });
});

function dataSource(): DataSource {
  return harness.app.get(DataSource);
}

/**
 * The Whisper listing as the operator registers it: an external endpoint with a
 * sealed upstream key, and two catalogue rows — the audio model and a chat one,
 * so the capability refusal is a real model rather than an absent one.
 */
async function registerWhisper(): Promise<string> {
  const id = randomUUID();
  const name = 'whisper-cloud';
  const hostname = `${name}.swarm.superprotocol.dev`;
  const listenPort = await sidecar.listener(name);
  const now = new Date();
  const sealed = harness.app.get(SecretEnvelopeService).seal(UPSTREAM_KEY, id);

  await dataSource()
    .getRepository(ExternalEndpoint)
    .save({
      id,
      name,
      baseUrl: `https://${hostname}`,
      hostname,
      listenPort,
      enabled: true,
      status: 'verified',
      lastCheckedAt: now,
      lastStage: null,
      lastReason: null,
      measurementSeen: 'a'.repeat(64),
      measurementSource: 'operator-pinned',
      evidenceDigestSeen: UPSTREAM_DIGEST,
      pinnedCertFingerprint: 'sha256/leaf',
      apiKeyCiphertext: sealed.ciphertext,
      apiKeyPrefix: sealed.prefix,
      createdByUserId: null,
      createdAt: now,
      updatedAt: now,
    });
  await dataSource()
    .getRepository(Model)
    .save([
      {
        id: MODEL_ID,
        name: 'Whisper large-v3-turbo',
        litellmModel: UPSTREAM_MODEL,
        origin: 'external' as const,
        endpointId: null,
        externalEndpointId: id,
        // No text window: `GET /v1/models` reports it as null rather than as a
        // figure the registration had to invent.
        contextLength: 0,
        capabilities: ['transcription' as const],
        promptPer1mMicros: 0,
        completionPer1mMicros: 0,
        audioPerSecondMicros: AUDIO_PER_SECOND_MICROS,
        enabled: true,
        updatedAt: now,
      },
      {
        id: CHAT_MODEL_ID,
        name: 'Partner chat',
        litellmModel: 'partner-chat',
        origin: 'external' as const,
        endpointId: null,
        externalEndpointId: id,
        contextLength: 8192,
        capabilities: ['chat' as const],
        promptPer1mMicros: 1,
        completionPer1mMicros: 1,
        audioPerSecondMicros: 0,
        enabled: true,
        updatedAt: now,
      },
    ]);

  sidecar.admit(name, { evidenceDigest: UPSTREAM_DIGEST });
  await harness.app.get(ExternalCatalogService).refresh();
  return name;
}

function transcribe(fields: Record<string, string> = {}, file: Buffer = SAMPLE) {
  const pending = request(harness.app.getHttpServer())
    .post('/v1/audio/transcriptions')
    .set(bearer(secret))
    .field('model', fields.model ?? MODEL_ID);
  for (const [name, value] of Object.entries(fields)) {
    if (name !== 'model') {
      pending.field(name, value);
    }
  }
  return pending.attach('file', file, { filename: 'sample.wav', contentType: 'audio/wav' });
}

function generations(): Promise<Generation[]> {
  return dataSource().getRepository(Generation).find();
}

async function balance(): Promise<number> {
  const workspace = await dataSource().getRepository(Workspace).findOneByOrFail({ id: workspaceId });
  return workspace.balanceMicros;
}

describe('a transcription through the egress sidecar', () => {
  it('answers { text, usage } with the endpoint’s pinned digest', async () => {
    const response = await transcribe().expect(200);

    expect(response.body.text).toBe(TRANSCRIPTION_BODY.text);
    expect(response.body.usage).toEqual({
      audio_seconds: TRANSCRIPTION_BODY.duration,
      cost_micros: TRANSCRIPTION_BODY.duration * AUDIO_PER_SECOND_MICROS,
      endpoint: endpointName,
      evidence_digest: UPSTREAM_DIGEST,
    });
    // The default shape is the small one: a client that did not ask for
    // `verbose_json` is not handed segments.
    expect(Object.keys(response.body)).toEqual(['text', 'usage']);
  });

  it('forwards the upload under the name the upstream knows, asking for verbose_json', async () => {
    await transcribe().expect(200);

    const forwarded = sidecar.requests.filter((entry) => entry.path === '/v1/audio/transcriptions');
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].contentType).toMatch(/^multipart\/form-data; boundary=/);
    // The credential is the upstream's own key, injected by router-api.
    expect(forwarded[0].authorization).toBe(`Bearer ${UPSTREAM_KEY}`);
    const body = forwarded[0].raw.toString('latin1');
    expect(body).toContain(UPSTREAM_MODEL);
    expect(body).not.toContain(MODEL_ID);
    expect(body).toContain('verbose_json');
    // And the audio itself crossed unchanged — the property the whole raw-body
    // path exists for.
    expect(forwarded[0].raw.includes(SAMPLE)).toBe(true);
    expect(litellm.requests).toEqual([]);
  });

  it('writes exactly one generation, metered in seconds, and debits the ledger for them', async () => {
    const before = await balance();

    const response = await transcribe().expect(200);

    const rows = await generations();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(response.headers['x-confidential-router-generation-id']);
    expect(rows[0].status).toBe('ok');
    expect(rows[0].audioSeconds).toBeCloseTo(TRANSCRIPTION_BODY.duration, 3);
    expect(rows[0].promptTokens).toBe(0);
    expect(rows[0].completionTokens).toBe(0);
    // The price frozen onto the row, as the token prices are.
    expect(rows[0].audioPerSecondMicros).toBe(AUDIO_PER_SECOND_MICROS);

    const expected = TRANSCRIPTION_BODY.duration * AUDIO_PER_SECOND_MICROS;
    expect(rows[0].costMicros).toBe(expected);
    expect(await balance()).toBe(before - expected);

    const debits = await dataSource().getRepository(CreditTransaction).find({ where: { workspaceId } });
    expect(debits).toHaveLength(1);
    expect(debits[0].amountMicros).toBe(-expected);
    expect(debits[0].reference).toBe(rows[0].id);
  });

  it('carries the whole upstream object, segments and all, for verbose_json', async () => {
    const response = await transcribe({ response_format: 'verbose_json' }).expect(200);

    expect(response.body.segments).toEqual(TRANSCRIPTION_BODY.segments);
    expect(response.body.language).toBe('english');
    expect(response.body.usage.evidence_digest).toBe(UPSTREAM_DIGEST);
  });

  /**
   * The shape with nowhere in its body for the trust claim: the digest moves to
   * `X-Confidential-Router-Evidence-Digest`, which is the whole reason that
   * header exists.
   */
  it('answers the transcript alone for response_format=text, with the digest in a header', async () => {
    const response = await transcribe({ response_format: 'text' }).expect(200);

    expect(response.headers['content-type']).toMatch(/^text\/plain/);
    expect(response.text).toBe(TRANSCRIPTION_BODY.text);
    expect(response.headers['x-confidential-router-evidence-digest']).toBe(UPSTREAM_DIGEST);
    expect(response.headers['x-confidential-router-endpoint']).toBe(`${endpointName}.swarm.superprotocol.dev`);
    // Still metered: the shape of the answer says nothing about what it cost.
    expect((await generations())[0].audioSeconds).toBeCloseTo(TRANSCRIPTION_BODY.duration, 3);
  });

  /**
   * The fallback, and the only case in which the router rather than the model
   * decides how long a recording is.
   */
  it('reads the duration out of the upload when the upstream reports none', async () => {
    sidecar.transcriptions.set(endpointName, { text: 'Hello there.' });

    const response = await transcribe().expect(200);

    // Two seconds of 16 kHz mono PCM, from the WAV header alone.
    expect(response.body.usage.audio_seconds).toBe(2);
    expect((await generations())[0].audioSeconds).toBe(2);
    expect(await balance()).toBe(START_BALANCE - 2 * AUDIO_PER_SECOND_MICROS);
  });
});

/**
 * What a second upload gets while the first one is still being held (SUP-1142).
 *
 * The defect was not an answer but a dead process: nothing bounded how many
 * 25 MiB uploads could be buffered at once, so concurrent recordings inside the
 * route's documented limit exhausted a 1 GiB container and the kubelet killed
 * it. For the minute the pod took to come back, every caller got the ingress's
 * `502`/`503` HTML page — not this surface's error vocabulary at all, so a
 * client could not tell it from the endpoint having been deleted.
 *
 * The acceptance test the bug report asked for is "N concurrent in-contract
 * uploads leave `restartCount` unchanged", which is a cluster fact. What stands
 * for it here is the behaviour that makes it true: the request that does not fit
 * is refused in the router's own words, the one already in flight is still
 * served in full, and the capacity it was holding is given back.
 */
describe('when the process is already full of audio', () => {
  it('sheds the upload that does not fit, serves the one in flight, and takes the next', async () => {
    const release = sidecar.holdTranscriptions();
    // `.then` is what makes supertest send: the first upload has to be in flight
    // — its bytes reserved — before the second one is admitted or shed.
    const first = transcribe({}, LONG_SAMPLE)
      .expect(200)
      .then((response) => response);
    await eventually(() => sidecar.requests.some((sent) => sent.path === '/v1/audio/transcriptions'));

    const shed = await transcribe({}, LONG_SAMPLE).expect(503);

    expect(shed.body.error).toMatchObject({ type: 'server_error', code: 'upload_capacity' });
    // A 503 every OpenAI-compatible SDK retries, with the interval on it: the
    // shed reaches a client as a pause rather than as an outage.
    expect(shed.headers['retry-after']).toBe('1');
    // Nothing was forwarded and nothing was metered — the upload was never read.
    expect(sidecar.requests.filter((sent) => sent.path === '/v1/audio/transcriptions')).toHaveLength(1);

    release();
    expect((await first).body.text).toBe(TRANSCRIPTION_BODY.text);

    // The reservation came back with the response, so the next upload is served
    // rather than shed for a predecessor that has already finished.
    await transcribe({}, LONG_SAMPLE).expect(200);
    const rows = await generations();
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'ok')).toBe(true);
  }, 30_000);

  it('refuses an upload with no credential before reading a byte of it', async () => {
    // `ApiKeyGuard` runs after the body parser, so until the admission check this
    // was 25 MiB buffered on behalf of a caller who had presented nothing.
    const response = await request(harness.app.getHttpServer())
      .post('/v1/audio/transcriptions')
      .field('model', MODEL_ID)
      .attach('file', SAMPLE, { filename: 'sample.wav', contentType: 'audio/wav' })
      .expect(401);

    expect(response.body.error).toMatchObject({ type: 'authentication_error', code: 'invalid_api_key' });
    expect(await generations()).toEqual([]);
  });
});

/** Polls `read` until it answers true, or gives up after a second. */
async function eventually(read: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (read()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('The first upload never reached the upstream.');
}

describe('what the route refuses', () => {
  it('answers an over-ceiling upload with an OpenAI-shaped 413 and meters nothing', async () => {
    const tooBig = Buffer.concat([SAMPLE, Buffer.alloc(MAX_AUDIO_UPLOAD_BYTES + 1 - SAMPLE.length)]);

    const response = await transcribe({}, tooBig).expect(413);

    expect(response.body.error).toMatchObject({ type: 'invalid_request_error', code: 'request_too_large' });
    expect(response.body.error.message).toContain('25');
    expect(await generations()).toEqual([]);
    expect(await balance()).toBe(START_BALANCE);
  }, 30_000);

  it('refuses a body that is not multipart at all', async () => {
    const response = await request(harness.app.getHttpServer())
      .post('/v1/audio/transcriptions')
      .set(bearer(secret))
      .set('content-type', 'application/json')
      .send({ model: MODEL_ID })
      .expect(400);

    expect(response.body.error.code).toBe('invalid_multipart');
    expect(await generations()).toEqual([]);
  });

  it('refuses a form with no file part, without spending a round trip to be told so', async () => {
    const response = await request(harness.app.getHttpServer())
      .post('/v1/audio/transcriptions')
      .set(bearer(secret))
      .field('model', MODEL_ID)
      .expect(400);

    expect(response.body.error).toMatchObject({ code: 'missing_field', param: 'file' });
    expect(sidecar.requests).toEqual([]);
    expect(await generations()).toEqual([]);
  });

  it('refuses the subtitle formats before anything is forwarded or metered', async () => {
    const response = await transcribe({ response_format: 'srt' }).expect(400);

    expect(response.body.error).toMatchObject({ code: 'unsupported_parameter', param: 'response_format' });
    expect(sidecar.requests).toEqual([]);
    expect(await generations()).toEqual([]);
  });

  /**
   * The defect the CTO's review of PR #202 caught: the router's own streaming
   * flag was off, but the form field travelled to the upstream, which honours it
   * — and the SSE it answered came back to the caller as `502 backend_error`
   * with an `error` row against a request that was valid by both contracts.
   *
   * The fake upstream here streams when the field says so (`mock-sidecar.ts`),
   * so this case fails loudly if the gate is ever removed rather than quietly
   * passing.
   */
  it('refuses a streamed transcription before the upstream can stream it', async () => {
    const response = await transcribe({ stream: 'true' }).expect(400);

    expect(response.body.error).toMatchObject({ code: 'unsupported_parameter', param: 'stream' });
    expect(response.body.error.message).toContain('synchronously');
    // Nothing was sent, so nothing can have streamed — and no row was opened.
    expect(sidecar.requests).toEqual([]);
    expect(await generations()).toEqual([]);
    expect(await balance()).toBe(START_BALANCE);
  });

  it('serves a transcription that says stream is false, and forwards the field as it stands', async () => {
    const response = await transcribe({ stream: 'false' }).expect(200);

    expect(response.body.text).toBe(TRANSCRIPTION_BODY.text);
    const forwarded = sidecar.requests.filter((entry) => entry.path === '/v1/audio/transcriptions');
    // Not stripped: a false is honest about what this route does, and the gate
    // above is the single place that decides. The upstream answered one body.
    expect(forwarded[0].raw.toString('latin1')).toContain('name="stream"');
    expect(forwarded[0].headers['content-type']).toMatch(/^multipart\/form-data/);
    expect((await generations())[0].status).toBe('ok');
  });

  /**
   * SUP-1143. The route accepted a 25 MiB body and gave the upstream 125 s to
   * answer, which on a real deployment worked out at about 245 s of audio — so a
   * caller who respected the published size limit got a `504` naming the backend,
   * two minutes in, for a request that was valid by the contract. The ceiling is
   * now a duration, it is declared, and it is refused here: fast, before anything
   * is forwarded, and in the units a caller can act on.
   */
  it('refuses a recording longer than this router transcribes, before anything is forwarded', async () => {
    const response = await transcribe({}, wav(90)).expect(400);

    expect(response.body.error).toMatchObject({
      type: 'invalid_request_error',
      code: 'audio_too_long',
      param: 'file',
    });
    expect(response.body.error.message).toContain('at most 60 s');
    expect(response.body.error.message).toContain('90 s long');
    // The whole point of refusing at admission: no round trip, no rate-limit
    // slot, no metering row, nothing debited.
    expect(sidecar.requests).toEqual([]);
    expect(await generations()).toEqual([]);
    expect(await balance()).toBe(START_BALANCE);
  });

  it('serves a recording exactly at the ceiling', async () => {
    const response = await transcribe({}, wav(MAX_AUDIO_SECONDS)).expect(200);

    expect(response.body.text).toBe(TRANSCRIPTION_BODY.text);
  });

  it('refuses a transcription against a chat model, and a chat completion against this one', async () => {
    const audio = await transcribe({ model: CHAT_MODEL_ID }).expect(400);
    expect(audio.body.error.code).toBe('unsupported_parameter');

    const chat = await request(harness.app.getHttpServer())
      .post('/v1/chat/completions')
      .set(bearer(secret))
      .send({ model: MODEL_ID, messages: [{ role: 'user', content: 'Hi' }] })
      .expect(400);
    expect(chat.body.error.code).toBe('unsupported_parameter');
    expect(chat.body.error.message).toContain('it serves transcription');

    expect(await generations()).toEqual([]);
  });
});

/**
 * SUP-1143, the other half: the route is synchronous, so the leg's
 * `connectTimeout + readTimeout` bounds the *whole decode* rather than a time to
 * first token. Left at the chat figure it cut off audio the route had already
 * accepted — about 245 s of it on the deployment SUP-1129 measured, against an
 * upload limit permitting 13 minutes of WAV.
 *
 * Here the leg allows 2 s and the audio is given `3s + 0.1 × seconds`.
 */
describe('the deadline a transcription is given', () => {
  it('outlasts the leg deadline every other route is bounded by', async () => {
    // Over the 2 s the leg allows, inside the 3.2 s this recording's audio buys.
    sidecar.transcriptionDelays.set(endpointName, 2_500);

    const response = await transcribe().expect(200);

    expect(response.body.text).toBe(TRANSCRIPTION_BODY.text);
    expect((await generations())[0].status).toBe('ok');
  }, 20_000);

  /**
   * And when it does expire, the caller is told what this router promises rather
   * than that a backend never started answering — a sentence that is true of a
   * chat completion and misleading about a route whose answer is one body.
   */
  it('reports an expiry as this route’s own limit, not as a backend that never answered', async () => {
    sidecar.transcriptionDelays.set(endpointName, 10_000);

    const response = await transcribe().expect(504);

    expect(response.body.error).toMatchObject({ type: 'upstream_error', code: 'upstream_timeout' });
    expect(response.body.error.message).toContain('did not finish transcribing');
    expect(response.body.error.message).toContain('at most 60 s');
    expect(response.body.error.message).not.toContain('did not start answering');
    expect((await generations())[0].status).toBe('error');
  }, 20_000);
});

describe('the catalogue', () => {
  it('lists the model as transcription-only, with no context length and a per-second price', async () => {
    const response = await request(harness.app.getHttpServer()).get('/v1/models').set(bearer(secret)).expect(200);

    const whisper = (response.body.data as Record<string, unknown>[]).find((model) => model.id === MODEL_ID);
    expect(whisper?.capabilities).toEqual(['transcription']);
    expect(whisper?.context_length).toBeNull();
    expect(whisper?.pricing).toEqual({
      prompt_per_1m_micros: 0,
      completion_per_1m_micros: 0,
      audio_per_second_micros: AUDIO_PER_SECOND_MICROS,
    });
  });

  it('omits the per-second price from a model that serves no audio route', async () => {
    const response = await request(harness.app.getHttpServer()).get('/v1/models').set(bearer(secret)).expect(200);

    const chat = (response.body.data as Record<string, unknown>[]).find((model) => model.id === CHAT_MODEL_ID);
    expect(chat?.pricing).not.toHaveProperty('audio_per_second_micros');
    expect(chat?.context_length).toBe(8192);
  });

  /**
   * What `context_length` is for a text model, in this route's own unit: the
   * ceiling a client has to chunk against. Published because the alternative is
   * the one SUP-1143 found — learning the real limit from a `504` that blames the
   * backend.
   */
  it('publishes the audio ceiling the route actually enforces, and only on the audio model', async () => {
    const response = await request(harness.app.getHttpServer()).get('/v1/models').set(bearer(secret)).expect(200);

    const models = response.body.data as Record<string, unknown>[];
    expect(models.find((model) => model.id === MODEL_ID)?.max_audio_seconds).toBe(MAX_AUDIO_SECONDS);
    expect(models.find((model) => model.id === CHAT_MODEL_ID)).not.toHaveProperty('max_audio_seconds');

    const one = await request(harness.app.getHttpServer())
      .get(`/v1/models/${MODEL_ID}`)
      .set(bearer(secret))
      .expect(200);
    expect(one.body.max_audio_seconds).toBe(MAX_AUDIO_SECONDS);
  });
});
