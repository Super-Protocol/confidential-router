import { BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordingOperatorAlerts } from '../../../test/operator-alerts-recorder.js';
import { createTestDataSource } from '../../../test/seed.js';
import type { routerConfig } from '../config.js';
import { RouterConfigSchema } from '../config.schema.js';
import { ExternalEndpoint } from '../db/entities/external-endpoint.entity.js';
import {
  ExternalEndpointEvent,
  type ExternalEndpointEventKind,
} from '../db/entities/external-endpoint-event.entity.js';
import { Model } from '../db/entities/model.entity.js';
import { TrustedMeasurement } from '../db/entities/trusted-measurement.entity.js';
import { SECRETS_KEY_ENV, SecretEnvelopeService } from '../secrets/index.js';
import { ExternalCatalogService } from './external-catalog.service.js';
import {
  canonicalBaseUrl,
  ExternalEndpointAdminService,
  type ExternalModelSpec,
} from './external-endpoint-admin.service.js';
import { ExternalEndpointHealth } from './external-endpoint-health.js';
import { ExternalEndpointStatusService } from './external-endpoint-status.service.js';
import type { SidecarConfigWriterService } from './sidecar-config-writer.service.js';

const MEASUREMENT = 'a'.repeat(64);
const KEY = Buffer.alloc(32, 7).toString('base64url');
const UPSTREAM_KEY = 'sk-upstream-super-secret-value';

let dataSource: DataSource;
let service: ExternalEndpointAdminService;
let render: ReturnType<typeof vi.fn>;
let catalog: ExternalCatalogService;

function config(): ConfigType<typeof routerConfig> {
  return RouterConfigSchema.parse({
    auth: { secret: 'a'.repeat(32) },
    externalEndpoints: { listenPortBase: 19_000, listenPortRange: 3 },
  }) as ConfigType<typeof routerConfig>;
}

function model(overrides: Partial<ExternalModelSpec> = {}): ExternalModelSpec {
  return {
    id: 'partner/llama-3.3-70b:snp',
    name: 'Llama 3.3 70B (partner)',
    upstreamModel: 'llama-3.3-70b-instruct',
    contextLength: 131_072,
    capabilities: ['chat'],
    promptPer1mMicros: 400_000,
    completionPer1mMicros: 800_000,
    audioPerSecondMicros: 0,
    ...overrides,
  };
}

async function register(overrides: Partial<Parameters<typeof service.register>[0]> = {}) {
  return service.register({
    name: 'partner-cloud',
    baseUrl: 'https://partner.example:8443',
    apiKey: UPSTREAM_KEY,
    models: [model()],
    createdByUserId: 'user-1',
    ...overrides,
  });
}

beforeEach(async () => {
  process.env[SECRETS_KEY_ENV] = KEY;
  dataSource = await createTestDataSource();
  catalog = new ExternalCatalogService(dataSource);
  render = vi.fn().mockResolvedValue({ changed: true, endpoints: 1, trustedMeasurements: 0 });
  service = new ExternalEndpointAdminService(
    config(),
    dataSource,
    new SecretEnvelopeService(),
    { render } as unknown as SidecarConfigWriterService,
    catalog,
    new ExternalEndpointStatusService(
      config(),
      dataSource,
      catalog,
      new ExternalEndpointHealth(),
      new RecordingOperatorAlerts().asService(),
    ),
  );
});

afterEach(async () => {
  // Harmless when no test faked them, and the one that does must not leak a
  // frozen clock into the next file.
  vi.useRealTimers();
  delete process.env[SECRETS_KEY_ENV];
  await dataSource?.destroy();
});

