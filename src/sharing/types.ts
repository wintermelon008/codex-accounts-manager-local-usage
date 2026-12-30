import type { CodexAccountSharingInfo, SharedCodexAccountJson } from "../core/types";
import type {
  DashboardAccountLifetimeTokenUsageViewModel,
  DashboardAccountTokenUsageViewModel
} from "../domain/dashboard/types";
import type { SharingEnvelope, SharingKeyMaterial } from "./crypto";
import type { AccountUsageInterval } from "../domain/accountUsageInterval";
import type { SharingAccess } from "./sharingPolicy";
import type { VersionRecovery } from "./versionRecovery";

export const SHARING_PACKAGE_SCHEMA = "codex-account-sharing-package/v1";
export const SHARING_RETURN_PACKAGE_SCHEMA = "codex-account-sharing-return/v1";
export const CREDENTIAL_SYNC_PACKAGE_SCHEMA = "codex-account-credential-sync/v1";
export const ACCOUNT_USAGE_PACKAGE_SCHEMA = "codex-account-usage-package/v1";
export const DIRECT_MIGRATION_SCHEMA = "codex-account-sharing-direct-migration/v1";

export type DirectMigrationMessage = { schema: typeof DIRECT_MIGRATION_SCHEMA } & (
  | { kind: "request" | "request-listener" }
  | { kind: "offer" | "alternate-offer"; address: string }
);

export type SharingPublicProfile = {
  userId: string;
  displayName: string;
  identityPublicKey: string;
  encryptionPublicKey: string;
  createdAt?: number;
  updatedAt?: number;
};

export type SharingPeer = SharingPublicProfile & {
  relationship: "pending_outgoing" | "trusted";
  addedAt: number;
  requestId?: string;
  /** A local-only nickname/remark; never sent to the peer. */
  note?: string;
};

export type SharingRequest = {
  id: string;
  fromUserId: string;
  toUserId: string;
  state: "pending" | "accepted" | "rejected" | "revoked";
  createdAt: number;
  updatedAt: number;
  fromProfile?: SharingPublicProfile;
};

export type CredentialSyncPackage = {
  schema: typeof CREDENTIAL_SYNC_PACKAGE_SCHEMA;
  syncId: string;
  version: number;
  eventId: string;
  accounts: SharedCodexAccountJson[];
  removedAccountIds?: string[];
  managerVersion?: string;
};

export type CredentialSyncPendingUpdate = {
  initial?: boolean;
  version: number;
  eventId: string;
  envelope: SharingEnvelope;
  credentialFingerprint: string;
  attempts: number;
  nextAttemptAt?: number;
};

export type CredentialSyncRecord = {
  syncId: string;
  transport?: "direct";
  role: "primary" | "follower";
  state: "pending" | "active";
  peerUserId: string;
  peerDisplayName?: string;
  accountIds: string[];
  version: number;
  acknowledgedVersion?: number;
  credentialFingerprint?: string;
  pendingUpdate?: CredentialSyncPendingUpdate;
  pendingStop?: true;
  access?: SharingAccess;
  /** Set only by a local version-policy stop, before sending the stop. */
  pendingRecovery?: VersionRecovery;
  createdAt: number;
};

/** Encrypted latest-state record returned by the Relay. */
export type CredentialSyncRelayRecord = {
  syncId: string;
  fromUserId: string;
  toUserId: string;
  version: number;
  eventId: string;
  envelope?: SharingEnvelope;
  state: "active" | "stopped";
  stoppedBy?: string;
  noticeEnvelope?: SharingEnvelope;
  acknowledgedVersion: number;
  createdAt: number;
  updatedAt: number;
};

export type AccountUsagePackage = {
  schema: typeof ACCOUNT_USAGE_PACKAGE_SCHEMA;
  syncId: string;
  managerVersion?: string;
  /** Present for one-shot reads; omitted for automatic follower updates. */
  requestId?: string;
  refreshResult?: "updated" | "failed";
  revision: number;
  calculatedAt?: number;
  accounts: AccountUsagePackageEntry[];
};

export type AccountUsagePackageEntry = {
  accountId: string;
  quotaInterval?: AccountUsageInterval;
  quotaUnavailable?: boolean;
  tokenUsage?: DashboardAccountTokenUsageViewModel;
  lifetimeTokenUsage?: DashboardAccountLifetimeTokenUsageViewModel;
};

