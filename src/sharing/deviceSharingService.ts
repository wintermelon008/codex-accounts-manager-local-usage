import type * as vscode from "vscode";
import path from "node:path";
import type { DashboardLanguage } from "../localization/languages";
import type { DashboardAccountUsageSourceViewModel, DashboardSharingViewModel } from "../domain/dashboard/types";
import { getPrivateStatePaths, type AccountsRepository } from "../storage";
import type { SharedFileLease } from "../storage/accountsWriteCoordinator";
import { createKeyedMutex } from "../utils/concurrency";
import { isRetriableNetworkError } from "../utils/network";
import { AccountSharingService, SHARING_POLL_INTERVAL_MS, type SharingServiceOptions } from "./accountSharingService";
import { PeerSharing, defaultPeerListenUrl, type PeerContact } from "./peerSharing";
import { readPeerFile } from "./peerFiles";
import type { SharingContext, SharingEditor } from "./sharingHost";
import { DIRECT_MIGRATION_SCHEMA, type CredentialSyncRecord, type DirectMigrationMessage, type SharingPublicProfile } from "./types";

const DIRECT_LEASE_MS = 30_000;
const DIRECT_REQUEST_PREFIX = "direct:";

/** Joins the legacy sharing view and independent device-to-device relationships. */
export class DeviceSharingService implements vscode.Disposable {
  private editor!: SharingEditor;
  private readonly legacy: AccountSharingService;
  private readonly imports = createKeyedMutex();
  private readonly migrations = createKeyedMutex();
  private direct?: PeerSharing;
  private directDirectory?: string;
  private readonly sessions = new Map<string, AccountSharingService>();
  private readonly usageObservers = new Map<string, AccountSharingService>();
  private readonly opening = new Map<string, Promise<AccountSharingService>>();
  private timer?: NodeJS.Timeout;
  private ownership?: SharedFileLease;
  private acquiring?: Promise<PeerSharing | undefined>;
  private releasing?: Promise<void>;
  private renewal?: NodeJS.Timeout;
  private renewInFlight = false;
  private disposed = false;
  private directError?: string;

  constructor(
    private readonly context: SharingContext,
    private readonly repo: AccountsRepository,
    private readonly onChanged: () => void,
    private readonly options: Omit<SharingServiceOptions, "direct" | "findOtherSync" | "serializeImports" | "receiveDirectMigration"> = {}
  ) {
    this.legacy = new AccountSharingService(context, repo, onChanged, {
      ...options,
      serializeImports: (operation) => this.imports.runExclusive("imports", operation),
      findOtherSync: (accountId) => this.findOtherSync(accountId, this.legacy),
      sharedOnOtherRoute: (id, peer) => this.sharedOnOtherRoute(id, peer, this.legacy),
      receiveDirectMigration: (peer, message) => this.receiveLegacyMigration(peer, message)
    });
  }

  async initialize(): Promise<void> {
    this.editor = this.options.editor ?? await import("vscode");
    await this.legacy.initialize();
    await this.loadDirect().catch((error: unknown) => this.setDirectError(error));
  }