describe('registering an external endpoint', () => {
  it('starts pending, with a listener of its own and a registered event', async () => {
    const { endpoint, models } = await register();

    // Pending, not verified: no verdict has been read back, so it serves nothing
    // (ADR-008 §8). The row is the sidecar's input, never its conclusion.
    expect(endpoint.status).toBe('pending');
    expect(endpoint.enabled).toBe(true);
    expect(endpoint.listenPort).toBe(19_000);
    expect(endpoint.hostname).toBe('partner.example');
    expect(models.map((row) => [row.id, row.origin, row.externalEndpointId, row.endpointId])).toEqual([
      ['partner/llama-3.3-70b:snp', 'external', endpoint.id, null],
    ]);

    const events = await dataSource.getRepository(ExternalEndpointEvent).find();
    expect(events.map((event) => event.kind)).toEqual(['registered']);
  });

  it('seals the upstream key and keeps nothing but its prefix in reach', async () => {
    const { endpoint } = await register();

    expect(endpoint.apiKeyPrefix).toBe('sk-upstr');
    expect(endpoint.apiKeyCiphertext).toMatch(/^v1\./);
    expect(endpoint.apiKeyCiphertext).not.toContain(UPSTREAM_KEY);
    // The envelope is bound to the row, so the ciphertext cannot be moved to
    // another endpoint and hand that upstream this credential.
    expect(new SecretEnvelopeService().open(endpoint.apiKeyCiphertext, endpoint.id)).toBe(UPSTREAM_KEY);
    expect(() => new SecretEnvelopeService().open(endpoint.apiKeyCiphertext, 'another-row')).toThrow();
  });

  it('renders the sidecar config in the same call, so the edit is live', async () => {
    await register();

    expect(render).toHaveBeenCalledTimes(1);
  });

  it('allocates the lowest free loopback port, and refuses once the window is full', async () => {
    await register();
    await register({ name: 'second', models: [model({ id: 'partner/second:snp' })] });
    await register({ name: 'third', models: [model({ id: 'partner/third:snp' })] });

    const ports = (await dataSource.getRepository(ExternalEndpoint).find({ order: { listenPort: 'ASC' } })).map(
      (row) => row.listenPort,
    );
    expect(ports).toEqual([19_000, 19_001, 19_002]);
    await expect(register({ name: 'fourth', models: [] })).rejects.toThrow(/listenPortRange/);
  });

  it('refuses a name the sidecar could not use as its key', async () => {
    for (const name of ['Partner Cloud', '-leading', 'a'.repeat(64), 'under_score']) {
      await expect(register({ name })).rejects.toThrow(BadRequestException);
    }
  });

  it('refuses a plain-HTTP upstream: there is no channel to bind a verdict to', async () => {
    await expect(register({ baseUrl: 'http://partner.example' })).rejects.toThrow(/not an https URL/);
    await expect(register({ baseUrl: 'partner.example' })).rejects.toThrow(/is not a URL/);
  });

  it('refuses a second endpoint with the same name', async () => {
    await register();
    await expect(register({ models: [model({ id: 'partner/other:snp' })] })).rejects.toThrow(ConflictException);
  });

  it('refuses a model id the catalogue already holds', async () => {
    await dataSource.getRepository(Model).save({
      id: 'meta/llama-3.3-70b-instruct:tdx',
      name: 'Llama',
      litellmModel: 'llama',
      origin: 'config',
      endpointId: null,
      externalEndpointId: null,
      contextLength: 1,
      capabilities: ['chat'],
      promptPer1mMicros: 1,
      completionPer1mMicros: 1,
      enabled: true,
      updatedAt: new Date(),
    });

    // The two origins share one table and one primary key, so taking a config
    // model's id would silently re-point a built-in at someone else's upstream.
    await expect(register({ models: [model({ id: 'meta/llama-3.3-70b-instruct:tdx' })] })).rejects.toThrow(
      ConflictException,
    );
  });

  it('refuses the same model id twice in one registration', async () => {
    await expect(register({ models: [model(), model()] })).rejects.toThrow(/listed twice/);
  });

  it('refuses a blank key rather than storing an envelope that proxies nothing', async () => {
    await expect(register({ apiKey: '   ' })).rejects.toThrow(BadRequestException);
  });

  it('refuses outright when the deployment has no data key, and says what to set', async () => {
    delete process.env[SECRETS_KEY_ENV];

    await expect(register()).rejects.toThrow(ServiceUnavailableException);
    await expect(register()).rejects.toThrow(new RegExp(SECRETS_KEY_ENV));
    expect(await dataSource.getRepository(ExternalEndpoint).count()).toBe(0);
  });
});

