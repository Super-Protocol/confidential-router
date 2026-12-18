import { SESSION_DATA } from './fixtures';

/**
 * What the Overview and Models screens render: three endpoints in the three
 * publication states, the catalogue served from them, and a fresher bundle for
 * "Fetch fresh quote" to answer with.
 *
 * Every object carries `__typename`. Apollo asks for it on every operation and
 * `InMemoryCache` needs it to decide that `...EndpointEvidenceFields` applies to
 * an `Endpoint`; a fixture without it renders an endpoint with its fragment
 * fields silently missing, which looks like a UI bug and is not one.
 */

export const WORKSPACE_ID = SESSION_DATA.me.workspaces[0].id;

export const PUBLISHED_HOST = 'llama-33-70b.tee.swarm.cloud';
export const ROTATING_HOST = 'deepseek-v3.tee.swarm.cloud';
export const UNPUBLISHED_HOST = 'qwen25-72b.tee.swarm.cloud';

export const PUBLISHED_JWS = 'eyJhbGciOiJSUzI1NiJ9.eyJlbmRwb2ludCI6ImxsYW1hIn0.c2lnbmF0dXJlLW9uZQ';
export const ROTATING_JWS = 'eyJhbGciOiJSUzI1NiJ9.eyJlbmRwb2ludCI6ImRlZXBzZWVrIn0.c2lnbmF0dXJlLXR3bw';
export const REFRESHED_JWS = 'eyJhbGciOiJSUzI1NiJ9.eyJlbmRwb2ludCI6ImRlZXBzZWVrIn0.c2lnbmF0dXJlLWZyZXNo';

export const PUBLISHED_DIGEST = 'sha256/9Xk2fT1pQvA7BdE4rL0eQm3XkTpZ8vNc1YsWuHgJoAs';
export const ROTATING_DIGEST = 'sha256/Kd8sB4nR2wYvT6xQmL0aZc9Ef1JhUpGi3NrXoVeSbAo';

/**
 * The same two digests as the console shows and copies them: hex, the spelling
 * the gatekeeper prints and its config file records (SUP-115).
 */
/** The upstream's digest as the attestation dialog shows and copies it. */
export const UPSTREAM_DIGEST_HEX = '41de2c0789d1db062f4fac5098bd1a65cf447f52615291a2dcdad7a157926c0a';

export const PUBLISHED_DIGEST_HEX = 'sha256:f579367d3d6942f03b05d138acbd1e426dd7913a59f2f35cd58b16b87809a00b';
export const ROTATING_DIGEST_HEX = 'sha256:29df2c0789d1db062f4fac5098bd1a65cf447f52615291a2dcdad7a157926c0a';

