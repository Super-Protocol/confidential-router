import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandEnvPlaceholders } from '@confidential-router/server-common';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { loadRouterConfig, MissingAuthSecretError, resolveConfigFile, serviceVersion } from './config.js';
import { RouterConfigSchema } from './config.schema.js';

const SECRET = 'a'.repeat(32);
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(here, '..', '..', '..', '..');

let dir: string;
let configFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cr-router-config-'));
  configFile = join(dir, 'router.yaml');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Points the loader at `configFile`, which the test may or may not create. */
function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { NODE_ENV: 'test', CR_API_CONFIG_FILE: configFile, ...overrides };
}

describe('loadRouterConfig', () => {
  it('boots with no config file and no environment variables', () => {
    const config = loadRouterConfig({ env: env() });

    expect(config.database).toMatchObject({ type: 'sqlite', file: 'data/router-api.sqlite', migrationsRun: true });
    expect(config.server.port).toBe(3000);
    expect(config.endpoints).toEqual([]);
    expect(config.models).toEqual([]);
  });

  it('mints an ephemeral auth secret outside production and says so', () => {
    const warnings: string[] = [];
    const config = loadRouterConfig({ env: env(), onWarning: (message) => warnings.push(message) });

    expect(config.auth.secret).toHaveLength(64);
    expect(warnings.some((warning) => warning.includes('ephemeral'))).toBe(true);
  });

  it('refuses to boot in production without an auth secret', () => {
    expect(() => loadRouterConfig({ env: { NODE_ENV: 'production', CR_API_CONFIG_FILE: configFile } })).toThrow(
      MissingAuthSecretError,
    );
  });

  it('accepts a production auth secret from the environment', () => {
    const config = loadRouterConfig({
      env: {
        NODE_ENV: 'production',
        CR_API_CONFIG_FILE: configFile,
        CR_API_AUTH__SECRET: SECRET,
        CR_API_AUTH__BASE_URL: 'https://console.example',
      },
    });
    expect(config.auth.secret).toBe(SECRET);
  });

  it('does not overwrite a secret supplied by the config file', () => {
    writeFileSync(configFile, `auth:\n  secret: ${SECRET}\n`, 'utf8');
    const warnings: string[] = [];

    const config = loadRouterConfig({ env: env(), onWarning: (message) => warnings.push(message) });

    expect(config.auth.secret).toBe(SECRET);
    expect(warnings.some((warning) => warning.includes('ephemeral'))).toBe(false);
  });

  it('lets an environment variable override the config file', () => {
    writeFileSync(configFile, 'server:\n  port: 3000\n', 'utf8');

    const config = loadRouterConfig({ env: env({ CR_API_SERVER__PORT: '4321' }) });

    expect(config.server.port).toBe(4321);
  });

  it('expands ${VAR} placeholders in the config file', () => {
    writeFileSync(configFile, 'database:\n  type: postgres\n  url: ${CR_TEST_DB_URL}\n', 'utf8');

    const config = loadRouterConfig({ env: env({ CR_TEST_DB_URL: 'postgres://user@host/db' }) });

    expect(config.database).toMatchObject({ type: 'postgres', url: 'postgres://user@host/db' });
  });

  it('turns PostgreSQL migrate-on-boot off by default', () => {
    const config = loadRouterConfig({
      env: env({ CR_API_DATABASE__TYPE: 'postgres', CR_API_DATABASE__URL: 'postgres://user@host/db' }),
    });
    expect(config.database.migrationsRun).toBe(false);
  });

  it('parses durations into milliseconds', () => {
    writeFileSync(configFile, 'evidence:\n  pollInterval: 90s\n', 'utf8');

    const config = loadRouterConfig({ env: env() });

    expect(config.evidence.pollInterval).toBe(90_000);
    expect(config.evidence.freshnessWindow).toBe(86_400_000);
  });

  it('rejects an out-of-range port', () => {
    expect(() => loadRouterConfig({ env: env({ CR_API_SERVER__PORT: '70000' }) })).toThrow(/server\.port/);
  });

  it('ignores the CR_API_* meta-variables instead of mapping them into the config', () => {
    // `CR_API_VERSION` used to become `version: "1.2.3"` and collide with the
    // config's own `version: 1`, failing the boot on a variable that has
    // nothing to do with the schema. `CR_API_CONFIG_FILE` landed as `configFile`.
    const config = loadRouterConfig({
      env: env({ CR_API_VERSION: '1.2.3' }),
    });

    expect(config.version).toBe(1);
    expect(config).not.toHaveProperty('configFile');
  });

  it('keeps CR_API_SECRETS_KEY out of the config tree entirely', () => {
    // The data key for stored upstream API keys (ADR-008 §6). The tree is what a
    // rendered ConfigMap and every validation error are made of, so the key must
    // never become part of it — and a `strictObject` would refuse to boot over an
    // unexpected `secretsKey` anyway. `secret-envelope.ts` reads the variable
    // directly and is the only thing that does.
    const config = loadRouterConfig({
      env: env({ CR_API_SECRETS_KEY: 'a'.repeat(43) }),
    });

    expect(config).not.toHaveProperty('secretsKey');
    expect(JSON.stringify(config)).not.toContain('a'.repeat(43));
  });

  it('rejects an unknown key rather than silently dropping it', () => {
    // The JSON Schema is `additionalProperties: false`; the runtime schema has
    // to agree, or `CR_API_SERVER__PROT=4000` leaves the port on its default.
    expect(() => loadRouterConfig({ env: env({ CR_API_SERVER__PROT: '4000' }) })).toThrow(/prot/i);
  });

  it('reads the bootstrap token from the environment', () => {
    const config = loadRouterConfig({ env: env({ CR_API_AUTH__BOOTSTRAP_TOKEN: 'b'.repeat(32) }) });

    expect(config.auth.bootstrapToken).toBe('b'.repeat(32));
    expect(config.auth.bootstrapEmail).toBe('admin@confidential-router.local');
  });

  it('reads a blank bootstrap token as unset rather than failing the boot', () => {
    // A Helm chart renders an unset optional value as an empty string. Refusing
    // to boot on that would make an optional feature mandatory to configure.
    expect(loadRouterConfig({ env: env({ CR_API_AUTH__BOOTSTRAP_TOKEN: '' }) }).auth.bootstrapToken).toBeUndefined();
    expect(loadRouterConfig({ env: env({ CR_API_AUTH__BOOTSTRAP_TOKEN: '   ' }) }).auth.bootstrapToken).toBeUndefined();
  });

  it('rejects a bootstrap token short enough to guess', () => {
    expect(() => loadRouterConfig({ env: env({ CR_API_AUTH__BOOTSTRAP_TOKEN: 'short' }) })).toThrow(
      /bootstrapToken.*16 characters/s,
    );
  });

  it('leaves the bootstrap token unset by default', () => {
    expect(loadRouterConfig({ env: env() }).auth.bootstrapToken).toBeUndefined();
  });

  it('accepts the mailer being switched off entirely', () => {
    // The one setting that lets a production deployment with no mail provider
    // boot at all; `console` is refused there and `resend` needs a key.
    const config = loadRouterConfig({
      env: {
        NODE_ENV: 'production',
        CR_API_CONFIG_FILE: configFile,
        CR_API_AUTH__SECRET: SECRET,
        CR_API_AUTH__MAGIC_LINK__MAILER: 'none',
      },
    });

    expect(config.auth.magicLink.mailer).toBe('none');
  });

  it('warns when no models are configured', () => {
    const warnings: string[] = [];
    loadRouterConfig({ env: env(), onWarning: (message) => warnings.push(message) });
    expect(warnings.some((warning) => warning.includes('No models'))).toBe(true);
  });
});