describe('updating an external endpoint', () => {
  it('re-points and re-derives the hostname', async () => {
    const { endpoint } = await register();

    const updated = await service.update({ id: endpoint.id, baseUrl: 'https://other.example/v1' });

    // The name is not among the things an update changes — it is the sidecar's
    // key for this upstream, and the contract's input has no field for it.
    expect(updated.endpoint.name).toBe('partner-cloud');
    // The path is dropped: the sidecar binds an authority, and `/v1` would be
    // rendered away anyway.
    expect(updated.endpoint.baseUrl).toBe('https://other.example');
    expect(updated.endpoint.hostname).toBe('other.example');
  });

  it('re-pointing resets the verdict, so no row vouches for the host it no longer names', async () => {
    const { endpoint } = await register();
    await verify(endpoint.id);
    expect(catalog.find('partner/llama-3.3-70b:snp')).toBeDefined();

    const updated = await service.update({ id: endpoint.id, baseUrl: 'https://elsewhere.example' });

    expect(updated.endpoint.status).toBe('pending');
    expect(updated.endpoint.measurementSeen).toBeNull();
    expect(updated.endpoint.pinnedCertFingerprint).toBeNull();
    // And the model goes with it: admission reads the status column, so leaving it
    // `verified` would route traffic to a host nothing has attested.
    expect(catalog.find('partner/llama-3.3-70b:snp')).toBeUndefined();
  });

  it('re-pricing keeps the verdict: a price does not move where traffic goes', async () => {
    const { endpoint } = await register();
    await verify(endpoint.id);

    const updated = await service.update({ id: endpoint.id, models: [model({ promptPer1mMicros: 500_000 })] });

    expect(updated.endpoint.status).toBe('verified');
    expect(updated.endpoint.measurementSeen).toBe(MEASUREMENT);
  });

  it('retires a model it no longer lists rather than deleting it', async () => {
    const { endpoint } = await register({ models: [model(), model({ id: 'partner/dropped:snp' })] });

    const updated = await service.update({ id: endpoint.id, models: [model()] });

    // Generations keep their foreign key — the same trade the config projection
    // makes when the config stops listing a model.
    expect(updated.models.map((row) => [row.id, row.enabled])).toEqual([
      ['partner/dropped:snp', false],
      ['partner/llama-3.3-70b:snp', true],
    ]);
  });

  it('lets an endpoint keep its own model ids while refusing another endpoint’s', async () => {
    const first = await register();
    const second = await register({ name: 'second', models: [model({ id: 'partner/second:snp' })] });

    await expect(service.update({ id: first.endpoint.id, models: [model()] })).resolves.toBeDefined();
    await expect(service.update({ id: second.endpoint.id, models: [model()] })).rejects.toThrow(ConflictException);
  });

  it('is a 404 for an endpoint that is not there', async () => {
    await expect(service.update({ id: 'missing', baseUrl: 'https://whatever.example' })).rejects.toThrow(
      NotFoundException,
    );
  });
});

describe('enabling and disabling', () => {
  it('disabling records the event and takes the endpoint out of the routable set', async () => {
    const { endpoint } = await register();
    await verify(endpoint.id);

    const disabled = await service.setEnabled(endpoint.id, false);

    expect(disabled.endpoint.status).toBe('disabled');
    expect(catalog.find('partner/llama-3.3-70b:snp')).toBeUndefined();
    const events = await dataSource.getRepository(ExternalEndpointEvent).find();
    expect(events.map((event) => event.kind)).toEqual(['registered', 'disabled']);
  });

  it('enabling returns it to pending, so it re-attests before it serves', async () => {
    const { endpoint } = await register();
    await verify(endpoint.id);
    await service.setEnabled(endpoint.id, false);

    const enabled = await service.setEnabled(endpoint.id, true);

    // The verdict it held before it was switched off is not a statement about the
    // upstream now — the same reason a restart resets every row (§8).
    expect(enabled.endpoint.status).toBe('pending');
    expect(enabled.endpoint.measurementSeen).toBeNull();
    expect(enabled.endpoint.pinnedCertFingerprint).toBeNull();
  });

  it('is a no-op when the switch is already where it is asked to be', async () => {
    const { endpoint } = await register();
    render.mockClear();

    await service.setEnabled(endpoint.id, true);

    expect(render).not.toHaveBeenCalled();
    expect(await dataSource.getRepository(ExternalEndpointEvent).count()).toBe(1);
  });
});