  start(): void {
    this.legacy.start();
    if (!this.timer && !this.disposed && this.isEnabled()) {
      void this.pollDirect();
      this.timer = setInterval(() => void this.pollDirect(), SHARING_POLL_INTERVAL_MS);
      this.timer.unref();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([this.legacy.dispose(), this.stopDirect()]);
  }

  isEnabled(): boolean {
    return this.legacy.isEnabled();
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (!enabled && this.isEnabled()) {
      await this.loadSessionsForAction();
    }
    if (!enabled && [...this.sessions.values()].some((service) => service.hasActiveSharing())) {
      throw new Error("请先停止直连续期并归还借出的账号");
    }
    await this.legacy.setEnabled(enabled);
    if (enabled) {
      this.start();
    } else {
      await this.stopDirect();
    }
  }

  getDashboardView(): DashboardSharingViewModel {
    const view = this.legacy.getDashboardView();
    const peers = new Map(view.peers.map((peer) => [peer.userId, peer]));
    const pendingRequests = [...view.pendingRequests];
    const sessionViews = new Map([...this.usageObservers, ...this.sessions].map(([id, service]) => [id, service.getDashboardView()] as const));
    const directViews = [...sessionViews.values()];
    const hasDirectPeers = this.direct?.contacts.some((peer) => peer.state === "trusted") === true;
    for (const { profile, state, url, note, migration } of this.direct?.contacts ?? []) {
      if (state === "pending" && !url && !migration) {
        pendingRequests.push({
          id: DIRECT_REQUEST_PREFIX + profile.userId,
          fromUserId: profile.userId,
          fromDisplayName: profile.displayName
        });
      } else {
        const existing = peers.get(profile.userId);
        const session = sessionViews.get(profile.userId);
        peers.set(profile.userId, {
          userId: profile.userId,
          displayName: profile.displayName,
          note: note ?? existing?.note,
          relationship: state === "trusted" ? "trusted" : (existing?.relationship ?? "pending_outgoing"),
          direct: state === "trusted",
          lastSyncAt: session?.lastSyncAt,
          lastSyncError: session?.lastSyncError
        });
      }
    }
    const credentialSyncs = new Map((view.credentialSyncs ?? []).map((sync) => [sync.syncId, sync]));
    for (const peerView of directViews) {
      for (const sync of peerView.credentialSyncs ?? []) {
        credentialSyncs.set(sync.syncId, { ...sync, transport: "direct" });
      }
    }
    const usageSources = new Map<string, DashboardAccountUsageSourceViewModel>();
    for (const sharingView of [view, ...directViews]) {
      for (const source of sharingView.accountUsageSources ?? []) {
        const peer = peers.get(source.sourceUserId);
        const sourceLabel = [peer?.note?.trim(), peer?.displayName].find((label) => label) ?? source.sourceLabel;
        usageSources.set(JSON.stringify([source.syncId, source.accountId]), { ...source, sourceLabel });
      }
    }
    const directAddress = this.direct?.listenUrl;
    return {
      ...view,
      legacyRelayConfigured: view.relayConfigured,
      canMigrateLegacySharing: view.relayConfigured && this.legacyMigrationPeers().length > 0,
      pendingLegacyMigrations: this.direct?.contacts.filter((peer) => peer.migration).length,
      relayConfigured: view.relayConfigured || hasDirectPeers,
      directAddress,
      suggestedDirectAddress: directAddress ? undefined : defaultPeerListenUrl(),
      peers: [...peers.values()],
      pendingRequests,
      credentialSyncs: [...credentialSyncs.values()],
      lastSyncAt: hasDirectPeers ? Math.max(0, ...directViews.map((peer) => peer.lastSyncAt ?? 0)) || undefined : view.lastSyncAt,
      lastSyncError: this.directError ?? (hasDirectPeers ? undefined : view.lastSyncError),
      legacySyncError: hasDirectPeers ? view.lastSyncError : undefined,
      usageReadAvailable: view.usageReadAvailable === true || directViews.some((peer) => peer.usageReadAvailable),
      usageReadPending: view.usageReadPending === true || directViews.some((peer) => peer.usageReadPending),
      usageReadLastAt: Math.max(view.usageReadLastAt ?? 0, ...directViews.map((peer) => peer.usageReadLastAt ?? 0)) || undefined,
      usageReadError: directViews.find((peer) => peer.usageReadError)?.usageReadError ?? view.usageReadError,
      accountUsageSources: [...usageSources.values()].map((source) => {
        const peer = peers.get(source.sourceUserId);
        return { ...source, sourceLabel: peer?.note?.trim() || peer?.displayName || source.sourceLabel };
      })
    };
  }

  hasPrimarySync(accountId: string): boolean {
    return this.services().some((service) => service.getCredentialSyncs().some(
      (sync) => sync.role === "primary" && sync.accountIds.includes(accountId)
    ));
  }

  async poll(): Promise<void> {
    await Promise.all([this.legacy.poll(), this.pollDirect()]);
  }

  async configureDirect(address: string): Promise<void> {
    const direct = await this.requireDirect();
    await direct.configure(address);
    this.directError = undefined;
    this.onChanged();
  }

  async copyDirectInvitation(address?: string): Promise<void> {
    const invite = await this.createDirectInvitation(address);
    await this.editor.env.clipboard.writeText(invite.text);
    void this.editor.window.showInformationMessage(`直连邀请已复制，当前设备监听 ${invite.address}`);
  }

  async createDirectInvitation(address?: string): Promise<{ text: string; address: string }> {
    const direct = await this.requireDirect();
    const listenUrl = address?.trim() || direct.listenUrl || defaultPeerListenUrl();
    if (!listenUrl) {
      throw new Error("请在账号共享中填写本机监听地址，然后复制邀请");
    }
    if (listenUrl === direct.listenUrl) {
      await direct.start();
    } else {
      await this.configureDirect(listenUrl);
    }
    return { text: direct.createInvitation(), address: listenUrl };
  }

  async joinDirect(invitation?: string): Promise<void> {
    const state = await this.acceptDirectInvitation(invitation ?? await this.editor.env.clipboard.readText());
    void this.editor.window.showInformationMessage(state === "pending"
      ? "直连请求已送达，请在生成邀请的设备上接受"
      : "已与好友建立直连");
  }

  async acceptDirectInvitation(invitation: string): Promise<"pending" | "trusted"> {
    const value = invitation.trim();
    if (!value) {
      throw new Error("请先在对方设备上复制直连邀请");
    }
    const direct = await this.requireDirect();
    try {
      return await direct.join(value, (id) => this.legacy.getTrustedPeers().find((peer) => peer.userId === id));
    } finally {
      // A delivered invitation can outlive a lost exchange response. Keep the
      // newly persisted pending contact participating in reconciliation even
      // when the initial action reports a network error.
      void this.pollDirect();
    }
  }

  async acceptRequest(requestId: string, accepted: boolean): Promise<void> {
    if (!requestId.startsWith(DIRECT_REQUEST_PREFIX)) {
      await this.legacy.acceptRequest(requestId, accepted);
      return;
    }
    const direct = await this.requireDirect();
    const id = requestId.slice(DIRECT_REQUEST_PREFIX.length);
    await direct.respond(id, accepted);
    if (accepted) {
      await this.openSession(id);
    }
    this.onChanged();
  }

  async startCredentialSyncWithPeer(accountIds: readonly string[], peerUserId: string): Promise<void> {
    const target = await this.sharingServiceFor(peerUserId);
    if (target !== this.legacy) await this.legacy.cancelPeerRecoveries(peerUserId.trim(), accountIds);
    await target.startCredentialSyncWithPeer(accountIds, peerUserId);
  }

  async shareAccountsWithPeer(accountIds: readonly string[], peerUserId: string, expiresAt: number): Promise<void> {
    await (await this.sharingServiceFor(peerUserId)).shareAccountsWithPeer(accountIds, peerUserId, expiresAt);
  }

  async shareAccountsWithPrompt(accountIds: readonly string[], language: DashboardLanguage): Promise<void> {
    const peers = this.getDashboardView().peers.filter((peer) => peer.relationship === "trusted");
    if (peers.length === 0) {
      await this.legacy.shareAccountsWithPrompt(accountIds, language);
      return;
    }
    const selected = await this.editor.window.showQuickPick(
      peers.map((peer) => ({ label: peer.note?.trim() || peer.displayName, description: peer.userId, peer })),
      { placeHolder: language === "zh" || language === "zh-hant" ? "选择共享对象" : "Choose a sharing peer" }
    );
    if (selected) {
      await this.startCredentialSyncWithPeer(accountIds, selected.peer.userId);
    }
  }

  async stopCredentialSyncForAccount(accountId: string, syncId?: string): Promise<boolean> {
    await this.loadSessionsForAction();
    const direct = [...this.sessions.values()].find((service) =>
      service.hasVersionRecovery(accountId, syncId) || service.getCredentialSyncs().some((sync) =>
        sync.accountIds.includes(accountId) && (!syncId || sync.syncId === syncId)
      ));
    return (direct ?? this.legacy).stopCredentialSyncForAccount(accountId, syncId);
  }

  async returnAccount(accountId: string): Promise<boolean> {
    const account = await this.repo.getAccount(accountId);
    if (account?.sharing?.transport === "direct") {
      return (await this.openSession(account.sharing.peerUserId)).returnAccount(accountId);
    }
    return this.legacy.returnAccount(accountId);
  }

  async refreshRemoteAccountUsage(accountId: string, syncId?: string): Promise<void> {
    const direct = this.direct?.hasConfiguration ? await this.acquireDirect() : undefined;
    if (direct) {
      await this.loadSessionsForAction();
    } else {
      await this.reloadUsageObservers();
    }
    await this.legacy.reloadUsageView();
    const directServices = direct ? this.sessions : this.usageObservers;
    const services = [this.legacy, ...directServices.values()].filter((service) => service.getCredentialSyncs().some((sync) =>
      sync.role === "primary" && sync.state === "active" && sync.accountIds.includes(accountId) && (!syncId || sync.syncId === syncId)
    ));
    if (services.length === 0) {
      throw new Error("当前没有可读取的从设备用量");
    }
    const results = await Promise.allSettled(services.map((service) => service.refreshRemoteAccountUsage(accountId, syncId)));
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") {
      throw failure.reason;
    }
  }