describe('serviceVersion', () => {
  it('reads CR_API_VERSION, which is deliberately not part of the config tree', () => {
    expect(serviceVersion({ CR_API_VERSION: '1.2.3' })).toBe('1.2.3');
  });

  it('falls back to 0.0.0 when unset', () => {
    expect(serviceVersion({})).toBe('0.0.0');
  });
});

describe('resolveConfigFile', () => {
  it('honours CR_API_CONFIG_FILE verbatim', () => {
    expect(resolveConfigFile({ CR_API_CONFIG_FILE: '/etc/router.yaml' }, [])).toBe('/etc/router.yaml');
  });

  it('prefers conf/router.yaml under the working directory', () => {
    mkdirSync(join(dir, 'conf'), { recursive: true });
    writeFileSync(join(dir, 'conf', 'router.yaml'), 'server: {}\n', 'utf8');

    expect(resolveConfigFile({}, ['node', '/opt/app/main.js'], dir)).toBe(join(dir, 'conf', 'router.yaml'));
  });

  it('falls back to conf/router.yaml beside the running bundle', () => {
    const bundleDir = join(dir, 'dist');
    mkdirSync(join(bundleDir, 'conf'), { recursive: true });
    writeFileSync(join(bundleDir, 'conf', 'router.yaml'), 'server: {}\n', 'utf8');

    // The working directory has no conf/router.yaml, so the second candidate wins.
    expect(resolveConfigFile({}, ['node', join(bundleDir, 'main.js')], dir)).toBe(
      join(bundleDir, 'conf', 'router.yaml'),
    );
  });
});