function snapshot(overrides: Record<string, unknown>) {
  return {
    __typename: 'EvidenceSnapshot',
    id: 'snap-1',
    endpointId: 'ep-1',
    issuedAt: '2026-08-31T09:28:00.000Z',
    fetchedAt: '2026-08-31T09:28:12.000Z',
    quoteAgeSeconds: 12,
    quoteFormat: 'intel-tdx-quote-v5',
    // Every TEE label in the console is read from the root certificate of the
    // published chain (SUP-260), so it is the snapshot that carries one — an
    // endpoint has no declared label to fall back on.
    tee: 'Intel TDX (GCP)',
    evidenceDigest: PUBLISHED_DIGEST,
    evidenceDigestHex: PUBLISHED_DIGEST_HEX.slice('sha256:'.length),
    certFingerprint: 'sha256/PmQ7dR2xWvB9CkE5sM1fTnZ4aYh6UbLp0GjXoIeVwNs',
    certFingerprintHex: '3e643b751db15af07d0a4139b0cd5f4e767869887a51b2e9d068d7a08795c0db',
    containerImages: ['vllm-tdx@sha256:6b1f9c04'],
    jws: PUBLISHED_JWS,
    measurements: [
      { __typename: 'Measurement', name: 'MRTD', value: '91f4a27c8bd0e5137ac64e0b9d' },
      { __typename: 'Measurement', name: 'RTMR0', value: 'c3a71e05f9db2846bb1407f2ac' },
      { __typename: 'Measurement', name: 'GPU', value: 'H100 CC-mode driver quote 550.90' },
    ],
    chain: [
      {
        __typename: 'CertSummary',
        subject: `CN=${PUBLISHED_HOST}`,
        issuer: 'CN=swarm-pki-subroot',
        notAfter: '2026-11-29T00:00:00.000Z',
        fingerprint: 'sha256/OJ_Y8boMlSj9_dKFf9w8Si1muIFr6EAKgXCdgnEuwLA',
        fingerprintHex: '389fd8f1ba0c9528fdfdd2857fdc3c4a2d66b8816be8400a81709d82712ec0b0',
        isRoot: false,
      },
      {
        __typename: 'CertSummary',
        subject: 'CN=swarm-cloud-prod',
        issuer: 'CN=swarm-cloud-prod',
        notAfter: '2031-01-01T00:00:00.000Z',
        fingerprint: 'sha256/eN7J30KqI96yWxc5VLOpL5VPQYyBKAA2K3HhPBIBXgg',
        fingerprintHex: '78dec9df42aa23deb25b173954b3a92f954f418c812800362b71e13c12015e08',
        isRoot: true,
      },
    ],
    ...overrides,
  };
}

const ENDPOINTS = [
  {
    __typename: 'Endpoint',
    id: 'ep-1',
    name: 'Llama 3.3 70B',
    hostname: PUBLISHED_HOST,
    evidenceState: 'PUBLISHED',
    latestEvidence: snapshot({}),
    tokensRouted30d: 598_000_000,
  },
  {
    __typename: 'Endpoint',
    id: 'ep-2',
    name: 'DeepSeek-V3',
    hostname: ROTATING_HOST,
    evidenceState: 'STALE',
    latestEvidence: snapshot({
      id: 'snap-2',
      endpointId: 'ep-2',
      tee: 'AMD SEV-SNP (Azure)',
      quoteAgeSeconds: 740,
      evidenceDigest: ROTATING_DIGEST,
      evidenceDigestHex: ROTATING_DIGEST_HEX.slice('sha256:'.length),
      jws: ROTATING_JWS,
    }),
    tokensRouted30d: 340_000,
  },
  {
    __typename: 'Endpoint',
    id: 'ep-3',
    name: 'Qwen2.5 72B',
    hostname: UNPUBLISHED_HOST,
    evidenceState: 'NOT_PUBLISHED',
    latestEvidence: null,
    tokensRouted30d: 0,
  },
];

export const OVERVIEW_DATA = {
  activitySummary: {
    __typename: 'ActivitySummary',
    spendMicros: '149340000',
    requests: 10_900,
    promptTokens: 700_000_000,
    completionTokens: 80_300_000,
    coveredRequests: 10_900,
    coverableRequests: 10_900,
    evidenceCoverage: 1,
  },
  activitySeries: [1, 2, 9, 7, 5, 0, 0].map((weight, index) => ({
    __typename: 'ActivityPoint',
    bucket: `2026-08-${25 + index}T00:00:00.000Z`,
    spendMicros: String(weight * 1_000_000),
    requests: weight * 100,
    promptTokens: weight * 10_000,
    completionTokens: weight * 1000,
  })),
  endpoints: ENDPOINTS,
};

/**
 * The Models page's catalogue, as the API returns it.
 *
 * Every row carries `origin` / `available` / `externalUpstream` even though all
 * three are config models: a stub that leaves a field out does not fail, it
 * returns `undefined`, and a component that branches on it then renders the
 * wrong half silently (SUP-227 — an omitted `available` cost the invite-signup
 * card its snippet). `external-models.spec.ts` is where an EXTERNAL row is
 * exercised.
 *
 * **A field the query selects and this fixture omits is worse than silent.**
 * Apollo treats the result as incomplete and writes nothing to the cache, so the
 * screen never renders at all and every test that lands on `/models` fails
 * together — which is how `capabilities` and `pricing.audioPerSecond` took 11
 * tests down when the audio route added them to the query (SUP-1128). The
 * component specs passed throughout: their mocks are per-test. Adding a field to
 * `MODEL_CATALOGUE_QUERY` means adding it here.
 */