  async migrateSync(syncId: string): Promise<void> {
    const sync = this.legacy.getCredentialSyncs().find((entry) => entry.syncId === syncId && entry.role === "primary");
    if (!sync) {
      throw new Error("找不到可迁移的续期关系");
    }
    await this.legacy.migratePrimarySync(syncId, await this.openSession(sync.peerUserId));
    this.onChanged();
  }

  async migrateLegacySharing(): Promise<void> {
    if (!this.legacy.getDashboardView().relayConfigured) {
      throw new Error("请先配置已有的旧 Relay 地址");
    }
    const peers = this.legacyMigrationPeers();
    if (!peers.length) {
      throw new Error("没有可迁移的旧 Relay 好友或续期关系");
    }
    const direct = await this.requireDirect();
    const results = await Promise.allSettled(peers.map(async (peer) => {
      await direct.prepareLegacyMigration(peer, false, true);
      await this.sendQueuedMigration(direct, peer.userId);
    }));
    void this.pollDirect();
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
      throw failed.reason;
    }
    void this.editor.window.showInformationMessage(`已安排迁移 ${peers.length} 个旧 Relay 好友`);
  }

  private async sendQueuedMigration(direct: PeerSharing, id: string): Promise<void> {
    if (!direct.contacts.some((contact) => contact.profile.userId === id && contact.migrationRequestPending)) {
      return;
    }
    await this.migrations.runExclusive(id, async () => {
      if (direct.contacts.some((contact) => contact.profile.userId === id && contact.migrationRequestPending)) {
        try {
          await this.legacy.sendDirectMigration(id, { schema: DIRECT_MIGRATION_SCHEMA, kind: "request" });
          await direct.markMigrationRequestSent(id);
        } catch {
          // Keep the request queued through a transient outage of the old relay.
        }
      }
    });
  }

  private legacyMigrationPeers(): SharingPublicProfile[] {
    const syncs = this.legacy.getCredentialSyncs();
    return this.legacy.getTrustedPeers().filter((peer) => !this.isTrusted(peer.userId) ||
      syncs.some((sync) => sync.peerUserId === peer.userId));
  }

  private async receiveLegacyMigration(peer: SharingPublicProfile, message: DirectMigrationMessage): Promise<void> {
    const direct = await this.requireDirect();
    const existing = direct.contacts.find((contact) => contact.profile.userId === peer.userId);
    if (message.kind === "request" || message.kind === "request-listener") {
      if (existing?.state === "trusted" && existing.url) {
        await direct.prepareLegacyMigration(peer, false);
      } else if (await this.offerLegacyMigration(direct, peer, "offer")) {
        return;
      }
      if (message.kind === "request") {
        await this.legacy.sendDirectMigration(peer.userId, { schema: DIRECT_MIGRATION_SCHEMA, kind: "request-listener" });
        return;
      }
      throw new Error("等待设备提供可用的直连监听地址");
    }
    if ((message.kind !== "offer" && message.kind !== "alternate-offer") || typeof message.address !== "string") {
      throw new Error("旧 Relay 的直连迁移请求无效");
    }
    if (existing?.state === "trusted" && !existing.url) {
      if (message.kind === "offer" && await this.offerLegacyMigration(direct, peer, "alternate-offer")) {
        return;
      }
      throw new Error("该设备已在本机的直连监听地址上配对");
    }
    try {
      await direct.connectLegacyMigration(peer, message.address, message.kind === "alternate-offer");
    } catch (error) {
      if (message.kind === "offer" && existing?.migration !== "listening" && isRetriableNetworkError(error) &&
          await this.offerLegacyMigration(direct, peer, "alternate-offer")) {
        return;
      }
      throw error;
    }
  }

  private async offerLegacyMigration(
    direct: PeerSharing, peer: SharingPublicProfile, kind: "offer" | "alternate-offer"
  ): Promise<boolean> {
    const address = direct.listenUrl ?? defaultPeerListenUrl();
    if (!address) {
      return false;
    }
    if (direct.listenUrl) {
      await direct.start();
    } else {
      await direct.configure(address);
    }
    await direct.prepareLegacyMigration(peer, true);
    await this.legacy.sendDirectMigration(peer.userId, { schema: DIRECT_MIGRATION_SCHEMA, kind, address });
    return true;
  }

  private async migrateConnectedPeer(direct: PeerSharing, id: string, session: AccountSharingService): Promise<void> {
    if (direct.contacts.find((contact) => contact.profile.userId === id)?.migration !== "connected" ||
        session.getDashboardView().lastSyncError) {
      return;
    }
    await this.migrations.runExclusive(id, async () => {
      const primarySyncs = this.legacy.getCredentialSyncs().filter((sync) => sync.peerUserId === id && sync.role === "primary");
      for (const sync of primarySyncs) {
        if (sync.state === "active" && !sync.pendingUpdate) {
          await this.legacy.migratePrimarySync(sync.syncId, session).catch(() => undefined);
        }
      }
      if (!this.legacy.getCredentialSyncs().some((sync) => sync.peerUserId === id && sync.role === "primary")) {
        await direct.finishLegacyMigration(id);
      }
    });
  }

  async removePeer(userId: string, confirmed = false): Promise<boolean> {
    if (!this.direct?.contacts.some((contact) => contact.profile.userId === userId)) {
      return this.legacy.removePeer(userId, confirmed);
    }
    const direct = await this.requireDirect();
    if (this.isTrusted(userId) && (await this.openSession(userId)).hasActiveSharing()) {
      throw new Error("请先停止该好友的续期同步并归还借出的账号");
    }
    if (!confirmed) {
      const confirm = await this.editor.window.showWarningMessage(
        "删除此好友的直连关系？再次共享需要重新接受邀请。", { modal: true }, "删除好友"
      );
      if (confirm !== "删除好友") {
        return false;
      }
    }
    await this.legacy.cancelPeerRecoveries(userId);
    await this.sessions.get(userId)?.cancelPeerRecoveries(userId);
    await direct.remove(userId);
    await this.sessions.get(userId)?.dispose();
    this.sessions.delete(userId);
    this.onChanged();
    return true;
  }

  async setPeerNote(userId: string, note: string): Promise<void> {
    if (this.direct?.contacts.some((contact) => contact.profile.userId === userId)) {
      await (await this.requireDirect()).setNote(userId, note);
    } else {
      await this.legacy.setPeerNote(userId, note);
    }
  }

  async resetIdentity(confirmed = false): Promise<void> {
    if (this.direct?.contacts.length) {
      throw new Error("请先处理已有直连好友关系");
    }
    const previous = this.legacy.getProfile().userId;
    await this.legacy.resetIdentity(confirmed);
    if (this.legacy.getProfile().userId !== previous) {
      await this.stopDirect();
      await this.loadDirect();
      this.start();
    }
  }

  addPeerById(userId: string): Promise<void> { return this.legacy.addPeerById(userId); }
  setRelayUrl(url: string): Promise<void> { return this.legacy.setRelayUrl(url); }
  configureRelay(): Promise<void> { return this.legacy.configureRelay(); }
  async openManagement(language: DashboardLanguage): Promise<void> {
    const selection = await this.editor.window.showQuickPick([
      { label: "复制直连邀请", run: () => this.copyDirectInvitation() },
      { label: "粘贴并发送请求", run: () => this.joinDirect() },
      { label: "旧 Relay 共享", run: () => this.legacy.openManagement(language) }
    ], { placeHolder: "账号共享" });
    await selection?.run();
  }

  private async loadDirect(): Promise<void> {
    this.directDirectory = path.join(getPrivateStatePaths(this.context).root, "sharing-peers", this.legacy.getProfile().userId);
    const direct = new PeerSharing(
      this.directDirectory, () => this.legacy.getProfile(), () => this.legacy.getIdentityKeys(), this.onChanged,
      {
        isOutgoingVersionProbe: (peerId, transferId) =>
          this.sessions.get(peerId)?.hasVersionProbe(transferId) === true,
        lookupBackupAddress: (address) => {
          const configured = this.editor.workspace.getConfiguration("codexAccounts")
            .get<Record<string, unknown>>("sharingPeerBackupAddresses", {});
          const backup = configured?.[address];
          return typeof backup === "string" ? backup : undefined;
        },
        acceptLegacyMigration: (peer) => this.legacy.getTrustedPeers().some((legacy) =>
          legacy.userId === peer.userId && legacy.identityPublicKey === peer.identityPublicKey &&
          legacy.encryptionPublicKey === peer.encryptionPublicKey)
      }
    );
    await direct.initialize();
    this.direct = direct;
  }

  private async acquireDirect(): Promise<PeerSharing | undefined> {
    await this.releasing;
    if (this.disposed || !this.isEnabled()) {
      return undefined;
    }
    if (this.options.ownsSharingLease) {
      return this.options.ownsSharingLease() ? this.direct : undefined;
    }
    if (this.ownership && this.direct) {
      return this.direct;
    }
    this.acquiring ??= (async () => {
      const ownership = await this.repo.tryAcquireSchedulerLease("direct-sharing", DIRECT_LEASE_MS);
      if (!ownership) {
        return undefined;
      }
      try {
        if (this.disposed || !this.isEnabled()) {
          await ownership.release();
          return undefined;
        }
        await this.loadDirect();
        this.ownership = ownership;
        this.renewal = setInterval(() => {
          if (this.renewInFlight) {
            return;
          }
          this.renewInFlight = true;
          void ownership.renew(DIRECT_LEASE_MS)
            .catch(() => false)
            .then((renewed) => {
              if (!renewed && this.ownership === ownership) {
                void this.releaseDirect();
              }
            })
            .finally(() => { this.renewInFlight = false; });
        }, DIRECT_LEASE_MS / 3);
        this.renewal.unref();
        this.onChanged();
        return this.direct;
      } catch (error) {
        await ownership.release();
        throw error;
      }
    })().finally(() => { this.acquiring = undefined; });
    return this.acquiring;
  }

  private async requireDirect(): Promise<PeerSharing> {
    if (this.disposed || !this.isEnabled()) {
      throw new Error("账号共享未开启");
    }
    const direct = await this.acquireDirect();
    if (!direct) {
      throw new Error("直连正在另一个 Manager 窗口运行，请在该窗口管理");
    }
    return direct;
  }

  private stopDirect(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    const observers = [...this.usageObservers.values()];
    this.usageObservers.clear();
    return Promise.allSettled([this.releaseDirect(), ...observers.map((service) => service.dispose())]).then(() => undefined);
  }

  private releaseDirect(): Promise<void> {
    if (this.releasing) {
      return this.releasing;
    }
    clearInterval(this.renewal);
    this.renewal = undefined;
    const stopping = this.direct?.stop();
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    const ownership = this.ownership;
    this.ownership = undefined;
    this.releasing = Promise.allSettled([stopping, ...sessions.map((service) => service.dispose())]).then(async () => {
      await ownership?.release().catch(() => undefined);
    }).finally(() => { this.releasing = undefined; });
    return this.releasing;
  }

  private async pollDirect(): Promise<void> {
    if (!this.isEnabled() || !this.directDirectory) {
      return;
    }
    try {
      if (!this.direct?.hasConfiguration) {
        const book = await this.readDirectBook();
        if (!book?.listenUrl && !book?.contacts.length) return;
      }
      const direct = await this.acquireDirect();
      if (!direct) {
        await this.reloadUsageObservers();
        return;
      }
      await direct.start().then(() => this.setDirectError(undefined), (error: unknown) => this.setDirectError(error));
      await Promise.allSettled(direct.contacts.map(async (contact) => {
        const id = contact.profile.userId;
        await this.sendQueuedMigration(direct, id);
        if (contact.state === "pending" && contact.url) {
          await direct.poll(id);
        }
        if (this.isTrusted(id)) {
          const session = await this.openSession(id);
          await session.poll();
          await this.migrateConnectedPeer(direct, id, session);
        }
      }));
    } catch (error) {
      this.setDirectError(error);
    }
  }

  private setDirectError(error: unknown): void {
    const message = error instanceof Error ? error.message :
      typeof error === "string" ? error : error ? "直连操作失败" : undefined;
    if (this.directError !== message) {
      this.directError = message;
      this.onChanged();
    }
  }

  private isTrusted(id: string): boolean {
    return this.direct?.contacts.some((contact) => contact.profile.userId === id && contact.state === "trusted") === true;
  }

  private async sharingServiceFor(id: string): Promise<AccountSharingService> {
    return this.isTrusted(id.trim()) ? this.openSession(id.trim()) : this.legacy;
  }

  private async loadSessionsForAction(): Promise<void> {
    const contacts = this.direct?.contacts.filter((contact) => contact.state === "trusted") ?? [];
    if (contacts.length) {
      await Promise.all(contacts.map(({ profile }) => this.openSession(profile.userId)));
    }
  }

  private async reloadUsageObservers(): Promise<void> {
    if (!this.direct || !this.directDirectory || this.disposed) {
      return;
    }
    const book = await this.readDirectBook();
    const trusted = new Map((book?.contacts ?? [])
      .filter((contact) => contact.state === "trusted")
      .map((contact) => [contact.profile.userId, contact]));
    for (const [id, observer] of this.usageObservers) {
      if (!trusted.has(id)) {
        this.usageObservers.delete(id);
        await observer.dispose();
        this.onChanged();
      }
    }
    for (const [id, contact] of trusted) {
      const existing = this.usageObservers.get(id);
      if (existing) {
        await existing.reloadUsageView();
        continue;
      }
      const observer = this.createSession(this.direct, contact, true);
      try {
        await observer.initialize(true);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (!this.disposed && !this.usageObservers.has(id)) {
        this.usageObservers.set(id, observer);
        this.onChanged();
      }
    }
  }

  private readDirectBook(): Promise<{ listenUrl?: string; contacts: PeerContact[] } | undefined> {
    return readPeerFile(path.join(this.directDirectory!, "peers.json"));
  }

  private async openSession(id: string): Promise<AccountSharingService> {
    const direct = await this.requireDirect();
    const contact = direct.contacts.find((peer) => peer.profile.userId === id && peer.state === "trusted");
    if (!contact) {
      throw new Error("请先完成该好友的直连配对");
    }
    const existing = this.sessions.get(id) ?? this.opening.get(id);
    if (existing) {
      return existing;
    }
    const session = this.createSession(direct, contact);
    const opening = session.initialize().then(() => {
      if (this.disposed || !(this.options.ownsSharingLease?.() ?? this.ownership) || direct !== this.direct) {
        void session.dispose();
        throw new Error("直连已停止");
      }
      this.sessions.set(id, session);
      this.onChanged();
      return session;
    }).finally(() => { this.opening.delete(id); });
    this.opening.set(id, opening);
    return opening;
  }

  private createSession(direct: PeerSharing, contact: PeerContact, readOnly = false): AccountSharingService {
    const id = contact.profile.userId;
    const service: AccountSharingService = new AccountSharingService(this.context, this.repo, this.onChanged, {
      ...this.options,
      ...(readOnly ? { ownsSharingLease: () => false, retainUsageRequests: true } : {}),
      serializeImports: (operation) => this.imports.runExclusive("imports", operation),
      findOtherSync: (accountId) => this.findOtherSync(accountId, service),
      sharedOnOtherRoute: (accountId, peer) => this.sharedOnOtherRoute(accountId, peer, service),
      direct: {
        directory: path.join(this.directDirectory!, id, "local"),
        keys: this.legacy.getIdentityKeys(),
        peer: contact.profile,
        pairingId: () => {
          const current = direct.contacts.find((entry) => entry.profile.userId === id && entry.state === "trusted");
          return current && (current.pairingId ?? "legacy");
        },
        poll: () => direct.poll(id),
        lastExchangeAt: () => direct.lastExchangeAt(id),
        request: (route, init) => direct.request(id, route, init),
        adoptFollower: (sync) => this.legacy.takeLegacyFollower(sync, service)
      }
    });
    return service;
  }

  private services(): AccountSharingService[] {
    return [...this.sessions.values(), this.legacy];
  }

  private sharedOnOtherRoute(accountId: string, peerId: string, caller: AccountSharingService): boolean {
    return this.services().some((service) => service !== caller && service.getCredentialSyncs().some(
      (sync) => sync.peerUserId === peerId && sync.accountIds.includes(accountId)
    ));
  }

  private findOtherSync(accountId: string, caller: AccountSharingService): CredentialSyncRecord | undefined {
    for (const service of this.services()) {
      if (service !== caller) {
        const sync = service.getCredentialSyncs().find((record) => record.accountIds.includes(accountId));
        if (sync) {
          return sync;
        }
      }
    }
    return undefined;
  }
}
