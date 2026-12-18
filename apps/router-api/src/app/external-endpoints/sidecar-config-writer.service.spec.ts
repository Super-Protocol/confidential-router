import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ConfigType } from '@nestjs/config';
import type { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDataSource, seedExternalEndpoint, seedTrustedMeasurement } from '../../../test/seed.js';
import type { routerConfig } from '../config.js';
import { RouterConfigSchema } from '../config.schema.js';
import { ExternalEndpoint } from '../db/entities/external-endpoint.entity.js';
import { SidecarConfigWriterService } from './sidecar-config-writer.service.js';

const MEASUREMENT = 'a'.repeat(64);

let dataSource: DataSource;
let dir: string;
let configFile: string;

beforeEach(async () => {
  dataSource = await createTestDataSource();
  dir = mkdtempSync(join(tmpdir(), 'cr-sidecar-'));
  configFile = join(dir, 'nested', 'gatekeeper', 'config.yaml');
});

afterEach(async () => {
  await dataSource.destroy();
  rmSync(dir, { recursive: true, force: true });
});

function writer(overrides: Record<string, unknown> = {}): SidecarConfigWriterService {
  const config = RouterConfigSchema.parse({
    auth: { secret: 'a'.repeat(32) },
    externalEndpoints: { configFile, adminListen: '127.0.0.1:9465', reattestInterval: '10m' },
    ...overrides,
  }) as ConfigType<typeof routerConfig>;
  return new SidecarConfigWriterService(config, dataSource);
}