export const CATALOGUE_DATA = {
  models: [
    {
      __typename: 'Model',
      id: 'meta/llama-3.3-70b-instruct:tdx',
      slug: 'meta/llama-3.3-70b-instruct:tdx',
      name: 'Llama 3.3 70B Instruct',
      contextLength: 128_000,
      capabilities: ['CHAT', 'COMPLETIONS', 'TOOLS', 'STREAMING'],
      tee: 'Intel TDX (GCP)',
      origin: 'CONFIG',
      available: true,
      pricing: { __typename: 'Pricing', promptPer1m: '280000', completionPer1m: '420000', audioPerSecond: null },
      endpoint: ENDPOINTS[0],
      externalUpstream: null,
    },
    {
      __typename: 'Model',
      id: 'deepseek/deepseek-v3:tdx',
      slug: 'deepseek/deepseek-v3:tdx',
      name: 'DeepSeek-V3',
      contextLength: 64_000,
      capabilities: ['CHAT', 'COMPLETIONS', 'TOOLS', 'STREAMING'],
      tee: 'AMD SEV-SNP (Azure)',
      origin: 'CONFIG',
      available: true,
      pricing: { __typename: 'Pricing', promptPer1m: '310000', completionPer1m: '620000', audioPerSecond: null },
      endpoint: ENDPOINTS[1],
      externalUpstream: null,
    },
    {
      __typename: 'Model',
      id: 'alibaba/qwen2.5-72b-instruct:snp',
      slug: 'alibaba/qwen2.5-72b-instruct:snp',
      name: 'Qwen2.5 72B Instruct',
      contextLength: 128_000,
      capabilities: ['CHAT', 'COMPLETIONS', 'TOOLS', 'STREAMING'],
      // Its endpoint has published nothing, so no evidence names a TEE for it —
      // and there is no declared label to print instead (SUP-260).
      tee: null,
      origin: 'CONFIG',
      available: true,
      pricing: { __typename: 'Pricing', promptPer1m: '240000', completionPer1m: '360000', audioPerSecond: null },
      endpoint: ENDPOINTS[2],
      externalUpstream: null,
    },
  ],
};

/** An upstream in someone else's deployment, verified by this router (ADR-008). */
export const UPSTREAM_HOST = 'llama-33-70b.partner.example';

/** The speech-to-text model's public id, asserted in the browser (SUP-1128). */
export const TRANSCRIPTION_MODEL_ID = 'openai/whisper-large-v3-turbo:snp';

/**
 * The catalogue with an external row in it, for the one property a component
 * test cannot show as convincingly: both vocabularies rendered into the same
 * table by a real browser, each in its own cell.
 *
 * It carries the speech-to-text row for the same reason: a model metered per
 * second of audio has no context window and no per-token price, and the three
 * cells that go quiet plus the badge and the `Audio /sec` column that appear are
 * a layout claim a component test asserts but does not *show* (SUP-1128).
 */
