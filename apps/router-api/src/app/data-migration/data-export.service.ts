import { Inject, Injectable } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuthService, isAdminEmail } from '../auth/index.js';
import { routerConfig, serviceVersion } from '../config.js';
import { ApiKey } from '../db/entities/api-key.entity.js';
import { CreditTransaction } from '../db/entities/credit-transaction.entity.js';
import { ExternalEndpoint } from '../db/entities/external-endpoint.entity.js';
import { InviteCarriedRedemption } from '../db/entities/invite-carried-redemption.entity.js';
import { InviteCode } from '../db/entities/invite-code.entity.js';
import { InviteRedemption } from '../db/entities/invite-redemption.entity.js';
import { Model } from '../db/entities/model.entity.js';
import { TrustedMeasurement } from '../db/entities/trusted-measurement.entity.js';
import { Workspace } from '../db/entities/workspace.entity.js';
import { WorkspaceMember } from '../db/entities/workspace-member.entity.js';
import { EvidenceService } from '../evidence/index.js';
import { inviteCodeStatus, signUpOrigin } from '../invites/index.js';
import {
  buildBundle,
  carryUsageForward,
  type ExportBundle,
  type ExportData,
  type ExportedInviteCode,
  sourceLabelOf,
} from './export-bundle.js';

const isoOf = (value: Date): string => value.toISOString();
const isoOrNull = (value: Date | null): string | null => (value ? value.toISOString() : null);
const microsOf = (value: number): string => String(value);
const microsOrNull = (value: number | null): string | null => (value === null ? null : String(value));
const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Writes the deployment export (SUP-271).
 *
 * Every section names the columns it carries, one by one. Nothing here spreads
 * an entity, so a column added to a table tomorrow is not exported until
 * somebody adds it to this file on purpose. Left out by design, and absent from
 * the list below: chats, generations and activity, evidence snapshots, feedback
 * answers, the upstream API key of an external endpoint (sealed under this
 * deployment's secrets key), sessions, and every credential Better Auth holds.
 *
 * `apiKeys` *is* carried, hash included — see the paragraph on it in
 * `export-bundle.ts`. Which table belongs in which half is not left to this
 * comment: `bundle-coverage.ts` holds the decision for every entity in the
 * schema and a spec fails the build when a new one is not in it (SUP-445).
 *
 * The ledger is the one section that cannot simply be copied past that list: a
 * per-request usage debit names the generation it charged for, so it is carried
 * forward as one entry per workspace per month instead — `carryUsageForward`,
 * SUP-446.
 *
 * Nothing is cached or written to disk: the bundle is built for the request
 * that asked for it and is gone when the response has been sent.
 */
@Injectable()
export class DataExportService {
  // biome-ignore lint/complexity/useMaxParams: a Nest DI constructor has no call site to keep readable.
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auth: AuthService,
    private readonly evidence: EvidenceService,
    @Inject(routerConfig.KEY) private readonly config: ConfigType<typeof routerConfig>,
  ) {}

  async export(now: Date = new Date()): Promise<ExportBundle> {
    const data = await this.read(now);
    return buildBundle({
      data,
      exportedAt: now,
      source: {
        publicBaseUrl: this.config.server.publicBaseUrl,
        routerVersion: serviceVersion(),
        evidenceDigest: await this.ownEvidenceDigest(),
      },
    });
  }

  private async read(now: Date): Promise<ExportData> {
    const order = { createdAt: 'ASC', id: 'ASC' } as const;
    const redeemedOrder = { redeemedAt: 'ASC', id: 'ASC' } as const;
    const [users, workspaces, members, ledger, codes, redemptions, carried, keys, endpoints, models, measurements] =
      await Promise.all([
        this.auth.listUsers(),
        this.dataSource.getRepository(Workspace).find({ order }),
        this.dataSource.getRepository(WorkspaceMember).find({ order: { createdAt: 'ASC', workspaceId: 'ASC' } }),
        this.dataSource.getRepository(CreditTransaction).find({ order }),
        this.dataSource.getRepository(InviteCode).find({ order }),
        this.dataSource.getRepository(InviteRedemption).find({ order: redeemedOrder }),
        this.dataSource.getRepository(InviteCarriedRedemption).find({ order: redeemedOrder }),
        this.dataSource.getRepository(ApiKey).find({ order }),
        this.dataSource.getRepository(ExternalEndpoint).find({ order }),
        this.dataSource.getRepository(Model).find({ where: { origin: 'external' }, order: { id: 'ASC' } }),
        this.dataSource.getRepository(TrustedMeasurement).find({ order: { addedAt: 'ASC', id: 'ASC' } }),
      ]);

    const invitedBy = new Map(redemptions.map((row) => [row.userId, row.inviteCodeId]));
    const bootstrapEmail = this.config.auth.bootstrapEmail.trim().toLowerCase();
    // The operator's own account, found the way the console's statistics find it
    // (`InviteAdminService.bootstrapAccountId`) and labelled by the same rule, so
    // what this file says about an account is what the importing deployment
    // re-derives for it (SUP-309).
    const bootstrapId = users.find((user) => user.email.trim().toLowerCase() === bootstrapEmail)?.id ?? null;
    // A membership or redemption whose account is gone points at nothing; the
    // import would refuse a bundle that carried one. `invite_redemptions` takes
    // no foreign key on `user` (ADR-004 §3), so such a row can really be here.
    const known = new Set(users.map((user) => user.id));
    const live = redemptions.filter((row) => known.has(row.userId));
    const accountless = redemptions.filter((row) => !known.has(row.userId));

    return {
      users: users.map((user) => ({
        id: user.id,
        email: user.email,
        name: user.name,
        emailVerified: user.emailVerified,
        image: user.image,
        createdAt: isoOf(user.createdAt),
        role: isAdminEmail(user.email, this.config.auth.adminEmails) ? ('admin' as const) : ('user' as const),
        origin: signUpOrigin(user.id, invitedBy.has(user.id), bootstrapId),
        invitedByCodeId: invitedBy.get(user.id) ?? null,
      })),
      workspaces: workspaces.map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
        slug: workspace.slug,
        balanceMicros: microsOf(workspace.balanceMicros),
        stripeCustomerId: workspace.stripeCustomerId,
        autoTopUpEnabled: workspace.autoTopUpEnabled,
        autoTopUpThresholdMicros: microsOrNull(workspace.autoTopUpThresholdMicros),
        autoTopUpAmountMicros: microsOrNull(workspace.autoTopUpAmountMicros),
        autoTopUpLastAt: isoOrNull(workspace.autoTopUpLastAt),
        firstRequestAt: isoOrNull(workspace.firstRequestAt),
        createdAt: isoOf(workspace.createdAt),
      })),
      workspaceMembers: members
        .filter((row) => known.has(row.userId))
        .map((row) => ({
          workspaceId: row.workspaceId,
          userId: row.userId,
          role: row.role,
          createdAt: isoOf(row.createdAt),
        })),
      // Per-request usage debits are carried as one entry per workspace per
      // month: the generations they name stay behind, and a debit for a request
      // the importing deployment has no row for is what SUP-446 was. The money
      // is unchanged.
      creditLedger: carryUsageForward(
        ledger.map((entry) => ({
          id: entry.id,
          workspaceId: entry.workspaceId,
          kind: entry.kind,
          amountMicros: microsOf(entry.amountMicros),
          reference: entry.reference,
          description: entry.description,
          idempotencyKey: entry.idempotencyKey,
          grantedByUserId: entry.grantedByUserId,
          createdAt: isoOf(entry.createdAt),
        })),
        sourceLabelOf(this.config.server.publicBaseUrl),
      ),
      inviteCodes: codes.map((code) => ({
        id: code.id,
        value: code.code,
        campaign: code.campaign,
        grantMicros: microsOf(code.grantMicros),
        maxRedemptions: code.maxRedemptions,
        redemptionCount: code.redemptionCount,
        status: exportedStatus(code, now),
        expiresAt: isoOrNull(code.expiresAt),
        withdrawnAt: isoOrNull(code.disabledAt),
        note: code.note,
        issuedByUserId: code.issuedByUserId,
        createdAt: isoOf(code.createdAt),
      })),
      // The salted IP and user-agent digests stay behind: they are abuse-review
      // data keyed to this deployment's salt, and mean nothing under another.
      inviteRedemptions: live.map((row) => ({
        id: row.id,
        inviteCodeId: row.inviteCodeId,
        userId: row.userId,
        workspaceId: row.workspaceId,
        creditTransactionId: row.creditTransactionId,
        redeemedAt: isoOf(row.redeemedAt),
      })),
      // Who spent a code somewhere else, carried here by a codes CSV import and
      // carried on from here (SUP-403). Without this section `redemptionCount`
      // travels and the redeemers do not, so every carried code on the restored
      // deployment reads as spent by nobody — and the loss compounds with each
      // rebuild, because this is the only record there is of them.
      //
      // A redemption whose account this export cannot carry degrades into one
      // rather than being dropped: no credit can follow an account that is gone,
      // but that the seat was taken is still true, and it is what makes
      // `redemptionCount` add up on the other side. Its own id comes with it, so
      // a second export of the same row is the same row — and an import into a
      // deployment that still holds the live row recognises it by that id
      // instead of recording the redemption twice (`planImport`).
      inviteCarriedRedemptions: [
        ...carried.map((row) => ({
          id: row.id,
          inviteCodeId: row.inviteCodeId,
          email: row.email,
          redeemedAt: isoOf(row.redeemedAt),
          importedAt: isoOf(row.importedAt),
        })),
        ...accountless.map((row) => ({
          id: row.id,
          inviteCodeId: row.inviteCodeId,
          // The account is gone from this deployment; there is no address left to name.
          email: null,
          redeemedAt: isoOf(row.redeemedAt),
          // Nowhere to read an arrival from: this row was never imported, it has
          // been here since it was redeemed. Not the export instant — every
          // other field in `data` comes from the database, and one that did not
          // would give an unchanged deployment a different `contentSha256` on
          // every export.
          importedAt: isoOf(row.redeemedAt),
        })),
      ].sort((left, right) => compare(left.redeemedAt, right.redeemedAt) || compare(left.id, right.id)),
      // The credential, as stored: a hash nobody can read a key out of, and the
      // limit, counter and revocation that say what the key may still do. Every
      // column of the table is here on purpose (`bundle-coverage.ts`).
      apiKeys: keys.map((key) => ({
        id: key.id,
        workspaceId: key.workspaceId,
        name: key.name,
        keyHash: key.keyHash,
        prefix: key.prefix,
        purpose: key.purpose,
        modelScope: key.modelScope,
        spendLimitMicros: microsOrNull(key.spendLimitMicros),
        spentTotalMicros: microsOf(key.spentTotalMicros),
        requestsPerMinute: key.requestsPerMinute,
        tokensPerMinute: key.tokensPerMinute,
        expiresAt: isoOrNull(key.expiresAt),
        lastUsedAt: isoOrNull(key.lastUsedAt),
        revokedAt: isoOrNull(key.revokedAt),
        // The column is already nulled when its creator is deleted; an id this
        // file does not carry would be a dangling reference in the new database.
        createdByUserId: key.createdByUserId !== null && known.has(key.createdByUserId) ? key.createdByUserId : null,
        createdAt: isoOf(key.createdAt),
      })),
      // The registration and the operator's trust decisions — the pinned digest
      // — and none of the verdict columns, which are re-derived from a live
      // attestation and never carried anywhere (data-model invariant 2).
      externalEndpoints: endpoints.map((endpoint) => ({
        id: endpoint.id,
        name: endpoint.name,
        baseUrl: endpoint.baseUrl,
        listenPort: endpoint.listenPort,
        enabled: endpoint.enabled,
        pinnedEvidenceDigest: endpoint.pinnedEvidenceDigest,
        createdByUserId: endpoint.createdByUserId,
        createdAt: isoOf(endpoint.createdAt),
        models: models
          .filter((model) => model.externalEndpointId === endpoint.id)
          .map((model) => ({
            id: model.id,
            name: model.name,
            upstreamModel: model.litellmModel,
            contextLength: model.contextLength,
            capabilities: model.capabilities,
            promptPer1mMicros: microsOf(model.promptPer1mMicros),
            completionPer1mMicros: microsOf(model.completionPer1mMicros),
            audioPerSecondMicros: microsOf(model.audioPerSecondMicros),
            enabled: model.enabled,
          })),
      })),
      trustedMeasurements: measurements.map((row) => ({
        id: row.id,
        measurement: row.measurement,
        note: row.note,
        addedByUserId: row.addedByUserId,
        addedAt: isoOf(row.addedAt),
      })),
    };
  }

  /** The digest this deployment last published for itself, when it has an endpoint of its own. */
  private async ownEvidenceDigest(): Promise<string | null> {
    const endpoint = await this.evidence.ownEndpoint();
    if (!endpoint) {
      return null;
    }
    return (await this.evidence.latestFor(endpoint.id))?.evidenceDigest ?? null;
  }
}

function exportedStatus(code: InviteCode, now: Date): ExportedInviteCode['status'] {
  const status = inviteCodeStatus(code, now);
  return status === 'active' ? 'unredeemed' : status;
}