describe('rotating the upstream key', () => {
  it('replaces the envelope and the prefix, and records it', async () => {
    const { endpoint } = await register();

    const rotated = await service.rotateKey(endpoint.id, 'sk-rotated-value');

    expect(rotated.endpoint.apiKeyPrefix).toBe('sk-rotat');
    expect(new SecretEnvelopeService().open(rotated.endpoint.apiKeyCiphertext, endpoint.id)).toBe('sk-rotated-value');
    const events = await dataSource.getRepository(ExternalEndpointEvent).find();
    expect(events.map((event) => event.kind)).toEqual(['registered', 'key_rotated']);
  });

  it('republishes, so the catalogue the egress leg reads carries the new key (SUP-527)', async () => {
    const { endpoint } = await register();
    await verify(endpoint.id);
    render.mockClear();

    await service.rotateKey(endpoint.id, 'sk-rotated-value');

    // The egress leg does not re-read the row per request: it reads the
    // catalogue's cached ciphertext. Without the refresh the router keeps
    // presenting the old credential on every completion until an unrelated
    // mutation or a pod roll rebuilds the map — the production 502 SUP-527 is
    // about, on an endpoint still reporting `verified`.
    const routed = catalog.find('partner/llama-3.3-70b:snp');
    expect(routed).toBeDefined();
    expect(new SecretEnvelopeService().open(routed?.endpoint.apiKeyCiphertext ?? '', endpoint.id)).toBe(
      'sk-rotated-value',
    );
    // The render goes with it only because `publish` is one call. The config
    // holds no secrets, so the writer finds the same bytes and the sidecar does
    // not reload.
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('refuses a blank replacement', async () => {
    const { endpoint } = await register();

    await expect(service.rotateKey(endpoint.id, '')).rejects.toThrow(BadRequestException);
  });
});

describe('pinning a deployment’s evidence digest (SUP-252)', () => {
  const DIGEST = 'sha256/SwSl8nkqLsNHn9rsW7Dfek9mGTeDePm8MsHPQ3Z-490';
  const DIGEST_HEX = `sha256:${Buffer.from(DIGEST.slice('sha256/'.length), 'base64url').toString('hex')}`;
  const NEW_DIGEST = `sha256/${Buffer.alloc(32, 3).toString('base64url')}`;

  it('starts with nothing approved', async () => {
    const { endpoint } = await register();

    expect(endpoint.pinnedEvidenceDigest).toBeNull();
  });

  it('pins the digest in its canonical spelling, records it, and re-renders at once', async () => {
    const { endpoint } = await register();
    render.mockClear();

    // The console shows and copies `sha256:<hex>`; the verdict reports the
    // canonical form. The pin has to compare like with like in the sidecar.
    const pinned = await service.pinDigest(endpoint.id, DIGEST_HEX);

    expect(pinned.endpoint.pinnedEvidenceDigest).toBe(DIGEST);
    // The render is the "re-attest (immediate)": the sidecar reloads and
    // force-re-attests rather than waiting for the TTL.
    expect(render).toHaveBeenCalledTimes(1);
    const events = await dataSource.getRepository(ExternalEndpointEvent).find({ order: { at: 'ASC' } });
    expect(events.map((event) => [event.kind, event.evidenceDigest])).toContainEqual(['digest_pinned', DIGEST]);
  });

  it('approving a new digest replaces the old one — one approved deployment per endpoint', async () => {
    const { endpoint } = await register();
    await service.pinDigest(endpoint.id, DIGEST);

    const approved = await service.pinDigest(endpoint.id, NEW_DIGEST);

    expect(approved.endpoint.pinnedEvidenceDigest).toBe(NEW_DIGEST);
    const pins = (await dataSource.getRepository(ExternalEndpointEvent).find()).filter(
      (event) => event.kind === 'digest_pinned',
    );
    expect(pins).toHaveLength(2);
  });

  it('approves nothing new for the digest already pinned, but still republishes (SUP-527)', async () => {
    const { endpoint } = await register();
    await service.pinDigest(endpoint.id, DIGEST);
    render.mockClear();

    await service.pinDigest(endpoint.id, DIGEST_HEX);

    // No second approval — the pin's value did not move, so there is nothing to
    // record. But this is the lever an operator reaches for to make the router
    // look again, and returning the row unchanged having done nothing at all is
    // what made SUP-527's workaround a no-op edit found by reading the source.
    const pins = (await dataSource.getRepository(ExternalEndpointEvent).find()).filter(
      (event) => event.kind === 'digest_pinned',
    );
    expect(pins).toHaveLength(1);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('refuses something that is not a digest, and says what it wants', async () => {
    const { endpoint } = await register();

    await expect(service.pinDigest(endpoint.id, 'a'.repeat(63))).rejects.toThrow(BadRequestException);
    await expect(service.pinDigest(endpoint.id, 'not a digest')).rejects.toThrow(/sha256:<64 hex>/);
  });

  it('is a 404 for an endpoint that is not there', async () => {
    await expect(service.pinDigest('missing', DIGEST)).rejects.toThrow(NotFoundException);
  });

  it('re-pointing the endpoint withdraws the approval: the new upstream has not been looked at', async () => {
    const { endpoint } = await register();
    await service.pinDigest(endpoint.id, DIGEST);

    const repointed = await service.update({ id: endpoint.id, baseUrl: 'https://elsewhere.example' });

    expect(repointed.endpoint.pinnedEvidenceDigest).toBeNull();
  });

  it('records the withdrawal, so the endpoint’s own history says why it stopped serving (SUP-435)', async () => {
    const { endpoint } = await register();
    await service.pinDigest(endpoint.id, DIGEST);

    await service.update({ id: endpoint.id, baseUrl: 'https://elsewhere.example' });

    // The digest that is no longer approved, not the one that is: there is none.
    // Without this entry the only trace of the withdrawal is the next check's
    // `digest-not-pinned`, which reads as an endpoint nobody ever approved.
    const withdrawals = (await dataSource.getRepository(ExternalEndpointEvent).find()).filter(
      (event) => event.kind === 'digest_unpinned',
    );
    expect(withdrawals.map((event) => event.evidenceDigest)).toEqual([DIGEST]);
    expect(withdrawals[0].reason).toContain('https://partner.example:8443');
    expect(withdrawals[0].reason).toContain('https://elsewhere.example');
  });

  it('re-points and keeps the approval in one write when the edit carries it (SUP-435)', async () => {
    const { endpoint } = await register();
    await service.pinDigest(endpoint.id, DIGEST);
    render.mockClear();

    // The production shape: an operator correcting a URL who knows which
    // deployment stays approved. Without the digest here the endpoint passes
    // through `digest-not-pinned` — out of service — until a second call pins it.
    const repointed = await service.update({
      id: endpoint.id,
      baseUrl: 'https://elsewhere.example',
      evidenceDigest: DIGEST_HEX,
    });

    expect(repointed.endpoint.baseUrl).toBe('https://elsewhere.example');
    expect(repointed.endpoint.pinnedEvidenceDigest).toBe(DIGEST);
    // The verdict still resets — the pin is an approval, not a verdict, and
    // nothing has attested the new URL yet.
    expect(repointed.endpoint.status).toBe('pending');
    expect(render).toHaveBeenCalledTimes(1);
    const kinds = (await dataSource.getRepository(ExternalEndpointEvent).find()).map((event) => event.kind);
    expect(kinds).not.toContain('digest_unpinned');
  });

  it('approves a new deployment from inside an edit, in the canonical spelling', async () => {
    const { endpoint } = await register();
    await service.pinDigest(endpoint.id, DIGEST);

    const approved = await service.update({ id: endpoint.id, evidenceDigest: NEW_DIGEST });

    expect(approved.endpoint.pinnedEvidenceDigest).toBe(NEW_DIGEST);
    const pins = (await dataSource.getRepository(ExternalEndpointEvent).find()).filter(
      (event) => event.kind === 'digest_pinned',
    );
    expect(pins.map((event) => event.evidenceDigest)).toEqual([DIGEST, NEW_DIGEST]);
  });

  it('re-sending the digest already approved approves nothing new', async () => {
    const { endpoint } = await register();
    await service.pinDigest(endpoint.id, DIGEST);

    await service.update({ id: endpoint.id, models: [model({ promptPer1mMicros: 1 })], evidenceDigest: DIGEST_HEX });

    const pins = (await dataSource.getRepository(ExternalEndpointEvent).find()).filter(
      (event) => event.kind === 'digest_pinned',
    );
    expect(pins).toHaveLength(1);
  });

  it('reads a stated null as saying nothing about the pin', async () => {
    const { endpoint } = await register();
    await service.pinDigest(endpoint.id, DIGEST);

    // What a GraphQL caller sends when it re-sends the endpoint's own
    // `pinnedEvidenceDigest` and there is none: the field is nullable, so the
    // value arrives as null rather than absent.
    const updated = await service.update({ id: endpoint.id, models: [model()], evidenceDigest: null });

    expect(updated.endpoint.pinnedEvidenceDigest).toBe(DIGEST);
  });

  it('refuses a digest it cannot read before it writes anything', async () => {
    const { endpoint } = await register();
    await service.pinDigest(endpoint.id, DIGEST);

    await expect(
      service.update({
        id: endpoint.id,
        baseUrl: 'https://elsewhere.example',
        models: [model({ promptPer1mMicros: 1 })],
        evidenceDigest: 'not a digest',
      }),
    ).rejects.toThrow(/sha256:<64 hex>/);

    // Nothing of the edit landed: an approval the parser refused must not leave
    // the endpoint re-pointed with its pin gone.
    const row = await dataSource.getRepository(ExternalEndpoint).findOneByOrFail({ id: endpoint.id });
    expect([row.baseUrl, row.pinnedEvidenceDigest]).toEqual(['https://partner.example:8443', DIGEST]);
    expect((await dataSource.getRepository(Model).findOneByOrFail({ id: model().id })).promptPer1mMicros).toBe(400_000);
  });

  it('re-pricing keeps the approval: a price does not change which deployment answers', async () => {
    const { endpoint } = await register();
    await service.pinDigest(endpoint.id, DIGEST);

    const repriced = await service.update({ id: endpoint.id, models: [model({ promptPer1mMicros: 1 })] });

    expect(repriced.endpoint.pinnedEvidenceDigest).toBe(DIGEST);
  });

  it('survives a boot reset: the pin is trust, not a verdict', async () => {
    const { endpoint } = await register();
    await service.pinDigest(endpoint.id, DIGEST);
    await dataSource.getRepository(ExternalEndpoint).update({ id: endpoint.id }, { status: 'verified' });

    await new ExternalEndpointStatusService(
      config(),
      dataSource,
      catalog,
      new ExternalEndpointHealth(),
      new RecordingOperatorAlerts().asService(),
    ).resetToPending();

    const row = await dataSource.getRepository(ExternalEndpoint).findOneByOrFail({ id: endpoint.id });
    expect(row.status).toBe('pending');
    expect(row.pinnedEvidenceDigest).toBe(DIGEST);
  });
});

describe('the trust list', () => {
  it('normalises on the way in, so one cloud is one row', async () => {
    const added = await service.addMeasurement(`0x${MEASUREMENT.toUpperCase()}`, '  Partner cloud  ', 'user-1');

    expect(added.measurement).toBe(MEASUREMENT);
    expect(added.note).toBe('Partner cloud');
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('refuses a repeat however it was spelled', async () => {
    await service.addMeasurement(MEASUREMENT, null, 'user-1');

    await expect(service.addMeasurement(`sha256:${MEASUREMENT}`, null, 'user-1')).rejects.toThrow(ConflictException);
    expect(await dataSource.getRepository(TrustedMeasurement).count()).toBe(1);
  });

  it('refuses something that is not a measurement', async () => {
    await expect(service.addMeasurement('not-a-measurement', null, null)).rejects.toThrow(BadRequestException);
  });

  it('refuses an evidence digest or certificate fingerprint it has seen, however it is spelled', async () => {
    // SUP-251: both are SHA-256 and pass the shape check, and the console copies
    // them as `sha256:<hex>` — but trusting one admits nothing, silently.
    const digestHex = 'd'.repeat(64);
    const leafHex = 'e'.repeat(64);
    const canonical = (hex: string) => `sha256/${Buffer.from(hex, 'hex').toString('base64url')}`;
    const view = await register();
    await dataSource
      .getRepository(ExternalEndpoint)
      .update(
        { id: view.endpoint.id },
        { evidenceDigestSeen: canonical(digestHex), pinnedCertFingerprint: canonical(leafHex) },
      );

    await expect(service.addMeasurement(`sha256:${digestHex}`, null, 'user-1')).rejects.toThrow(/an evidence digest/);
    await expect(service.addMeasurement(leafHex.toUpperCase(), null, 'user-1')).rejects.toThrow(
      /a certificate fingerprint/,
    );
    expect(await dataSource.getRepository(TrustedMeasurement).count()).toBe(0);
    // A measurement the router has seen as a measurement is still accepted.
    await expect(service.addMeasurement(MEASUREMENT, null, 'user-1')).resolves.toMatchObject({
      measurement: MEASUREMENT,
    });
  });

  it('rewrites the note, and a blank note clears it', async () => {
    const added = await service.addMeasurement(MEASUREMENT, 'first', 'user-1');

    expect((await service.updateMeasurementNote(added.id, 'second')).note).toBe('second');
    expect((await service.updateMeasurementNote(added.id, '   ')).note).toBeNull();
  });

  it('withdrawing re-renders, because the removal is the kill switch', async () => {
    const added = await service.addMeasurement(MEASUREMENT, null, 'user-1');
    render.mockClear();

    const removed = await service.removeMeasurement(added.id);

    expect(removed.measurement).toBe(MEASUREMENT);
    expect(await dataSource.getRepository(TrustedMeasurement).count()).toBe(0);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('is a 404 for an entry that is not there', async () => {
    await expect(service.removeMeasurement('missing')).rejects.toThrow(NotFoundException);
    await expect(service.updateMeasurementNote('missing', 'x')).rejects.toThrow(NotFoundException);
  });
});

describe('reads', () => {
  it('lists endpoints by name with their own models', async () => {
    await register({ name: 'zulu', models: [model({ id: 'partner/zulu:snp' })] });
    await register({ name: 'alpha', models: [model({ id: 'partner/alpha:snp' })] });

    const views = await service.list();

    expect(views.map((view) => view.endpoint.name)).toEqual(['alpha', 'zulu']);
    expect(views.map((view) => view.models.map((row) => row.id))).toEqual([
      ['partner/alpha:snp'],
      ['partner/zulu:snp'],
    ]);
  });

  it('returns every endpoint’s timeline newest first, bounded per endpoint', async () => {
    // One mutation per millisecond, stated rather than hoped for. `eventsFor`
    // orders `at DESC, id DESC`, `at` is epoch-millisecond and the id is a
    // `randomUUID()` — so within one millisecond there is no tie-break, and
    // three events written as fast as the test can write them routinely share
    // one. That made both halves of this assertion luck: the order of a tied
    // pair is the UUID's, and `take: 2` over a three-way tie drops an arbitrary
    // event rather than the oldest. CI lost the coin flip on SUP-527 with
    // `['key_rotated', 'disabled']`. Only `Date` is faked — the sqlite driver
    // and typeorm keep their real timers. The production ordering is a separate
    // defect (SUP-534); this test must not be what reports it.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-24T12:00:00.000Z'));
    const first = await register();
    const second = await register({ name: 'second', models: [model({ id: 'partner/second:snp' })] });
    vi.setSystemTime(new Date('2026-10-24T12:00:01.000Z'));
    await service.rotateKey(first.endpoint.id, 'sk-two');
    vi.setSystemTime(new Date('2026-10-24T12:00:02.000Z'));
    await service.setEnabled(first.endpoint.id, false);
    // Aged apart on purpose. The timeline is ordered by `at`, and all three
    // writes land in the same millisecond on a machine this fast — at which
    // point the order is the random tiebreak on a UUID primary key, and this
    // case passed or failed by luck. Sub-millisecond ordering is not something
    // the table promises, nor anything an operator could read off a screen, so
    // the fix belongs here rather than in a sequence column: the assertion is
    // about "newest first" and "bounded", so give it events whose ages differ.
    await age(first.endpoint.id, 'registered', 2_000);
    await age(first.endpoint.id, 'key_rotated', 1_000);

    const timelines = await service.eventsFor([first.endpoint.id, second.endpoint.id], 2);

    // One read for the page: the timeline is a field of `ExternalEndpoint`, so
    // the list screen asks for every endpoint's at once. `registered` is older
    // than both and falls outside the bound, which is the other half of the
    // claim.
    expect(timelines.get(first.endpoint.id)?.map((event) => event.kind)).toEqual(['disabled', 'key_rotated']);
    expect(timelines.get(second.endpoint.id)?.map((event) => event.kind)).toEqual(['registered']);
  });

  /** Moves one endpoint's event of a kind `ms` into the past. */
  async function age(externalEndpointId: string, kind: ExternalEndpointEventKind, ms: number): Promise<void> {
    await dataSource
      .getRepository(ExternalEndpointEvent)
      .update({ externalEndpointId, kind }, { at: new Date(Date.now() - ms) });
  }

  it('answers an id with no timeline with an empty one rather than an error', async () => {
    // An entry per id asked for, so a caller never has to tell "no events" from
    // "I forgot to ask".
    expect((await service.eventsFor(['missing'], 10)).get('missing')).toEqual([]);
    expect((await service.eventsFor([], 10)).size).toBe(0);
  });

  it('counts what each trusted measurement currently admits', async () => {
    const { endpoint } = await register();
    await verify(endpoint.id);
    const idle = await register({ name: 'idle', models: [model({ id: 'partner/idle:snp' })] });

    const usage = await service.measurementUsage();

    // Counted from the measurement each endpoint's last verdict saw — a
    // statement about the last check, not a promise about the next one. The
    // endpoint with no verdict counts towards nothing.
    expect(usage.get(MEASUREMENT)).toBe(1);
    expect(usage.size).toBe(1);
    expect(idle.endpoint.measurementSeen).toBeNull();
  });
});

describe('canonicalBaseUrl', () => {
  it('keeps scheme and authority and drops everything else', () => {
    expect(canonicalBaseUrl('https://host:8443/v1/?x=1#f')).toBe('https://host:8443');
    expect(canonicalBaseUrl('  https://host/v1  ')).toBe('https://host');
  });
});

/** Puts a live `verified` verdict on a row, the way the status poll would. */
async function verify(id: string): Promise<void> {
  await dataSource.getRepository(ExternalEndpoint).update(
    { id },
    {
      status: 'verified',
      measurementSeen: MEASUREMENT,
      pinnedCertFingerprint: 'sha256/leaf',
      lastCheckedAt: new Date(),
    },
  );
  await catalog.refresh();
}
