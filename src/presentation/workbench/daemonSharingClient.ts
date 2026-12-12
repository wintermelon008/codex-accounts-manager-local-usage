import * as vscode from "vscode";
import * as path from "node:path";
import { watch, type FSWatcher } from "node:fs";
import type { DashboardSharingViewModel } from "../../domain/dashboard/types";
import type { DashboardLanguage } from "../../localization/languages";
import type { ManagerControlClient } from "../../integrations/managerControlClient";
import type { AccountsRepository } from "../../storage";
import { LOCAL_USAGE_CACHE_FILE_NAME } from "../../services/localUsageAnalytics";
import {
  DAEMON_SHARING_VIEW_FILE,
  type DaemonSharingAction,
  type DaemonSharingView
} from "../../sharing/daemonSharingProtocol";
import { SHARING_ENABLED_KEY, SHARING_PREFERENCE_KEYS } from "../../sharing/sharingHost";
import { readPeerFile } from "../../sharing/peerFiles";

const DAEMON_HEALTH_CHECK_INTERVAL_MS = 10_000;

export function readSharingPreferences(): Record<string, unknown> {
  const configuration = vscode.workspace.getConfiguration("codexAccounts");
  return Object.fromEntries(SHARING_PREFERENCE_KEYS.map((key) => [key, configuration.get(key)]));
}

