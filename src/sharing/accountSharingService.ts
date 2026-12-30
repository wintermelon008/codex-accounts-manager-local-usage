import type * as vscode from "vscode";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { accountUsageInterval } from "../domain/accountUsageInterval";
import { runWithConcurrencyLimit } from "../utils/concurrency";
import type { DashboardLanguage } from "../localization/languages";
import type {
  DashboardAccountUsageSourceViewModel,
  DashboardCredentialSyncViewModel,
  DashboardSharingViewModel
} from "../domain/dashboard/types";
import { isRetriableHttpStatus, isRetriableNetworkError, retryWithBackoff } from "../utils/network";
import { importSharedAccountsIntoBalancePool, type BalancePoolQuotaRefresher } from "../application/accounts/importIntoBalancePool";
import {
  resolveAccountLifetimeTokenUsage,
  resolveAccountTokenUsage
} from "../application/dashboard/accountTokenUsage";
import type { AccountsRepository } from "../storage";
import { getPrivateStatePaths } from "../storage";
import {
  LocalUsageAnalyticsService,
  readCachedAccountTokenUsage,
  type AccountTokenUsageSnapshot
} from "../services/localUsageAnalytics";
import { previewSharedEntry, restoreSharedTokens } from "../storage/sharedAccounts";
import { ensureFreshAccountTokens } from "../auth/tokenRefreshCoordinator";
import { withRenewingSchedulerLease } from "../runtime/schedulerLease";
import type { CodexAccountCredentialSyncInfo, CodexAccountRecord, SharedCodexAccountJson } from "../core/types";
import { isSub2ApiAccount } from "../core/types";
import {
  decryptSharingPayload,
  deriveSharingUserId,
  encryptSharingPayload,
  generateSharingKeyMaterial,
  type SharingKeyMaterial
} from "./crypto";
import { normalizePeerNote } from "./peerNote";
import { clearSharingNotice, queueSharingNotice, type SharingNotice } from "./sharingNotice";
import {
  accountBinding, answerVersionProbe, confirmedUpgrade, createVersionProbe, isVersionRecovery,
  peerBinding, VERSION_PROBE, type VersionProbe, type VersionRecovery
} from "./versionRecovery";
import {
  comparisonInterval, cycleDisagrees, installedManagerVersion, isQuotaInterval, reportedVersion, sameCycle, versionStopReason,
  VERSION_GRACE_MS, type SharingAccess, type StopReason
} from "./sharingPolicy";
import {
  SHARING_PACKAGE_SCHEMA,
  SHARING_RETURN_PACKAGE_SCHEMA,
  CREDENTIAL_SYNC_PACKAGE_SCHEMA,
  ACCOUNT_USAGE_PACKAGE_SCHEMA,
  DIRECT_MIGRATION_SCHEMA,
  sharingInfoForLease,
  type AccountUsagePackage,
  type AccountUsageReadRequest,
  type AccountUsageUpdate,
  type CredentialSyncPackage,
  type CredentialSyncPendingUpdate,
  type CredentialSyncRecord,
  type CredentialSyncRelayRecord,
  type DirectMigrationMessage,
  type SharingLease,
  type SharingPackage,
  type SharingReturnPackage,
  type SharingReturnEnvelope,
  type SharingPeer,
  type SharingPublicProfile,
  type SharingRequest,
  type SharingState,
  type SharingTransfer
} from "./types";
import {
  createEmptyAccountUsageState,
  mergeAccountUsageState,
  readAccountUsageState,
  recordReceivedAccountUsage,
  resolveReceivedAccountLifetimeUsage,
  type AccountUsageRefreshResult,
  type AccountUsageSource,
  type AccountUsageState,
  writeAccountUsageState
} from "./accountUsage";
import { RelaySshFallbackTunnel, type RelaySshFallbackTransport } from "./relaySshFallback";
import { RelayConnector } from "./relayConnector";
import { mergePeerRecords, readPeerFile, withPeerFileLease, writePeerFile } from "./peerFiles";
import { SHARING_ENABLED_KEY, type SharingContext, type SharingEditor } from "./sharingHost";

const SHARING_STATE_KEY = "codexAccounts.accountSharing.v1";
const SHARING_KEYS_SECRET = "codexAccounts.accountSharing.keys.v1";
const SHARING_RELAY_TOKEN_SECRET = "codexAccounts.accountSharing.relayToken.v1";
const SHARING_LOCAL_STATE_VERSION = 1;
export const SHARING_POLL_INTERVAL_MS = 10_000;
const ACCOUNT_USAGE_REFRESH_WAIT_MS = 60_000;
const RELAY_FOLLOWER_USAGE_SCAN_INTERVAL_MS = 5 * 60_000;
const SHARING_HANDSHAKE_TIMEOUT_MS = 60_000;
const DIRECT_MIGRATION_MESSAGE_LIFETIME_MS = 30 * 60_000;
const MAX_PROCESSED_TRANSFERS = 512;
const MAX_SHARED_ACCOUNTS = 50;
const DEFAULT_DISPLAY_NAME = "Manager User";
// A private-overlay or reverse-proxy path can take several seconds to open
// while it re-establishes. Keep the deadline independent of the deployment
// type so Docker, bare metal, Windows and macOS expose the same behavior.
const SHARING_REQUEST_TIMEOUT_MS = 10_000;
const SHARING_GET_RETRY_DELAYS_MS = [500, 1_500, 3_000] as const;
const SHARING_REGISTRATION_VALIDATION_TTL_MS = 5 * 60 * 1_000;
// A return is already durable in the Relay after the recipient's POST. Check
// the owner acknowledgement a few times promptly so a second button click is
// never needed just to trigger the next confirmation read. The regular
// sharing poll remains the long-lived fallback after these targeted checks.
const SHARING_RETURN_CONFIRMATION_RETRY_DELAYS_MS = [500, 1_500, 3_000, 5_000, 10_000] as const;
const CREDENTIAL_SYNC_RETRY_MAX_MS = 5 * 60 * 1_000;

type SwitchAway = (accountId: string) => Promise<boolean>;

type FollowerUsageSnapshot = AccountTokenUsageSnapshot & {
  /** Probe failures apply only to this report, never to the persisted token history. */
  unavailableQuota?: ReadonlySet<string>;
};

export type SharingServiceOptions = {
  managerVersion?: string;
  editor?: SharingEditor;
  ownsSharingLease?: () => boolean;
  retainUsageRequests?: boolean;
  refreshImportedAccountQuota?: BalancePoolQuotaRefresher;
  now?: () => number;
  relayUrl?: () => string;
  bootstrapToken?: () => string | undefined;
  switchAway?: SwitchAway;
  relaySshFallback?: RelaySshFallbackTransport;
  usageAnalytics?: Pick<LocalUsageAnalyticsService, "refreshAccountTokenUsage">;
  findOtherSync?: (accountId: string) => CredentialSyncRecord | undefined;
  sharedOnOtherRoute?: (accountId: string, peerId: string) => boolean;
  serializeImports?: <T>(operation: () => Promise<T>) => Promise<T>;
  receiveDirectMigration?: (peer: SharingPublicProfile, message: DirectMigrationMessage) => Promise<void>;
  direct?: {
    directory: string;
    keys: SharingKeyMaterial;
    peer: SharingPublicProfile;
    pairingId?: () => string | undefined;
    poll: () => Promise<void>;
    lastExchangeAt: () => number | undefined;
    request: <T>(route: string, init?: RequestInit) => Promise<T>;
    adoptFollower: (sync: CredentialSyncRelayRecord) => Promise<CredentialSyncRecord | undefined>;
  };
};

type SharingLocalStateFile = {
  version: typeof SHARING_LOCAL_STATE_VERSION;
  keys: SharingKeyMaterial;
  relayToken?: string;
  state?: Partial<SharingState>;
  migratedSyncIds?: string[];
};

export class AccountSharingService implements vscode.Disposable {
  private readonly managerVersion: string;
  private editor!: SharingEditor;
  private keys: SharingKeyMaterial | undefined;
  private state: SharingState | undefined;
  private relayToken: string | undefined;
  private relayRegistrationValidatedAt: number | undefined;
  private enabled = true;
  private pollTimer: NodeJS.Timeout | undefined;
  private pollInFlight: Promise<void> | undefined;
  private accountChangeSubscription: vscode.Disposable | undefined;
  private disposed = false;
  private initialized = false;
  private lastSyncAt: number | undefined;
  private lastSyncError: string | undefined;
  private accountUsageState: AccountUsageState = createEmptyAccountUsageState();
  private accountUsageBaseline: AccountUsageState = createEmptyAccountUsageState();
  private accountUsageLastError: string | undefined;
  private readonly usageAnalytics: Pick<LocalUsageAnalyticsService, "refreshAccountTokenUsage">;
  private readonly accountUsageSubmissions = new Map<string, { expiresAt: number }>();
  private readonly accountUsageSubmissionInFlight = new Map<string, Promise<void>>();
  private readonly accountUsageRefreshResponses = new Map<string, { body: string; expiresAt: number }>();
  private readonly accountUsagePublishedRevisions = new Map<string, { revision: number; publishedAt: number }>();
  private readonly accountUsagePublishInFlight = new Map<string, Promise<void>>();
  private accountUsageScanInFlight: Promise<FollowerUsageSnapshot> | undefined;
  private primaryQuotaRefresh: Promise<void> | undefined;
  private nextPrimaryQuotaCheck = 0;
  private lastDirectScanAttempt: number | undefined;
  private relayFollowerUsageScan: { startedAt: number; snapshot: Promise<FollowerUsageSnapshot> } | undefined;
  private readonly accountUsageResponseInFlight = new Map<string, Promise<void>>();
  private readonly accountUsageAckInFlight = new Map<string, Promise<void>>();
  private accountUsageStateWriteInFlight: Promise<void> = Promise.resolve();
  private credentialSyncEndpointRetryAt = 0;
  private relayPollActive = false;
  private localStatePath: string | undefined;
  private localStateBaseline?: SharingLocalStateFile;
  private readonly returnConfirmationTimers = new Map<string, NodeJS.Timeout>();
  private readonly returnConfirmationAttempts = new Map<string, number>();
  private relaySshFallback: RelaySshFallbackTransport | undefined;
  private readonly relayConnector = new RelayConnector(
    () => this.editor.workspace.getConfiguration("http").get<string[]>("noProxy", [])
  );
  private readonly migratedSyncIds = new Set<string>();
  private readonly checkedLegacyRemovals = new Set<string>();
  private stateWrite: Promise<void> = Promise.resolve();

  constructor(
    private readonly context: SharingContext,
    private readonly repo: AccountsRepository,
    private readonly onChanged: () => void,
    private readonly options: SharingServiceOptions = {}
  ) {
    this.managerVersion = reportedVersion(options.managerVersion ?? installedManagerVersion());
    this.relaySshFallback = options.relaySshFallback;
    this.usageAnalytics =
      options.usageAnalytics ??
      new LocalUsageAnalyticsService({
        globalStoragePath: getPrivateStatePaths(context).root,
        listAccounts: () => repo.listAccounts(),
        backgroundRefreshEnabled: false,
        now: options.now
      });
  }