describe('the committed development seed', () => {
  /**
   * `conf/router.dev-seed.yaml` is what a developer boots the console against,
   * and `catalog.service.spec.ts` projects it into the catalogue. It has to load
   * through the same schema as any other config file.
   */
  it('loads through the runtime schema', async () => {
    const { readFileSync } = await import('node:fs');
    const raw = readFileSync(join(REPO_ROOT, 'apps/router-api/conf/router.dev-seed.yaml'), 'utf8');
    // As the loader does: placeholders are expanded before the schema sees them.
    const seed = expandEnvPlaceholders(parseYaml(raw) as object, {});

    const result = RouterConfigSchema.safeParse({ ...seed, auth: { secret: SECRET } });

    expect(result.success ? null : result.error.issues).toBeNull();
    expect(result.success && result.data.models).toHaveLength(8);
    expect(result.success && result.data.endpoints).toHaveLength(3);
  });

  /**
   * The placeholders are what let one file serve a laptop and the compose demo
   * stack; the defaults are what keep `nx serve` working with neither set.
   */
  it('points at the compose services when the demo variables are set', async () => {
    const { readFileSync } = await import('node:fs');
    const raw = readFileSync(join(REPO_ROOT, 'apps/router-api/conf/router.dev-seed.yaml'), 'utf8');
    const seed = expandEnvPlaceholders(parseYaml(raw) as object, {
      CR_DEMO_LITELLM_URL: 'http://mock-litellm:4000',
      CR_DEMO_EVIDENCE_BASE: 'http://evidence-publisher:8081',
    });

    const config = RouterConfigSchema.parse({ ...seed, auth: { secret: SECRET } });

    expect(config.backends.litellm.baseUrl).toBe('http://mock-litellm:4000');
    expect(config.endpoints.map((endpoint) => endpoint.evidenceUrl)).toEqual([
      'http://evidence-publisher:8081/llama-33-70b/.well-known/swarm-evidence',
      'http://evidence-publisher:8081/qwen25-72b/.well-known/swarm-evidence',
      'http://evidence-publisher:8081/deepseek-v3/.well-known/swarm-evidence',
    ]);
  });
});

describe('the committed development config', () => {
  /**
   * `conf/router.yaml` says of itself that everything in it is also the schema
   * default, so deleting the file changes nothing — it exists to show the shape.
   * Nothing held it to either half of that, and the chat section was missing from
   * it entirely while ADR-007 §5 pointed readers at it (SUP-185). Two assertions,
   * because they catch different mistakes: a value that contradicts its default,
   * and a documented section that is simply not there.
   */
  function committedConfig(): { raw: object; parsed: ReturnType<typeof RouterConfigSchema.parse> } {
    const raw = expandEnvPlaceholders(
      parseYaml(readFileSync(join(REPO_ROOT, 'apps/router-api/conf/router.yaml'), 'utf8')) as object,
      {},
    );
    return {
      raw,
      parsed: RouterConfigSchema.parse({ ...raw, auth: { ...(raw as { auth?: object }).auth, secret: SECRET } }),
    };
  }

  it('contradicts no schema default, so deleting the file really would change nothing', () => {
    const { parsed } = committedConfig();
    const defaults = RouterConfigSchema.parse({ auth: { secret: SECRET } });

    // Only the sections the file spells out: it does not restate the whole
    // schema, and the ones it omits are not what this guards.
    expect(parsed.chat).toEqual(defaults.chat);
    expect(parsed.rateLimits).toEqual(defaults.rateLimits);
    expect(parsed.graphql).toEqual(defaults.graphql);
  });

  it('actually spells out the sections the ADRs send readers to it for', () => {
    /*
     * The one the parity check above cannot make: `chat` carries a schema
     * prefault, so an absent block parses to the defaults just as a present one
     * does. Only the raw document can say whether the shape is on show.
     */
    const { raw } = committedConfig();

    expect(Object.keys(raw as Record<string, unknown>)).toEqual(
      expect.arrayContaining(['server', 'database', 'backends', 'rateLimits', 'auth', 'chat', 'gatekeeper']),
    );
    expect(Object.keys((raw as { chat: Record<string, unknown> }).chat)).toEqual(
      expect.arrayContaining(['enabled', 'maxMessageChars', 'maxThreads', 'maxMessagesPerThread', 'credentialTtl']),
    );
  });
});