/** A one-shot request for cached or freshly computed follower usage. */
export type AccountUsageReadRequest = {
  id: string;
  syncId: string;
  fromUserId: string;
  toUserId: string;
  state: "pending" | "responded";
  refresh?: true;
  createdAt: number;
  expiresAt: number;
  response?: {
    revision: number;
    eventId: string;
    envelope: SharingEnvelope;
    updatedAt: number;
  };
};

/** Latest cached usage published by a follower during normal sync polling. */
export type AccountUsageUpdate = {
  syncId: string;
  fromUserId: string;
  toUserId: string;
  revision: number;
  eventId: string;
  envelope: SharingEnvelope;
  updatedAt: number;
};

export type SharingLease = {
  leaseId: string;
  transport?: "direct";
  transferId: string;
  direction: "outgoing" | "incoming";
  state: "shared" | "received" | "return_pending" | "returned" | "expired" | "failed";
  peerUserId: string;
  peerDisplayName?: string;
  accountIds: string[];
  expiresAt: number;
  createdAt: number;
  returnedAt?: number;
  returnReason?: "manual" | "expired" | "quota_exhausted";
  /** The sender-side confirmation deadline for the initial hand-off. */
  handshakeDeadlineAt?: number;
  /** Encrypted hand-off retained until the direct peer records it. */
  pendingEnvelope?: SharingEnvelope;
  pendingReturn?: { accountIds: string[]; complete: boolean; returnEnvelope: SharingReturnEnvelope };
  /** Owner-local presentation/pool state captured before the account was hidden for sharing. */
  ownerAccountStates?: Array<{
    accountId: string;
    isHidden: boolean;
    balancePoolEnabled: boolean;
  }>;
  /** Account IDs whose owner-side credential write still needs relay ack. */
  returnAckAccountIds?: string[];
};

export type SharingState = {
  version: 1;
  profile: {
    userId: string;
    displayName: string;
    identityPublicKey: string;
    encryptionPublicKey: string;
  };
  peers: SharingPeer[];
  pendingRequests: SharingRequest[];
  leases: SharingLease[];
  credentialSyncs: CredentialSyncRecord[];
  versionRecoveries?: VersionRecovery[];
  processedTransferIds: string[];
};

export type SharingPackage = {
  schema: typeof SHARING_PACKAGE_SCHEMA;
  leaseId: string;
  expiresAt: number;
  accounts: SharedCodexAccountJson[];
};

export type SharingReturnPackage = {
  schema: typeof SHARING_RETURN_PACKAGE_SCHEMA;
  leaseId: string;
  transferId: string;
  accounts: SharedCodexAccountJson[];
};

export type SharingReturnEnvelope = {
  accountIds: string[];
  envelope: SharingEnvelope;
};

export type SharingTransfer = {
  id: string;
  fromUserId: string;
  toUserId: string;
  expiresAt: number;
  envelope: SharingEnvelope;
  state: "pending" | "delivered" | "failed" | "returned" | "cancelled";
  /** Account IDs that the recipient returned early from a multi-account lease. */
  returnedAccountIds?: string[];
  /** Encrypted latest-credential packages waiting for the owner to apply. */
  returnEnvelopes?: SharingReturnEnvelope[];
  /** Account IDs that the owner has confirmed writing back. */
  ownerConfirmedAccountIds?: string[];
  result?: {
    status: "completed" | "partial" | "failed";
    imported: number;
    poolEnabled: number;
    message?: string;
  };
  createdAt: number;
  updatedAt: number;
};

export type SharingRuntime = {
  keys: SharingKeyMaterial;
  state: SharingState;
  relayToken?: string;
};

export function sharingInfoForLease(
  lease: SharingLease,
  state: Extract<SharingLease["state"], "shared" | "received" | "return_pending">
): CodexAccountSharingInfo {
  return {
    leaseId: lease.leaseId,
    ...(lease.transport ? { transport: lease.transport } : {}),
    transferId: lease.transferId,
    direction: lease.direction,
    state,
    peerUserId: lease.peerUserId,
    peerDisplayName: lease.peerDisplayName,
    expiresAt: lease.expiresAt,
    sharedAt: lease.createdAt
  };
}
