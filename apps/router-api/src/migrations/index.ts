import { InitialSchema1756600000000 } from './1756600000000-InitialSchema.js';
import { InviteCodes1758800000000 } from './1758800000000-InviteCodes.js';
import { FeedbackGrants1758900000000 } from './1758900000000-FeedbackGrants.js';
import { WorkspaceFirstRequest1759000000000 } from './1759000000000-WorkspaceFirstRequest.js';
import { ConsoleChatKeys1759100000000 } from './1759100000000-ConsoleChatKeys.js';
import { ChatHistory1759200000000 } from './1759200000000-ChatHistory.js';
import { EndpointDeclaredImages1759300000000 } from './1759300000000-EndpointDeclaredImages.js';
import { ExternalEndpoints1759400000000 } from './1759400000000-ExternalEndpoints.js';
import { ExternalGenerationEndpoint1759500000000 } from './1759500000000-ExternalGenerationEndpoint.js';
import { ExternalEndpointEvidence1759600000000 } from './1759600000000-ExternalEndpointEvidence.js';
import { ExternalEndpointRegistrySignal1759700000000 } from './1759700000000-ExternalEndpointRegistrySignal.js';
import { ExternalEndpointPinnedDigest1759800000000 } from './1759800000000-ExternalEndpointPinnedDigest.js';
import { InviteCodeIssuer1759900000000 } from './1759900000000-InviteCodeIssuer.js';
import { InviteCarriedRedemptions1760000000000 } from './1760000000000-InviteCarriedRedemptions.js';
import { DropDeclaredTee1760100000000 } from './1760100000000-DropDeclaredTee.js';
import { GenerationClient1760200000000 } from './1760200000000-GenerationClient.js';
import { MailAddressStates1760400000000 } from './1760400000000-MailAddressStates.js';
import { ExternalEndpointLiveness1760500000000 } from './1760500000000-ExternalEndpointLiveness.js';
import { EvidenceRetentionSweep1760600000000 } from './1760600000000-EvidenceRetentionSweep.js';
import { CreditGrantOperator1760700000000 } from './1760700000000-CreditGrantOperator.js';
import { PendingGenerationIndex1760800000000 } from './1760800000000-PendingGenerationIndex.js';
import { EvidenceSnapshotsByIssuedAt1761000000000 } from './1761000000000-EvidenceSnapshotsByIssuedAt.js';
import { DataImports1761100000000 } from './1761100000000-DataImports.js';
import { EvidenceSnapshotHostname1761300000000 } from './1761300000000-EvidenceSnapshotHostname.js';
import { ExternalEndpointReasonText1761400000000 } from './1761400000000-ExternalEndpointReasonText.js';
import { AudioTranscriptionPricing1761500000000 } from './1761500000000-AudioTranscriptionPricing.js';

/**
 * Migrations are imported rather than globbed: the production build is a single
 * webpack bundle, so a glob would find nothing at runtime.
 *
 * Order is the array order, so new migrations are appended, never inserted.
 */
export const MIGRATIONS = [
  InitialSchema1756600000000,
  InviteCodes1758800000000,
  FeedbackGrants1758900000000,
  WorkspaceFirstRequest1759000000000,
  ConsoleChatKeys1759100000000,
  ChatHistory1759200000000,
  EndpointDeclaredImages1759300000000,
  ExternalEndpoints1759400000000,
  ExternalGenerationEndpoint1759500000000,
  ExternalEndpointEvidence1759600000000,
  ExternalEndpointRegistrySignal1759700000000,
  ExternalEndpointPinnedDigest1759800000000,
  InviteCodeIssuer1759900000000,
  InviteCarriedRedemptions1760000000000,
  DropDeclaredTee1760100000000,
  GenerationClient1760200000000,
  MailAddressStates1760400000000,
  ExternalEndpointLiveness1760500000000,
  EvidenceRetentionSweep1760600000000,
  CreditGrantOperator1760700000000,
  PendingGenerationIndex1760800000000,
  EvidenceSnapshotsByIssuedAt1761000000000,
  DataImports1761100000000,
  EvidenceSnapshotHostname1761300000000,
  ExternalEndpointReasonText1761400000000,
  AudioTranscriptionPricing1761500000000,
];