  async initialize(readOnly = false): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.editor = this.options.editor ?? await import("vscode");
    const direct = this.options.direct;
    const legacyState = direct ? undefined : this.context.globalState.get<Partial<SharingState>>(SHARING_STATE_KEY);
    this.enabled = this.context.globalState.get<boolean>(SHARING_ENABLED_KEY, true) !== false;
    this.localStatePath = this.sharingStatePaths().sharingState;
    const localState = readOnly
      ? JSON.parse(await readFile(this.localStatePath, "utf8")) as SharingLocalStateFile
      : await this.loadLocalState(legacyState?.profile?.displayName);
    this.localStateBaseline = structuredClone(localState);
    this.keys = direct?.keys ?? localState.keys;
    for (const syncId of localState.migratedSyncIds ?? []) {
      this.migratedSyncIds.add(syncId);
    }
    const userId = deriveSharingUserId(this.keys.identityPublicKey);
    const saved =
      localState.state?.profile?.identityPublicKey === this.keys.identityPublicKey
        ? localState.state
        : stateSeedWithDisplayName(localState.state?.profile?.displayName ?? legacyState?.profile?.displayName);
    this.state = normalizeState(saved, {
      userId,
      identityPublicKey: this.keys.identityPublicKey,
      encryptionPublicKey: this.keys.encryptionPublicKey
    });
    if (direct) {
      this.upsertTrustedPeer(direct.peer);
    }
    if (!this.enabled && this.state.leases.some((lease) => isActiveSharingLease(lease))) {
      // Never leave an active lease without the poll/return machinery needed
      // to complete it. Older builds had no feature toggle, so restore the
      // safe enabled state when a persisted lease is present.
      this.enabled = true;
      void this.context.globalState.update(SHARING_ENABLED_KEY, true);
    }
    this.relayToken = localState.relayToken?.trim() || undefined;
    if (!direct) {
      this.relaySshFallback ??= await this.createRelaySshFallback();
    }
    this.accountUsageState = await readAccountUsageState(this.sharingStatePaths().root);
    this.accountUsageBaseline = structuredClone(this.accountUsageState);
    this.initialized = true;
    if (readOnly) {
      return;
    }
    this.accountChangeSubscription = direct ? undefined : this.repo.onDidChangeAccounts((accountIds) => {
      if (
        !accountIds ||
        accountIds.some(
          (accountId) => this.isIncomingLeaseAccount(accountId) || this.isCredentialSyncAccount(accountId)
        )
      ) {
        void this.poll();
      }
    });
    const recoveredExpiredAccounts = await this.recoverExpiredAccountSharing();
    await this.reconcileTerminalOutgoingLeases();
    await this.persistState();
    if (recoveredExpiredAccounts) {
      this.onChanged();
    }
  }

  async reloadUsageView(): Promise<void> {
    await this.reloadLocalState();
    await this.reloadAccountUsageState();
  }

  start(): void {
    if (this.disposed || !this.enabled || this.pollTimer) {
      return;
    }
    void this.poll();
    for (const lease of this.state?.leases ?? []) {
      if (lease.direction === "incoming" && lease.state === "return_pending") {
        this.scheduleReturnConfirmationPolling(lease.leaseId);
      }
    }
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, SHARING_POLL_INTERVAL_MS);
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stop();
    this.accountChangeSubscription?.dispose();
    this.accountChangeSubscription = undefined;
    for (const timer of this.returnConfirmationTimers.values()) {
      clearTimeout(timer);
    }
    this.returnConfirmationTimers.clear();
    this.returnConfirmationAttempts.clear();
    this.relaySshFallback?.dispose();
    await this.pollInFlight;
    await Promise.allSettled([
      this.stateWrite, this.accountUsageStateWriteInFlight, this.primaryQuotaRefresh,
      ...this.accountUsagePublishInFlight.values(),
      ...this.accountUsageResponseInFlight.values(),
      ...this.accountUsageAckInFlight.values()
    ]);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  hasActiveSharing(): boolean {
    return this.activeCredentialSyncs().length > 0 || this.state!.leases.some(isActiveSharingLease);
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.assertInitialized();
    if (this.enabled === enabled) {
      return;
    }
    if (!enabled) {
      const hasActiveLease = this.state!.leases.some((lease) => isActiveSharingLease(lease));
      const hasCredentialSync = this.activeCredentialSyncs().length > 0;
      if (hasActiveLease || hasCredentialSync) {
        throw new Error(
          hasActiveLease
            ? hasCredentialSync
              ? "当前存在活动共享租约或续期同步，请先停止后再关闭账号共享"
              : "当前存在活动共享租约，请先归还账号后再关闭账号共享"
            : "当前存在活动续期同步，请先停止后再关闭账号共享"
        );
      }
    }
    this.enabled = enabled;
    await this.context.globalState.update(SHARING_ENABLED_KEY, enabled);
    if (enabled) {
      this.start();
    } else {
      this.stop();
    }
    this.onChanged();
  }

  getProfile(): SharingPublicProfile {
    this.assertInitialized();
    const state = this.state!;
    return {
      userId: state.profile.userId,
      displayName: state.profile.displayName,
      identityPublicKey: state.profile.identityPublicKey,
      encryptionPublicKey: state.profile.encryptionPublicKey
    };
  }

  getIdentityKeys(): SharingKeyMaterial {
    this.assertInitialized();
    return { ...this.keys! };
  }

  getTrustedPeers(): readonly SharingPeer[] {
    this.assertInitialized();
    return this.state!.peers.filter((peer) => peer.relationship === "trusted").map((peer) => ({ ...peer }));
  }

  getPendingRequests(): readonly SharingRequest[] {
    this.assertInitialized();
    return this.state!.pendingRequests.map((request) => ({ ...request }));
  }

  getLeases(): readonly SharingLease[] {
    this.assertInitialized();
    return this.state!.leases.map((lease) => ({ ...lease, accountIds: [...lease.accountIds] }));
  }

  getCredentialSyncs(): readonly CredentialSyncRecord[] {
    this.assertInitialized();
    return this.activeCredentialSyncs().map((sync) => ({
      ...sync,
      accountIds: [...sync.accountIds],
      pendingUpdate: sync.pendingUpdate ? { ...sync.pendingUpdate } : undefined
    }));
  }

  private activeCredentialSyncs(): CredentialSyncRecord[] {
    return this.state!.credentialSyncs.filter((sync) => !this.migratedSyncIds.has(sync.syncId));
  }

  hasVersionRecovery(accountId: string, syncId?: string): boolean {
    return this.state!.versionRecoveries?.some((wait) =>
      (!syncId || syncId === wait.syncId) && wait.accounts.some((account) => account.id === accountId)
    ) ?? false;
  }

  hasVersionProbe(transferId: string): boolean {
    return this.state!.versionRecoveries?.some((wait) => wait.probe?.transferId === transferId) === true;
  }

  private samePairing(wait: VersionRecovery): boolean {
    const current = this.options.direct?.pairingId;
    return current ? !!wait.pairingId && wait.pairingId === current() : wait.pairingId === undefined;
  }

  async sendDirectMigration(peerUserId: string, message: DirectMigrationMessage): Promise<void> {
    const peer = this.getTrustedPeers().find((entry) => entry.userId === peerUserId);
    if (!peer || this.options.direct || !(await this.ensureRelayRegistration())) {
      throw new Error("旧 Relay 上的好友连接尚未就绪");
    }
    const envelope = encryptSharingPayload(
      message, this.keys!, this.getProfile().userId, peer.userId, peer.encryptionPublicKey
    );
    await this.request<SharingTransfer>("/v1/sharing/transfers", {
      method: "POST",
      body: JSON.stringify({
        recipientUserId: peer.userId,
        expiresAt: this.now() + DIRECT_MIGRATION_MESSAGE_LIFETIME_MS,
        envelope
      })
    });
  }

  async migratePrimarySync(syncId: string, destination: AccountSharingService): Promise<void> {
    const sync = this.activeCredentialSyncs().find((record) => record.syncId === syncId && record.role === "primary");
    if (!sync || sync.peerUserId !== destination.options.direct?.peer.userId) {
      throw new Error("找不到可迁移的续期关系");
    }
    if (sync.state !== "active" || sync.pendingUpdate || sync.access?.stop ||
        (sync.access && versionStopReason(this.managerVersion, sync.access, this.now()))) {
      throw new Error("请等当前续期更新完成后再迁移");
    }
    const migrated = await withRenewingSchedulerLease(this.repo, `credential-sync-${syncId}`, 60_000, 1000, async () => {
      await this.ensureRelayRegistration();
      const route = `/v1/sharing/credential-syncs/${encodeURIComponent(syncId)}`;
      const snapshot = await this.request<CredentialSyncRelayRecord>(route);
      if (snapshot.state !== "active" || snapshot.version !== sync.version || snapshot.acknowledgedVersion < snapshot.version) {
        throw new Error("请等好友确认当前续期版本后再迁移");
      }
      await destination.request(`${route}/import`, { method: "POST", body: JSON.stringify(snapshot) });
      await destination.adoptSync(sync, this.accountUsageState);
      await this.markSyncMigrated(syncId);
      return true;
    });
    if (!migrated) {
      throw new Error("旧续期正在更新，请稍后重试迁移");
    }
  }

  async takeLegacyFollower(
    remote: CredentialSyncRelayRecord, destination: AccountSharingService
  ): Promise<CredentialSyncRecord | undefined> {
    const sync = this.state!.credentialSyncs.find((record) =>
      record.syncId === remote.syncId && record.role === "follower" && record.peerUserId === remote.fromUserId
    );
    if (!sync || remote.version < sync.version) {
      return undefined;
    }
    await destination.adoptSync({ ...sync, acknowledgedVersion: 0 }, this.accountUsageState);
    await this.markSyncMigrated(sync.syncId);
    return destination.state!.credentialSyncs.find((record) => record.syncId === sync.syncId);
  }

  private async adoptSync(sync: CredentialSyncRecord, usage: AccountUsageState): Promise<void> {
    if (this.state!.credentialSyncs.some((record) => record.syncId === sync.syncId)) {
      return;
    }
    const adopted: CredentialSyncRecord = { ...sync, accountIds: [...sync.accountIds], transport: "direct" };
    this.state!.credentialSyncs.push(adopted);
    this.accountUsageState.sources.push(...usage.sources.filter((source) => source.syncId === sync.syncId));
    await this.persistState();
    await this.persistAccountUsageState();
    for (const accountId of adopted.accountIds) await this.reconcileAccountCredentialSyncMarker(accountId);
  }

  private async markSyncMigrated(syncId: string): Promise<void> {
    this.migratedSyncIds.add(syncId);
    await this.persistState();
    this.onChanged();
  }

  async refreshRemoteAccountUsage(accountId: string, syncId?: string): Promise<void> {
    this.assertInitialized();
    this.assertEnabled();
    const findSyncs = () => this.activeCredentialSyncs().filter(
      (sync) =>
        sync.role === "primary" &&
        sync.state === "active" &&
        sync.accountIds.includes(accountId) &&
        (syncId === undefined || sync.syncId === syncId)
    );
    let syncs = findSyncs();
    if (syncs.length === 0) {
      await this.reloadLocalState();
      syncs = findSyncs();
    }
    if (syncs.length === 0) {
      throw new Error("当前没有可读取的从设备用量");
    }
    const syncIds = syncs.map((sync) => sync.syncId);
    if (this.options.retainUsageRequests) {
      this.accountUsageState.queuedRefreshSyncIds = Array.from(new Set([
        ...(this.accountUsageState.queuedRefreshSyncIds ?? []),
        ...syncIds
      ]));
      await this.persistAccountUsageState();
      this.onChanged();
    } else {
      await this.sendUsageRefreshRequests(syncIds);
    }
    void this.poll();
  }

  private async sendUsageRefreshRequests(syncIds: readonly string[]): Promise<void> {
    const uniqueSyncIds = [...new Set(syncIds)];
    const newSyncIds = uniqueSyncIds.filter((syncId) => !this.accountUsageSubmissionInFlight.has(syncId));
    if (newSyncIds.length > 0) {
      const submission = this.sendUsageRefreshRequestsOnce(newSyncIds);
      const tracked = submission.finally(() => {
        for (const syncId of newSyncIds) {
          if (this.accountUsageSubmissionInFlight.get(syncId) === tracked) {
            this.accountUsageSubmissionInFlight.delete(syncId);
          }
        }
      });
      for (const syncId of newSyncIds) {
        this.accountUsageSubmissionInFlight.set(syncId, tracked);
      }
    }
    await Promise.all([
      ...new Set(uniqueSyncIds.map((syncId) => this.accountUsageSubmissionInFlight.get(syncId)).filter(Boolean))
    ]);
  }

  private async sendUsageRefreshRequestsOnce(syncIds: readonly string[]): Promise<void> {
    const submission = { expiresAt: this.now() + ACCOUNT_USAGE_REFRESH_WAIT_MS };
    for (const id of syncIds) {
      this.accountUsageSubmissions.set(id, submission);
    }
    this.onChanged();
    await this.ensureRelayRegistration();
    const response = await this.request<{ requests: AccountUsageReadRequest[] }>("/v1/sharing/usage-requests", {
      method: "POST",
      body: JSON.stringify({ syncIds, refresh: true })
    });
    const requests = response.requests ?? [];
    if (requests.length === 0 || requests.some((request) => request.refresh !== true)) {
      throw new Error("当前共享 Relay 不支持从设备用量刷新");
    }
    for (const request of requests) {
      if (this.accountUsageSubmissions.get(request.syncId) === submission) {
        this.accountUsageSubmissions.delete(request.syncId);
      }
      const result = this.accountUsageState.refreshResults?.find((entry) => entry.syncId === request.syncId);
      const previous = this.accountUsageState.pendingRequests.find(
        (entry) => entry.refresh && entry.syncId === request.syncId
      );
      if (
        (previous && previous.createdAt > request.createdAt) ||
        result?.requestId === request.id ||
        (result && result.createdAt > request.createdAt)
      ) {
        continue;
      }
      if (!this.state!.credentialSyncs.some((sync) => sync.syncId === request.syncId && sync.state === "active")) {
        continue;
      }
      this.accountUsageState.pendingRequests = this.accountUsageState.pendingRequests.filter(
        (entry) => !entry.refresh || entry.syncId !== request.syncId
      );
      this.accountUsageState.pendingRequests.push({
        requestId: request.id,
        syncId: request.syncId,
        refresh: true,
        createdAt: request.createdAt,
        expiresAt: previous?.requestId === request.id ? previous.expiresAt : submission.expiresAt
      });
    }
    this.accountUsageLastError = undefined;
    await this.persistAccountUsageState();
    this.onChanged();
  }

  getDashboardView(): DashboardSharingViewModel {
    this.assertInitialized();
    this.assertEnabled();
    const now = this.now();
    return {
      userId: this.state!.profile.userId,
      displayName: this.state!.profile.displayName,
      relayConfigured: Boolean(this.options.direct || this.getRelayUrl()),
      lastSyncAt: this.lastSyncAt,
      lastSyncError: this.lastSyncError,
      peers: this.getTrustedPeers().concat(
        this.state!.peers.filter((peer) => peer.relationship === "pending_outgoing").map((peer) => ({ ...peer }))
      ),
      pendingRequests: this.getPendingRequests().map((request) => ({
        id: request.id,
        fromUserId: request.fromUserId,
        fromDisplayName: request.fromProfile?.displayName ?? request.fromUserId
      })),
      credentialSyncs: [
        ...this.activeCredentialSyncs().map((sync): DashboardCredentialSyncViewModel => ({
          syncId: sync.syncId,
          role: sync.role,
          state: sync.state,
          peerUserId: sync.peerUserId,
          peerDisplayName: sync.peerDisplayName,
          accountIds: [...sync.accountIds],
          version: sync.version
        })),
        ...(this.state!.versionRecoveries ?? []).filter((wait) => this.samePairing(wait)).map((wait): DashboardCredentialSyncViewModel => ({
          syncId: wait.syncId,
          role: "primary",
          state: "awaitingUpgrade",
          peerUserId: wait.peerUserId,
          peerDisplayName: this.state!.peers.find((peer) => peer.userId === wait.peerUserId)?.displayName,
          accountIds: wait.accounts.map((account) => account.id),
          version: 0
        }))
      ],
      usageReadAvailable:
        Boolean(this.options.direct || this.getRelayUrl()) &&
        this.activeCredentialSyncs().some((sync) => sync.role === "primary" && sync.state === "active"),
      usageReadPending: Boolean(this.accountUsageState.queuedRefreshSyncIds?.length) ||
        this.accountUsageState.pendingRequests.some((request) => request.expiresAt > now) ||
        [...this.accountUsageSubmissions.values()].some((submission) => submission.expiresAt > now),
      usageReadLastAt:
        this.accountUsageState.sources.reduce((latest, source) => Math.max(latest, source.receivedAt), 0) || undefined,
      usageReadError: this.accountUsageLastError,
      accountUsageSources: this.getDashboardAccountUsageSources()
    };
  }

  async poll(): Promise<void> {
    if (this.pollInFlight) {
      return this.pollInFlight;
    }
    if (this.disposed || !this.initialized || !this.enabled || this.options.ownsSharingLease?.() === false ||
        (!this.options.direct && !this.getRelayUrl())) {
      return;
    }
    this.relayPollActive = true;
    this.pollInFlight = this.pollInternal()
      .then(() => {
        this.relaySshFallback?.recordDirectSuccess();
        this.lastSyncAt = this.options.direct ? this.options.direct.lastExchangeAt() : this.now();
        const recovered = this.lastSyncError !== undefined;
        this.lastSyncError = undefined;
        if (recovered && this.options.ownsSharingLease) {
          this.onChanged();
        }
        return this.persistSyncHealth();
      })
      .catch(async (error: unknown) => {
        this.relayPollActive = false;
        if (isRetriableNetworkError(error)) {
          await this.warmRelaySshFallback();
        } else {
          this.relaySshFallback?.recordDirectSuccess();
        }
        const message = describeError(error);
        const statusChanged = this.lastSyncError !== message;
        this.lastSyncError = message;
        await this.persistSyncHealth();
        if (!this.disposed) {
          console.warn(`[codexAccounts] account sharing sync failed: ${message}`);
          // Sync health is diagnostic state only. Do not rebuild the Dashboard
          // on every transient DERP/Relay error; the next explicit sharing
          // action or a real lease/request change will publish the view.
          if (statusChanged && this.options.ownsSharingLease) {
            this.onChanged();
          }
        }
      })
      .finally(() => {
        this.relayPollActive = false;
        this.pollInFlight = undefined;
      });
    await this.pollInFlight;
  }

  async configureRelay(): Promise<void> {
    const current = this.getRelayUrl();
    this.assertEnabled();
    const entered = await this.editor.window.showInputBox({
      prompt: "输入共享 Relay URL；两台 Manager 必须使用同一个 Relay",
      value: current,
      placeHolder: "https://manager-sharing.example.com"
    });
    if (entered === undefined) {
      return;
    }
    await this.setRelayUrl(entered);
  }

  async setRelayUrl(value: string): Promise<void> {
    const normalized = normalizeRelayUrl(value);
    this.assertEnabled();
    if (!normalized) {
      throw new Error("共享 Relay URL 无效");
    }
    await this.editor.workspace
      .getConfiguration("codexAccounts")
      .update("sharingRelayUrl", normalized, this.editor.ConfigurationTarget.Global);
    this.relayToken = undefined;
    this.relayRegistrationValidatedAt = undefined;
    await this.persistLocalState();
    if (this.options.ownsSharingLease) {
      void this.poll();
    } else {
      await this.poll();
    }
    this.onChanged();
  }

  async setPeerNote(userId: string, note: string): Promise<void> {
    this.assertInitialized();
    this.assertEnabled();
    const peer = this.state!.peers.find((candidate) => candidate.userId === userId);
    if (!peer) {
      throw new Error("共享好友不存在");
    }
    const normalized = normalizePeerNote(note);
    peer.note = normalized || undefined;
    await this.persistState();
    this.onChanged();
  }

  async removePeer(userId: string, confirmed = false): Promise<boolean> {
    this.assertInitialized();
    this.assertEnabled();
    const peer = this.state!.peers.find((candidate) => candidate.userId === userId);
    if (!peer) {
      return false;
    }
    const activeLease = this.state!.leases.find(
      (lease) =>
        lease.peerUserId === userId &&
        lease.state !== "returned" &&
        lease.state !== "failed" &&
        lease.state !== "expired"
    );
    if (activeLease) {
      throw new Error("该好友仍有活动共享租约，请先归还账号后再删除好友");
    }
    if (this.activeCredentialSyncs().some((sync) => sync.peerUserId === userId)) {
      throw new Error("该好友仍有续期同步，请先停止同步后再删除好友");
    }
    if (!confirmed) {
      const choice = await this.editor.window.showWarningMessage(
        `删除好友 ${peer.note?.trim() || peer.displayName}？删除后双方需要重新发送并接受好友请求才能共享账号。`,
        { modal: true },
        "删除好友"
      );
      if (choice !== "删除好友") {
        return false;
      }
    }
    await this.cancelPeerRecoveries(userId);
    await this.request(`/v1/sharing/peers/${encodeURIComponent(userId)}/remove`, { method: "POST" });
    this.state!.peers = this.state!.peers.filter((candidate) => candidate.userId !== userId);
    this.state!.pendingRequests = this.state!.pendingRequests.filter(
      (request) => request.fromUserId !== userId && request.toUserId !== userId
    );
    this.accountUsageState.sources = this.accountUsageState.sources.filter((source) => source.sourceUserId !== userId);
    for (const sync of this.state!.credentialSyncs) {
      if (sync.peerUserId === userId) {
        this.accountUsageState.refreshResults = this.accountUsageState.refreshResults?.filter((result) => result.syncId !== sync.syncId);
        this.accountUsageSubmissions.delete(sync.syncId);
      }
    }
    this.accountUsageState.pendingRequests = this.accountUsageState.pendingRequests.filter(
      (request) =>
        !this.state!.credentialSyncs.some((sync) => sync.syncId === request.syncId && sync.peerUserId === userId)
    );
    await this.persistState();
    await this.persistAccountUsageState();
    this.onChanged();
    return true;
  }

  async addPeerById(userId: string): Promise<void> {
    this.assertInitialized();
    this.assertEnabled();
    const normalized = userId.trim();
    const profile = await this.lookupUser(normalized);
    if (profile.userId === this.getProfile().userId) {
      throw new Error("不能添加自己");
    }
    const existing = this.state!.peers.find((peer) => peer.userId === profile.userId);
    if (existing?.relationship === "trusted") {
      return;
    }
    const request = await this.request<SharingRequest>("/v1/sharing/requests", {
      method: "POST",
      body: JSON.stringify({ toUserId: profile.userId })
    });
    this.state!.peers = [
      ...this.state!.peers.filter((peer) => peer.userId !== profile.userId),
      { ...profile, relationship: "pending_outgoing", addedAt: this.now(), requestId: request.id }
    ];
    await this.persistState();
    this.onChanged();
  }

  async acceptRequest(requestId: string, accepted: boolean): Promise<void> {
    this.assertInitialized();
    this.assertEnabled();
    const request = this.state!.pendingRequests.find((candidate) => candidate.id === requestId);
    if (!request) {
      throw new Error("共享请求不存在或已处理");
    }
    try {
      await this.request(`/v1/sharing/requests/${encodeURIComponent(requestId)}/${accepted ? "accept" : "reject"}`, {
        method: "POST"
      });
    } catch (error) {
      // The Relay may have committed the state change before the response was
      // lost. Reconcile through the retryable read path before exposing the
      // action as failed; never replay the acceptance POST itself.
      if (await this.reconcileRequestAfterUncertainWrite(request, accepted)) {
        return;
      }
      throw error;
    }
    this.state!.pendingRequests = this.state!.pendingRequests.filter((candidate) => candidate.id !== requestId);
    if (accepted && request.fromProfile) {
      this.upsertTrustedPeer(request.fromProfile);
    }
    await this.persistState();
    this.onChanged();
  }

  private async reconcileRequestAfterUncertainWrite(request: SharingRequest, accepted: boolean): Promise<boolean> {
    try {
      await this.pollRequests();
    } catch {
      return false;
    }
    if (accepted) {
      return this.state!.peers.some(
        (peer) => peer.userId === request.fromUserId && peer.relationship === "trusted"
      );
    }
    return !this.state!.pendingRequests.some((candidate) => candidate.id === request.id);
  }

  async resetIdentity(confirmed = false): Promise<void> {
    this.assertInitialized();
    this.assertEnabled();
    const activeLeases = this.state!.leases.filter(
      (lease) => lease.state !== "returned" && lease.state !== "failed" && lease.state !== "expired"
    );
    if (activeLeases.length > 0 || this.activeCredentialSyncs().length > 0) {
      if (confirmed) {
        throw new Error("当前存在活动共享或续期同步，请先停止后再重新生成共享 ID");
      }
      void this.editor.window.showWarningMessage("当前存在活动共享或续期同步，请先停止后再重新生成共享 ID。 ");
      return;
    }
    if (!confirmed) {
      const choice = await this.editor.window.showWarningMessage(
        "重新生成后，本机共享 ID、好友关系和共享请求记录都会变化；账号池和账号凭据不会被删除。继续？",
        { modal: true },
        "重新生成共享 ID"
      );
      if (choice !== "重新生成共享 ID") {
        return;
      }
    }

    const displayName = this.state!.profile.displayName;
    const keys = generateSharingKeyMaterial();
    const profile = {
      userId: deriveSharingUserId(keys.identityPublicKey),
      identityPublicKey: keys.identityPublicKey,
      encryptionPublicKey: keys.encryptionPublicKey
    };
    this.keys = keys;
    this.state = normalizeState(undefined, profile);
    this.state.profile.displayName = displayName;
    this.relayToken = undefined;
    this.relayRegistrationValidatedAt = undefined;
    this.migratedSyncIds.clear();
    this.accountUsageState = createEmptyAccountUsageState();
    this.accountUsageSubmissions.clear();
    this.accountUsageRefreshResponses.clear();
    await this.persistState();
    await this.persistAccountUsageState();
    this.onChanged();
    void this.editor.window.showInformationMessage(`已生成新的共享 ID：${profile.userId}`);
  }

  async shareAccountsWithPrompt(accountIds: readonly string[], language: DashboardLanguage): Promise<void> {
    this.assertInitialized();
    this.assertEnabled();
    const peers = this.getTrustedPeers();
    if (peers.length === 0) {
      void this.editor.window.showWarningMessage(
        language === "zh" || language === "zh-hant"
          ? "还没有已接受的共享对象。请先打开账号共享，使用对方用户 ID 添加并等待对方接受。"
          : "No accepted sharing peers are available. Add a user ID and wait for the peer to accept first."
      );
      return;
    }
    const selectedPeer = await this.editor.window.showQuickPick(
      peers.map((peer) => ({
        label: peer.note?.trim() || peer.displayName,
        description: peer.note?.trim() ? `${peer.displayName} · ${peer.userId}` : peer.userId,
        peer
      })),
      { placeHolder: language === "zh" || language === "zh-hant" ? "选择共享对象" : "Choose a sharing peer" }
    );
    if (!selectedPeer) {
      return;
    }
    await this.startCredentialSyncWithPeer(accountIds, selectedPeer.peer.userId);
  }

  async shareAccountsWithPeer(accountIds: readonly string[], peerUserId: string, expiresAt: number): Promise<void> {
    this.assertInitialized();
    this.assertEnabled();
    const peer = this.getTrustedPeers().find((candidate) => candidate.userId === peerUserId.trim());
    if (!peer) {
      throw new Error("共享对象尚未接受好友请求");
    }
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
      throw new Error("归还期限必须在当前时间之后");
    }
    await this.shareAccounts(accountIds, peer, expiresAt);
  }

  async startCredentialSyncWithPeer(accountIds: readonly string[], peerUserId: string): Promise<void> {
    await this.createCredentialSync(accountIds, peerUserId);
  }

  private async createCredentialSync(
    accountIds: readonly string[], peerUserId: string, recovery?: VersionRecovery
  ): Promise<void> {
    this.assertInitialized();
    this.assertEnabled();
    await this.ensureRelayRegistration();
    const uniqueIds = [...new Set(accountIds)].filter(Boolean);
    if (uniqueIds.length === 0 || uniqueIds.length > MAX_SHARED_ACCOUNTS) {
      throw new Error(`一次最多同步 ${MAX_SHARED_ACCOUNTS} 个账号`);
    }
    const peer = this.getTrustedPeers().find((candidate) => candidate.userId === peerUserId.trim());
    if (!peer) {
      throw new Error("同步对象尚未接受好友请求");
    }
    if (
      this.activeCredentialSyncs().some(
        (sync) => sync.peerUserId === peer.userId && sync.accountIds.some((id) => uniqueIds.includes(id))
      )
    ) {
      throw new Error("所选账号已经同步给该设备");
    }
    await this.request<{ credentialSyncs: CredentialSyncRelayRecord[] }>("/v1/sharing/credential-syncs/inbox");
    this.credentialSyncEndpointRetryAt = 0;
    const accounts = await Promise.all(uniqueIds.map((id) => this.repo.getAccount(id)));
    for (const account of accounts) {
      if (!account || isSub2ApiAccount(account)) {
        throw new Error("续期同步只支持已保存的 ChatGPT OAuth 账号");
      }
      if (recovery && (!recovery.accounts.some((saved) =>
        saved.id === account.id && saved.binding === accountBinding(account)) ||
        this.options.sharedOnOtherRoute?.(account.id, peer.userId))) {
        throw new Error("待恢复的账号已变更");
      }
      const followerSync = this.state!.credentialSyncs.some(
        (sync) => sync.role === "follower" && sync.accountIds.includes(account.id)
      );
      if (account.sharing || account.credentialSync?.role === "follower" || followerSync) {
        throw new Error(`账号 ${account.email} 已处于共享或续期同步状态`);
      }
      const tokens = await this.repo.getTokens(account.id, { forceReload: true });
      if (!tokens?.accessToken || !tokens.idToken) {
        throw new Error(`账号 ${account.email} 缺少可用 OAuth 凭据`);
      }
      const fresh = await ensureFreshAccountTokens(this.repo, account.id, {
        fallbackTokens: tokens,
        providerAccountId: account.accountId
      });
      if (!fresh?.accessToken || !fresh.idToken) {
        throw new Error(`账号 ${account.email} 尚未取得可同步的当前凭据`);
      }
    }

    const exported = await this.repo.exportSharedAccounts(uniqueIds);
    if (exported.length !== uniqueIds.length) {
      throw new Error("部分账号缺少可同步的 OAuth 凭据");
    }
    if (recovery) {
      await this.reloadLocalState();
      const pending = this.state!.versionRecoveries?.find((wait) => wait.syncId === recovery.syncId);
      const trusted = this.getTrustedPeers().find((item) => item.userId === peer.userId);
      if (this.disposed || !this.enabled || this.options.ownsSharingLease?.() === false ||
          !pending?.probe || pending.probe.expiresAt <= this.now() || !isDeepStrictEqual(pending, recovery) ||
          !trusted || !this.samePairing(recovery) || peerBinding(trusted) !== recovery.peerKey ||
          exported.some((entry) => !entry.id || !uniqueIds.includes(entry.id)) ||
          this.activeCredentialSyncs().some((item) =>
            item.peerUserId === peer.userId && item.accountIds.some((id) => uniqueIds.includes(id)))) {
        return;
      }
    }
    const syncId = randomUUID();
    const followerAccounts = exported.map(withoutRefreshToken);
    const eventId = randomUUID();
    const snapshot: CredentialSyncPackage = {
      schema: CREDENTIAL_SYNC_PACKAGE_SCHEMA,
      syncId,
      managerVersion: this.managerVersion || undefined,
      version: 1,
      eventId,
      accounts: followerAccounts
    };
    const envelope = encryptSharingPayload(
      snapshot,
      this.keys!,
      this.getProfile().userId,
      peer.userId,
      peer.encryptionPublicKey,
      this.now()
    );
    const record: CredentialSyncRecord = {
      syncId,
      ...(this.options.direct ? { transport: "direct" as const } : {}),
      role: "primary",
      state: "pending",
      peerUserId: peer.userId,
      peerDisplayName: peer.displayName,
      accountIds: uniqueIds,
      version: 0,
      pendingUpdate: {
        initial: true,
        version: 1,
        eventId,
        envelope,
        credentialFingerprint: credentialSnapshotFingerprint(exported),
        attempts: 0
      },
      createdAt: this.now()
    };
    // Consume the intent and create the new pending grant in the same write.
    // Manual re-sharing also supersedes a matching automatic recovery.
    this.state!.versionRecoveries = (this.state!.versionRecoveries ?? []).flatMap((wait) => {
      if (wait.peerUserId !== peer.userId) return [wait];
      const remaining = wait.accounts.filter(({ id }) => !uniqueIds.includes(id));
      return remaining.length ? [{ ...wait, accounts: remaining }] : [];
    });
    this.state!.credentialSyncs = [...this.state!.credentialSyncs, record];
    await this.persistState();
    // Each marker updates the same account index. Parallel writes can lose a sibling.
    for (const accountId of uniqueIds) await this.reconcileAccountCredentialSyncMarker(accountId);

    try {
      await this.publishCredentialSyncRecord(record, exported);
    } catch (error) {
      console.warn(`[codexAccounts] credential sync is queued for retry: ${describeError(error)}`);
    }
    this.onChanged();
  }

  async stopCredentialSyncForAccount(accountId: string, syncId?: string): Promise<boolean> {
    this.assertInitialized();
    this.assertEnabled();
    const normalizedSyncId = syncId?.trim();
    if (normalizedSyncId && this.hasVersionRecovery(accountId, normalizedSyncId)) {
      return this.cancelVersionRecovery(accountId, normalizedSyncId);
    }
    const sync = this.activeCredentialSyncs().find(
      (candidate) =>
        candidate.accountIds.includes(accountId) &&
        (normalizedSyncId === undefined || normalizedSyncId.length === 0 || candidate.syncId === normalizedSyncId)
    );
    if (!sync) {
      return false;
    }
    if (sync.pendingRecovery) {
      // An explicit stop wins over an automatic stop still awaiting delivery.
      delete sync.pendingRecovery;
      await this.persistState();
    }
    await this.ensureRelayRegistration();
    if (sync.role === "follower") {
      // Relay acknowledges the caller immediately when it accepts a stop.
      // Persist the intent before sending it so local cleanup can be retried.
      sync.pendingStop = true;
      await this.persistState();
    }
    await this.finishCredentialSyncStop(sync);
    return true;
  }

  private async prepareVersionRecovery(
    sync: CredentialSyncRecord, peer: SharingPeer, reason: VersionRecovery["reason"], priorVersion?: string
  ): Promise<VersionRecovery | undefined> {
    if (peer.relationship !== "trusted") return undefined;
    const records = await this.repo.listAccounts();
    const accounts = records
      .filter((record) => sync.accountIds.includes(record.id) && !record.sharing &&
        record.credentialSync?.role !== "follower" && !isSub2ApiAccount(record))
      .map((record) => ({ id: record.id, binding: accountBinding(record) }));
    if (!accounts.length) return undefined;
    return {
      syncId: sync.syncId, peerUserId: peer.userId, peerKey: peerBinding(peer),
      pairingId: this.options.direct?.pairingId?.(),
      accounts, reason, priorVersion
    };
  }

  async cancelPeerRecoveries(peerId: string, accountIds?: readonly string[]): Promise<void> {
    await this.reloadLocalState();
    for (const wait of this.state!.versionRecoveries ?? []) {
      if (wait.peerUserId !== peerId) continue;
      const affected = wait.accounts.find((account) => !accountIds || accountIds.includes(account.id));
      if (affected) await this.cancelVersionRecovery(affected.id, wait.syncId, accountIds);
    }
  }

  private async cancelVersionRecovery(accountId: string, syncId: string, accountIds?: readonly string[]): Promise<boolean> {
    const result = await withPeerFileLease(this.recoveryLock(syncId), 4000, async () => {
      await this.reloadLocalState();
      const wait = this.state!.versionRecoveries?.find((pending) =>
        pending.syncId === syncId && pending.accounts.some((item) => item.id === accountId));
      if (!wait) return false;
      this.state!.versionRecoveries = this.state!.versionRecoveries!.filter((item) => item.syncId !== wait.syncId);
      const remaining = accountIds && wait.accounts.filter((item) => !accountIds.includes(item.id));
      if (remaining?.length) {
        this.state!.versionRecoveries.push({ ...wait, accounts: remaining, probe: undefined });
      }
      await this.persistState();
      this.onChanged();
      if (wait.probe) {
        // A delayed reply cannot restart a cancelled share, even if the peer is offline.
        await this.request(`/v1/sharing/transfers/${encodeURIComponent(wait.probe.transferId)}/cancel`,
          { method: "POST" }).catch(() => undefined);
      }
      return true;
    });
    if (result === undefined) throw new Error("正在处理自动恢复，请稍后再试");
    return result;
  }

  private async pollVersionRecoveries(transfers: readonly SharingTransfer[]): Promise<void> {
    if (!this.state!.versionRecoveries?.length || !this.managerVersion) return;
    const accounts = await this.repo.listAccounts();
    for (const { syncId } of this.state!.versionRecoveries) {
      if (this.disposed || !this.enabled || this.options.ownsSharingLease?.() === false) return;
      // A slow or unreachable peer cannot hold the other peers' cancellation locks.
      await withPeerFileLease(this.recoveryLock(syncId), 0, async () => {
        await this.reloadLocalState();
        const wait = this.state!.versionRecoveries?.find((item) => item.syncId === syncId);
        if (wait) await this.checkVersionRecovery(wait, accounts, transfers);
      }).catch((error: unknown) => {
        console.warn("[codexAccounts] version recovery deferred", describeError(error));
      });
    }
  }

  private recoveryLock(syncId: string): string {
    return this.localStatePath + ".recovery-" + createHash("sha256").update(syncId).digest("hex");
  }

  private async checkVersionRecovery(
    wait: VersionRecovery, accounts: readonly CodexAccountRecord[], transfers: readonly SharingTransfer[]
  ): Promise<void> {
    const peer = this.getTrustedPeers().find((item) => item.userId === wait.peerUserId);
    const eligible = wait.accounts.filter((saved) => {
      const account = accounts.find((item) => item.id === saved.id);
      return account && !account.sharing && !isSub2ApiAccount(account) &&
        account.credentialSync?.role !== "follower" && accountBinding(account) === saved.binding &&
        !this.options.sharedOnOtherRoute?.(account.id, wait.peerUserId) &&
        !this.activeCredentialSyncs().some((item) =>
          item.peerUserId === wait.peerUserId && item.accountIds.includes(account.id));
    });
    if (!peer || !this.samePairing(wait) || peerBinding(peer) !== wait.peerKey || !eligible.length) {
      this.state!.versionRecoveries = this.state!.versionRecoveries!.filter((item) => item.syncId !== wait.syncId);
      await this.persistState();
      this.onChanged();
      return;
    }
    if (eligible.length !== wait.accounts.length) {
      wait.accounts = eligible;
      delete wait.probe;
      await this.persistState();
      this.onChanged();
      return;
    }
    const now = this.now();
    const self = this.getProfile().userId;
    const previous = wait.probe;
    if (previous && previous.expiresAt > now) {
      const delivery = transfers.find((item) => item.id === previous.transferId);
      if (delivery && confirmedUpgrade(wait, delivery, peer, this.keys!, self, this.managerVersion, now)) {
        await this.createCredentialSync(eligible.map(({ id }) => id), peer.userId, wait);
      }
      return;
    }
    const probe = createVersionProbe(wait.syncId, now);
    const envelope = encryptSharingPayload(probe, this.keys!, self, peer.userId, peer.encryptionPublicKey, now);
    const sent = await this.request<SharingTransfer>("/v1/sharing/transfers", {
      method: "POST",
      body: JSON.stringify({
        transferId: randomUUID(), recipientUserId: peer.userId, expiresAt: probe.expiresAt, envelope
      })
    });
    if (sent.fromUserId === self && sent.toUserId === peer.userId && sent.expiresAt === probe.expiresAt) {
      wait.probe = { transferId: sent.id, nonce: probe.nonce, expiresAt: probe.expiresAt };
      await this.persistState();
    }
  }

  private async finishCredentialSyncStop(sync: CredentialSyncRecord, automatic = false): Promise<void> {
    const reason = sync.access?.stop;
    const peer = reason && this.state!.peers.find((item) => item.userId === sync.peerUserId);
    const recovery = automatic && sync.role === "primary" ? sync.pendingRecovery : undefined;
    const noticeEnvelope = peer && encryptSharingPayload(
      { schema: "sharing-stop/v1", syncId: sync.syncId, reason, managerVersion: this.managerVersion, autoRestore: !!recovery },
      this.keys!, this.getProfile().userId, peer.userId, peer.encryptionPublicKey, this.now()
    );
    const route = `/v1/sharing/credential-syncs/${encodeURIComponent(sync.syncId)}`;
    let stopped: CredentialSyncRelayRecord | undefined;
    try {
      stopped = await this.request<CredentialSyncRelayRecord>(`${route}/stop`, {
        method: "POST", ...(noticeEnvelope && { body: JSON.stringify({ noticeEnvelope }) })
      });
    } catch (error) {
      // Recover a lost POST reply while the relay still knows who stopped
      // this relationship. A missing record alone cannot authorize a re-share.
      if (recovery && readStatusCode(error) !== 404) {
        stopped = await this.request<CredentialSyncRelayRecord>(route).catch(() => undefined);
      }
      if (stopped?.state !== "stopped" && ((!sync.pendingStop && !reason) || readStatusCode(error) !== 404)) throw error;
    }
    const confirmed = stopped?.state === "stopped" && stopped.syncId === sync.syncId &&
      stopped.fromUserId === this.getProfile().userId && stopped.stoppedBy === stopped.fromUserId &&
      stopped.toUserId === sync.peerUserId;
    await this.clearCredentialSyncLocally(sync, sync.role === "follower", confirmed ? recovery : undefined);
    this.onChanged();
  }

  private async sharingNotice(
    sync: CredentialSyncRecord, reason: SharingNotice["reason"], peerVersion?: string,
    options: { deadline?: number; partial?: boolean; account?: string; autoRestore?: boolean } = {}
  ): Promise<void> {
    const peer = this.state!.peers.find((candidate) => candidate.userId === sync.peerUserId);
    const id = reason === "missingVersion"
      ? `upgrade:${sync.peerUserId}:${options.deadline}`
      : `${sync.syncId}:${reason}:${options.account ?? ""}`;
    await queueSharingNotice(getPrivateStatePaths(this.context).root, {
      id, role: sync.role, reason, peer: peer?.note || peer?.displayName || sync.peerDisplayName || "",
      peerVersion, localVersion: this.managerVersion, ...options
    }).catch((error: unknown) => console.warn("[codexAccounts] could not queue sharing notice", describeError(error)));
  }

  private async notifyStoppedFollower(sync: CredentialSyncRecord, remote: CredentialSyncRelayRecord): Promise<void> {
    if (remote.fromUserId !== sync.peerUserId || remote.stoppedBy !== sync.peerUserId) return;
    const peer = this.getTrustedPeers().find((candidate) => candidate.userId === sync.peerUserId);
    if (peer && remote.noticeEnvelope) {
      try {
        const notice = decryptSharingPayload(remote.noticeEnvelope, this.keys!, this.getProfile().userId, peer) as {
          schema?: string; syncId?: string; reason?: StopReason; managerVersion?: string; autoRestore?: boolean;
        };
        if (notice?.schema === "sharing-stop/v1" && notice.syncId === sync.syncId &&
            (notice.reason === "unknownExpired" || notice.reason === "outdated" || notice.reason === "cycleMismatch")) {
          return this.sharingNotice(sync, notice.reason, reportedVersion(notice.managerVersion),
            { autoRestore: notice.autoRestore === true && notice.reason !== "cycleMismatch" });
        }
      } catch {
        // An unreadable optional notice must never prevent credential cleanup.
      }
    }
    await this.sharingNotice(sync, "stopped");
  }

  async shareAccounts(accountIds: readonly string[], peer: SharingPeer, expiresAt: number): Promise<void> {
    this.assertInitialized();
    this.assertEnabled();
    const uniqueIds = [...new Set(accountIds)].filter(Boolean);
    if (uniqueIds.length === 0 || uniqueIds.length > MAX_SHARED_ACCOUNTS) {
      throw new Error(`一次最多共享 ${MAX_SHARED_ACCOUNTS} 个账号`);
    }
    if (peer.relationship !== "trusted") {
      throw new Error("共享对象尚未接受好友请求");
    }
    const accounts = await this.repo.exportSharedAccounts(uniqueIds);
    if (accounts.length !== uniqueIds.length) {
      throw new Error("部分账号缺少可共享的 OAuth 凭据");
    }
    const existing = await Promise.all(uniqueIds.map((id) => this.repo.getAccount(id)));
    const alreadyShared = existing.find(
      (account) => account?.sharing !== undefined || account?.credentialSync !== undefined
    );
    if (alreadyShared) {
      throw new Error(`账号 ${alreadyShared.email} 已处于共享租约中`);
    }
    for (const account of existing) {
      if (account?.isActive) {
        const switched = await this.options.switchAway?.(account.id);
        if (!switched) {
          throw new Error(`账号 ${account.email} 当前正在使用，且没有安全的本机替代账号，暂不能共享`);
        }
      }
    }
    const previousPoolState = new Map(
      existing
        .filter((account): account is CodexAccountRecord => Boolean(account))
        .map((account) => [account.id, Boolean(account.balancePoolEnabled)])
    );
    const leaseId = randomUUID();
    const packageValue: SharingPackage = {
      schema: SHARING_PACKAGE_SCHEMA,
      leaseId,
      expiresAt,
      accounts
    };
    const envelope = encryptSharingPayload(
      packageValue, this.keys!, this.getProfile().userId, peer.userId, peer.encryptionPublicKey, this.now()
    );
    const lease: SharingLease = {
      leaseId,
      transferId: leaseId,
      direction: "outgoing",
      state: "shared",
      peerUserId: peer.userId,
      peerDisplayName: peer.displayName,
      accountIds: uniqueIds,
      expiresAt,
      createdAt: this.now(),
      handshakeDeadlineAt: this.now() + SHARING_HANDSHAKE_TIMEOUT_MS,
      ownerAccountStates: existing
        .filter((account): account is CodexAccountRecord => Boolean(account))
        .map((account) => ({
          accountId: account.id,
          isHidden: Boolean(account.isHidden),
          balancePoolEnabled: Boolean(account.balancePoolEnabled)
        })),
      ...(this.options.direct ? { transport: "direct" as const, pendingEnvelope: envelope } : {})
    };
    await this.repo.removeFromBalancePool(uniqueIds);
    if (this.options.direct) {
      this.state!.leases.push(lease);
      await this.persistState();
      try {
        await this.publishDirectLease(lease);
      } catch (error) {
        this.onChanged();
        throw new Error(`直连借出已保存，连接恢复后会继续处理。 ${describeError(error)}`);
      }
    } else {
      try {
        const transfer = await this.request<SharingTransfer>("/v1/sharing/transfers", {
          method: "POST",
          body: JSON.stringify({ recipientUserId: peer.userId, expiresAt, envelope })
        });
        lease.transferId = transfer.id;
      } catch (error) {
        for (const [accountId, enabled] of previousPoolState) {
          await this.repo.setBalancePoolMembership(accountId, enabled).catch(() => undefined);
        }
        throw error;
      }
      this.state!.leases.push(lease);
      await this.markOutgoingLease(lease);
    }
    await this.persistState();
    this.onChanged();
    void this.editor.window.showInformationMessage(
      `已将 ${uniqueIds.length} 个账号共享给 ${peer.displayName}，归还期限为 ${formatDate(expiresAt)}。`
    );
  }

  private async markOutgoingLease(lease: SharingLease): Promise<void> {
    for (const accountId of lease.accountIds) {
      await this.repo.setAccountSharingInfo(accountId, sharingInfoForLease(lease, "shared"));
    }
    await this.repo.hideAccounts(lease.accountIds);
  }

  private async publishDirectLease(lease: SharingLease): Promise<void> {
    const envelope = lease.pendingEnvelope;
    if (!envelope) {
      return;
    }
    // Keep the owner marked as lent out until a response or a later poll
    // determines whether the peer recorded the hand-off.
    await this.markOutgoingLease(lease);
    await this.request("/v1/sharing/transfers", {
      method: "POST",
      body: JSON.stringify({
        transferId: lease.transferId, recipientUserId: lease.peerUserId, expiresAt: lease.expiresAt, envelope
      })
    });
    lease.pendingEnvelope = undefined;
    await this.persistState();
  }

  async returnLease(
    leaseId: string,
    reason: "manual" | "expired" | "quota_exhausted" = "manual",
    requestedAccountIds?: readonly string[]
  ): Promise<boolean> {
    this.assertInitialized();
    this.assertEnabled();
    const lease = this.state!.leases.find(
      (candidate) => candidate.leaseId === leaseId && candidate.direction === "incoming"
    );
    if (!lease || lease.state === "returned") {
      return false;
    }
    const targetIds = requestedAccountIds
      ? [...new Set(requestedAccountIds)].filter((accountId) => lease.accountIds.includes(accountId))
      : [...lease.accountIds];
    if (targetIds.length === 0) {
      return false;
    }
    if (lease.pendingReturn) {
      await this.submitReturn(lease, lease.pendingReturn);
      return true;
    }
    const accounts = await Promise.all(targetIds.map((accountId) => this.repo.getAccount(accountId)));
    for (const account of accounts) {
      if (account?.isActive) {
        const switched = await this.options.switchAway?.(account.id);
        if (!switched) {
          lease.state = "return_pending";
          lease.returnReason = reason;
          await this.markLeaseAccounts(lease, "return_pending", targetIds);
          await this.persistState();
          this.onChanged();
          return false;
        }
      }
    }
    const returningAll = targetIds.length === lease.accountIds.length;
    const peer = this.state!.peers.find(
      (candidate) => candidate.userId === lease.peerUserId && candidate.relationship === "trusted"
    );
    if (!peer) {
      throw new Error("归还账号所需的共享好友身份不可用");
    }
    const returnedAccounts = await this.repo.exportSharedAccountsForReturn(targetIds, lease.leaseId);
    if (returnedAccounts.length !== targetIds.length) {
      throw new Error("无法读取共享账号的最新凭据，归还未完成");
    }
    const returnPackage: SharingReturnPackage = {
      schema: SHARING_RETURN_PACKAGE_SCHEMA,
      leaseId: lease.leaseId,
      transferId: lease.transferId,
      accounts: returnedAccounts
    };
    const returnEnvelope = encryptSharingPayload(
      returnPackage,
      this.keys!,
      this.getProfile().userId,
      peer.userId,
      peer.encryptionPublicKey,
      this.now()
    );
    const returnPayload: SharingReturnEnvelope = {
      accountIds: targetIds,
      envelope: returnEnvelope
    };
    lease.state = "return_pending";
    lease.returnReason = reason;
    await this.markLeaseAccounts(lease, "return_pending", targetIds);
    const submission = { accountIds: targetIds, complete: returningAll, returnEnvelope: returnPayload };
    if (lease.transport === "direct") {
      lease.pendingReturn = submission;
    }
    await this.persistState();
    this.scheduleReturnConfirmationPolling(lease.leaseId);
    try {
      await this.submitReturn(lease, submission);
    } catch (error) {
      this.onChanged();
      throw error;
    }
    return true;
  }

  private async submitReturn(lease: SharingLease, submission: NonNullable<SharingLease["pendingReturn"]>): Promise<void> {
    const transfer = await this.request<SharingTransfer>(
      `/v1/sharing/transfers/${encodeURIComponent(lease.transferId)}/return`,
      { method: "POST", body: JSON.stringify(submission) }
    );
    await this.removeIncomingLeaseAccounts(lease, submission.accountIds);
    lease.pendingReturn = undefined;
    await this.applyIncomingReturnConfirmation(lease, transfer.ownerConfirmedAccountIds);
    await this.persistState();
    this.onChanged();
  }

  async returnAccount(accountId: string): Promise<boolean> {
    this.assertInitialized();
    this.assertEnabled();
    const lease = this.state!.leases.find(
      (candidate) =>
        candidate.direction === "incoming" &&
        candidate.state !== "returned" &&
        candidate.state !== "failed" &&
        candidate.accountIds.includes(accountId)
    );
    if (!lease) {
      return false;
    }
    return this.returnLease(lease.leaseId, "manual", [accountId]);
  }

  async openManagement(language: DashboardLanguage): Promise<void> {
    this.assertInitialized();
    this.assertEnabled();
    let close = false;
    while (!close) {
      const profile = this.getProfile();
      const choice = await this.editor.window.showQuickPick(
        [
          { label: `复制我的共享 ID：${profile.userId}`, action: "copy" },
          { label: "搜索/添加用户", action: "add" },
          { label: "删除好友", action: "remove" },
          { label: `处理待接受请求（${this.state!.pendingRequests.length}）`, action: "requests" },
          { label: "重新生成本机共享 ID", action: "reset" },
          {
            label: `归还收到的账号（${this.state!.leases.filter((lease) => lease.direction === "incoming" && lease.state !== "returned").length}）`,
            action: "return"
          },
          { label: "查看共享状态", action: "status" },
          { label: "配置共享 Relay", action: "configure" },
          { label: language === "zh" || language === "zh-hant" ? "关闭" : "Close", action: "close" }
        ],
        { placeHolder: `我的共享 ID：${profile.userId}` }
      );
      if (!choice || choice.action === "close") {
        close = true;
        continue;
      }
      if (choice.action === "copy") {
        await this.editor.env.clipboard.writeText(profile.userId);
        void this.editor.window.showInformationMessage(`已复制共享 ID：${profile.userId}`);
      } else if (choice.action === "add") {
        await this.addPeerFromPrompt();
      } else if (choice.action === "remove") {
        await this.removePeerFromPrompt();
      } else if (choice.action === "requests") {
        await this.handleRequestPrompt();
      } else if (choice.action === "reset") {
        await this.resetIdentity();
      } else if (choice.action === "return") {
        await this.handleReturnPrompt();
      } else if (choice.action === "status") {
        this.showStatus();
      } else if (choice.action === "configure") {
        await this.configureRelay();
      }
    }
  }

  private async pollInternal(): Promise<void> {
    await this.reloadUsageView();
    this.schedulePrimaryQuotaCheck();
    await this.options.direct?.poll();
    if (!(await this.ensureRelayRegistration())) {
      return;
    }
    // The sender cancels an unconfirmed hand-off after 60 seconds. Check the
    // transfer inbox before the less urgent peer-request and sent-transfer
    // scans so a transient DERP stall cannot consume the whole handshake
    // window before the recipient sees the envelope.
    await this.pollIncomingTransfers();
    await this.pollReturnConfirmations();
    await this.pollRequests();
    await this.pollSentTransfers();
    await this.reconcileTerminalOutgoingLeases();
    await this.pollLeaseConditions();
    await this.pollCredentialSyncs();
  }

  private async pollCredentialSyncs(): Promise<void> {
    if (this.credentialSyncEndpointRetryAt > this.now()) {
      return;
    }
    let changed = false;
    let publishError: unknown;
    for (const sync of this.activeCredentialSyncs().filter((record) => record.pendingStop)) {
      try {
        await this.finishCredentialSyncStop(sync);
      } catch (error) {
        publishError ??= error;
      }
    }
    let incoming: {
      credentialSyncs: CredentialSyncRelayRecord[];
      usageRequests?: AccountUsageReadRequest[];
      usageUpdates?: AccountUsageUpdate[];
    };
    try {
      incoming = await this.request<{
        credentialSyncs: CredentialSyncRelayRecord[];
        usageRequests?: AccountUsageReadRequest[];
        usageUpdates?: AccountUsageUpdate[];
      }>("/v1/sharing/credential-syncs/inbox");
      this.credentialSyncEndpointRetryAt = 0;
    } catch (error) {
      if (readStatusCode(error) === 404) {
        this.credentialSyncEndpointRetryAt = this.now() + 60_000;
        if (this.state!.credentialSyncs.length === 0) {
          return;
        }
      }
      throw error;
    }
    if (await this.processIncomingAccountUsageUpdates(incoming.usageUpdates ?? [])) {
      this.onChanged();
    }
    for (const remote of incoming.credentialSyncs ?? []) {
      if (this.migratedSyncIds.has(remote.syncId)) {
        continue;
      }
      let local = this.state!.credentialSyncs.find((candidate) => candidate.syncId === remote.syncId);
      if (remote.state === "stopped") {
        try {
          if (local?.role === "follower") {
            await this.notifyStoppedFollower(local, remote);
            await this.clearCredentialSyncLocally(local, true);
            changed = true;
          }
          await this.acknowledgeCredentialSyncStop(remote);
        } catch (error) {
          publishError ??= error;
        }
        continue;
      }

      const peer = this.state!.peers.find(
        (candidate) => candidate.userId === remote.fromUserId && candidate.relationship === "trusted"
      );
      if (!peer) {
        const stopped = await this.request<CredentialSyncRelayRecord>(
          `/v1/sharing/credential-syncs/${encodeURIComponent(remote.syncId)}/stop`,
          { method: "POST" }
        );
        await this.acknowledgeCredentialSyncStop(stopped);
        continue;
      }
      if (local?.role === "primary" || local?.pendingStop) {
        continue;
      }
      let packageValue: CredentialSyncPackage | undefined;
      if (!local && this.options.direct) {
        packageValue = this.decryptCredentialSyncSnapshot(remote, peer);
        local = await this.options.direct.adoptFollower(remote);
      }
      if (local && remote.version <= local.version) {
        if (remote.version === local.version && local.role === "follower" && local.state === "active" &&
            local.peerUserId === peer.userId && remote.state === "active" && this.repo.restoreMissingFollowerLogin) {
          try {
            // A legacy client could have accepted a smaller batch without
            // applying the signed removals. Reconcile it once after upgrade.
            if (!this.checkedLegacyRemovals.has(local.syncId)) {
              const accounts = await this.repo.listAccounts();
              if (accounts.some((account) => account.credentialSync?.syncId === remote.syncId &&
                  !local!.accountIds.includes(account.id))) {
                packageValue ??= this.decryptCredentialSyncSnapshot(remote, peer);
                await this.applySignedRemovals(packageValue, peer, accounts);
              }
              this.checkedLegacyRemovals.add(local.syncId);
            }
            for (const id of local.accountIds) {
              const tokens = await this.repo.getTokens(id, { syncExternal: false });
              if (tokens?.idToken && tokens.accessToken) continue;
              packageValue ??= this.decryptCredentialSyncSnapshot(remote, peer);
              const entry = packageValue.accounts.find(item => previewSharedEntry(item).storageId === id);
              if (entry && await this.repo.restoreMissingFollowerLogin(id, local.syncId, peer.userId, restoreSharedTokens(entry))) {
                changed = true;
              }
            }
          } catch (error) {
            publishError ??= error;
          }
        }
        if ((local.acknowledgedVersion ?? 0) < local.version) {
          await this.acknowledgeCredentialSyncVersion(local, local.version);
          changed = true;
        }
        continue;
      }

      packageValue ??= this.decryptCredentialSyncSnapshot(remote, peer);
      const snapshot = packageValue;
      const accountIds = await this.serializeImports(() => local?.pendingStop
        ? Promise.resolve(undefined)
        : this.applyCredentialSyncSnapshot(snapshot, remote.syncId, peer));
      if (!accountIds) {
        continue;
      }
      if (local) {
        local.version = remote.version;
        local.acknowledgedVersion = local.acknowledgedVersion ?? 0;
        local.accountIds = accountIds;
      } else {
        const record: CredentialSyncRecord = {
          syncId: remote.syncId,
          ...(this.options.direct ? { transport: "direct" as const } : {}),
          role: "follower",
          state: "active",
          peerUserId: peer.userId,
          peerDisplayName: peer.displayName,
          accountIds,
          version: remote.version,
          acknowledgedVersion: 0,
          createdAt: remote.createdAt
        };
        this.state!.credentialSyncs.push(record);
      }
      await this.persistState();
      await this.acknowledgeCredentialSyncVersion(
        local ?? this.state!.credentialSyncs.find((candidate) => candidate.syncId === remote.syncId)!,
        remote.version
      );
      changed = true;
    }

    // Apply logins delivered in this poll before probing the corresponding workspace.
    this.processIncomingAccountUsageRequests(incoming.usageRequests ?? []);
    for (const pending of this.activeCredentialSyncs().filter(
      (sync) => sync.role === "primary" && sync.state === "pending"
    )) {
      try {
        const before = JSON.stringify(pending);
        await this.publishCredentialSyncRecord(pending);
        changed ||= before !== JSON.stringify(pending);
      } catch (error) {
        console.warn(`[codexAccounts] initial credential sync queued: ${describeError(error)}`);
        publishError ??= error;
      }
    }

    const sent = await this.request<{
      credentialSyncs: CredentialSyncRelayRecord[];
      usageRequests?: AccountUsageReadRequest[];
      usageUpdates?: AccountUsageUpdate[];
    }>("/v1/sharing/credential-syncs/sent");
    if (await this.processSentAccountUsageRequests(sent.usageRequests ?? [])) {
      this.onChanged();
    }
    await this.reviewSharedAccess();
    const queued = this.accountUsageState.queuedRefreshSyncIds;
    if (queued?.length) {
      const pending = new Set(this.accountUsageState.pendingRequests.map((request) => request.syncId));
      const ready = this.activeCredentialSyncs()
        .filter((sync) => sync.role === "primary" && sync.state === "active" &&
          queued.includes(sync.syncId) && !pending.has(sync.syncId))
        .map((sync) => sync.syncId);
      if (ready.length) {
        await this.sendUsageRefreshRequests(ready).catch((error: unknown) => {
          console.warn("[codexAccounts] follower usage refresh remains queued:", describeError(error));
        });
      }
    }
    for (const remote of sent.credentialSyncs ?? []) {
      const local = this.activeCredentialSyncs().find(
        (candidate) => candidate.syncId === remote.syncId && candidate.role === "primary"
      );
      if (!local) {
        if (remote.state === "stopped") {
          await this.acknowledgeCredentialSyncStop(remote);
        }
        continue;
      }
      if (remote.state === "stopped") {
        await this.clearCredentialSyncLocally(local, false,
          remote.stoppedBy === this.getProfile().userId && remote.toUserId === local.peerUserId
            ? local.pendingRecovery : undefined);
        await this.acknowledgeCredentialSyncStop(remote);
        changed = true;
        continue;
      }
      if (local.access?.stop) continue;
      try {
        const before = JSON.stringify(local);
        const latest = await this.repo.exportSharedAccounts(local.accountIds);
        await this.publishCredentialSyncRecord(local, latest, remote);
        changed ||= before !== JSON.stringify(local);
      } catch (error) {
        console.warn(`[codexAccounts] credential sync update queued: ${describeError(error)}`);
        publishError ??= error;
      }
    }
    this.scheduleFollowerAccountUsageUpdates();
    if (changed) {
      await this.persistState();
      this.onChanged();
    }
    if (publishError) {
      throw new Error(`Credential sync update failed: ${describeError(publishError)}`);
    }
  }

  private processIncomingAccountUsageRequests(requests: readonly AccountUsageReadRequest[]): void {
    const now = this.now();
    for (const [id, response] of this.accountUsageRefreshResponses) {
      if (response.expiresAt <= now) {
        this.accountUsageRefreshResponses.delete(id);
      }
    }
    const followerSyncs = this.state!.credentialSyncs.filter(
      (sync) => sync.role === "follower" && sync.state === "active"
    );
    if (followerSyncs.length === 0 || requests.length === 0) {
      return;
    }
    const refreshDeadline = requests.reduce(
      (latest, request) => (request.refresh ? Math.max(latest, request.expiresAt) : latest),
      now
    );
    let freshUsage: Promise<FollowerUsageSnapshot> | undefined;
    const refreshUsage = (): Promise<FollowerUsageSnapshot> =>
      (freshUsage ??= this.refreshFollowerAccountUsage(Math.max(0, refreshDeadline - this.now())));
    for (const request of requests) {
      const sync = followerSyncs.find((candidate) => candidate.syncId === request.syncId);
      if (!sync || request.state !== "pending" || request.expiresAt <= now) {
        continue;
      }
      if (this.accountUsageResponseInFlight.has(request.id)) {
        continue;
      }
      const peer = this.state!.peers.find(
        (candidate) => candidate.userId === sync.peerUserId && candidate.relationship === "trusted"
      );
      if (!peer) {
        continue;
      }
      const key = createHash("sha256").update(request.id).digest("hex");
      const task = this.withUsageLease(`reply-${key}`, async () => {
        if (!this.options.direct) {
          const inbox = await this.request<{ usageRequests?: AccountUsageReadRequest[] }>("/v1/sharing/credential-syncs/inbox");
          if (!inbox.usageRequests?.some((entry) => entry.id === request.id && entry.state === "pending")) {
            return;
          }
        }
        await this.respondToAccountUsageRequest(request, { ...sync, accountIds: [...sync.accountIds] }, peer, refreshUsage);
      }).catch((error: unknown) => {
        console.warn(`[codexAccounts] account usage response queued: ${describeError(error)}`);
      });
      this.accountUsageResponseInFlight.set(request.id, task);
      void task.then(() => {
        if (this.accountUsageResponseInFlight.get(request.id) === task) {
          this.accountUsageResponseInFlight.delete(request.id);
        }
      });
    }
  }

  private async respondToAccountUsageRequest(
    request: AccountUsageReadRequest,
    sync: CredentialSyncRecord,
    peer: SharingPeer,
    refreshUsage: () => Promise<FollowerUsageSnapshot>
  ): Promise<void> {
    let body = this.accountUsageRefreshResponses.get(request.id)?.body;
    if (!body) {
      let packageValue: AccountUsagePackage;
      if (request.refresh) {
        try {
          const snapshot = await refreshUsage();
          packageValue = {
            ...(await this.buildAccountUsagePackage(sync, request.id, snapshot)),
            refreshResult: "updated"
          };
        } catch (error) {
          console.warn("[codexAccounts] requested account usage scan failed", error);
          packageValue = {
            schema: ACCOUNT_USAGE_PACKAGE_SCHEMA,
            syncId: sync.syncId,
            requestId: request.id,
            revision: 0,
            accounts: [],
            refreshResult: "failed"
          };
        }
      } else {
        packageValue = await this.buildAccountUsagePackage(sync, request.id);
      }
      if (
        this.disposed ||
        request.expiresAt <= this.now() ||
        !this.state!.credentialSyncs.some(
          (candidate) => candidate.syncId === sync.syncId && candidate.role === "follower" && candidate.state === "active"
        )
      ) {
        return;
      }
      const envelope = encryptSharingPayload(
        packageValue,
        this.keys!,
        this.getProfile().userId,
        peer.userId,
        peer.encryptionPublicKey,
        this.now()
      );
      body = JSON.stringify({ revision: packageValue.revision, eventId: randomUUID(), envelope });
      if (request.refresh) {
        // A retry must send the original response after an uncertain POST.
        this.accountUsageRefreshResponses.set(request.id, { body, expiresAt: request.expiresAt });
      }
    }
    await this.request(`/v1/sharing/usage-requests/${encodeURIComponent(request.id)}/response`, {
      method: "POST",
      body
    });
    this.accountUsageRefreshResponses.delete(request.id);
  }

  private async processSentAccountUsageRequests(requests: readonly AccountUsageReadRequest[]): Promise<boolean> {
    return (await this.withUsageLease("receive", async () => {
      await this.reloadAccountUsageState();
      return this.applySentAccountUsageRequests(requests);
    })) ?? false;
  }

  private async applySentAccountUsageRequests(requests: readonly AccountUsageReadRequest[]): Promise<boolean> {
    let changed = false;
    let stateChanged = false;
    let sawValidResponse = false;
    let firstError: string | undefined;
    const acknowledgements: Array<{ key: string; operation: () => Promise<void> }> = [];
    const candidates: Array<{ request: AccountUsageReadRequest; sync: CredentialSyncRecord; peer: SharingPeer }> = [];
    for (const request of requests) {
      if (request.state !== "responded" || !request.response) {
        continue;
      }
      const sync = this.state!.credentialSyncs.find(
        (candidate) =>
          candidate.syncId === request.syncId && candidate.role === "primary" && candidate.state === "active"
      );
      if (!sync) {
        // A window can be behind the one that set up the sync. Leave the reply
        // available until a window with that relationship has persisted it.
        continue;
      }
      const peer = this.state!.peers.find(
        (candidate) => candidate.userId === sync.peerUserId && candidate.relationship === "trusted"
      );
      if (peer) {
        candidates.push({ request, sync, peer });
      }
    }
    const decoded = await Promise.allSettled(
      candidates.map((candidate) =>
        Promise.resolve().then(() => ({
          ...candidate,
          packageValue: this.decryptAccountUsagePackage(candidate.request, candidate.peer)
        }))
      )
    );
    for (const result of decoded) {
      if (result.status === "rejected") {
        firstError ??= describeError(result.reason);
        continue;
      }
      sawValidResponse = true;
      const { request, sync, peer, packageValue } = result.value;
      if (packageValue.refreshResult !== "failed" && await this.applyAccountUsageSnapshot(sync, peer, packageValue)) {
        changed = true;
        stateChanged = true;
      }
      if (request.refresh) {
        const status = packageValue.refreshResult ?? "cached";
        changed = this.recordAccountUsageRefreshResult(request.syncId, request.id, request.createdAt, status) || changed;
        if (this.accountUsageState.pendingRequests.some((pending) => pending.requestId === request.id)) {
          this.accountUsageState.queuedRefreshSyncIds =
            this.accountUsageState.queuedRefreshSyncIds?.filter((syncId) => syncId !== request.syncId);
        }
      }
      const pendingCount = this.accountUsageState.pendingRequests.length;
      this.accountUsageState.pendingRequests = this.accountUsageState.pendingRequests.filter(
        (pending) => pending.requestId !== request.id
      );
      if (this.accountUsageState.pendingRequests.length !== pendingCount) {
        changed = true;
        stateChanged = true;
      }
      acknowledgements.push({
        key: `request:${request.id}`,
        operation: () => this.acknowledgeAccountUsageRequest(request.id)
      });
    }
    const now = this.now();
    const expired = this.accountUsageState.pendingRequests.filter((request) => request.expiresAt <= now);
    if (expired.length > 0) {
      this.accountUsageState.pendingRequests = this.accountUsageState.pendingRequests.filter(
        (request) => request.expiresAt > now
      );
      for (const request of expired) {
        if (request.refresh) {
          this.recordAccountUsageRefreshResult(request.syncId, request.requestId, request.createdAt, "timedOut");
        }
      }
      firstError ??= "从设备未响应";
      changed = true;
      stateChanged = true;
    }
    if (firstError) {
      changed ||= this.accountUsageLastError !== firstError;
      this.accountUsageLastError = firstError;
      console.warn(`[codexAccounts] account usage response failed: ${firstError}`);
    } else if (sawValidResponse && this.accountUsageLastError !== undefined) {
      this.accountUsageLastError = undefined;
      changed = true;
    }
    if (stateChanged || sawValidResponse) {
      await this.persistAccountUsageState();
    }
    for (const acknowledgement of acknowledgements) {
      this.enqueueAccountUsageAck(acknowledgement.key, acknowledgement.operation);
    }
    return changed;
  }

  private async processIncomingAccountUsageUpdates(updates: readonly AccountUsageUpdate[]): Promise<boolean> {
    if (updates.length === 0) {
      return false;
    }
    return (await this.withUsageLease("receive", async () => {
      await this.reloadAccountUsageState();
      return this.applyIncomingAccountUsageUpdates(updates);
    })) ?? false;
  }

  private async applyIncomingAccountUsageUpdates(updates: readonly AccountUsageUpdate[]): Promise<boolean> {
    let changed = false;
    let sawValidUpdate = false;
    let firstError: string | undefined;
    const acknowledgements: Array<{ key: string; operation: () => Promise<void> }> = [];
    const candidates: Array<{ update: AccountUsageUpdate; sync: CredentialSyncRecord; peer: SharingPeer }> = [];
    for (const update of updates) {
      const sync = this.state!.credentialSyncs.find(
        (candidate) =>
          candidate.syncId === update.syncId && candidate.role === "primary" && candidate.state === "active"
      );
      if (!sync) {
        continue;
      }
      const peer = this.state!.peers.find(
        (candidate) => candidate.userId === sync.peerUserId && candidate.relationship === "trusted"
      );
      if (peer) {
        candidates.push({ update, sync, peer });
      }
    }
    const decoded = await Promise.allSettled(
      candidates.map((candidate) =>
        Promise.resolve().then(() => ({
          ...candidate,
          packageValue: this.decryptAccountUsagePackage(candidate.update, candidate.peer)
        }))
      )
    );
    for (const result of decoded) {
      if (result.status === "rejected") {
        firstError ??= describeError(result.reason);
        continue;
      }
      sawValidUpdate = true;
      const { update, sync, peer, packageValue } = result.value;
      changed = await this.applyAccountUsageSnapshot(sync, peer, packageValue) || changed;
      acknowledgements.push({
        key: `update:${update.syncId}:${update.revision}`,
        operation: () => this.acknowledgeAccountUsageUpdate(update.syncId, update.revision)
      });
    }
    if (firstError) {
      changed ||= this.accountUsageLastError !== firstError;
      this.accountUsageLastError = firstError;
      console.warn(`[codexAccounts] automatic account usage update failed: ${firstError}`);
    } else if (sawValidUpdate && this.accountUsageLastError !== undefined) {
      this.accountUsageLastError = undefined;
      changed = true;
    }
    if (sawValidUpdate) {
      await this.persistAccountUsageState();
    }
    for (const acknowledgement of acknowledgements) {
      this.enqueueAccountUsageAck(acknowledgement.key, acknowledgement.operation);
    }
    return changed;
  }

  private async applyAccountUsageSnapshot(
    sync: CredentialSyncRecord,
    peer: SharingPeer,
    snapshot: AccountUsagePackage
  ): Promise<boolean> {
    const accounts = await this.repo.listAccounts().catch(() => []);
    const quotaByAccount = new Map(accounts.map((account) => [account.id, account.quotaSummary]));
    const existing = this.accountUsageState.sources.find((source) => source.syncId === sync.syncId);
    if (
      this.disposed ||
      !this.activeCredentialSyncs().some((current) => current.syncId === sync.syncId && current.state === "active") ||
      (existing && snapshot.revision <= existing.revision)
    ) {
      return false;
    }
    const note = peer.note?.trim();
    const receivedAt = this.now();
    const managerVersion = reportedVersion(snapshot.managerVersion);
    const history = existing ?? this.accountUsageState.sources.find((source) =>
      source.sourceUserId === sync.peerUserId && source.accounts.some((entry) => sync.accountIds.includes(entry.accountId))
    );
    this.accountUsageState.sources = [
      ...this.accountUsageState.sources.filter((source) => source.syncId !== sync.syncId),
      {
        syncId: sync.syncId,
        sourceUserId: sync.peerUserId,
        sourceDisplayName: note ? note : peer.displayName,
        revision: snapshot.revision,
        calculatedAt: snapshot.calculatedAt,
        receivedAt,
        managerVersion,
        missingVersionSince: managerVersion ? undefined : existing?.missingVersionSince ?? receivedAt,
        accounts: snapshot.accounts,
        usageHistory: recordReceivedAccountUsage(history, snapshot.accounts, quotaByAccount)
      }
    ];
    return true;
  }

  private recordAccountUsageRefreshResult(
    syncId: string,
    requestId: string,
    createdAt: number,
    status: AccountUsageRefreshResult["status"]
  ): boolean {
    const results = this.accountUsageState.refreshResults ?? [];
    const previous = results.find((result) => result.syncId === syncId);
    if (previous && (previous.createdAt > createdAt || (previous.requestId === requestId && previous.status === status))) {
      return false;
    }
    this.accountUsageState.refreshResults = [
      ...results.filter((result) => result.syncId !== syncId),
      { syncId, requestId, createdAt, status }
    ];
    return true;
  }

  /** Only signed, newly accepted usage reports can start a grace period or a
   * cycle recheck. A pre-upgrade cache has no managerVersion field at all. */
  private async reviewSharedAccess(): Promise<void> {
    if (!this.managerVersion || this.disposed || this.options.ownsSharingLease?.() === false) return;
    const active = this.activeCredentialSyncs().filter((sync) => sync.role === "primary" && sync.state === "active");
    const sources = new Map(this.accountUsageState.sources.map((source) => [source.syncId, source]));
    const latest = new Map<string, AccountUsageSource>();
    for (const sync of active) {
      const source = sources.get(sync.syncId);
      if (source?.managerVersion === undefined || source.sourceUserId !== sync.peerUserId) continue;
      const other = latest.get(sync.peerUserId);
      if (!other || source.revision > other.revision) latest.set(sync.peerUserId, source);
    }
    for (const { syncId } of active) {
      // persistState can merge changes from another window and replace object references.
      const sync = this.activeCredentialSyncs().find((item) => item.syncId === syncId);
      if (!sync || this.disposed || sync.role !== "primary") continue;
      const report = latest.get(sync.peerUserId);
      if (!report && !sync.access) continue;
      const access = sync.access ?? {};
      const wasStopped = !!access.stop;
      const priorDeadline = access.missingSince === undefined ? undefined : access.missingSince + VERSION_GRACE_MS;
      const before = JSON.stringify(access);
      if (!access.stop && report) {
        access.peerVersion = report.managerVersion || undefined;
        access.missingSince = access.peerVersion ? undefined
          : access.missingSince ?? report.missingVersionSince ?? report.receivedAt;
      }
      access.stop ??= versionStopReason(this.managerVersion, access, this.now());
      const source = sources.get(syncId);
      const removed = !access.stop && source?.managerVersion !== undefined && source.sourceUserId === sync.peerUserId &&
        source.revision > (access.checkedRevision ?? -1)
        ? await this.reviewReportedCycles(sync, source, access) : [];
      if (removed.length === sync.accountIds.length) {
        access.stop = "cycleMismatch";
      } else if (removed.length) {
        access.removed = [...new Set([...(access.removed ?? []), ...removed])];
        sync.accountIds = sync.accountIds.filter((id) => !removed.includes(id));
        sync.credentialFingerprint = undefined;
      }
      if (access.stop || removed.length) sync.pendingUpdate = undefined;
      if (!wasStopped && (access.stop === "outdated" || access.stop === "unknownExpired")) {
        const peer = this.getTrustedPeers().find((item) => item.userId === sync.peerUserId);
        if (peer) {
          sync.pendingRecovery = await this.prepareVersionRecovery(sync, peer, access.stop, access.peerVersion)
            .catch(() => undefined);
        }
      }
      sync.access = access;
      const deadline = access.missingSince === undefined ? undefined : access.missingSince + VERSION_GRACE_MS;
      if (before !== JSON.stringify(access)) {
        await this.persistState();
        if (priorDeadline !== undefined && (deadline !== priorDeadline || access.stop)) {
          await clearSharingNotice(getPrivateStatePaths(this.context).root,
            `upgrade:${sync.peerUserId}:${priorDeadline}`).catch(() => undefined);
        }
        if (deadline !== undefined && !access.stop && deadline !== priorDeadline) {
          await this.sharingNotice(sync, "missingVersion", undefined, { deadline });
        }
        if (access.stop) {
          await this.sharingNotice(sync, access.stop, access.peerVersion, { autoRestore: !!sync.pendingRecovery });
        } else {
          for (const id of removed) {
            await this.reconcileAccountCredentialSyncMarker(id);
            await this.sharingNotice(sync, "cycleMismatch", access.peerVersion, { account: id, partial: true });
          }
        }
        this.onChanged();
      }
      if (access.stop) {
        // Local denial is durable before any network attempt. Retry /stop
        // until the relay or direct peer has acknowledged the transition.
        try {
          await this.finishCredentialSyncStop(sync, true);
        } catch (error) {
          console.warn("[codexAccounts] sharing stop queued:", describeError(error));
        }
      }
    }
  }

  private async reviewReportedCycles(
    sync: CredentialSyncRecord, source: AccountUsageSource, access: SharingAccess
  ): Promise<string[]> {
    const recheck: NonNullable<SharingAccess["recheck"]> = [];
    const removed: string[] = [];
    const candidates = source.accounts.filter((entry) => sync.accountIds.includes(entry.accountId) &&
      !entry.quotaUnavailable && (entry.quotaInterval || entry.tokenUsage?.status === "tracking"));
    for (const entry of candidates) {
      const account = await this.repo.getAccount(entry.accountId).catch(() => undefined);
      if (account && !account.sharing && !account.credentialSync) {
        await this.reconcileAccountCredentialSyncMarker(entry.accountId);
      }
    }
    await runWithConcurrencyLimit(candidates, 3, async (entry) => {
      const id = entry.accountId;
      const account = await this.repo.getAccount(id).catch(() => undefined);
      const binding = account?.credentialSync;
      if (!account || binding?.role !== "primary" ||
          !cycleDisagrees(comparisonInterval(account, entry, this.now()), entry, source.calculatedAt, this.now())) return;
      const fresh = await this.repo.refreshSharedAccountQuota(id, binding.syncId, "primary").catch(() => undefined);
      const current = fresh && comparisonInterval(fresh, entry, this.now());
      if (!current || !cycleDisagrees(current, entry, source.calculatedAt, this.now())) return;
      if (access.recheck?.some((item) => item.id === id && sameCycle(item, current))) {
        removed.push(id);
      } else {
        recheck.push({ id, window: current.window, resetAt: current.resetAt });
      }
    });
    access.checkedRevision = source.revision;
    access.recheck = recheck.length ? recheck : undefined;
    if (recheck.length) {
      this.accountUsageState.queuedRefreshSyncIds =
        [...new Set([...(this.accountUsageState.queuedRefreshSyncIds ?? []), sync.syncId])];
      await this.persistAccountUsageState();
    }
    return removed;
  }

  private schedulePrimaryQuotaCheck(): void {
    if (this.disposed || this.primaryQuotaRefresh || this.now() < this.nextPrimaryQuotaCheck) return;
    const syncs = this.activeCredentialSyncs().filter((sync) => sync.role === "primary" && sync.state === "active");
    if (!syncs.length) return;
    this.nextPrimaryQuotaCheck = this.now() + 60_000;
    this.primaryQuotaRefresh = this.repo.listAccounts().then(async (accounts) => {
      const targets = accounts.filter((account) => {
        const local = account.credentialSync;
        if (local?.role !== "primary" ||
            !syncs.some((sync) => sync.syncId === local.syncId && sync.accountIds.includes(account.id))) return false;
        return !accountUsageInterval(account, this.now()) ||
          this.now() - (account.lastQuotaAt ?? 0) >= RELAY_FOLLOWER_USAGE_SCAN_INTERVAL_MS;
      });
      await runWithConcurrencyLimit(targets, 3, async (account) => {
        if (this.disposed || this.options.ownsSharingLease?.() === false) return;
        await this.repo.refreshSharedAccountQuota(account.id, account.credentialSync!.syncId, "primary")
          .catch(() => undefined);
        if (!this.disposed) this.onChanged();
      });
    }).catch(() => {
      // A transient directory read must not stop the next sharing poll.
    }).finally(() => { this.primaryQuotaRefresh = undefined; });
  }

  private async scanFollowerUsage(waitForLeaseMs: number): Promise<FollowerUsageSnapshot> {
    const deadline = this.now() + waitForLeaseMs;
    const unavailableQuota = new Set<string>();
    const targets = this.activeCredentialSyncs()
      .filter((sync) => sync.role === "follower" && sync.state === "active" && !sync.pendingStop)
      .flatMap((sync) => sync.accountIds.map((id) => ({ id, syncId: sync.syncId })));
    await runWithConcurrencyLimit(targets, 4, async ({ id, syncId }) => {
      if (this.disposed || this.options.ownsSharingLease?.() === false || this.now() >= deadline) {
        unavailableQuota.add(id);
        return;
      }
      const account = await this.repo.refreshSharedAccountQuota(id, syncId).catch(() => undefined);
      if (!account) unavailableQuota.add(id);
    });
    if (this.disposed || this.options.ownsSharingLease?.() === false) throw new Error("Sharing stopped");
    const snapshot = await this.usageAnalytics.refreshAccountTokenUsage(Math.max(0, deadline - this.now()));
    return { ...snapshot, unavailableQuota };
  }

  private refreshFollowerAccountUsage(waitForLeaseMs: number): Promise<FollowerUsageSnapshot> {
    return (this.accountUsageScanInFlight ??= this.scanFollowerUsage(waitForLeaseMs)
      .then((snapshot) => {
        if (!this.disposed) {
          this.onChanged();
        }
        return snapshot;
      })
      .finally(() => {
        this.accountUsageScanInFlight = undefined;
      }));
  }

  private getRelayFollowerUsageSnapshot(): Promise<FollowerUsageSnapshot> {
    const now = this.now();
    if (
      !this.relayFollowerUsageScan ||
      now - this.relayFollowerUsageScan.startedAt >= RELAY_FOLLOWER_USAGE_SCAN_INTERVAL_MS
    ) {
      const snapshot = this.refreshFollowerAccountUsage(ACCOUNT_USAGE_REFRESH_WAIT_MS).catch((error: unknown) => {
        if (this.relayFollowerUsageScan?.snapshot === snapshot) {
          this.relayFollowerUsageScan = undefined;
        }
        throw error;
      });
      // Keep this revision available to every primary and to subsequent upload retries.
      this.relayFollowerUsageScan = { startedAt: now, snapshot };
    }
    return this.relayFollowerUsageScan.snapshot;
  }

  private async directFollowerUsageSnapshot(
    syncs: readonly CredentialSyncRecord[]
  ): Promise<FollowerUsageSnapshot | undefined> {
    const cached = await readCachedAccountTokenUsage(getPrivateStatePaths(this.context).root);
    const now = this.now();
    const accounts = new Map((await this.repo.listAccounts()).map((account) => [account.id, account]));
    if (
      cached?.calculatedAt && cached.unwindowedByAccount &&
      now - cached.calculatedAt < this.getDirectAccountUsageSyncIntervalMs() &&
      syncs.every((sync) =>
        sync.accountIds.every((id) => {
          const account = accounts.get(id);
          return account?.credentialSync?.syncId === sync.syncId &&
            now - (account.lastQuotaAt ?? 0) < RELAY_FOLLOWER_USAGE_SCAN_INTERVAL_MS &&
            resolveAccountTokenUsage(account, cached, now)?.status === "tracking";
        })
      )
    ) {
      return cached;
    }
    if (this.lastDirectScanAttempt !== undefined && now - this.lastDirectScanAttempt < 30_000) {
      // Another window may have saved new lifetime totals since our scan.
      // Only the exact interval can supply a current total in buildAccountUsagePackage.
      return cached;
    }
    this.lastDirectScanAttempt = now;
    // Direct peers may have no dashboard open to populate the usage cache.
    // Leave the previous revision intact on the receiver if scanning fails.
    try {
      return await this.refreshFollowerAccountUsage(ACCOUNT_USAGE_REFRESH_WAIT_MS);
    } catch (error) {
      console.warn("[codexAccounts] direct usage scan deferred", error);
      return undefined;
    }
  }

  private scheduleFollowerAccountUsageUpdates(): void {
    const syncs = this.activeCredentialSyncs().filter(
      (sync) =>
        sync.role === "follower" && sync.state === "active" && !this.accountUsagePublishInFlight.has(sync.syncId)
    );
    if (this.disposed || syncs.length === 0) {
      return;
    }
    if (
      this.options.direct &&
      syncs.every((sync) => {
        const previous = this.accountUsagePublishedRevisions.get(sync.syncId);
        return previous && this.now() - previous.publishedAt < this.getDirectAccountUsageSyncIntervalMs();
      })
    ) {
      return;
    }
    const snapshot = this.options.direct
      ? this.directFollowerUsageSnapshot(syncs)
      : this.getRelayFollowerUsageSnapshot();
    for (const sync of syncs) {
      const task = this.publishFollowerAccountUsageUpdate(sync.syncId, snapshot).catch((error: unknown) => {
        console.warn(`[codexAccounts] automatic account usage update queued: ${describeError(error)}`);
      });
      this.accountUsagePublishInFlight.set(sync.syncId, task);
      void task.then(() => {
        if (this.accountUsagePublishInFlight.get(sync.syncId) === task) {
          this.accountUsagePublishInFlight.delete(sync.syncId);
        }
      });
    }
  }

  private async publishFollowerAccountUsageUpdate(
    syncId: string,
    pendingSnapshot: Promise<FollowerUsageSnapshot | undefined>
  ): Promise<void> {
    const snapshot = await pendingSnapshot;
    if (
      this.disposed ||
      !this.enabled ||
      this.options.ownsSharingLease?.() === false ||
      !snapshot ||
      snapshot.status === "loading" ||
      !Number.isFinite(snapshot.calculatedAt)
    ) {
      return;
    }
    const sync = this.activeCredentialSyncs().find(
      (candidate) => candidate.syncId === syncId && candidate.role === "follower" && candidate.state === "active"
    );
    if (!sync) {
      return;
    }
    const revision = Math.max(0, Math.floor(snapshot.calculatedAt!));
    const now = this.now();
    const previous = this.accountUsagePublishedRevisions.get(sync.syncId);
    // A newly paired follower may not have any sessions yet. Do not spend
    // its first publishing interval on an empty snapshot.
    if (
      this.options.direct &&
      !previous &&
      !sync.accountIds.some(
        (id) => snapshot.exactByAccount?.[id] !== undefined || (snapshot.windowsByAccount[id]?.length ?? 0) > 0 ||
          snapshot.lifetimeByAccount?.[id] !== undefined
      )
    ) {
      return;
    }
    if (
      previous &&
      (revision <= previous.revision ||
        (this.options.direct && now - previous.publishedAt < this.getDirectAccountUsageSyncIntervalMs()))
    ) {
      return;
    }
    const peer = this.state!.peers.find(
      (candidate) => candidate.userId === sync.peerUserId && candidate.relationship === "trusted"
    );
    if (!peer) {
      return;
    }
    const packageValue = await this.buildAccountUsagePackage(sync, undefined, snapshot);
    const eventId = randomUUID();
    const envelope = encryptSharingPayload(
      packageValue,
      this.keys!,
      this.getProfile().userId,
      peer.userId,
      peer.encryptionPublicKey,
      now
    );
    const accepted = await this.request<AccountUsageUpdate>("/v1/sharing/usage-updates", {
      method: "POST",
      body: JSON.stringify({
        syncId: sync.syncId,
        revision: packageValue.revision,
        eventId,
        envelope
      })
    });
    this.accountUsagePublishedRevisions.set(sync.syncId, {
      revision: accepted.revision,
      publishedAt: this.now()
    });
  }

  private enqueueAccountUsageAck(key: string, operation: () => Promise<void>): void {
    if (this.accountUsageAckInFlight.has(key)) {
      return;
    }
    const task = operation().catch((error: unknown) => {
      console.warn(`[codexAccounts] account usage acknowledgement queued: ${describeError(error)}`);
    });
    this.accountUsageAckInFlight.set(key, task);
    void task.then(() => {
      if (this.accountUsageAckInFlight.get(key) === task) {
        this.accountUsageAckInFlight.delete(key);
      }
    });
  }

  private async buildAccountUsagePackage(
    sync: CredentialSyncRecord,
    requestId?: string,
    snapshot?: FollowerUsageSnapshot
  ): Promise<AccountUsagePackage> {
    snapshot ??= await readCachedAccountTokenUsage(getPrivateStatePaths(this.context).root);
    const accounts = await Promise.all(
      sync.accountIds.map(async (accountId) => {
        const account = await this.repo.getAccount(accountId).catch(() => undefined);
        const binding = account?.credentialSync;
        if (!account || binding?.role !== "follower" || binding.syncId !== sync.syncId ||
            binding.peerUserId !== sync.peerUserId) {
          return { accountId };
        }
        const unavailable = binding.quotaCheckFailed || snapshot?.unavailableQuota?.has(accountId);
        return {
          accountId,
          ...(unavailable && { quotaUnavailable: true }),
          quotaInterval: unavailable ? undefined : accountUsageInterval(account, this.now()),
          tokenUsage: unavailable ? undefined : resolveAccountTokenUsage(account, snapshot, this.now()),
          lifetimeTokenUsage: resolveAccountLifetimeTokenUsage(account, snapshot)
        };
      })
    );
    return {
      schema: ACCOUNT_USAGE_PACKAGE_SCHEMA,
      managerVersion: this.managerVersion || undefined,
      syncId: sync.syncId,
      requestId,
      revision: Math.max(0, Math.floor(snapshot?.calculatedAt ?? 0)),
      calculatedAt: snapshot?.calculatedAt,
      accounts
    };
  }

  private decryptAccountUsagePackage(
    request: AccountUsageReadRequest | AccountUsageUpdate,
    peer: SharingPeer
  ): AccountUsagePackage {
    const isReadRequest = !("envelope" in request);
    const envelope = isReadRequest ? request.response?.envelope : request.envelope;
    const expectedRequestId = isReadRequest ? request.id : undefined;
    if (!envelope) {
      throw new Error("account usage package envelope is missing");
    }
    const value = decryptSharingPayload(envelope, this.keys!, this.getProfile().userId, {
      userId: peer.userId,
      identityPublicKey: peer.identityPublicKey
    }) as AccountUsagePackage;
    const refreshResult = value?.refreshResult;
    const invalidRefreshResult =
      refreshResult !== undefined &&
      (!isReadRequest ||
        !request.refresh ||
        (refreshResult !== "failed" && (refreshResult !== "updated" || value.calculatedAt === undefined)));
    if (
      value?.schema !== ACCOUNT_USAGE_PACKAGE_SCHEMA ||
      value.syncId !== request.syncId ||
      (expectedRequestId === undefined ? value.requestId !== undefined : value.requestId !== expectedRequestId) ||
      !Number.isSafeInteger(value.revision) ||
      (value.calculatedAt !== undefined && !Number.isFinite(value.calculatedAt)) ||
      invalidRefreshResult ||
      !Array.isArray(value.accounts) ||
      value.accounts.length > MAX_SHARED_ACCOUNTS ||
      value.accounts.some((entry) => !isAccountUsagePackageEntry(entry))
    ) {
      throw new Error("account usage package is invalid");
    }
    const sync = this.state!.credentialSyncs.find((candidate) => candidate.syncId === request.syncId);
    const allowed = new Set([...(sync?.accountIds ?? []), ...(sync?.access?.removed ?? [])]);
    if (
      value.accounts.some((entry) => !entry || typeof entry.accountId !== "string" || !allowed.has(entry.accountId))
    ) {
      throw new Error("account usage package contains an unexpected account");
    }
    if (sync?.access?.removed?.length) {
      value.accounts = value.accounts.filter((entry) => sync.accountIds.includes(entry.accountId));
    }
    return value;
  }

  private async acknowledgeAccountUsageRequest(requestId: string): Promise<void> {
    try {
      await this.request(`/v1/sharing/usage-requests/${encodeURIComponent(requestId)}/ack`, { method: "POST" });
    } catch (error) {
      if (readStatusCode(error) !== 404) throw error;
    }
  }

  private async acknowledgeAccountUsageUpdate(syncId: string, revision: number): Promise<void> {
    await this.request(`/v1/sharing/usage-updates/${encodeURIComponent(syncId)}/ack`, {
      method: "POST",
      body: JSON.stringify({ revision })
    });
  }

  private getDirectAccountUsageSyncIntervalMs(): number {
    const configured = this.editor.workspace
      .getConfiguration("codexAccounts")
      .get<number>("sharedUsageSyncIntervalMinutes", 10);
    const minutes = Number.isFinite(configured) ? Math.floor(configured) : 10;
    return Math.min(60, Math.max(10, minutes)) * 60 * 1_000;
  }

  private async persistAccountUsageState(): Promise<void> {
    const root = this.sharingStatePaths().root;
    const write = this.accountUsageStateWriteInFlight.then(async () => {
      const saved = await withPeerFileLease(path.join(root, "usage-state"), 4_000, async () => {
        const latest = await readAccountUsageState(root);
        const submitted = structuredClone(this.accountUsageState);
        const merged = mergeAccountUsageState(this.accountUsageBaseline, submitted, latest);
        await writeAccountUsageState(root, merged);
        this.accountUsageState = mergeAccountUsageState(submitted, this.accountUsageState, merged);
        this.accountUsageBaseline = merged;
        return true;
      });
      if (!saved) throw new Error("Timed out waiting to save shared account usage");
    });
    this.accountUsageStateWriteInFlight = write.catch(() => undefined);
    await write;
  }

  private async reloadAccountUsageState(): Promise<void> {
    let changed = false;
    const read = this.accountUsageStateWriteInFlight.then(async () => {
      const latest = await readAccountUsageState(this.sharingStatePaths().root);
      changed = !isDeepStrictEqual(latest, this.accountUsageBaseline);
      if (changed) {
        this.accountUsageState = mergeAccountUsageState(this.accountUsageBaseline, this.accountUsageState, latest);
        this.accountUsageBaseline = latest;
      }
    });
    this.accountUsageStateWriteInFlight = read.catch(() => undefined);
    await read;
    if (changed) this.onChanged();
  }

  private withUsageLease<T>(operation: string, task: () => Promise<T>): Promise<T | undefined> {
    return withPeerFileLease(path.join(this.sharingStatePaths().root, `usage-${operation}`), 0, task);
  }

  private getDashboardAccountUsageSources(): DashboardAccountUsageSourceViewModel[] {
    const sourcesBySyncId = new Map(this.accountUsageState.sources.map((source) => [source.syncId, source]));
    const pendingBySyncId = new Map(
      this.accountUsageState.pendingRequests
        .filter((request) => request.refresh)
        .map((request) => [request.syncId, request])
    );
    const now = this.now();
    const syncs = this.activeCredentialSyncs().filter((sync) => sync.role === "primary" && sync.state === "active");
    return syncs.flatMap((sync) => {
      const source = sourcesBySyncId.get(sync.syncId);
      const peer = this.state!.peers.find((candidate) => candidate.userId === sync.peerUserId);
      const sourceLabel = [peer?.note?.trim(), peer?.displayName, source?.sourceDisplayName, sync.peerDisplayName]
        .find((label) => label) ?? sync.peerUserId;
      const pending = pendingBySyncId.get(sync.syncId);
      const result = this.accountUsageState.refreshResults?.find((entry) => entry.syncId === sync.syncId);
      const submission = this.accountUsageSubmissions.get(sync.syncId);
      const refreshPending = pending && (!result || pending.createdAt >= result.createdAt);
      const queuedRefresh = this.accountUsageState.queuedRefreshSyncIds?.includes(sync.syncId);
      const refreshExpiresAt = queuedRefresh ? undefined : refreshPending ? pending.expiresAt : submission?.expiresAt;
      let refreshStatus: DashboardAccountUsageSourceViewModel["refreshStatus"] = result?.status;
      if (queuedRefresh) {
        refreshStatus = "pending";
      } else if (refreshExpiresAt !== undefined) {
        refreshStatus = refreshExpiresAt > now ? "pending" : "timedOut";
      }
      return sync.accountIds.map((accountId): DashboardAccountUsageSourceViewModel => {
        const account = source?.accounts.find((entry) => entry.accountId === accountId);
        const usage = account?.tokenUsage;
        const start = usage && source?.usageHistory?.find((entry) => entry.accountId === accountId)
          ?.periods.find((period) => period.usage.window === usage.window && period.usage.resetAt === usage.resetAt)?.startAt;
        return {
          accountId,
          syncId: sync.syncId,
          sourceUserId: sync.peerUserId,
          sourceLabel,
          sourceRole: "follower",
          calculatedAt: source?.calculatedAt,
          receivedAt: source?.receivedAt,
          refreshStatus,
          refreshExpiresAt,
          stale: source?.calculatedAt === undefined || now - source.calculatedAt > 30 * 60 * 1_000,
          windowStartedAt: usage?.startAt != null ? usage.startAt * 1000 : start === undefined ? undefined : start * 1000,
          quotaUnavailable: account?.quotaUnavailable,
          tokenUsage: account?.tokenUsage,
          lifetimeTokenUsage: resolveReceivedAccountLifetimeUsage(source, accountId, account)
        };
      });
    });
  }

  private async publishCredentialSyncRecord(
    sync: CredentialSyncRecord,
    exported?: SharedCodexAccountJson[],
    relaySnapshot?: CredentialSyncRelayRecord
  ): Promise<void> {
    await withRenewingSchedulerLease(this.repo, `credential-sync-${sync.syncId}`, 60_000, 0, async (leaseIsActive) => {
      if (leaseIsActive() && !this.migratedSyncIds.has(sync.syncId)) {
        await this.publishCredentialSyncRecordLocked(sync, exported, relaySnapshot);
      }
    });
  }

  private async publishCredentialSyncRecordLocked(
    sync: CredentialSyncRecord,
    exported?: SharedCodexAccountJson[],
    relaySnapshot?: CredentialSyncRelayRecord
  ): Promise<void> {
    await this.reloadLocalState();
    const current = this.activeCredentialSyncs().find((item) => item.syncId === sync.syncId);
    if (!current || current.role !== "primary" || current.access?.stop ||
        (current.access && versionStopReason(this.managerVersion, current.access, this.now()))) return;
    if (current !== sync) {
      sync = current;
      exported = undefined;
    }
    const currentExport = exported ?? (await this.repo.exportSharedAccounts(sync.accountIds));
    if (currentExport.length !== sync.accountIds.length ||
        (sync.access?.removed?.length && currentExport.some((entry) => !entry.id || !sync.accountIds.includes(entry.id)))) {
      throw new Error("A primary sync account is no longer available locally");
    }
    const credentialFingerprint = credentialSnapshotFingerprint(currentExport);
    if (sync.state === "pending") {
      const pending = sync.pendingUpdate;
      if (!pending?.initial) {
        throw new Error("Initial credential sync snapshot is missing");
      }
      if (pending.nextAttemptAt && pending.nextAttemptAt > this.now()) {
        return;
      }
      try {
        const created = await this.request<CredentialSyncRelayRecord>("/v1/sharing/credential-syncs", {
          method: "POST",
          body: JSON.stringify({
            syncId: sync.syncId,
            recipientUserId: sync.peerUserId,
            version: pending.version,
            eventId: pending.eventId,
            envelope: pending.envelope
          })
        });
        sync.state = "active";
        sync.version = created.version;
        sync.credentialFingerprint = pending.credentialFingerprint;
        sync.pendingUpdate = undefined;
        await this.persistState();
        return;
      } catch (error) {
        await this.scheduleCredentialSyncRetry(sync, pending);
        throw error;
      }
    }

    if (
      relaySnapshot?.state === "active" &&
      !sync.pendingUpdate &&
      sync.credentialFingerprint === credentialFingerprint &&
      relaySnapshot.version >= sync.version
    ) {
      if (relaySnapshot.version !== sync.version) {
        sync.version = relaySnapshot.version;
        await this.persistState();
      }
      return;
    }
    const remote = await this.request<CredentialSyncRelayRecord>(
      `/v1/sharing/credential-syncs/${encodeURIComponent(sync.syncId)}`
    );
    if (remote.state === "stopped") {
      await this.clearCredentialSyncLocally(sync);
      await this.acknowledgeCredentialSyncStop(remote);
      return;
    }
    let pending = sync.pendingUpdate;
    if (pending?.version === remote.version && pending?.eventId === remote.eventId) {
      sync.version = remote.version;
      sync.credentialFingerprint = pending.credentialFingerprint;
      sync.pendingUpdate = undefined;
      pending = undefined;
      await this.persistState();
    } else if (remote.version > sync.version) {
      sync.version = remote.version;
      if (pending && pending.version <= remote.version) {
        sync.pendingUpdate = undefined;
        pending = undefined;
      }
    }

    if (pending && pending.credentialFingerprint !== credentialFingerprint) {
      pending = this.createPendingCredentialSyncUpdate(
        sync,
        currentExport,
        credentialFingerprint,
        Math.max(sync.version, pending.version) + 1
      );
      sync.pendingUpdate = pending;
      await this.persistState();
    } else if (!pending && sync.credentialFingerprint !== credentialFingerprint) {
      pending = this.createPendingCredentialSyncUpdate(
        sync,
        currentExport,
        credentialFingerprint,
        Math.max(sync.version, remote.version) + 1
      );
      sync.pendingUpdate = pending;
      await this.persistState();
    }
    if (!pending || (pending.nextAttemptAt && pending.nextAttemptAt > this.now())) {
      return;
    }
    try {
      const updated = await this.request<CredentialSyncRelayRecord>(
        `/v1/sharing/credential-syncs/${encodeURIComponent(sync.syncId)}/snapshot`,
        {
          method: "PUT",
          body: JSON.stringify({
            version: pending.version,
            eventId: pending.eventId,
            envelope: pending.envelope
          })
        }
      );
      sync.version = updated.version;
      sync.credentialFingerprint = pending.credentialFingerprint;
      sync.pendingUpdate = undefined;
      await this.persistState();
    } catch (error) {
      await this.scheduleCredentialSyncRetry(sync, pending);
      throw error;
    }
  }

  private createPendingCredentialSyncUpdate(
    sync: CredentialSyncRecord,
    exported: SharedCodexAccountJson[],
    credentialFingerprint: string,
    version: number
  ): CredentialSyncPendingUpdate {
    const peer = this.state!.peers.find(
      (candidate) => candidate.userId === sync.peerUserId && candidate.relationship === "trusted"
    );
    if (!peer) {
      throw new Error("Credential sync peer is no longer trusted");
    }
    const eventId = randomUUID();
    const snapshot: CredentialSyncPackage = {
      schema: CREDENTIAL_SYNC_PACKAGE_SCHEMA,
      syncId: sync.syncId,
      managerVersion: this.managerVersion || undefined,
      removedAccountIds: sync.access?.removed,
      version,
      eventId,
      accounts: exported.map(withoutRefreshToken)
    };
    return {
      version,
      eventId,
      envelope: encryptSharingPayload(
        snapshot,
        this.keys!,
        this.getProfile().userId,
        peer.userId,
        peer.encryptionPublicKey,
        this.now()
      ),
      credentialFingerprint,
      attempts: 0
    };
  }

  private async scheduleCredentialSyncRetry(
    sync: CredentialSyncRecord,
    pending: CredentialSyncPendingUpdate
  ): Promise<void> {
    pending.attempts += 1;
    const backoff = Math.min(CREDENTIAL_SYNC_RETRY_MAX_MS, 1_000 * 2 ** Math.min(pending.attempts, 8));
    pending.nextAttemptAt = this.now() + Math.floor(backoff * (0.8 + Math.random() * 0.4));
    sync.pendingUpdate = pending;
    await this.persistState();
  }

  private decryptCredentialSyncSnapshot(remote: CredentialSyncRelayRecord, peer: SharingPeer): CredentialSyncPackage {
    if (!remote.envelope) throw new Error("Missing active credential sync envelope");
    const value = decryptSharingPayload(remote.envelope, this.keys!, this.getProfile().userId, {
      userId: peer.userId,
      identityPublicKey: peer.identityPublicKey
    }) as CredentialSyncPackage;
    validateCredentialSyncPackage(value, remote.syncId, remote.version, remote.eventId);
    return value;
  }

  private async applyCredentialSyncSnapshot(
    snapshot: CredentialSyncPackage,
    syncId: string,
    peer: SharingPeer
  ): Promise<string[]> {
    await this.assertNoCredentialSyncConflict(snapshot.accounts, syncId);
    const existingAccounts = await this.repo.listAccounts();
    await this.applySignedRemovals(snapshot, peer, existingAccounts);
    const newEntries: SharedCodexAccountJson[] = [];
    const accountIds: string[] = [];
    const syncInfo: CodexAccountCredentialSyncInfo = {
      syncId,
      ...(this.options.direct ? { transport: "direct" as const } : {}),
      role: "follower",
      peerUserId: peer.userId,
      peerDisplayName: peer.displayName,
      since: this.now()
    };
    for (const entry of snapshot.accounts) {
      const storageId = previewSharedEntry(entry).storageId;
      if (!storageId) {
        throw new Error("credential sync account identity is invalid");
      }
      const existing = existingAccounts.find((account) => account.id === storageId);
      if (!existing) {
        newEntries.push(withoutRefreshToken(entry));
        accountIds.push(storageId);
        continue;
      }
      if (
        existing.sharing ||
        (existing.credentialSync &&
          (existing.credentialSync.syncId !== syncId || existing.credentialSync.role !== "follower"))
      ) {
        throw new Error(`account ${existing.email} is already assigned to another sharing relationship`);
      }
      const tokens = restoreSharedTokens(entry);
      tokens.refreshToken = undefined;
      if (existing.credentialSync?.syncId !== syncId || existing.credentialSync.role !== "follower" ||
          existing.credentialSync.transport !== syncInfo.transport) {
        await this.repo.setAccountCredentialSyncInfo(existing.id, syncInfo);
      }
      await this.repo.updateTokens(existing.id, tokens);
      accountIds.push(existing.id);
    }

    if (newEntries.length > 0) {
      const summary = await importSharedAccountsIntoBalancePool(
        this.repo, newEntries, this.options.refreshImportedAccountQuota, syncInfo
      );
      if (summary.imported !== newEntries.length) {
        throw new Error("some credential sync accounts could not be imported");
      }
      accountIds.push(
        ...summary.accounts
          .map((account) => account.accountId)
          .filter((accountId): accountId is string => Boolean(accountId))
      );
    }
    return [...new Set(accountIds)];
  }

  private async applySignedRemovals(
    snapshot: CredentialSyncPackage, peer: SharingPeer, accounts: readonly CodexAccountRecord[]
  ): Promise<void> {
    const removed = snapshot.removedAccountIds;
    if (!removed?.length) return;
    const sync = this.activeCredentialSyncs().find((item) =>
      item.syncId === snapshot.syncId && item.role === "follower" && item.peerUserId === peer.userId);
    if (!sync) return;
    const retained = new Set(snapshot.accounts.map((entry) => previewSharedEntry(entry).storageId));
    if (removed.some((id) => retained.has(id))) throw new Error("Conflicting account removal");
    for (const id of removed) {
      const binding = accounts.find((account) => account.id === id)?.credentialSync;
      if (binding?.syncId !== sync.syncId || binding.role !== "follower" || binding.peerUserId !== peer.userId) continue;
      await this.repo.removeCredentialSyncFollowerAccount(id, sync.syncId, sync.transport);
      await this.sharingNotice(sync, "cycleMismatch", reportedVersion(snapshot.managerVersion), { partial: true, account: id });
    }
  }

  private async assertNoCredentialSyncConflict(
    entries: readonly SharedCodexAccountJson[],
    syncId: string
  ): Promise<void> {
    const existing = await this.repo.listAccounts();
    for (const entry of entries) {
      const preview = previewSharedEntry(entry);
      const providerAccountId = typeof entry.account_id === "string" ? entry.account_id.trim() : undefined;
      const conflict = existing.find(
        (account) =>
          account.email.trim().toLowerCase() === preview.email?.trim().toLowerCase() ||
          (providerAccountId !== undefined && account.accountId === providerAccountId)
      );
      if (conflict && conflict.id !== preview.storageId) {
        throw new Error(`接收端的账号 ${conflict.email} 与同步账号身份不匹配`);
      }
      if (conflict && (conflict.sharing || (conflict.credentialSync && conflict.credentialSync.syncId !== syncId))) {
        throw new Error(`账号 ${conflict.email} 已处于其他共享或续期同步中`);
      }
    }
  }

  private async acknowledgeCredentialSyncVersion(sync: CredentialSyncRecord, version: number): Promise<void> {
    await this.request(`/v1/sharing/credential-syncs/${encodeURIComponent(sync.syncId)}/ack`, {
      method: "POST",
      body: JSON.stringify({ version })
    });
    sync.acknowledgedVersion = Math.max(sync.acknowledgedVersion ?? 0, version);
    await this.persistState();
  }

  private async acknowledgeCredentialSyncStop(remote: CredentialSyncRelayRecord): Promise<void> {
    await this.request(`/v1/sharing/credential-syncs/${encodeURIComponent(remote.syncId)}/ack`, {
      method: "POST",
      body: JSON.stringify({ version: remote.version })
    });
  }

  private async clearCredentialSyncLocally(
    sync: CredentialSyncRecord, removeFollowerAccounts = false, recovery?: VersionRecovery
  ): Promise<void> {
    const accountIds = [...sync.accountIds];
    if (removeFollowerAccounts && sync.role === "follower") {
      // Keep the relationship available for a retry until all local credentials are cleared.
      await this.serializeImports(async () => {
        for (const accountId of accountIds) {
          await this.repo.removeCredentialSyncFollowerAccount(accountId, sync.syncId, sync.transport);
        }
      });
    }
    if (recovery && isVersionRecovery(recovery) && this.samePairing(recovery) &&
      this.activeCredentialSyncs().some((current) =>
      current.syncId === recovery.syncId && current.role === "primary" && current.access?.stop === recovery.reason &&
      current.peerUserId === recovery.peerUserId && current.pendingRecovery?.peerKey === recovery.peerKey &&
      recovery.accounts.every((item) => current.accountIds.includes(item.id)))) {
      this.state!.versionRecoveries = [
        ...(this.state!.versionRecoveries ?? []).filter((item) => item.syncId !== recovery.syncId), recovery
      ];
    }
    this.state!.credentialSyncs = this.state!.credentialSyncs.filter((candidate) => candidate.syncId !== sync.syncId);
    for (const accountId of sync.accountIds) {
      const account = await this.repo.getAccount(accountId).catch(() => undefined);
      if (!removeFollowerAccounts && account?.credentialSync?.syncId === sync.syncId &&
          account.credentialSync.transport === sync.transport) {
        await this.repo.setAccountCredentialSyncInfo(accountId, undefined);
      }
    }
    if (!removeFollowerAccounts) {
      for (const accountId of accountIds) await this.reconcileAccountCredentialSyncMarker(accountId);
    }
    await this.persistState();
    // Policy stops keep the last per-device totals for a later re-share.
    if (!sync.access?.stop) {
      this.accountUsageState.sources = this.accountUsageState.sources.filter((source) => source.syncId !== sync.syncId);
    }
    this.accountUsageState.refreshResults = this.accountUsageState.refreshResults?.filter((result) => result.syncId !== sync.syncId);
    this.accountUsageSubmissions.delete(sync.syncId);
    this.accountUsageState.pendingRequests = this.accountUsageState.pendingRequests.filter(
      (request) => request.syncId !== sync.syncId
    );
    this.accountUsageState.queuedRefreshSyncIds =
      this.accountUsageState.queuedRefreshSyncIds?.filter((syncId) => syncId !== sync.syncId);
    await this.persistAccountUsageState();
  }

  private async reconcileAccountCredentialSyncMarker(accountId: string): Promise<void> {
    const account = await this.repo.getAccount(accountId).catch(() => undefined);
    if (!account) {
      return;
    }
    const sync = this.activeCredentialSyncs().find((candidate) => candidate.accountIds.includes(accountId)) ??
      this.options.findOtherSync?.(accountId);
    const next = sync
      ? {
          syncId: sync.syncId,
          ...(sync.transport ? { transport: sync.transport } : {}),
          role: sync.role,
          peerUserId: sync.peerUserId,
          peerDisplayName: sync.peerDisplayName,
          since: sync.createdAt
        }
      : undefined;
    const current = account.credentialSync;
    if (
      current?.syncId === next?.syncId &&
      current?.transport === next?.transport &&
      current?.role === next?.role &&
      current?.peerUserId === next?.peerUserId &&
      current?.peerDisplayName === next?.peerDisplayName &&
      current?.since === next?.since
    ) {
      return;
    }
    await this.repo.setAccountCredentialSyncInfo(accountId, next);
  }

  /**
   * A lease can outlive the local extension state (for example after a
   * Remote-SSH profile was recreated). Once its explicit expiry has passed,
   * keeping the account marked as shared is strictly worse: it leaves the
   * account inaccessible locally while the remote side is no longer entitled
   * to use it. Reconcile this metadata without touching OAuth credentials.
   */
  private async recoverExpiredAccountSharing(): Promise<boolean> {
    const accounts = await this.repo.listAccounts();
    const expired = accounts.filter((account) => {
      if (!account.sharing || account.sharing.expiresAt > this.now()) {
        return false;
      }
      return this.options.direct
        ? this.state!.leases.some((lease) => lease.leaseId === account.sharing?.leaseId)
        : account.sharing.transport !== "direct";
    });
    if (expired.length === 0) {
      return false;
    }

    let changed = false;
    for (const account of expired) {
      const sharing = account.sharing;
      if (!sharing) {
        continue;
      }
      const lease = this.state!.leases.find((candidate) => candidate.leaseId === sharing.leaseId);
      if (sharing.direction === "incoming") {
        try {
          await this.repo.removeAccount(account.id);
        } catch {
          continue;
        }
      } else {
        await this.repo.setAccountSharingInfo(account.id, undefined);
        if (lease) {
          await this.restoreOwnerAccountState(lease, account.id);
        } else {
          // The pre-share pool state is unavailable after a state migration;
          // restore visibility but leave pool membership disabled for safety.
          await this.repo.unhideAccounts([account.id]).catch(() => undefined);
          await this.repo.removeFromBalancePool([account.id]).catch(() => undefined);
        }
      }

      if (lease) {
        lease.accountIds = lease.accountIds.filter((accountId) => accountId !== account.id);
        lease.state = "expired";
        lease.returnedAt = this.now();
        lease.returnReason = "expired";
      }
      changed = true;
    }
    return changed;
  }

  private async pollRequests(): Promise<boolean> {
    let changed = false;
    const incoming = await this.request<{ requests: SharingRequest[] }>("/v1/sharing/requests/inbox");
    for (const request of incoming.requests ?? []) {
      if (this.state!.pendingRequests.some((candidate) => candidate.id === request.id)) {
        continue;
      }
      const fromProfile = await this.lookupUser(request.fromUserId).catch(() => undefined);
      this.state!.pendingRequests.push({ ...request, fromProfile });
      changed = true;
    }
    const mine = await this.request<{ requests: SharingRequest[] }>("/v1/sharing/requests/mine");
    for (const request of mine.requests ?? []) {
      const peerUserId = request.fromUserId === this.getProfile().userId ? request.toUserId : request.fromUserId;
      if (request.state === "accepted") {
        if (this.state!.peers.some((peer) => peer.userId === peerUserId && peer.relationship === "trusted")) {
          const hadPendingRequest = this.state!.pendingRequests.some((candidate) => candidate.id === request.id);
          this.state!.pendingRequests = this.state!.pendingRequests.filter((candidate) => candidate.id !== request.id);
          changed ||= hadPendingRequest;
          continue;
        }
        const profile = await this.lookupUser(peerUserId).catch(() => undefined);
        if (profile) {
          const hadPendingRequest = this.state!.pendingRequests.some((candidate) => candidate.id === request.id);
          this.state!.pendingRequests = this.state!.pendingRequests.filter((candidate) => candidate.id !== request.id);
          changed ||= hadPendingRequest;
          const previous = this.state!.peers.find((peer) => peer.userId === peerUserId);
          this.upsertTrustedPeer(profile);
          if (
            !previous ||
            previous.relationship !== "trusted" ||
            previous.identityPublicKey !== profile.identityPublicKey ||
            previous.encryptionPublicKey !== profile.encryptionPublicKey
          ) {
            changed = true;
          }
        }
      } else if (request.state === "rejected" || request.state === "revoked") {
        const hadPeer = this.state!.peers.some((peer) => peer.userId === peerUserId);
        const hadPendingRequest = this.state!.pendingRequests.some((candidate) => candidate.id === request.id);
        this.state!.peers = this.state!.peers.filter((peer) => peer.userId !== peerUserId);
        this.state!.pendingRequests = this.state!.pendingRequests.filter((candidate) => candidate.id !== request.id);
        changed ||= hadPeer || hadPendingRequest;
      }
    }
    if (changed) {
      await this.persistState();
      this.onChanged();
    }
    return changed;
  }

  private async pollIncomingTransfers(): Promise<void> {
    let changed = false;
    const response = await this.request<{ transfers: SharingTransfer[] }>("/v1/sharing/transfers/inbox");
    for (const transfer of response.transfers ?? []) {
      if (this.state!.processedTransferIds.includes(transfer.id)) {
        await this.acknowledgeTransfer(transfer.id, { status: "completed", imported: 0, poolEnabled: 0 });
        continue;
      }
      if (transfer.expiresAt <= this.now()) {
        await this.request(`/v1/sharing/transfers/${encodeURIComponent(transfer.id)}/return`, { method: "POST" }).catch(
          () => undefined
        );
        this.state!.processedTransferIds.push(transfer.id);
        changed = true;
        await this.acknowledgeTransfer(transfer.id, {
          status: "failed",
          imported: 0,
          poolEnabled: 0,
          message: "sharing lease expired"
        });
        continue;
      }
      const peer = this.state!.peers.find(
        (candidate) => candidate.userId === transfer.fromUserId && candidate.relationship === "trusted"
      );
      if (!peer) {
        this.state!.processedTransferIds.push(transfer.id);
        changed = true;
        await this.acknowledgeTransfer(transfer.id, {
          status: "failed",
          imported: 0,
          poolEnabled: 0,
          message: "sender is not an accepted sharing peer"
        });
        continue;
      }
      try {
        const packageValue = decryptSharingPayload(transfer.envelope, this.keys!, this.getProfile().userId, {
          userId: peer.userId,
          identityPublicKey: peer.identityPublicKey
        }) as SharingPackage | DirectMigrationMessage | VersionProbe;
        if (packageValue?.schema === VERSION_PROBE) {
          // The inbox can arrive before the old /stop. Do not answer until
          // its login is gone. This message never enters the loan importer.
          if (this.state!.credentialSyncs.some((sync) => sync.syncId === packageValue.syncId)) continue;
          const returnEnvelope = answerVersionProbe(
            packageValue, transfer, peer, this.keys!, this.getProfile().userId, this.managerVersion, this.now()
          );
          await this.request(`/v1/sharing/transfers/${encodeURIComponent(transfer.id)}/return`, {
            method: "POST", body: JSON.stringify({ complete: true, returnEnvelope })
          }).catch(() => undefined);
          continue;
        }
        if (packageValue?.schema === DIRECT_MIGRATION_SCHEMA) {
          if (this.options.direct || !this.options.receiveDirectMigration) {
            throw new Error("此设备暂不支持自动迁移");
          }
          try {
            await this.options.receiveDirectMigration(peer, packageValue);
            // A migration carries no loan. Close the existing relay delivery after processing it.
            await this.request(`/v1/sharing/transfers/${encodeURIComponent(transfer.id)}/return`, { method: "POST" });
          } catch {
            // Retry on the next poll while the old sharing session continues to work.
          }
          continue;
        }
        validateSharingPackage(packageValue, transfer);
        const { summary, lease, localAccountIds } = await this.serializeImports(async () => {
          await this.assertNoAccountConflict(packageValue.accounts);
          const summary = await importSharedAccountsIntoBalancePool(
            this.repo, packageValue.accounts, this.options.refreshImportedAccountQuota
          );
          const localAccountIds = summary.accounts
            .map((account) => account.accountId)
            .filter((accountId): accountId is string => Boolean(accountId));
          if (localAccountIds.length === 0) {
            throw new Error("shared package did not import any account");
          }
          const lease: SharingLease = {
            leaseId: packageValue.leaseId,
            transferId: transfer.id,
            direction: "incoming",
            state: "received",
            peerUserId: peer.userId,
            peerDisplayName: peer.displayName,
            accountIds: localAccountIds,
            expiresAt: transfer.expiresAt,
            createdAt: this.now(),
            ...(this.options.direct ? { transport: "direct" as const } : {})
          };
          this.state!.leases = [...this.state!.leases.filter((candidate) => candidate.leaseId !== lease.leaseId), lease];
          for (const accountId of localAccountIds) {
            await this.repo.setAccountSharingInfo(accountId, sharingInfoForLease(lease, "received"));
          }
          return { summary, lease, localAccountIds };
        });
        this.state!.processedTransferIds.push(transfer.id);
        changed = true;
        await this.persistState();
        const acknowledged = await this.acknowledgeTransfer(transfer.id, {
          status: summary.status,
          imported: summary.imported,
          poolEnabled: summary.poolEnabled
        });
        if (
          acknowledged.state === "cancelled" ||
          acknowledged.state === "returned" ||
          acknowledged.state === "failed"
        ) {
          await this.removeIncomingLeaseAccounts(lease, localAccountIds);
          this.state!.leases = this.state!.leases.filter((candidate) => candidate.leaseId !== lease.leaseId);
          changed = true;
          await this.persistState();
          continue;
        }
        void this.editor.window.showInformationMessage(
          `已自动导入 ${summary.imported} 个共享账号，并加入无感池。归还期限为 ${formatDate(transfer.expiresAt)}。`
        );
      } catch (error) {
        this.state!.processedTransferIds.push(transfer.id);
        changed = true;
        await this.acknowledgeTransfer(transfer.id, {
          status: "failed",
          imported: 0,
          poolEnabled: 0,
          message: describeError(error)
        });
      }
    }
    if (changed) {
      this.state!.processedTransferIds = this.state!.processedTransferIds.slice(-MAX_PROCESSED_TRANSFERS);
      await this.persistState();
      this.onChanged();
    }
  }

  private async pollReturnConfirmations(): Promise<void> {
    let changed = false;
    const pending = this.state!.leases.filter(
      (lease) => lease.direction === "incoming" && lease.state === "return_pending"
    );
    for (const lease of pending) {
      try {
        const before = JSON.stringify(lease);
        if (lease.pendingReturn) {
          await this.submitReturn(lease, lease.pendingReturn);
        }
        const transfer = await this.request<SharingTransfer>(
          `/v1/sharing/transfers/${encodeURIComponent(lease.transferId)}`
        );
        await this.applyIncomingReturnConfirmation(lease, transfer.ownerConfirmedAccountIds);
        changed ||= before !== JSON.stringify(lease);
      } catch (error) {
        console.warn(`[codexAccounts] account return confirmation poll failed: ${describeError(error)}`);
      }
    }
    if (changed) {
      await this.persistState();
      this.onChanged();
    }
  }

  private scheduleReturnConfirmationPolling(leaseId: string): void {
    if (this.disposed || this.returnConfirmationTimers.has(leaseId)) {
      return;
    }
    const lease = this.state?.leases?.find((candidate) => candidate.leaseId === leaseId);
    if (!lease || lease.direction !== "incoming" || lease.state !== "return_pending") {
      this.clearReturnConfirmationPolling(leaseId);
      return;
    }
    const attempt = this.returnConfirmationAttempts.get(leaseId) ?? 0;
    const delayMs = SHARING_RETURN_CONFIRMATION_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined) {
      return;
    }
    this.returnConfirmationAttempts.set(leaseId, attempt + 1);
    const timer = setTimeout(() => {
      this.returnConfirmationTimers.delete(leaseId);
      void this.pollSingleReturnConfirmation(leaseId).catch((error: unknown) => {
        console.warn(`[codexAccounts] targeted account return confirmation failed: ${describeError(error)}`);
      });
    }, delayMs);
    this.returnConfirmationTimers.set(leaseId, timer);
  }

  private async pollSingleReturnConfirmation(leaseId: string): Promise<void> {
    const lease = this.state?.leases?.find((candidate) => candidate.leaseId === leaseId);
    if (!lease || lease.direction !== "incoming" || lease.state !== "return_pending") {
      this.clearReturnConfirmationPolling(leaseId);
      return;
    }
    try {
      const before = JSON.stringify({ state: lease.state, accountIds: lease.accountIds });
      const transfer = await this.request<SharingTransfer>(
        `/v1/sharing/transfers/${encodeURIComponent(lease.transferId)}`
      );
      await this.applyIncomingReturnConfirmation(lease, transfer.ownerConfirmedAccountIds);
      if (before !== JSON.stringify({ state: lease.state, accountIds: lease.accountIds })) {
        await this.persistState();
        this.onChanged();
      }
    } catch (error) {
      console.warn(`[codexAccounts] targeted account return confirmation failed: ${describeError(error)}`);
    }
    const current = this.state?.leases?.find((candidate) => candidate.leaseId === leaseId);
    if (current?.direction === "incoming" && current.state === "return_pending") {
      this.scheduleReturnConfirmationPolling(leaseId);
    } else {
      this.clearReturnConfirmationPolling(leaseId);
    }
  }

  private clearReturnConfirmationPolling(leaseId: string): void {
    const timer = this.returnConfirmationTimers.get(leaseId);
    if (timer) {
      clearTimeout(timer);
      this.returnConfirmationTimers.delete(leaseId);
    }
    this.returnConfirmationAttempts.delete(leaseId);
  }

  private async pollSentTransfers(): Promise<boolean> {
    let changed = false;
    const response = await this.request<{ transfers: SharingTransfer[] }>("/v1/sharing/transfers/sent");
    await this.pollVersionRecoveries(response.transfers ?? []).catch((error: unknown) => {
      console.warn("[codexAccounts] version recovery deferred", describeError(error));
    });
    for (const transfer of response.transfers ?? []) {
      const lease = this.state!.leases.find((candidate) => candidate.transferId === transfer.id);
      if (lease?.direction !== "outgoing") {
        continue;
      }
      const before = JSON.stringify(lease);
      try {
        if (transfer.returnEnvelopes?.length) {
          await this.applyReturnedCredentials(lease, transfer);
        }
        if (lease.returnAckAccountIds?.length) {
          await this.confirmReturnedCredentials(lease);
        }
        if (transfer.state === "delivered") {
          lease.handshakeDeadlineAt = undefined;
        } else if (transfer.state === "returned") {
          // A terminal full return means every account in the local lease is
          // back. Credential-bearing return envelopes are applied above; old
          // clients without one retain the previous metadata-only behavior.
          if (!transfer.returnEnvelopes?.length && lease.accountIds.length > 0) {
            await this.finalizeOutgoingAccounts(lease);
          }
        } else if (transfer.state === "cancelled" || transfer.state === "failed") {
          if (!transfer.returnEnvelopes?.length) {
            await this.finalizeOutgoingAccounts(lease);
          }
          lease.state = "failed";
        }
      } catch (error) {
        console.warn(`[codexAccounts] returned credential package could not be applied: ${describeError(error)}`);
      }
      changed ||= before !== JSON.stringify(lease);
    }
    if (changed) {
      await this.persistState();
      this.onChanged();
    }
    return changed;
  }

  /**
   * A terminal Relay transfer can disappear from the sent-transfer listing
   * after the owner has already recorded the lease as returned. Reconcile the
   * owner-side account marker from the durable pre-share snapshot so a lost
   * final poll cannot leave an account permanently hidden and unavailable.
   */
  private async reconcileTerminalOutgoingLeases(): Promise<boolean> {
    let changed = false;
    for (const lease of this.state!.leases) {
      if (lease.direction !== "outgoing" || !["returned", "failed"].includes(lease.state)) {
        continue;
      }
      const staleAccountIds: string[] = [];
      for (const accountId of this.getOwnerLeaseAccountIds(lease)) {
        const account = await this.repo.getAccount(accountId).catch(() => undefined);
        if (account?.sharing?.leaseId === lease.leaseId) {
          staleAccountIds.push(accountId);
        }
      }
      if (staleAccountIds.length === 0) {
        continue;
      }
      const outcome = lease.state === "failed" ? "failed" : "returned";
      changed = (await this.finalizeOutgoingAccounts(lease, staleAccountIds, outcome)) || changed;
    }
    if (changed) {
      await this.persistState();
      this.onChanged();
    }
    return changed;
  }

  private getOwnerLeaseAccountIds(lease: SharingLease): string[] {
    return [
      ...new Set([
        ...lease.accountIds,
        ...(lease.ownerAccountStates?.map((entry) => entry.accountId) ?? []),
        ...(lease.returnAckAccountIds ?? [])
      ])
    ];
  }

  private async applyReturnedCredentials(lease: SharingLease, transfer: SharingTransfer): Promise<void> {
    const peer = this.state!.peers.find(
      (candidate) => candidate.userId === lease.peerUserId && candidate.relationship === "trusted"
    );
    if (!peer) {
      throw new Error("returned credential sender is no longer a trusted peer");
    }
    const knownAccountIds = new Set([
      ...lease.accountIds,
      ...(lease.ownerAccountStates?.map((entry) => entry.accountId) ?? []),
      ...(lease.returnAckAccountIds ?? [])
    ]);
    const confirmed = new Set(transfer.ownerConfirmedAccountIds ?? []);
    const appliedAccountIds = new Set<string>();
    for (const returned of transfer.returnEnvelopes ?? []) {
      const packageValue = decryptSharingPayload(returned.envelope, this.keys!, this.getProfile().userId, {
        userId: peer.userId,
        identityPublicKey: peer.identityPublicKey
      }) as SharingReturnPackage;
      validateSharingReturnPackage(packageValue, lease.leaseId, transfer, knownAccountIds, returned.accountIds);
      for (const entry of packageValue.accounts) {
        const accountId = entry.id!.trim();
        if (confirmed.has(accountId) || lease.returnAckAccountIds?.includes(accountId)) {
          appliedAccountIds.add(accountId);
          continue;
        }
        const account = await this.repo.getAccount(accountId);
        if (!account) {
          throw new Error(`returned account ${accountId} is not held by the expected owner lease`);
        }
        if (account.sharing && account.sharing.leaseId !== lease.leaseId) {
          throw new Error(`returned account ${accountId} is held by another lease`);
        }
        await this.repo.updateTokens(accountId, restoreSharedTokens(entry));
        appliedAccountIds.add(accountId);
      }
    }
    if (appliedAccountIds.size > 0) {
      const ownerLeaseAccountIds = new Set(this.getOwnerLeaseAccountIds(lease));
      const targetIds = [...appliedAccountIds].filter((accountId) => ownerLeaseAccountIds.has(accountId));
      if (targetIds.length > 0) {
        await this.finalizeOutgoingAccounts(lease, targetIds);
      }
      lease.returnAckAccountIds = Array.from(new Set([...(lease.returnAckAccountIds ?? []), ...appliedAccountIds]));
    }
  }

  private async confirmReturnedCredentials(lease: SharingLease): Promise<void> {
    const accountIds = [...new Set(lease.returnAckAccountIds ?? [])];
    if (accountIds.length === 0) {
      return;
    }
    const response = await this.request<SharingTransfer>(
      `/v1/sharing/transfers/${encodeURIComponent(lease.transferId)}/confirm-return`,
      {
        method: "POST",
        body: JSON.stringify({ accountIds })
      }
    );
    const confirmed = new Set(response.ownerConfirmedAccountIds ?? []);
    lease.returnAckAccountIds = accountIds.filter((accountId) => !confirmed.has(accountId));
  }

  private async pollLeaseConditions(): Promise<void> {
    const outgoing = this.state!.leases.filter((lease) => lease.direction === "outgoing" && lease.state === "shared");
    for (const lease of outgoing) {
      const deadline = lease.handshakeDeadlineAt ?? lease.createdAt + SHARING_HANDSHAKE_TIMEOUT_MS;
      if (deadline <= this.now() || (lease.pendingEnvelope && lease.expiresAt <= this.now())) {
        await this.cancelUnconfirmedShare(lease).catch((error: unknown) => {
          console.warn(`[codexAccounts] account sharing handshake cancellation failed: ${describeError(error)}`);
        });
      } else if (lease.pendingEnvelope) {
        await this.publishDirectLease(lease).catch((error: unknown) => {
          console.warn(`[codexAccounts] direct loan remains pending: ${describeError(error)}`);
        });
      }
    }

    const incoming = this.state!.leases.filter(
      (lease) =>
        lease.direction === "incoming" &&
        lease.state !== "returned" &&
        lease.state !== "failed" &&
        lease.state !== "return_pending"
    );
    for (const lease of incoming) {
      let reason: "expired" | "quota_exhausted" | undefined;
      if (lease.expiresAt <= this.now()) {
        reason = "expired";
      } else {
        const accounts = await Promise.all(lease.accountIds.map((accountId) => this.repo.getAccount(accountId)));
        if (accounts.some((account) => account && isSharedAccountQuotaExhausted(account))) {
          reason = "quota_exhausted";
        }
      }
      if (reason) {
        await this.returnLease(lease.leaseId, reason).catch((error: unknown) => {
          console.warn(`[codexAccounts] automatic account return failed: ${describeError(error)}`);
        });
      }
    }
  }

  private isIncomingLeaseAccount(accountId: string): boolean {
    return Boolean(
      this.state?.leases.some(
        (lease) => lease.direction === "incoming" && lease.state !== "returned" && lease.accountIds.includes(accountId)
      )
    );
  }

  private isCredentialSyncAccount(accountId: string): boolean {
    return Boolean(this.state?.credentialSyncs.some((sync) => sync.accountIds.includes(accountId)));
  }

  private async cancelUnconfirmedShare(lease: SharingLease): Promise<void> {
    const result = await this.request<SharingTransfer>(
      `/v1/sharing/transfers/${encodeURIComponent(lease.transferId)}/cancel`,
      { method: "POST" }
    ).catch((error: unknown) => {
      if (lease.pendingEnvelope && readStatusCode(error) === 404) {
        return undefined;
      }
      throw error;
    });
    if (result?.state === "delivered") {
      lease.handshakeDeadlineAt = undefined;
      lease.pendingEnvelope = undefined;
      await this.persistState();
      return;
    }
    if (result && result.state !== "cancelled" && result.state !== "failed") {
      return;
    }
    await this.finalizeOutgoingAccounts(lease, undefined, "failed");
    lease.handshakeDeadlineAt = undefined;
    lease.pendingEnvelope = undefined;
    await this.persistState();
    this.onChanged();
    void this.editor.window.showWarningMessage("共享接收端在 1 分钟内未确认，已自动取消，共享前账号状态已恢复。 ");
  }

  private async finalizeOutgoingAccounts(
    lease: SharingLease,
    returnedAccountIds?: readonly string[],
    outcome: "returned" | "failed" = "returned"
  ): Promise<boolean> {
    const knownAccountIds = this.getOwnerLeaseAccountIds(lease);
    const targetIds = returnedAccountIds?.length
      ? knownAccountIds.filter((accountId) => returnedAccountIds.includes(accountId))
      : knownAccountIds;
    const finalizedAccountIds: string[] = [];
    for (const accountId of targetIds) {
      const account = await this.repo.getAccount(accountId).catch(() => undefined);
      if (!account) {
        finalizedAccountIds.push(accountId);
        continue;
      }
      if (account.sharing?.leaseId !== lease.leaseId) {
        continue;
      }
      await this.repo.setAccountSharingInfo(accountId, undefined);
      await this.restoreOwnerAccountState(lease, accountId);
      finalizedAccountIds.push(accountId);
    }
    lease.accountIds = lease.accountIds.filter((accountId) => !finalizedAccountIds.includes(accountId));
    const previousState = lease.state;
    if (outcome === "failed") {
      lease.state = "failed";
      lease.returnedAt = this.now();
    } else if (lease.accountIds.length === 0) {
      lease.state = "returned";
      lease.returnedAt = this.now();
    } else {
      lease.state = "shared";
    }
    return finalizedAccountIds.length > 0 || previousState !== lease.state;
  }

  private async restoreOwnerAccountState(lease: SharingLease, accountId: string): Promise<void> {
    const previous = lease.ownerAccountStates?.find((candidate) => candidate.accountId === accountId);
    if (!previous) {
      return;
    }
    if (previous.isHidden) {
      await this.repo.hideAccounts([accountId]).catch(() => undefined);
      return;
    }
    await this.repo.unhideAccounts([accountId]).catch(() => undefined);
    await this.repo.setBalancePoolMembership(accountId, previous.balancePoolEnabled).catch(() => undefined);
  }

  private async removeIncomingLeaseAccounts(lease: SharingLease, accountIds: readonly string[]): Promise<void> {
    for (const accountId of accountIds) {
      const account = await this.repo.getAccount(accountId).catch(() => undefined);
      if (account?.sharing?.leaseId === lease.leaseId) {
        await this.repo.removeAccount(accountId).catch(() => undefined);
      }
    }
  }

  private async applyIncomingReturnConfirmation(
    lease: SharingLease,
    confirmedAccountIds: readonly string[] | undefined
  ): Promise<void> {
    const confirmed = new Set(confirmedAccountIds ?? []);
    const targetIds = lease.accountIds.filter((accountId) => confirmed.has(accountId));
    if (targetIds.length === 0) {
      return;
    }
    for (const accountId of targetIds) {
      const account = await this.repo.getAccount(accountId).catch(() => undefined);
      if (account?.sharing?.leaseId === lease.leaseId) {
        await this.repo.removeAccount(accountId).catch(() => undefined);
      }
    }
    lease.accountIds = lease.accountIds.filter((accountId) => !targetIds.includes(accountId));
    if (lease.accountIds.length === 0) {
      lease.state = "returned";
      lease.returnedAt = this.now();
      this.clearReturnConfirmationPolling(lease.leaseId);
    } else {
      lease.state = "return_pending";
    }
  }

  private async acknowledgeTransfer(
    transferId: string,
    result: { status: "completed" | "partial" | "failed"; imported: number; poolEnabled: number; message?: string }
  ): Promise<SharingTransfer> {
    return this.request<SharingTransfer>(`/v1/sharing/transfers/${encodeURIComponent(transferId)}/ack`, {
      method: "POST",
      body: JSON.stringify(result)
    });
  }

  private async ensureRelayRegistration(): Promise<boolean> {
    if (this.options.direct) {
      return true;
    }
    const relayUrl = this.getRelayUrl();
    if (!relayUrl) {
      throw new Error("尚未配置共享 Relay URL");
    }
    if (this.relayToken) {
      if (
        this.relayRegistrationValidatedAt !== undefined &&
        this.now() - this.relayRegistrationValidatedAt < SHARING_REGISTRATION_VALIDATION_TTL_MS
      ) {
        return true;
      }
      try {
        const authenticated = await this.request<SharingPublicProfile>("/v1/sharing/me");
        if (authenticated.userId === this.getProfile().userId) {
          this.relayRegistrationValidatedAt = this.now();
          return true;
        }
        this.relayToken = undefined;
        this.relayRegistrationValidatedAt = undefined;
        void this.persistLocalState().catch(() => undefined);
      } catch (error) {
        if (readStatusCode(error) !== 401) {
          throw error;
        }
        this.relayToken = undefined;
        this.relayRegistrationValidatedAt = undefined;
        // Do not let local persistence delay the recovery registration. The
        // in-memory token is already invalidated; the next successful
        // registration will replace the stored value.
        void this.persistLocalState().catch(() => undefined);
      }
    }
    const bootstrapToken = this.getBootstrapToken();
    if (!bootstrapToken) {
      throw new Error("共享 Relay 注册令牌未配置");
    }
    const response = await this.request<{ mailboxToken?: unknown }>(
      "/v1/sharing/register",
      {
        method: "POST",
        body: JSON.stringify(this.getProfile())
      },
      bootstrapToken
    );
    if (typeof response?.mailboxToken !== "string" || !response.mailboxToken.trim()) {
      throw new Error("sharing relay did not return a mailbox token");
    }
    this.relayToken = response.mailboxToken.trim();
    this.relayRegistrationValidatedAt = this.now();
    await this.persistLocalState();
    return true;
  }

  private async lookupUser(userId: string): Promise<SharingPublicProfile> {
    if (!(await this.ensureRelayRegistration())) {
      throw new Error("尚未配置共享 Relay 或注册令牌");
    }
    return this.request<SharingPublicProfile>(`/v1/sharing/users/${encodeURIComponent(userId)}`);
  }

  private async request<T = unknown>(path: string, init: RequestInit = {}, tokenOverride?: string): Promise<T> {
    if (this.options.direct) {
      return this.options.direct.request<T>(path, init);
    }
    const relayUrl = this.getRelayUrl();
    if (!relayUrl) {
      throw new Error("尚未配置共享 Relay URL");
    }
    const headers = new Headers(init.headers);
    headers.set("accept", "application/json");
    if (init.body !== undefined) {
      headers.set("content-type", "application/json");
    }
    const token = tokenOverride ?? this.relayToken;
    if (token) {
      headers.set("authorization", `Bearer ${token}`);
    }
    const performRequest = async (baseUrl: string): Promise<T> => {
      const response = await this.relayConnector.request(baseUrl, path, { ...init, headers }, SHARING_REQUEST_TIMEOUT_MS);
      const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
      if (!response.ok) {
        const detail = typeof body?.error === "string" ? body.error : `Sharing Relay returned HTTP ${response.status}`;
        const diagnostic = `${detail} [${response.status} ${baseUrl}${path}]`;
        if (response.status === 401 && token && token === this.relayToken) {
          this.relayToken = undefined;
          this.relayRegistrationValidatedAt = undefined;
          void this.persistLocalState().catch(() => undefined);
        }
        const error = new Error(diagnostic);
        Object.assign(error, { statusCode: response.status });
        throw error;
      }
      return body as T;
    };

    const method = (init.method ?? "GET").toUpperCase();
    const requestWithRetry = (baseUrl: string): Promise<T> => {
      // GET polling is safe to retry when DERP briefly loses the TCP path. Do
      // not replay POSTs: a response can be lost after the server has applied a
      // state change, and replaying an acknowledgement/return is unnecessary.
      if (method === "GET") {
        return retryWithBackoff(() => performRequest(baseUrl), {
          delaysMs: SHARING_GET_RETRY_DELAYS_MS,
          shouldRetryError: (error) => {
            const statusCode = readStatusCode(error);
            return statusCode === undefined ? isRetriableNetworkError(error) : isRetriableHttpStatus(statusCode);
          }
        });
      }
      return performRequest(baseUrl);
    };

    const fallback = this.relaySshFallback;
    if (fallback?.isActive()) {
      const lease = await fallback.acquire();
      try {
        return await requestWithRetry(lease.baseUrl);
      } finally {
        lease.release();
      }
    }

    try {
      const response = await requestWithRetry(relayUrl);
      if (!this.relayPollActive) {
        fallback?.recordDirectSuccess();
      }
      return response;
    } catch (error) {
      if (!fallback || !isRetriableNetworkError(error)) {
        // An HTTP response, including an API error, proves that the direct
        // Relay path is reachable and must not advance the failure counter.
        if (!this.relayPollActive) {
          fallback?.recordDirectSuccess();
        }
        throw error;
      }
      if (this.relayPollActive) {
        throw error;
      }
      if (!fallback.recordDirectNetworkFailure()) {
        throw error;
      }

      let lease;
      try {
        lease = await fallback.acquire();
      } catch {
        throw error;
      }
      try {
        // Do not replay an uncertain write. The next poll uses the same
        // tunnel and retries the durable pending operation normally.
        if (method !== "GET") {
          throw error;
        }
        return await requestWithRetry(lease.baseUrl);
      } finally {
        lease.release();
      }
    }
  }

  private async warmRelaySshFallback(): Promise<void> {
    const fallback = this.relaySshFallback;
    if (!fallback || !fallback.recordDirectNetworkFailure()) {
      return;
    }
    try {
      const lease = await fallback.acquire();
      lease.release();
    } catch {
      // Keep the original Relay error visible; the next poll can retry the
      // same fallback acquisition after its backoff.
    }
  }

  private async createRelaySshFallback(): Promise<RelaySshFallbackTransport | undefined> {
    const configured = this.editor.workspace
      .getConfiguration("codexAccounts")
      .get<{ enabled?: boolean; sshAlias?: string }>("sharingRelaySshFallback", {});
    let enabled = configured.enabled === true;
    let sshAlias = configured.sshAlias?.trim() || "Vserver";
    try {
      const localConfig = JSON.parse(
        await readFile(path.join(getPrivateStatePaths(this.context).root, "relay-ssh-fallback.json"), "utf8")
      ) as { enabled?: unknown; sshAlias?: unknown };
      enabled = localConfig.enabled === true;
      if (typeof localConfig.sshAlias === "string" && localConfig.sshAlias.trim()) {
        sshAlias = localConfig.sshAlias.trim();
      }
    } catch {
      // The local opt-in file is optional; the normal VS Code setting remains
      // the fallback configuration when it is absent or malformed.
    }
    if (!enabled || !sshAlias) {
      return undefined;
    }
    return new RelaySshFallbackTunnel({ sshAlias });
  }

  private async loadLocalState(legacyDisplayName?: string): Promise<SharingLocalStateFile> {
    const privateState = this.sharingStatePaths();
    const storageDirectory = privateState.root;
    this.localStatePath = privateState.sharingState;
    await mkdir(storageDirectory, { recursive: true, mode: 0o700 });

    try {
      const parsed = JSON.parse(await readFile(this.localStatePath, "utf8")) as unknown;
      if (isSharingLocalStateFile(parsed)) {
          await this.clearLegacySecretStorage();
        return parsed;
      }
    } catch {
      // A missing or malformed local file starts a fresh per-host identity.
    }

    const generated: SharingLocalStateFile = {
      version: SHARING_LOCAL_STATE_VERSION,
      keys: this.options.direct?.keys ?? generateSharingKeyMaterial(),
      state: stateSeedWithDisplayName(legacyDisplayName)
    };
    try {
      await writeFile(this.localStatePath, JSON.stringify(generated, null, 2), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx"
      });
    } catch (error) {
      if (!isFileExistsError(error)) {
        throw error;
      }
      const existing = JSON.parse(await readFile(this.localStatePath, "utf8")) as unknown;
      if (isSharingLocalStateFile(existing)) {
        await this.clearLegacySecretStorage();
        return existing;
      }
      await this.writeLocalStateFile(generated);
    }
    await this.clearLegacySecretStorage();
    return generated;
  }

  private async persistState(): Promise<void> {
    if (!this.state) {
      return;
    }
    await this.persistLocalState();
  }

  private async persistLocalState(): Promise<void> {
    const filename = this.localStatePath;
    if (!filename || !this.keys || !this.state) {
      return;
    }
    const write = this.stateWrite.catch(() => undefined).then(async () => {
      const saved = await withPeerFileLease(filename, 4_000, async () => {
        const savedState = await readPeerFile<unknown>(filename);
        const latest = isSharingLocalStateFile(savedState) ? savedState : undefined;
        const submitted = structuredClone(this.currentLocalState());
        if (latest && this.localStateBaseline && latest.keys.identityPublicKey !== this.localStateBaseline.keys.identityPublicKey &&
            latest.keys.identityPublicKey !== submitted.keys.identityPublicKey) {
          throw new Error("Sharing identity changed in another window");
        }
        const merged = mergeSharingLocalState(this.localStateBaseline, submitted, latest);
        await this.writeLocalStateFile(merged);
        this.setMergedLocalState(mergeSharingLocalState(submitted, this.currentLocalState(), merged));
        this.localStateBaseline = structuredClone(merged);
        return true;
      });
      if (!saved) throw new Error("Timed out waiting to save sharing state");
    });
    this.stateWrite = write;
    await write;
  }

  private currentLocalState(): SharingLocalStateFile {
    return {
      version: SHARING_LOCAL_STATE_VERSION,
      keys: this.keys!,
      relayToken: this.relayToken,
      state: this.state,
      ...(this.migratedSyncIds.size ? { migratedSyncIds: [...this.migratedSyncIds] } : {})
    };
  }

  private async reloadLocalState(): Promise<void> {
    const filename = this.localStatePath;
    if (!filename) return;

    let changed = false;
    const read = this.stateWrite.catch(() => undefined).then(async () => {
      const latest = await readPeerFile<unknown>(filename);
      if (!isSharingLocalStateFile(latest) || latest.keys.identityPublicKey !== this.keys?.identityPublicKey ||
          isDeepStrictEqual(latest, this.localStateBaseline)) {
        return;
      }
      this.setMergedLocalState(mergeSharingLocalState(this.localStateBaseline, this.currentLocalState(), latest));
      // The merge may reuse objects from latest. Edits to those objects must
      // not also mutate the comparison baseline and disappear on the next save.
      this.localStateBaseline = structuredClone(latest);
      changed = true;
    });
    this.stateWrite = read;
    await read;
    if (changed) this.onChanged();
  }

  private setMergedLocalState(value: SharingLocalStateFile): void {
    this.state = value.state as SharingState;
    if (value.relayToken !== this.relayToken) {
      this.relayToken = value.relayToken;
      this.relayRegistrationValidatedAt = undefined;
    }
    this.migratedSyncIds.clear();
    for (const id of value.migratedSyncIds ?? []) this.migratedSyncIds.add(id);
  }

  private async writeLocalStateFile(value: SharingLocalStateFile): Promise<void> {
    if (!this.localStatePath) {
      return;
    }
    await writePeerFile(this.localStatePath, value);
  }

  private async clearLegacySecretStorage(): Promise<void> {
    if (this.options.direct) {
      return;
    }
    await Promise.allSettled([
      this.context.secrets.delete(SHARING_KEYS_SECRET),
      this.context.secrets.delete(SHARING_RELAY_TOKEN_SECRET)
    ]);
  }

  private async persistSyncHealth(): Promise<void> {
    if (this.options.ownsSharingLease) {
      return;
    }
    await writeFile(
      this.sharingStatePaths().sharingHealth,
      JSON.stringify(
        {
          lastSyncAt: this.lastSyncAt,
          lastSyncError: this.lastSyncError
        },
        null,
        2
      ),
      { encoding: "utf8", mode: 0o600 }
    ).catch(() => undefined);
  }

  private sharingStatePaths(): ReturnType<typeof getPrivateStatePaths> {
    return this.options.direct
      ? getPrivateStatePaths(undefined, { CODEX_ACCOUNTS_PRIVATE_DIR: this.options.direct.directory })
      : getPrivateStatePaths(this.context);
  }

  private async assertNoAccountConflict(entries: readonly SharedCodexAccountJson[]): Promise<void> {
    const existing = await this.repo.listAccounts();
    for (const entry of entries) {
      const email = typeof entry.email === "string" ? entry.email.trim().toLowerCase() : undefined;
      const accountId = typeof entry.account_id === "string" ? entry.account_id.trim() : undefined;
      const conflict = existing.find((account) => {
        const emailMatches = email !== undefined && account.email.trim().toLowerCase() === email;
        const accountIdMatches = accountId !== undefined && account.accountId === accountId;
        return emailMatches || accountIdMatches;
      });
      if (conflict) {
        throw new Error(`接收端已存在账号 ${conflict.email}，为避免覆盖本地账号，本次共享未导入`);
      }
    }
  }

  private serializeImports<T>(operation: () => Promise<T>): Promise<T> {
    return this.options.serializeImports ? this.options.serializeImports(operation) : operation();
  }

  private async markLeaseAccounts(
    lease: SharingLease,
    state: "received" | "return_pending",
    accountIds = lease.accountIds
  ): Promise<void> {
    for (const accountId of accountIds) {
      const account = await this.repo.getAccount(accountId);
      if (account?.sharing?.leaseId === lease.leaseId) {
        await this.repo.setAccountSharingInfo(accountId, sharingInfoForLease(lease, state));
        await this.repo.removeFromBalancePool([accountId]).catch(() => undefined);
      }
    }
  }

  private upsertTrustedPeer(profile: SharingPublicProfile): void {
    const existing = this.state!.peers.find((peer) => peer.userId === profile.userId);
    this.state!.peers = [
      ...this.state!.peers.filter((peer) => peer.userId !== profile.userId),
      {
        ...profile,
        relationship: "trusted",
        addedAt: existing?.addedAt ?? this.now(),
        note: existing?.note
      }
    ];
  }

  private async addPeerFromPrompt(): Promise<void> {
    const userId = await this.editor.window.showInputBox({ prompt: "输入对方的共享用户 ID" });
    if (!userId?.trim()) {
      return;
    }
    const profile = await this.lookupUser(userId.trim());
    const choice = await this.editor.window.showInformationMessage(
      `找到 ${profile.displayName}（${profile.userId}）。发送好友请求？`,
      { modal: true },
      "发送请求"
    );
    if (choice === "发送请求") {
      await this.addPeerById(profile.userId);
      void this.editor.window.showInformationMessage("好友请求已发送；对方接受后才能共享账号。 ");
    }
  }

  private async removePeerFromPrompt(): Promise<void> {
    const peers = this.getTrustedPeers().concat(
      this.state!.peers.filter((peer) => peer.relationship === "pending_outgoing")
    );
    const selected = await this.editor.window.showQuickPick(
      peers.map((peer) => ({
        label: peer.note?.trim() || peer.displayName,
        description: peer.note?.trim() ? `${peer.displayName} · ${peer.userId}` : peer.userId,
        peer
      })),
      { placeHolder: "选择要删除的好友" }
    );
    if (selected) {
      await this.removePeer(selected.peer.userId);
    }
  }

  private async handleRequestPrompt(): Promise<void> {
    const request = await this.editor.window.showQuickPick(
      this.state!.pendingRequests.map((candidate) => ({
        label: candidate.fromProfile?.displayName ?? candidate.fromUserId,
        description: candidate.fromUserId,
        request: candidate
      })),
      { placeHolder: "选择要处理的共享请求" }
    );
    if (!request) {
      return;
    }
    const choice = await this.editor.window.showInformationMessage(
      `接受 ${request.label} 的共享请求？接受后对方仍需主动选择账号共享；接受本身不会授予账号权限。`,
      { modal: true },
      "接受",
      "拒绝"
    );
    if (choice === "接受" || choice === "拒绝") {
      await this.acceptRequest(request.request.id, choice === "接受");
    }
  }

  private async handleReturnPrompt(): Promise<void> {
    const leases = this.state!.leases.filter(
      (lease) => lease.direction === "incoming" && lease.state !== "returned" && lease.state !== "failed"
    );
    const selected = await this.editor.window.showQuickPick(
      leases.map((lease) => ({
        label: `${lease.peerDisplayName ?? lease.peerUserId} · ${lease.accountIds.length} 个账号`,
        description: `截止 ${formatDate(lease.expiresAt)}`,
        lease
      })),
      { placeHolder: "选择要归还的共享账号" }
    );
    if (!selected) {
      return;
    }
    const choice = await this.editor.window.showWarningMessage(
      "归还后会从本机 Manager 删除这些共享账号，并通知 owner。",
      { modal: true },
      "确认归还"
    );
    if (choice === "确认归还") {
      await this.returnLease(selected.lease.leaseId, "manual");
    }
  }

  private showStatus(): void {
    const profile = this.getProfile();
    const peers = this.getTrustedPeers();
    const leases = this.getLeases().filter((lease) => lease.state !== "returned");
    void this.editor.window.showInformationMessage(
      `共享 ID：${profile.userId}\n已接受对象：${peers.length}\n活动租约：${leases.length}${this.getRelayUrl() ? "" : "\n尚未配置 Relay"}`
    );
  }

  private getRelayUrl(): string {
    return normalizeRelayUrl(
      this.options.relayUrl?.() ?? this.editor.workspace.getConfiguration("codexAccounts").get<string>("sharingRelayUrl", "")
    );
  }

  private getBootstrapToken(): string | undefined {
    return this.options.bootstrapToken?.() ?? process.env["CODEX_ACCOUNTS_SHARING_RELAY_BOOTSTRAP_TOKEN"]?.trim();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private assertInitialized(): void {
    if (!this.initialized || !this.state || !this.keys) {
      throw new Error("Account sharing service is not initialized");
    }
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new Error("账号共享功能已关闭，请先在 Manager 设置中重新开启");
    }
  }
}