describe('the console chat section', () => {
  it('is on by default, with limits that make it a demo surface rather than storage', () => {
    const config = RouterConfigSchema.parse({ auth: { secret: SECRET } });

    expect(config.chat).toEqual({
      enabled: true,
      maxMessageChars: 8_000,
      maxThreads: 50,
      maxMessagesPerThread: 200,
      credentialTtl: 7_200_000,
    });
  });

  it('parses credentialTtl as a duration, like every other window', () => {
    writeFileSync(configFile, 'chat:\n  credentialTtl: 45m\n  maxThreads: 5\n', 'utf8');

    const config = loadRouterConfig({ env: env() });

    expect(config.chat.credentialTtl).toBe(2_700_000);
    expect(config.chat.maxThreads).toBe(5);
  });

  it('can be switched off entirely', () => {
    expect(loadRouterConfig({ env: env({ CR_API_CHAT__ENABLED: 'false' }) }).chat.enabled).toBe(false);
  });
});

describe('the top-up bounds', () => {
  it('defaults to $5 and $10 000', () => {
    const config = RouterConfigSchema.parse({ auth: { secret: SECRET } });

    expect(config.billing.minTopUpMicros).toBe(5_000_000);
    expect(config.billing.maxTopUpMicros).toBe(10_000_000_000);
  });

  /** A ceiling under the floor leaves no amount a top-up may be, so it is a boot error. */
  it('refuses a maximum below the minimum', () => {
    const result = RouterConfigSchema.safeParse({
      auth: { secret: SECRET },
      billing: { minTopUpMicros: 5_000_000, maxTopUpMicros: 1_000_000 },
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0].path).toEqual(['billing', 'maxTopUpMicros']);
  });
});

describe('the stream keep-alive delay', () => {
  it('defaults to 15s, under the 60s an nginx or OpenResty ingress waits', () => {
    const config = RouterConfigSchema.parse({ auth: { secret: SECRET } });

    expect(config.server.streamKeepAliveAfter).toBe(15_000);
  });

  /**
   * SUP-449: `durationMs` is only `nonnegative`, and the two values under a
   * second are each their own bug — `0s` turns the heartbeat into a write loop
   * per concurrent stream, and any sub-second delay opens the event stream
   * before the backend could plausibly have answered, which costs *every*
   * streamed failure its status code and a `429` its `Retry-After`.
   */
  it('refuses a delay under a second', () => {
    for (const bad of ['0s', '0ms', '999ms']) {
      const result = RouterConfigSchema.safeParse({ auth: { secret: SECRET }, server: { streamKeepAliveAfter: bad } });

      expect(result.success, bad).toBe(false);
      expect(result.error?.issues[0].path).toEqual(['server', 'streamKeepAliveAfter']);
    }
  });

  it('accepts a second and anything above it', () => {
    const config = RouterConfigSchema.parse({ auth: { secret: SECRET }, server: { streamKeepAliveAfter: '1s' } });

    expect(config.server.streamKeepAliveAfter).toBe(1_000);
  });
});

/**
 * SUP-1143: the transcription route is synchronous, so the leg's
 * `connectTimeout + readTimeout` bounded a whole decode and became a duration
 * ceiling nobody declared. These three numbers are the declared one.
 */