describe('render', () => {
  it('writes the file on the first pass, creating the directory the volume mounts at', async () => {
    const endpoint = await seedExternalEndpoint(dataSource, { status: 'pending' });
    await seedTrustedMeasurement(dataSource, MEASUREMENT);

    const result = await writer().render();

    expect(result).toEqual({ changed: true, endpoints: 1, trustedMeasurements: 1 });
    const rendered = readFileSync(configFile, 'utf8');
    expect(rendered).toContain(`name: ${endpoint.name}`);
    expect(rendered).toContain(MEASUREMENT);
  });

  /**
   * SUP-1143: the sidecar must outlast the gateway, or the gateway's own
   * deadline never fires. The rendered figure is the worst case the gateway
   * allows for a transcription — `startupAllowance + maxAudioSeconds ×
   * realTimeFactor`, floored at the leg's own timeout — so retuning the
   * transcription section retunes the hop in front of the upstream with it,
   * rather than leaving the sidecar's five-minute default to cap the route.
   */
  it('renders a response-header deadline derived from this router’s transcription settings', async () => {
    await seedExternalEndpoint(dataSource);

    await writer({ transcription: { maxAudioSeconds: 900, realTimeFactor: 2, startupAllowance: '60s' } }).render();

    // 60 s + 900 × 2 = 1860 s, well past the sidecar's own 5 m default.
    expect(readFileSync(configFile, 'utf8')).toContain('responseHeaderTimeout: 31m');
  });

  it('never renders one shorter than the leg the gateway waits on', async () => {
    // A deployment that transcribes almost nothing still has the egress leg's
    // own patience to honour: the sidecar giving up first would turn a slow
    // chat completion into a `502` as well.
    await seedExternalEndpoint(dataSource);

    await writer({
      transcription: { maxAudioSeconds: 1, realTimeFactor: 0.1, startupAllowance: '1s' },
      externalEndpoints: { configFile, adminListen: '127.0.0.1:9465', connectTimeout: '5s', readTimeout: '120s' },
    }).render();

    expect(readFileSync(configFile, 'utf8')).toContain('responseHeaderTimeout: 125s');
  });

  it('renders a pending endpoint, because that is how it stops being pending', async () => {
    // A row only reaches `verified` by the sidecar attesting it, which it can only
    // do once the endpoint is in its config. Waiting for a verdict before
    // rendering would be a deadlock.
    await seedExternalEndpoint(dataSource, { status: 'pending' });

    await writer().render();

    expect(readFileSync(configFile, 'utf8')).toContain('trust: measurement-and-digest');
  });

  it('leaves a disabled endpoint out entirely', async () => {
    // Not rendered-and-stopped: an endpoint the sidecar has never heard of cannot
    // be reached by a stale verdict.
    const disabled = await seedExternalEndpoint(dataSource, { enabled: false });

    const result = await writer().render();

    expect(result.endpoints).toBe(0);
    expect(readFileSync(configFile, 'utf8')).not.toContain(disabled.name);
  });

  it('does not rewrite the file when nothing changed', async () => {
    // The sidecar reloads on a change and a reload force-re-attests every
    // surviving endpoint, so an idle render must be a no-op.
    await seedExternalEndpoint(dataSource);
    const service = writer();

    await expect(service.render()).resolves.toMatchObject({ changed: true });
    await expect(service.render()).resolves.toMatchObject({ changed: false });
  });

  it('rewrites the file when the trust list changes', async () => {
    await seedExternalEndpoint(dataSource);
    const service = writer();
    await service.render();

    await seedTrustedMeasurement(dataSource, MEASUREMENT);

    await expect(service.render()).resolves.toMatchObject({ changed: true });
    expect(readFileSync(configFile, 'utf8')).toContain(MEASUREMENT);
  });

  it('is not disturbed by a status poll ticking lastCheckedAt', async () => {
    // Verdict columns are not part of the sidecar's config, so projecting one
    // must not look like a mutation and trigger a reload.
    const endpoint = await seedExternalEndpoint(dataSource);
    const service = writer();
    await service.render();

    await dataSource
      .getRepository(ExternalEndpoint)
      .update({ id: endpoint.id }, { status: 'verified', lastCheckedAt: new Date(), updatedAt: new Date() });

    await expect(service.render()).resolves.toMatchObject({ changed: false });
  });

  it('replaces the file by rename, leaving no temporary behind', async () => {
    await seedExternalEndpoint(dataSource);

    await writer().render();

    const directory = join(dir, 'nested', 'gatekeeper');
    expect(readdirSync(directory)).toEqual(['config.yaml']);
  });

  it('overwrites whatever a previous version of this code left at the path', async () => {
    mkdirSync(dirname(configFile), { recursive: true });
    writeFileSync(configFile, 'version: 1\n# stale\n', 'utf8');
    await seedExternalEndpoint(dataSource);

    await expect(writer().render()).resolves.toMatchObject({ changed: true });
    expect(readFileSync(configFile, 'utf8')).not.toContain('stale');
  });

  it('renders an empty config on a deployment with no external endpoints', async () => {
    // Every deployment boots this, including the ones that never register one.
    const result = await writer().render();

    expect(result).toEqual({ changed: true, endpoints: 0, trustedMeasurements: 0 });
    expect(readFileSync(configFile, 'utf8')).toContain('endpoints: []');
  });
});

describe('onApplicationBootstrap', () => {
  it('renders at boot, so a restart hands the sidecar the database as it stands', async () => {
    await seedExternalEndpoint(dataSource);

    await writer().onApplicationBootstrap();

    expect(readFileSync(configFile, 'utf8')).toContain('trust: measurement-and-digest');
  });

  it('does not stop the service booting when the render fails', async () => {
    // With no file the sidecar serves nothing, which is the fail-closed state
    // anyway; refusing to boot would turn a misconfigured path into an outage of
    // the whole API, including the console that would explain it.
    await seedExternalEndpoint(dataSource);
    // A regular file where the config's directory should be, so `mkdir` cannot
    // succeed and nor can anything after it.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, '', 'utf8');
    const config = RouterConfigSchema.parse({
      auth: { secret: 'a'.repeat(32) },
      externalEndpoints: { configFile: join(blocker, 'config.yaml'), adminListen: '127.0.0.1:9465' },
    }) as ConfigType<typeof routerConfig>;
    const service = new SidecarConfigWriterService(config, dataSource);

    await expect(service.render()).rejects.toThrow();
    await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
  });
});