function isActiveSharingLease(lease: SharingLease): boolean {
  return !["returned", "failed", "expired"].includes(lease.state);
}

function mergeSharingLocalState(
  base: SharingLocalStateFile | undefined,
  local: SharingLocalStateFile,
  latest: SharingLocalStateFile | undefined
): SharingLocalStateFile {
  if (!base || !local.state || !latest?.state || base.keys.identityPublicKey !== local.keys.identityPublicKey) {
    return local;
  }
  const previous = base.state;
  const draft = local.state;
  const shared = latest.state;
  // Once another window cancels or consumes an authorization, a late
  // version-probe write must not recreate it.
  const priorWaits = new Set(previous?.versionRecoveries?.map((item) => item.syncId));
  const liveWaits = new Set(shared.versionRecoveries?.map((item) => item.syncId));
  const waits = mergePeerRecords(previous?.versionRecoveries ?? [], draft.versionRecoveries ?? [],
    shared.versionRecoveries ?? [], (wait) => wait.syncId)
    .filter((wait) => isVersionRecovery(wait) && (!priorWaits.has(wait.syncId) || liveWaits.has(wait.syncId)));
  return {
    ...local,
    relayToken: local.relayToken === base.relayToken ? latest.relayToken : local.relayToken,
    migratedSyncIds: mergePeerRecords(base.migratedSyncIds ?? [], local.migratedSyncIds ?? [], latest.migratedSyncIds ?? [], (id) => id),
    state: {
      ...draft,
      profile: isDeepStrictEqual(draft.profile, previous?.profile) ? shared.profile : draft.profile,
      peers: mergePeerRecords(previous?.peers ?? [], draft.peers ?? [], shared.peers ?? [], (peer) => peer.userId),
      pendingRequests: mergePeerRecords(previous?.pendingRequests ?? [], draft.pendingRequests ?? [], shared.pendingRequests ?? [], (request) => request.id),
      leases: mergePeerRecords(previous?.leases ?? [], draft.leases ?? [], shared.leases ?? [], (lease) => lease.leaseId),
      credentialSyncs: mergePeerRecords(previous?.credentialSyncs ?? [], draft.credentialSyncs ?? [], shared.credentialSyncs ?? [], (sync) => sync.syncId),
      versionRecoveries: waits,
      processedTransferIds: mergePeerRecords(previous?.processedTransferIds ?? [], draft.processedTransferIds ?? [], shared.processedTransferIds ?? [], (id) => id)
        .slice(-MAX_PROCESSED_TRANSFERS)
    }
  };
}

