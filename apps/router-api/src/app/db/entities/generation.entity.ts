import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, type Relation } from 'typeorm';
import { bigIntColumn, bigIntZeroColumn, idColumn, timestampColumn } from '../columns.js';
import { ApiKey } from './api-key.entity.js';
import { EvidenceSnapshot } from './evidence-snapshot.entity.js';
import { Model } from './model.entity.js';
import { Workspace } from './workspace.entity.js';

/**
 * The life of one metered request.
 *
 * `pending` is the row as it exists *while* the request is in flight: written
 * at admission, before anything is forwarded, and replaced by one of the three
 * terminal values when the gateway closes it. It is what makes a request that
 * the router never got to close — the process was restarted under it, the pod
 * was evicted, the edge answered the client 502 and tore the socket down —
 * visible at all instead of absent (SUP-423). `IncompleteGenerationSweeper`
 * closes a row left pending past `metering.incompleteAfter` as
 * `error` / `no_response`.
 */
export type GenerationStatus = 'pending' | 'ok' | 'error' | 'aborted';

/**
 * Every value `generations.client` may hold, as a **closed set** (SUP-466).
 *
 * Extended by pull request and never by passthrough: the point of a closed set is
 * that `client` is a breakdown with a dozen rows rather than one row per editor
 * build. The derivation — and the reason the raw `User-Agent` is not here — lives
 * in `client-dimension.ts`; `other` is the only label that mapping does not read
 * off the wire.
 *
 * An array with the union derived from it, rather than a union with an array
 * beside it, because the two have to agree with the enum in
 * `schemas/analytics-taxonomy.json` and a label the array omitted would be
 * dropped from `first_request_sent` with only a log line to say so. One
 * declaration cannot drift from itself.
 */
export const GENERATION_CLIENTS = [
  'vscode-chat',
  'cline',
  'roo',
  'continue',
  'cursor',
  'claude-code',
  'openai-python',
  'openai-node',
  'litellm',
  'langchain',
  'curl',
  'other',
] as const;

export type GenerationClient = (typeof GENERATION_CLIENTS)[number];

/**
 * One metered request, written in two phases.
 *
 * The row is inserted when the request is admitted (`status: 'pending'`) and
 * updated when it ends. Before SUP-423 it was inserted only at the end, which
 * meant any request the router did not live to finish left no trace at all: the
 * account that paid for sixty seconds of a failed stream had nothing in Logs to
 * point at. The insert costs one write on the hot path and buys the invariant
 * that an admitted request is always visible to the workspace that made it.
 *
 * **No prompt or completion content, ever** — the router
 * forwards bodies to LiteLLM and never inspects or persists them
 * (`docs/threat-model.md`). `invariants.spec.ts` walks this entity's metadata
 * and fails the build if a column capable of holding message text is added —
 * by type, by length, or by name.
 */
@Entity({ name: 'generations' })
@Index('IDX_generations_workspaceId_createdAt', ['workspaceId', 'createdAt'])
/*
 * The retention sweep's holder lookup, one index per way a generation names its
 * publication (SUP-498, sized in SUP-525).
 *
 * `EvidenceRetentionService.windowDaysOf` asks "which accounts hold this
 * publication" once per 500-id batch, and neither of its predicates can use the
 * two `workspaceId` indexes above — so without these it sequentially scans
 * `generations`, the fastest-growing table in the schema, several times a pass.
 * With an `archiveEvidence` opt-out anywhere on the deployment the candidate
 * range is the whole unstripped table and that happens on every pass, for good:
 * every row inside an opted-in holder's open window stays a candidate.
 */
@Index('IDX_generations_evidenceSnapshotId', ['evidenceSnapshotId'])
@Index('IDX_generations_externalEndpointId_evidenceDigest', ['externalEndpointId', 'evidenceDigest'])
/**
 * The sweeper's predicate, and nothing else: `status = 'pending' AND createdAt <
 * cutoff`.
 *
 * Partial on purpose. The rows it has to find are a vanishing fraction of the
 * table — a handful at any moment, none at all most of the time — so an index
 * over the whole of `createdAt` would be paid for on every insert to answer a
 * question about almost no rows. Without it each replica sequentially scans the
 * fastest-growing table in the schema once a minute, forever; `generations` is
 * small today and `CREATE INDEX` here only ever gets more awkward, which is the
 * argument for adding it in the same change that adds the query.
 */
@Index('IDX_generations_pending', ['createdAt'], { where: "status = 'pending'" })
export class Generation {
  /** `gen-<ulid>`; also the `id` of the OpenAI-shaped response. */
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id!: string;

  @Index('IDX_generations_workspaceId')
  @Column(idColumn())
  workspaceId!: string;

  /** Nulled rather than cascaded when a key is deleted: the meter survives it. */
  @Column(idColumn({ nullable: true }))
  apiKeyId!: string | null;

  @Column({ type: 'varchar', length: 255 })
  modelId!: string;

  /**
   * One of this deployment's own endpoints, or null when the request left the
   * cluster space through the egress leg.
   *
   * Nullable since ADR-008 §6's egress leg landed, and deliberately *not*
   * backfilled with the external endpoint's id: `endpoints` and
   * `external_endpoints` are separate namespaces on purpose, and the endpoint
   * totals the console computes from this column are about hosts this router
   * publishes evidence for.
   */
  @Column(idColumn({ nullable: true }))
  endpointId!: string | null;