export const MIXED_CATALOGUE_DATA = {
  models: [
    ...CATALOGUE_DATA.models,
    {
      __typename: 'Model',
      id: 'partner/llama-3.3-70b:snp',
      slug: 'partner/llama-3.3-70b:snp',
      name: 'Llama 3.3 70B (partner)',
      contextLength: 128_000,
      capabilities: ['CHAT', 'COMPLETIONS', 'TOOLS', 'STREAMING'],
      // Null, not a borrowed label: this router reads no evidence for another
      // deployment's hardware, and a measurement admits a cloud rather than
      // naming its silicon.
      tee: null,
      origin: 'EXTERNAL',
      available: true,
      pricing: { __typename: 'Pricing', promptPer1m: '400000', completionPer1m: '800000', audioPerSecond: null },
      endpoint: null,
      externalUpstream: {
        __typename: 'ExternalUpstream',
        id: 'ext-1',
        name: 'partner-cloud',
        hostname: UPSTREAM_HOST,
        status: 'VERIFIED_BY_THIS_ROUTER',
        lastCheckedAt: '2026-10-06T11:58:00.000Z',
        measurementSeen: 'a'.repeat(64),
        evidenceDigestSeen: 'sha256/Qd4sB7nR1wYvT9xQmL2aZc3Ef5JhUpGi7NrXoVeSbAo',
        evidenceDigestSeenHex: UPSTREAM_DIGEST_HEX,
      },
    },
    {
      __typename: 'Model',
      id: TRANSCRIPTION_MODEL_ID,
      slug: TRANSCRIPTION_MODEL_ID,
      name: 'Whisper large-v3-turbo',
      // No text window: the API reports `context_length: null` on `/v1/models`
      // and the console renders an em dash rather than a window of zero tokens.
      contextLength: 0,
      capabilities: ['TRANSCRIPTION'],
      tee: null,
      origin: 'EXTERNAL',
      available: true,
      // Micro-USD per *second* of audio, and nothing per million tokens: there
      // are no tokens on this route to price.
      pricing: { __typename: 'Pricing', promptPer1m: '0', completionPer1m: '0', audioPerSecond: '100' },
      endpoint: null,
      externalUpstream: {
        __typename: 'ExternalUpstream',
        id: 'ext-2',
        name: 'whisper-cloud',
        hostname: 'whisper-cloud.swarm.superprotocol.dev',
        status: 'VERIFIED_BY_THIS_ROUTER',
        lastCheckedAt: '2026-10-06T11:58:00.000Z',
        measurementSeen: 'b'.repeat(64),
        evidenceDigestSeen: 'sha256/Qd4sB7nR1wYvT9xQmL2aZc3Ef5JhUpGi7NrXoVeSbAo',
        evidenceDigestSeenHex: UPSTREAM_DIGEST_HEX,
      },
    },
  ],
};

/**
 * "Fetch fresh quote" is a re-poll: only the rotating endpoint has a newer
 * bundle waiting, and every other endpoint answers `null` — which is the
 * "nothing published" branch, not an error.
 */
/**
 * A week whose every generation was served by an external endpoint — the shape
 * of the production account in SUP-421. `coverableRequests` is 0, so there is no
 * coverage ratio to report, and the tile must say that instead of "0%".
 */
export const EXTERNAL_ONLY_OVERVIEW_DATA = {
  ...OVERVIEW_DATA,
  activitySummary: {
    ...OVERVIEW_DATA.activitySummary,
    spendMicros: '100738',
    requests: 34,
    coveredRequests: 0,
    coverableRequests: 0,
    evidenceCoverage: null,
  },
};

export const CONSOLE_OPERATIONS = {
  Overview: OVERVIEW_DATA,
  ModelCatalogue: CATALOGUE_DATA,
  RefreshEvidence: (variables: Record<string, unknown>) => ({
    refreshEvidence:
      variables.endpointId === 'ep-2'
        ? snapshot({
            id: 'snap-fresh',
            endpointId: 'ep-2',
            quoteAgeSeconds: 3,
            issuedAt: '2026-08-31T10:00:00.000Z',
            evidenceDigest: ROTATING_DIGEST,
            evidenceDigestHex: ROTATING_DIGEST_HEX.slice('sha256:'.length),
            jws: REFRESHED_JWS,
          })
        : null,
  }),
};

/** `CONSOLE_OPERATIONS` with the external-only week in place of the default. */
export const EXTERNAL_ONLY_CONSOLE_OPERATIONS = {
  ...CONSOLE_OPERATIONS,
  Overview: EXTERNAL_ONLY_OVERVIEW_DATA,
};