describe('the transcription section', () => {
  it('defaults to five minutes of audio at a declared real-time factor of one', () => {
    const config = RouterConfigSchema.parse({ auth: { secret: SECRET } });

    expect(config.transcription).toEqual({ maxAudioSeconds: 300, realTimeFactor: 1, startupAllowance: 30_000 });
  });

  it('accepts a deployment that has measured its own upstream', () => {
    const config = RouterConfigSchema.parse({
      auth: { secret: SECRET },
      transcription: { maxAudioSeconds: 900, realTimeFactor: 0.6, startupAllowance: '20s' },
    });

    expect(config.transcription).toEqual({ maxAudioSeconds: 900, realTimeFactor: 0.6, startupAllowance: 20_000 });
  });

  /**
   * The three together are a promise about how long one HTTP request may hang,
   * and every hop in front of this process has a read timeout of its own. A
   * deployment that promises more than an hour has configured a proxy timeout
   * instead of a transcript, and should hear so at boot rather than from a caller.
   */
  it('refuses a promise no ingress would hold open', () => {
    const result = RouterConfigSchema.safeParse({
      auth: { secret: SECRET },
      transcription: { maxAudioSeconds: 7_200, realTimeFactor: 1 },
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0].path).toEqual(['transcription', 'maxAudioSeconds']);
    expect(result.error?.issues[0].message).toMatch(/7230s/);
  });

  it('refuses a real-time factor of zero, which would derive no deadline at all', () => {
    const result = RouterConfigSchema.safeParse({
      auth: { secret: SECRET },
      transcription: { realTimeFactor: 0 },
    });

    expect(result.success).toBe(false);
  });
});

describe('the external-endpoint sidecar section', () => {
  it('defaults to a 10-minute re-attestation and a 5-second status poll', () => {
    const config = RouterConfigSchema.parse({ auth: { secret: SECRET } });

    expect(config.externalEndpoints.reattestInterval).toBe(600_000);
    expect(config.externalEndpoints.statusPollInterval).toBe(5_000);
    expect(config.externalEndpoints.adminListen).toBe('127.0.0.1:9465');
  });

  it('defaults the outage thresholds to three failed checks or a quarter of an hour', () => {
    const config = RouterConfigSchema.parse({ auth: { secret: SECRET } });

    // Three checks against a 10-minute re-attestation is about half an hour of a
    // model refusing every request; the duration threshold catches the case where
    // the checking itself stopped and nothing is being counted (SUP-517).
    expect(config.externalEndpoints.outage).toEqual({ afterFailures: 3, afterNoSuccess: 900_000 });
  });

  it('lets an operator loosen, tighten or switch off either threshold', () => {
    const config = RouterConfigSchema.parse({
      auth: { secret: SECRET },
      externalEndpoints: { outage: { afterFailures: '0', afterNoSuccess: '2h' } },
    });

    expect(config.externalEndpoints.outage).toEqual({ afterFailures: 0, afterNoSuccess: 7_200_000 });
    expect(
      RouterConfigSchema.safeParse({
        auth: { secret: SECRET },
        externalEndpoints: { outage: { afterFailures: -1 } },
      }).success,
    ).toBe(false);
  });

  it('defaults the relayed-evidence windows to an hourly refresh and a six-hour alert (SUP-615)', () => {
    const config = RouterConfigSchema.parse({ auth: { secret: SECRET } });

    // An hour of refresh against the 24 hours at which every verifier rejects a
    // bundle leaves 23 attempts' headroom; six hours of silence is five failed
    // refreshes, which no longer reads as one bad fetch.
    expect(config.externalEndpoints.evidenceRefreshAfter).toBe(3_600_000);
    expect(config.externalEndpoints.evidenceStaleAfter).toBe(21_600_000);
  });

  it('refuses a staleness alert that could only fire on an already-locked console', () => {
    for (const evidenceStaleAfter of ['24h', '48h']) {
      const result = RouterConfigSchema.safeParse({
        auth: { secret: SECRET },
        externalEndpoints: { evidenceStaleAfter },
      });

      expect(result.success, evidenceStaleAfter).toBe(false);
      expect(result.error?.issues[0].path).toEqual(['externalEndpoints', 'evidenceStaleAfter']);
    }
  });

  it('refuses a staleness alert that fires before the refresh it is waiting on', () => {
    const result = RouterConfigSchema.safeParse({
      auth: { secret: SECRET },
      externalEndpoints: { evidenceRefreshAfter: '2h', evidenceStaleAfter: '1h' },
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0].path).toEqual(['externalEndpoints', 'evidenceStaleAfter']);
  });

  it('lets an operator switch the staleness alert off', () => {
    const config = RouterConfigSchema.parse({
      auth: { secret: SECRET },
      externalEndpoints: { evidenceStaleAfter: '0s' },
    });

    expect(config.externalEndpoints.evidenceStaleAfter).toBe(0);
  });

  it('accepts the whole of the range Denis ruled on, and nothing outside it', () => {
    // Ruling 6: 10 minutes by default, bounded to [1m, 1h]. The upper bound is
    // the point of the range — "hourly" was the acceptable worst case, so a
    // longer interval is a boot error rather than a preference.
    for (const reattestInterval of ['1m', '10m', '1h']) {
      expect(
        RouterConfigSchema.safeParse({ auth: { secret: SECRET }, externalEndpoints: { reattestInterval } }).success,
      ).toBe(true);
    }

    for (const reattestInterval of ['30s', '1h1m', '24h']) {
      const result = RouterConfigSchema.safeParse({
        auth: { secret: SECRET },
        externalEndpoints: { reattestInterval },
      });

      expect(result.success).toBe(false);
      expect(result.error?.issues[0].path).toEqual(['externalEndpoints', 'reattestInterval']);
    }
  });

  it('refuses an admin listener that is not local', () => {
    // The admin API answers with verdicts and local-only is the whole of its
    // access control, so a routable address is refused at boot rather than bound.
    for (const adminListen of ['0.0.0.0:9465', 'sidecar.svc.cluster.local:9465', '10.0.0.5:9465']) {
      expect(
        RouterConfigSchema.safeParse({ auth: { secret: SECRET }, externalEndpoints: { adminListen } }).success,
      ).toBe(false);
    }

    for (const adminListen of ['127.0.0.1:9465', 'localhost:9465', '[::1]:9465', 'unix:/run/gk/admin.sock']) {
      expect(
        RouterConfigSchema.safeParse({ auth: { secret: SECRET }, externalEndpoints: { adminListen } }).success,
      ).toBe(true);
    }
  });

  it('refuses a listener window in the privileged range', () => {
    const result = RouterConfigSchema.safeParse({
      auth: { secret: SECRET },
      externalEndpoints: { listenPortBase: 80 },
    });

    expect(result.success).toBe(false);
  });

  it('rejects a typo in the section rather than ignoring it', () => {
    expect(
      RouterConfigSchema.safeParse({ auth: { secret: SECRET }, externalEndpoints: { reattestInverval: '10m' } })
        .success,
    ).toBe(false);
  });
});