function normalizeState(
  value: Partial<SharingState> | undefined,
  profile: Pick<SharingState["profile"], "userId" | "identityPublicKey" | "encryptionPublicKey">
): SharingState {
  return {
    version: 1,
    profile: {
      userId: profile.userId,
      displayName:
        typeof value?.profile?.displayName === "string" && value.profile.displayName.trim()
          ? value.profile.displayName.trim()
          : `${DEFAULT_DISPLAY_NAME} ${profile.userId.slice(-6)}`,
      identityPublicKey: profile.identityPublicKey,
      encryptionPublicKey: profile.encryptionPublicKey
    },
    peers: Array.isArray(value?.peers) ? value.peers.filter(isPeer) : [],
    pendingRequests: Array.isArray(value?.pendingRequests) ? value.pendingRequests.filter(isRequest) : [],
    leases: Array.isArray(value?.leases) ? value.leases.filter(isLease) : [],
    credentialSyncs: Array.isArray(value?.credentialSyncs) ? value.credentialSyncs.filter(isCredentialSyncRecord) : [],
    versionRecoveries: Array.isArray(value?.versionRecoveries) ? value.versionRecoveries.filter(isVersionRecovery) : [],
    processedTransferIds: Array.isArray(value?.processedTransferIds)
      ? value.processedTransferIds.filter((id): id is string => typeof id === "string").slice(-MAX_PROCESSED_TRANSFERS)
      : []
  };
}