export class DaemonSharingClient implements vscode.Disposable {
  private snapshot: DaemonSharingView = { enabled: true, ready: false };
  private watcher?: FSWatcher;
  private healthTimer?: NodeJS.Timeout;
  private configSubscription?: vscode.Disposable;
  private readonly filename: string;
  private disposed = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly control: ManagerControlClient,
    private readonly repo: AccountsRepository,
    private readonly onChanged: () => void,
    private readonly switchAway: (accountId: string) => Promise<boolean>,
    privateRoot: string
  ) {
    this.filename = path.join(privateRoot, DAEMON_SHARING_VIEW_FILE);
  }

  async initialize(): Promise<void> {
    this.snapshot = await this.control.daemonRequest<DaemonSharingView>("sharing");
    this.watcher = watch(path.dirname(this.filename), { persistent: false }, (_event, filename) => {
      if (filename === DAEMON_SHARING_VIEW_FILE) {
        void readPeerFile<DaemonSharingView>(this.filename)
          .then((view) => {
            if (view && !this.disposed) {
              this.setView(view);
            }
          })
          .catch(() => undefined);
      } else if (filename === LOCAL_USAGE_CACHE_FILE_NAME && !this.disposed) {
        this.onChanged();
      }
    });
    this.watcher.on("error", () => this.watcher?.close());
    this.configSubscription = vscode.workspace.onDidChangeConfiguration((event) => {
      if (SHARING_PREFERENCE_KEYS.some((key) => event.affectsConfiguration("codexAccounts." + key))) {
        void this.publishPreferences().catch(() => undefined);
      }
    });
    await this.publishPreferences();
  }

  dispose(): void {
    this.disposed = true;
    this.stopHealthCheck();
    this.watcher?.close();
    this.configSubscription?.dispose();
  }

  start(): void {
    if (this.disposed || this.healthTimer) {
      return;
    }
    this.healthTimer = setInterval(() => {
      void this.refreshDaemonView();
    }, DAEMON_HEALTH_CHECK_INTERVAL_MS);
    this.healthTimer.unref?.();
    void this.refreshDaemonView();
  }

  isEnabled(): boolean {
    return this.snapshot.enabled;
  }

  getDashboardView(): DashboardSharingViewModel {
    return (
      this.snapshot.sharing ?? {
        userId: "",
        displayName: "",
        relayConfigured: false,
        peers: [],
        pendingRequests: [],
        lastSyncError: this.snapshot.error
      }
    );
  }

  async setEnabled(enabled: boolean): Promise<void> {
    await this.call("setEnabled", enabled);
    await this.context.globalState.update(SHARING_ENABLED_KEY, enabled);
    if (enabled) {
      this.start();
    } else {
      this.stopHealthCheck();
    }
  }

  async poll(): Promise<void> {
    await this.call("poll");
  }

  configureDirect(address: string): Promise<void> {
    return this.call("configureDirect", address);
  }

  async copyDirectInvitation(address?: string): Promise<void> {
    const invitation = await this.call<{ text: string; address: string }>("createDirectInvitation", address);
    await vscode.env.clipboard.writeText(invitation.text);
    void vscode.window.showInformationMessage(`直连邀请已复制，当前设备监听 ${invitation.address}`);
  }

  async joinDirect(invitation?: string): Promise<void> {
    const text = invitation ?? (await vscode.env.clipboard.readText());
    const state = await this.call<"pending" | "trusted">("acceptDirectInvitation", text);
    void vscode.window.showInformationMessage(
      state === "pending" ? "直连请求已送达，请在生成邀请的设备上接受" : "已与好友建立直连"
    );
  }

  acceptRequest(requestId: string, accepted: boolean): Promise<void> {
    return this.call("acceptRequest", requestId, accepted);
  }

  startCredentialSyncWithPeer(accountIds: readonly string[], peerId: string): Promise<void> {
    return this.call("startCredentialSyncWithPeer", accountIds, peerId);
  }

  async shareAccountsWithPeer(accountIds: readonly string[], peerId: string, expiresAt: number): Promise<void> {
    for (const accountId of accountIds) {
      await this.switchAwayIfActive(accountId);
    }
    await this.call("shareAccountsWithPeer", accountIds, peerId, expiresAt);
  }

  async shareAccountsWithPrompt(accountIds: readonly string[], language: DashboardLanguage): Promise<void> {
    const peers = this.getDashboardView().peers.filter((peer) => peer.relationship === "trusted");
    if (!peers.length) {
      throw new Error("请先添加并接受共享好友");
    }
    const selected = await vscode.window.showQuickPick(
      peers.map((peer) => ({ label: peer.note?.trim() || peer.displayName, description: peer.userId, peer })),
      { placeHolder: language === "zh" || language === "zh-hant" ? "选择共享对象" : "Choose a sharing peer" }
    );
    if (selected) {
      await this.startCredentialSyncWithPeer(accountIds, selected.peer.userId);
    }
  }

  stopCredentialSyncForAccount(accountId: string, syncId?: string): Promise<boolean> {
    return this.call("stopCredentialSyncForAccount", accountId, syncId);
  }

  async returnAccount(accountId: string): Promise<boolean> {
    await this.switchAwayIfActive(accountId);
    return this.call("returnAccount", accountId);
  }

  refreshRemoteAccountUsage(accountId: string, syncId?: string): Promise<void> {
    return this.call("refreshRemoteAccountUsage", accountId, syncId);
  }

  async refreshLocalUsage(): Promise<void> {
    await this.control.daemonRequest("usage/refresh-local", {}, 5 * 60_000);
  }

  readDaemonStatus(): ReturnType<ManagerControlClient["readDaemonStatus"]> {
    return this.control.readDaemonStatus();
  }

  migrateSync(syncId: string): Promise<void> {
    return this.call("migrateSync", syncId);
  }

  migrateLegacySharing(): Promise<void> {
    return this.call("migrateLegacySharing");
  }

  async removePeer(userId: string): Promise<boolean> {
    const peer = this.getDashboardView().peers.find((candidate) => candidate.userId === userId);
    if (!peer) {
      return false;
    }
    const choice = await vscode.window.showWarningMessage(
      `删除好友 ${peer.note?.trim() || peer.displayName}？再次共享需要重新接受邀请。`,
      { modal: true },
      "删除好友"
    );
    return choice === "删除好友" && (await this.call<boolean>("removePeer", userId));
  }

  setPeerNote(userId: string, note: string): Promise<void> {
    return this.call("setPeerNote", userId, note);
  }

  async resetIdentity(): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      "重新生成本机共享 ID 和好友关系？账号和凭据会保留。",
      { modal: true },
      "重新生成共享 ID"
    );
    if (choice === "重新生成共享 ID") {
      await this.call("resetIdentity");
    }
  }

  addPeerById(userId: string): Promise<void> {
    return this.call("addPeerById", userId);
  }

  async setRelayUrl(url: string): Promise<void> {
    await this.call("setRelayUrl", url);
    await vscode.workspace
      .getConfiguration("codexAccounts")
      .update("sharingRelayUrl", url.trim(), vscode.ConfigurationTarget.Global);
  }

  async configureRelay(): Promise<void> {
    const url = await vscode.window.showInputBox({
      prompt: "输入共享 Relay URL",
      value: vscode.workspace.getConfiguration("codexAccounts").get<string>("sharingRelayUrl")
    });
    if (url?.trim()) {
      await this.setRelayUrl(url);
    }
  }

  async openManagement(_language: DashboardLanguage): Promise<void> {
    const view = this.getDashboardView();
    const selection = await vscode.window.showQuickPick(
      [
        { label: "复制直连邀请", run: () => this.copyDirectInvitation() },
        { label: "粘贴并发送请求", run: () => this.joinDirect() },
        { label: "复制本机共享 ID", run: () => vscode.env.clipboard.writeText(view.userId) },
        { label: "配置共享 Relay", run: () => this.configureRelay() }
      ],
      { placeHolder: view.userId || this.snapshot.error }
    );
    await selection?.run();
  }

  private async switchAwayIfActive(accountId: string): Promise<void> {
    this.repo.invalidateExternalStateCaches({ invalidateTokens: false });
    if ((await this.repo.getAccount(accountId))?.isActive) {
      await this.switchAway(accountId);
    }
  }

  private async publishPreferences(): Promise<void> {
    const { view } = await this.control.daemonRequest<{ view: DaemonSharingView }>(
      "sharing/preferences",
      readSharingPreferences()
    );
    this.setView(view);
  }

  private stopHealthCheck(): void {
    clearInterval(this.healthTimer);
    this.healthTimer = undefined;
  }

  private async call<T = void>(action: DaemonSharingAction, ...args: unknown[]): Promise<T> {
    const { view, result } = await this.control.daemonRequest<{ view: DaemonSharingView; result: T }>(
      "sharing/actions",
      { action, args }
    );
    this.setView(view);
    return result;
  }

  private setView(view: DaemonSharingView): void {
    if (!this.disposed && JSON.stringify(view) !== JSON.stringify(this.snapshot)) {
      this.snapshot = view;
      this.onChanged();
    }
  }

  private async refreshDaemonView(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const status = await this.control.readDaemonStatus();
    if (!status?.ready || !status.sharing) {
      this.setView({
        enabled: this.snapshot.enabled,
        ready: false,
        error: status ? "Manager sharing service is unavailable" : "Manager daemon is unavailable"
      });
      return;
    }
    const view = await this.control
      .daemonRequest<DaemonSharingView>("sharing", undefined, 1_000)
      .catch(() => undefined);
    this.setView(
      view ?? {
        enabled: this.snapshot.enabled,
        ready: false,
        error: "Manager sharing service is unavailable"
      }
    );
  }
}