describe('the alert section', () => {
  it('is on by default with nobody named, so the recipients come from the admin list', () => {
    const config = RouterConfigSchema.parse({ auth: { secret: SECRET } });

    // The default that makes the channel work on the deployment already running:
    // a new deploy parameter would be unset exactly where the outage happens
    // (SUP-535).
    expect(config.alerts).toEqual({ email: true, emails: [], minInterval: 900_000 });
  });

  it('takes a comma-separated list from the environment, the way the admin list does', () => {
    const config = RouterConfigSchema.parse({
      auth: { secret: SECRET },
      alerts: { emails: 'oncall@example.test, second@example.test' },
    });

    expect(config.alerts.emails).toEqual(['oncall@example.test', 'second@example.test']);
  });

  it('refuses a recipient that is not an address, at boot rather than at the first outage', () => {
    const result = RouterConfigSchema.safeParse({
      auth: { secret: SECRET },
      alerts: { emails: 'not-an-address' },
    });

    // A silent non-delivery is the failure mode this whole section exists to
    // remove, so a typo has to be a boot error and not a surprise six weeks on.
    expect(result.success).toBe(false);
  });
});

describe('the committed example configuration', () => {
  /**
   * `schemas/router-config.schema.json` is the contract; this schema is its
   * runtime mirror. Parsing the same example both validate against is what keeps
   * the two from drifting apart unnoticed.
   */
  it('satisfies the runtime schema as well as the JSON Schema', async () => {
    const { readFileSync } = await import('node:fs');
    const raw = readFileSync(join(REPO_ROOT, 'schemas/examples/router-config.example.yaml'), 'utf8');
    const expanded = raw.replace(/\$\{[A-Z0-9_]+\}/g, 'x'.repeat(40));

    const result = RouterConfigSchema.safeParse(parseYaml(expanded));

    expect(result.success ? null : result.error.issues).toBeNull();
  });
});