function stateSeedWithDisplayName(displayName?: string): Partial<SharingState> {
  return {
    version: 1,
    profile: {
      userId: "",
      displayName: typeof displayName === "string" ? displayName : "",
      identityPublicKey: "",
      encryptionPublicKey: ""
    },
    peers: [],
    pendingRequests: [],
    leases: [],
    credentialSyncs: [],
    processedTransferIds: []
  };
}

function isSharingLocalStateFile(value: unknown): value is SharingLocalStateFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<SharingLocalStateFile>;
  return (
    candidate.version === SHARING_LOCAL_STATE_VERSION &&
    isSharingKeyMaterial(candidate.keys) &&
    (candidate.relayToken === undefined || typeof candidate.relayToken === "string")
  );
}

function isSharingKeyMaterial(value: unknown): value is SharingKeyMaterial {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<SharingKeyMaterial>;
  return (
    typeof candidate.identityPrivateKey === "string" &&
    typeof candidate.identityPublicKey === "string" &&
    typeof candidate.encryptionPrivateKey === "string" &&
    typeof candidate.encryptionPublicKey === "string"
  );
}

function isFileExistsError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "EEXIST");
}

function isPeer(value: unknown): value is SharingPeer {
  const peer = value as Partial<SharingPeer>;
  return Boolean(
    peer &&
    typeof peer.userId === "string" &&
    typeof peer.displayName === "string" &&
    typeof peer.identityPublicKey === "string" &&
    typeof peer.encryptionPublicKey === "string" &&
    (peer.relationship === "trusted" || peer.relationship === "pending_outgoing") &&
    typeof peer.addedAt === "number"
  );
}