  /**
   * The external endpoint the request was forwarded to, or null for a model inside
   * this cluster space (ADR-008 §6) — what `usage.endpoint` names for an external
   * generation.
   *
   * Exactly one of the two is set, which is {@link generationEndpointIsExclusive}.
   */
  @Column(idColumn({ nullable: true }))
  externalEndpointId!: string | null;

  /**
   * The snapshot that was current when the request was served, or null when the
   * endpoint had published nothing. This is "evidence coverage": a fact about
   * publication, not a verdict about validity.
   */
  @Column(idColumn({ nullable: true }))
  evidenceSnapshotId!: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  evidenceDigest!: string | null;

  @Column({ type: 'int', default: 0 })
  promptTokens!: number;

  @Column({ type: 'int', default: 0 })
  completionTokens!: number;

  /**
   * Seconds of audio a transcription was billed for, zero on every other route
   * (SUP-1128).
   *
   * The quantity beside `promptTokens` / `completionTokens`, and a `real` rather
   * than an integer because the measurement is: the upstream reports a duration
   * to the millisecond, and rounding it up here would bill a 3.2-second clip as
   * four seconds *and* report four on a screen that is supposed to show what was
   * transcribed. The rounding that does happen is one `Math.ceil` over the whole
   * price in `pricing.ts`, which is where the only rounding decision belongs.
   *
   * Where it comes from — the upstream's own `verbose_json.duration`, or a
   * container-header read of the upload when it gave none — is not recorded, the
   * same way an estimated token count is not: both are the router's best figure
   * for a request the backend did not itemise, and a column saying so would be a
   * second thing to keep true.
   */
  @Column({ type: 'real', default: 0 })
  audioSeconds!: number;

  @Column(bigIntColumn({ default: 0 }))
  costMicros!: number;

  /** Prices frozen at request time so a config change cannot rewrite history. */
  @Column(bigIntColumn())
  promptPer1mMicros!: number;

  @Column(bigIntColumn())
  completionPer1mMicros!: number;

  /** Frozen with the other two: micro-USD per second of audio (SUP-1128). */
  @Column(bigIntZeroColumn())
  audioPerSecondMicros!: number;

  @Column({ type: 'boolean', default: false })
  streamed!: boolean;

  /**
   * Defaults to `ok` for the benefit of nothing in this codebase — every write
   * sets it — but the column is what the Logs screen filters on, so the two
   * phases of the row both have to be representable here. See
   * {@link GenerationStatus}.
   */
  @Column({ type: 'varchar', length: 16, default: 'ok' })
  status!: GenerationStatus;

  @Column({ type: 'varchar', length: 64, nullable: true })
  errorCode!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  finishReason!: string | null;

  @Column({ type: 'int', default: 0 })
  latencyMs!: number;

  @Column({ type: 'int', nullable: true })
  timeToFirstTokenMs!: number | null;

  @Column({ type: 'real', nullable: true })
  tokensPerSecond!: number | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  requestId!: string | null;

  /** Salted hash, for abuse investigation. The address itself is never stored. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  clientIpHash!: string | null;

  /**
   * Which client sent the request — one of {@link GenerationClient}, `other` for
   * anything the mapping does not name, and null only on the rows written before
   * SUP-466.
   *
   * **Not the `User-Agent`, and never a version of it.** The agent string is a
   * fingerprinting vector, which is why `InviteRedemption` keeps only a salted
   * hash of it; a raw copy here would contradict that decision for every metered
   * request. `client-dimension.ts` maps and discards it in one place, and nothing
   * downstream of that function sees it.
   */
  @Column({ type: 'varchar', length: 32, nullable: true })
  client!: GenerationClient | null;

  @Column(timestampColumn())
  createdAt!: Date;

  @ManyToOne(
    () => Workspace,
    (workspace) => workspace.generations,
    { onDelete: 'CASCADE' },
  )
  @JoinColumn({ name: 'workspaceId' })
  workspace?: Relation<Workspace>;

  @ManyToOne(() => ApiKey, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'apiKeyId' })
  apiKey?: Relation<ApiKey> | null;

  @ManyToOne(() => Model, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'modelId' })
  model?: Relation<Model>;

  @ManyToOne(() => EvidenceSnapshot, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'evidenceSnapshotId' })
  evidenceSnapshot?: Relation<EvidenceSnapshot> | null;
}

/**
 * Whether a metered request names exactly one endpoint, of exactly one kind.
 *
 * The same rule as `modelOriginIsExclusive`, for the same reason and enforced the
 * same way — in `invariants.spec.ts` rather than by a database CHECK, which
 * TypeORM's schema comparison does not track identically on PostgreSQL and SQLite.
 *
 * A row that broke it would not fail loudly. It would be counted twice: once in
 * the per-endpoint token totals the console computes from `endpointId`, and once
 * as external traffic — or, with both null, in neither, which is how a generation
 * becomes invisible to the only screen that could have found it.
 */
export function generationEndpointIsExclusive(row: {
  endpointId: string | null;
  externalEndpointId: string | null;
}): boolean {
  return (row.endpointId === null) !== (row.externalEndpointId === null);
}