function isRequest(value: unknown): value is SharingRequest {
  const request = value as Partial<SharingRequest>;
  return Boolean(
    request &&
    typeof request.id === "string" &&
    typeof request.fromUserId === "string" &&
    typeof request.toUserId === "string" &&
    (request.state === "pending" ||
      request.state === "accepted" ||
      request.state === "rejected" ||
      request.state === "revoked") &&
    typeof request.createdAt === "number" &&
    typeof request.updatedAt === "number"
  );
}

function isLease(value: unknown): value is SharingLease {
  const lease = value as Partial<SharingLease>;
  return Boolean(
    lease &&
    typeof lease.leaseId === "string" &&
    typeof lease.transferId === "string" &&
    (lease.direction === "incoming" || lease.direction === "outgoing") &&
    ["shared", "received", "return_pending", "returned", "expired", "failed"].includes(lease.state ?? "") &&
    typeof lease.peerUserId === "string" &&
    Array.isArray(lease.accountIds) &&
    lease.accountIds.every((id) => typeof id === "string") &&
    typeof lease.expiresAt === "number" &&
    typeof lease.createdAt === "number" &&
    (lease.handshakeDeadlineAt === undefined || typeof lease.handshakeDeadlineAt === "number") &&
    (lease.ownerAccountStates === undefined ||
      (Array.isArray(lease.ownerAccountStates) &&
        lease.ownerAccountStates.every(
          (entry) =>
            entry &&
            typeof entry.accountId === "string" &&
            typeof entry.isHidden === "boolean" &&
            typeof entry.balancePoolEnabled === "boolean"
        )))
  );
}

function isCredentialSyncRecord(value: unknown): value is CredentialSyncRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const sync = value as Partial<CredentialSyncRecord>;
  return Boolean(
    typeof sync.syncId === "string" &&
    (sync.role === "primary" || sync.role === "follower") &&
    (sync.state === "pending" || sync.state === "active") &&
    typeof sync.peerUserId === "string" &&
    Array.isArray(sync.accountIds) &&
    sync.accountIds.every((id) => typeof id === "string") &&
    Number.isSafeInteger(sync.version) &&
    (sync.acknowledgedVersion === undefined || Number.isSafeInteger(sync.acknowledgedVersion)) &&
    typeof sync.createdAt === "number" &&
    (sync.pendingStop === undefined || (sync.pendingStop === true && sync.role === "follower")) &&
    (sync.pendingUpdate === undefined || isCredentialSyncPendingUpdate(sync.pendingUpdate))
  );
}

function isCredentialSyncPendingUpdate(value: unknown): value is CredentialSyncPendingUpdate {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const update = value as Partial<CredentialSyncPendingUpdate>;
  return Boolean(
    (update.initial === undefined || typeof update.initial === "boolean") &&
    Number.isSafeInteger(update.version) &&
    typeof update.eventId === "string" &&
    update.envelope &&
    typeof update.envelope === "object" &&
    typeof update.credentialFingerprint === "string" &&
    Number.isSafeInteger(update.attempts) &&
    (update.nextAttemptAt === undefined || typeof update.nextAttemptAt === "number")
  );
}

function withoutRefreshToken(account: SharedCodexAccountJson): SharedCodexAccountJson {
  return {
    id: account.id,
    email: account.email,
    auth_mode: "chatgpt",
    user_id: account.user_id,
    plan_type: account.plan_type,
    account_id: account.account_id,
    organization_id: account.organization_id,
    account_name: account.account_name,
    account_structure: account.account_structure,
    added_via: account.added_via,
    added_at: account.added_at,
    tokens: {
      id_token: account.tokens?.id_token,
      access_token: account.tokens?.access_token,
      account_id: account.tokens?.account_id ?? account.account_id
    }
  };
}

function credentialSnapshotFingerprint(accounts: readonly SharedCodexAccountJson[]): string {
  const snapshot = accounts
    .map((account) => [
      account.id ?? "",
      account.tokens?.id_token ?? "",
      account.tokens?.access_token ?? "",
      account.tokens?.refresh_token ?? "",
      account.tokens?.account_id ?? account.account_id ?? ""
    ])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

function validateCredentialSyncPackage(
  value: CredentialSyncPackage,
  expectedSyncId: string,
  expectedVersion: number,
  expectedEventId: string
): void {
  if (
    value?.schema !== CREDENTIAL_SYNC_PACKAGE_SCHEMA ||
    value.syncId !== expectedSyncId ||
    value.version !== expectedVersion ||
    value.eventId !== expectedEventId ||
    (value.removedAccountIds !== undefined && (!Array.isArray(value.removedAccountIds) ||
      value.removedAccountIds.length > MAX_SHARED_ACCOUNTS ||
      !value.removedAccountIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 256))) ||
    !Array.isArray(value.accounts) ||
    value.accounts.length === 0 ||
    value.accounts.length > MAX_SHARED_ACCOUNTS
  ) {
    throw new Error("credential sync package is invalid");
  }
  for (const account of value.accounts) {
    if (!account.tokens?.id_token || !account.tokens.access_token || account.tokens.refresh_token !== undefined) {
      throw new Error("credential sync package must contain access credentials only");
    }
  }
}

function isAccountUsagePackageEntry(value: unknown): value is AccountUsagePackage["accounts"][number] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const entry = value as Partial<AccountUsagePackage["accounts"][number]>;
  return (
    typeof entry.accountId === "string" &&
    entry.accountId.trim().length > 0 &&
    (entry.quotaInterval === undefined || isQuotaInterval(entry.quotaInterval)) &&
    (entry.quotaUnavailable === undefined || typeof entry.quotaUnavailable === "boolean") &&
    (entry.tokenUsage === undefined || isAccountUsageWindow(entry.tokenUsage)) &&
    (entry.lifetimeTokenUsage === undefined || isAccountUsageLifetime(entry.lifetimeTokenUsage))
  );
}

function isAccountUsageWindow(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const usage = value as Partial<NonNullable<AccountUsagePackage["accounts"][number]["tokenUsage"]>>;
  return Boolean(
    (usage.status === "loading" || usage.status === "tracking" || usage.status === "waiting") &&
    (usage.window === "hourly" || usage.window === "weekly") &&
    typeof usage.resetAt === "number" &&
    Number.isFinite(usage.resetAt) &&
    (usage.startAt === undefined || (Number.isFinite(usage.startAt) && usage.startAt > 0 && usage.startAt < usage.resetAt)) &&
    Array.isArray(usage.byModel) &&
    usage.byModel.every(isUsageModel) &&
    isUsageTotals(usage)
  );
}

function isAccountUsageLifetime(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const usage = value as Partial<NonNullable<AccountUsagePackage["accounts"][number]["lifetimeTokenUsage"]>>;
  return Boolean(
    typeof usage.windowCount === "number" &&
    Number.isSafeInteger(usage.windowCount) &&
    usage.windowCount >= 0 &&
    Array.isArray(usage.byModel) &&
    usage.byModel.every(isUsageModel) &&
    isUsageTotals(usage)
  );
}

function isUsageModel(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const model = value as Partial<{
    model: string;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
    totalTokens: number;
  }>;
  return typeof model.model === "string" && model.model.length > 0 && isUsageTotals(model);
}

function isUsageTotals(
  value: Partial<{
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
    totalTokens: number;
  }>
): boolean {
  return [
    value.inputTokens,
    value.cachedInputTokens,
    value.outputTokens,
    value.reasoningOutputTokens,
    value.totalTokens
  ].every((item) => typeof item === "number" && Number.isFinite(item) && item >= 0);
}

function validateSharingPackage(value: SharingPackage, transfer: SharingTransfer): void {
  if (
    value.schema !== SHARING_PACKAGE_SCHEMA ||
    typeof value.leaseId !== "string" ||
    !Number.isFinite(value.expiresAt) ||
    value.expiresAt !== transfer.expiresAt ||
    !Array.isArray(value.accounts) ||
    value.accounts.length === 0 ||
    value.accounts.length > MAX_SHARED_ACCOUNTS
  ) {
    throw new Error("shared package is invalid");
  }
}

function validateSharingReturnPackage(
  value: SharingReturnPackage,
  leaseId: string,
  transfer: SharingTransfer,
  knownAccountIds: ReadonlySet<string>,
  outerAccountIds: readonly string[]
): void {
  if (
    value.schema !== SHARING_RETURN_PACKAGE_SCHEMA ||
    typeof value.leaseId !== "string" ||
    value.leaseId !== leaseId ||
    typeof value.transferId !== "string" ||
    value.transferId !== transfer.id ||
    !Array.isArray(value.accounts) ||
    value.accounts.length === 0 ||
    value.accounts.length > MAX_SHARED_ACCOUNTS
  ) {
    throw new Error("returned sharing package is invalid");
  }
  if (outerAccountIds.length > 0 && outerAccountIds.length !== value.accounts.length) {
    throw new Error("returned sharing package account set is inconsistent");
  }
  const packageIds = new Set<string>();
  for (const account of value.accounts) {
    if (typeof account.id !== "string" || !account.id.trim() || packageIds.has(account.id)) {
      throw new Error("returned sharing package account ID is invalid");
    }
    if (!knownAccountIds.has(account.id)) {
      throw new Error("returned sharing package contains an account outside the owner lease");
    }
    packageIds.add(account.id);
  }
  if (outerAccountIds.length > 0 && outerAccountIds.some((accountId) => !packageIds.has(accountId))) {
    throw new Error("returned sharing package account IDs do not match the return request");
  }
}

export function isSharedAccountQuotaExhausted(account: CodexAccountRecord): boolean {
  const quotaErrorCode = String(account.quotaError?.code ?? "").toLowerCase();
  const quotaErrorMessage = account.quotaError?.message?.toLowerCase() ?? "";
  if (
    quotaErrorCode.includes("quota") ||
    quotaErrorCode.includes("rate_limit") ||
    quotaErrorCode.includes("usage_limit") ||
    quotaErrorMessage.includes("quota") ||
    quotaErrorMessage.includes("rate limit") ||
    quotaErrorMessage.includes("usage limit")
  ) {
    return true;
  }
  const quota = account.quotaSummary;
  return Boolean(
    (quota?.hourlyWindowPresent === true &&
      typeof quota.hourlyPercentage === "number" &&
      quota.hourlyPercentage <= 0) ||
    (quota?.weeklyWindowPresent === true && typeof quota.weeklyPercentage === "number" && quota.weeklyPercentage <= 0)
  );
}

function normalizeRelayUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    return "";
  }
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "";
    }
    url.pathname = url.pathname.replace(/\/+$/u, "");
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/+$/u, "");
  } catch {
    return "";
  }
}

function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleString();
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readStatusCode(error: unknown): number | undefined {
  return error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number"
    ? error.statusCode
    : undefined;
}
