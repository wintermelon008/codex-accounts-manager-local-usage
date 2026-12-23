import * as vscode from "vscode";
import { getDashboardCopy } from "../../application/dashboard/copy";
import { buildDashboardState } from "../../application/dashboard/buildDashboardState";
import type {
  DashboardActionName,
  DashboardClientMessage,
  DashboardHostMessage,
  DashboardSettingKey,
  DashboardSettingValue,
  ThreadShareStatus
} from "../../domain/dashboard/types";
import { ExtensionSettingsStore } from "../../infrastructure/config/extensionSettings";
import { AccountsRepository, getPrivateStatePaths } from "../../storage";
import { AnnouncementService, type AnnouncementOptions } from "../../services/announcements";
import { LocalUsageAnalyticsService } from "../../services/localUsageAnalytics";
import { renderDashboardShell } from "./shell";
import { buildDashboardStateSignature } from "./signature";
import { executeDashboardActionMessage } from "./actionHandlers";
import {
  clearDashboardCodexAppPath,
  dispatchDashboardClientMessage,
  openDashboardSettingsJson
} from "./messageDispatcher";
import { DashboardOAuthCoordinator } from "./oauthCoordinator";
import { backfillMissingResetCreditExpiries } from "./resetCreditsBackfill";
import { handleDashboardSettingUpdate, pickDashboardCodexAppPath } from "./settings";
import { clearDashboardAccountOrder, getDashboardAccountOrder, setDashboardAccountOrder } from "./accountOrder";
import { clearDashboardAccountScope, setDashboardAccountScope } from "./accountScope";
import { setSeamlessSwitchPriority } from "./accountPriority";
import type { ManagerSharingController } from "../../sharing";
import { getActiveManagerIntegrationHost } from "../../integrations";
import { readDashboardSeamlessRuntime, type HotSwitchRuntimeStatusSource } from "./seamlessRuntimeStatus";
import { getWakeupService } from "../workbench/wakeupRegistration";

const DASHBOARD_VIEW_TYPE = "codexQuotaSummary";
export const DASHBOARD_LOCAL_USAGE_MIN_REFRESH_DELAY_MS = 1_000;

let dashboardPanelController: DashboardPanelController | undefined;

type PublishDashboardSnapshotParams = {
  repo: AccountsRepository;
  settingsStore: ExtensionSettingsStore;
  logoUri: string;
  announcementsState: Awaited<ReturnType<AnnouncementService["getState"]>>;
  setPanelTitle: (title: string) => void;
  postMessage: (message: DashboardHostMessage) => Thenable<boolean>;
  schedulePublishState: () => void;
  scheduleLocalUsageRefresh?: (nextRefreshAt: number) => void;
  watchActivityIfNeeded?: (needed: boolean) => void;
  scheduleActivityRefresh?: (at: number) => void;
  usageAnalytics?: LocalUsageAnalyticsService;
  accountSharing?: ManagerSharingController;
  hotSwitchRuntime?: HotSwitchRuntimeStatusSource;
  lastPublishedStateSignature?: string;
  force?: boolean;
  isCurrent?: () => boolean;
};

export async function publishDashboardSnapshot(params: PublishDashboardSnapshotParams): Promise<string | undefined> {
  const usageSnapshots = await params.usageAnalytics?.getSnapshots(() => params.schedulePublishState());
  const localUsage = usageSnapshots?.localUsage;
  const accountTokenUsage = usageSnapshots?.accountTokenUsage;
  if (localUsage?.nextRefreshAt != null) {
    params.scheduleLocalUsageRefresh?.(localUsage.nextRefreshAt);
  }
  const sharingArgument =
    params.accountSharing?.isEnabled() === true ? ([params.accountSharing.getDashboardView()] as const) : [];
  const state = await buildDashboardState(
    params.repo,
    params.settingsStore,
    params.logoUri,
    params.announcementsState,
    localUsage,
    accountTokenUsage,
    ...sharingArgument
  );
  state.wakeup = await getWakeupService()?.snapshot();
  if (params.accountSharing && "readDaemonStatus" in params.accountSharing) {
    state.daemon = await params.accountSharing.readDaemonStatus();
  }
  if (params.hotSwitchRuntime) {
    state.seamlessRuntime = await readDashboardSeamlessRuntime(params.hotSwitchRuntime);
  }
  if (params.isCurrent && !params.isCurrent()) {
    return undefined;
  }
  params.watchActivityIfNeeded?.(!state.seamlessRuntime?.liveTokenProgress && state.seamlessRuntime?.providerKind !== "gateway");
  // Expire observations even if the account is idle and no quota refresh occurs.
  const nextActivity = state.accounts.reduce((at, account) => Math.min(at, account.activityRefreshAt ?? Infinity), Infinity);
  params.scheduleActivityRefresh?.(nextActivity);
  if (getDashboardAccountOrder() === undefined) {
    setDashboardAccountOrder(state.accounts.map((account) => account.id));
  }
  void backfillMissingResetCreditExpiries(params.repo, state.accounts, params.schedulePublishState).catch(
    () => undefined
  );

  params.setPanelTitle(state.panelTitle);
  const signature = buildDashboardStateSignature(state);
  if (!params.force && signature === params.lastPublishedStateSignature) {
    return undefined;
  }

  await params.postMessage({
    type: "dashboard:snapshot",
    state
  } satisfies DashboardHostMessage);
  return signature;
}

class DashboardPanelController {
  private readonly settingsStore = new ExtensionSettingsStore();
  private readonly announcements: AnnouncementService;
  private readonly oauth: DashboardOAuthCoordinator;
  private panel: vscode.WebviewPanel | undefined;
  private configWatcher: vscode.Disposable | undefined;
  private webviewReady = false;
  private publishTimer: NodeJS.Timeout | undefined;
  private runtimeStatusTimer: NodeJS.Timeout | undefined;
  private activityTimer: NodeJS.Timeout | undefined;
  private activityWatcher?: { dispose(): void };
  private lastPublishedStateSignature: string | undefined;
  private publishRevision = 0;
  private usageAnalytics: LocalUsageAnalyticsService | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly repo: AccountsRepository,
    private readonly accountSharing?: ManagerSharingController,
    private readonly requestQuotaCountdownAfterManualReset?: (accountId: string) => void,
    private readonly hotSwitchRuntime?: HotSwitchRuntimeStatusSource
  ) {
    this.announcements = new AnnouncementService(context.globalStorageUri.fsPath, context.extensionUri.fsPath);
    this.oauth = new DashboardOAuthCoordinator(repo, () => {
      this.schedulePublishState();
    });
  }

  open(): void {
    const panelTitle = this.getPanelTitle();
    const iconUri = this.getPanelIconUri();
    const targetColumn = this.getTargetViewColumn();

    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(DASHBOARD_VIEW_TYPE, panelTitle, targetColumn, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")]
      });
      this.panel.iconPath = iconUri;
      this.panel.webview.html = renderDashboardShell(this.context, this.panel.webview, this.settingsStore);

      this.panel.onDidDispose(() => {
        if (this.publishTimer) {
          clearTimeout(this.publishTimer);
          this.publishTimer = undefined;
        }
        if (this.runtimeStatusTimer) {
          clearInterval(this.runtimeStatusTimer);
          this.runtimeStatusTimer = undefined;
        }
        clearTimeout(this.activityTimer);
        this.activityTimer = undefined;
        this.activityWatcher?.dispose();
        this.activityWatcher = undefined;
        this.oauth.dispose();
        this.configWatcher?.dispose();
        this.configWatcher = undefined;
        clearDashboardAccountOrder();
        clearDashboardAccountScope();
        this.lastPublishedStateSignature = undefined;
        this.publishRevision += 1;
        this.panel = undefined;
        this.webviewReady = false;
      });

      this.panel.webview.onDidReceiveMessage((message: DashboardClientMessage) => {
        void dispatchDashboardClientMessage(message, {
          onReady: () => {
            clearDashboardAccountScope();
            this.webviewReady = true;
            this.schedulePublishState();
          },
          onAccountOrder: (accountIds) => {
            setDashboardAccountOrder(accountIds);
          },
          onAccountScope: (accountIds) => {
            setDashboardAccountScope(accountIds);
          },
          onAccountPriority: (accountIds) => {
            setSeamlessSwitchPriority(accountIds);
            this.schedulePublishState();
          },
          onAction: async (actionMessage) => {
            await this.handleActionMessage(actionMessage);
          },
          onSetting: async (key, value) => {
            await this.handleSettingUpdate(key, value);
          },
          onPickCodexAppPath: async () => {
            await this.pickCodexAppPath();
          },
          onClearCodexAppPath: async () => {
            await clearDashboardCodexAppPath();
          },
          onOpenSettingsJson: async () => {
            await openDashboardSettingsJson();
          }
        });
      });

      this.configWatcher = this.settingsStore.onDidChange(() => {
        this.schedulePublishState();
      });
    } else {
      this.panel.title = panelTitle;
      this.panel.iconPath = iconUri;
      this.panel.reveal(targetColumn, false);
    }

    if (this.webviewReady) {
      this.schedulePublishState();
    }
    this.ensureRuntimeStatusPolling();
  }

  async refresh(): Promise<void> {
    if (!this.panel || !this.webviewReady) {
      return;
    }

    await this.publishState(true);
  }

  private getPanelTitle(): string {
    return getDashboardCopy(this.settingsStore.resolveLanguage()).panelTitle;
  }

  private getPanelIconUri(): vscode.Uri {
    return vscode.Uri.joinPath(this.context.extensionUri, "media", "accounts.svg");
  }

  private getTargetViewColumn(): vscode.ViewColumn {
    const activeEditorColumn = vscode.window.activeTextEditor?.viewColumn;
    return activeEditorColumn ?? vscode.ViewColumn.Active;
  }

  private schedulePublishState(delayMs = 0): void {
    if (!this.panel) {
      return;
    }

    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
    }

    this.publishTimer = setTimeout(() => {
      this.publishTimer = undefined;
      void this.publishState();
    }, delayMs);
  }

  private async publishState(force = false): Promise<void> {
    if (!this.panel || !this.webviewReady) {
      return;
    }

    const logoUri = this.panel.webview
      .asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", "accounts.svg"))
      .toString();
    const revision = ++this.publishRevision;
    const signature = await publishDashboardSnapshot({
      repo: this.repo,
      settingsStore: this.settingsStore,
      logoUri,
      announcementsState: await this.announcements.getState(this.getAnnouncementOptions()),
      setPanelTitle: (title) => {
        if (this.panel) {
          this.panel.title = title;
        }
      },
      postMessage: (message) => this.panel!.webview.postMessage(message),
      schedulePublishState: () => this.schedulePublishState(),
      usageAnalytics: this.getUsageAnalytics(),
      watchActivityIfNeeded: (needed) => this.watchActivityIfNeeded(needed),
      scheduleActivityRefresh: (at) => {
        clearTimeout(this.activityTimer);
        if (!Number.isFinite(at)) return;
        this.activityTimer = setTimeout(() => this.schedulePublishState(), Math.max(100, at - Date.now()));
        this.activityTimer.unref?.();
      },
      accountSharing: this.accountSharing,
      hotSwitchRuntime: this.hotSwitchRuntime,
      lastPublishedStateSignature: this.lastPublishedStateSignature,
      force,
      isCurrent: () => revision === this.publishRevision
    });
    if (!signature || revision !== this.publishRevision) {
      return;
    }

    this.lastPublishedStateSignature = signature;
  }

  private async handleActionMessage(
    message: Extract<DashboardClientMessage, { type: "dashboard:action" }>
  ): Promise<void> {
    const result = await executeDashboardActionMessage(
      {
        context: this.context,
        repo: this.repo,
        resolveLanguage: () => this.settingsStore.resolveLanguage(),
        schedulePublishState: () => this.schedulePublishState(),
        publishState: async (force = false) => this.publishState(force),
        refreshDashboard: async () => this.refreshDashboardData(),
        refreshLocalUsage: async () => this.refreshLocalUsage(),
        oauth: this.oauth,
        announcements: this.announcements,
        getAnnouncementOptions: () => this.getAnnouncementOptions(),
        accountSharing: this.accountSharing,
        requestQuotaCountdownAfterManualReset: this.requestQuotaCountdownAfterManualReset
      },
      message
    );

    await this.postActionResult(
      message.requestId,
      message.action,
      result.status,
      message.accountId,
      result.payload,
      result.errorMessage
    );
  }

  private async postActionResult(
    requestId: string,
    action: DashboardActionName,
    status: Extract<DashboardHostMessage, { type: "dashboard:action-result" }>["status"],
    accountId?: string,
    payload?: Extract<DashboardHostMessage, { type: "dashboard:action-result" }>["payload"],
    error?: string
  ): Promise<void> {
    if (!this.panel) {
      return;
    }

    await this.panel.webview.postMessage({
      type: "dashboard:action-result",
      requestId,
      action,
      accountId,
      status,
      payload,
      error
    } satisfies DashboardHostMessage);
  }

  private async handleSettingUpdate(key: DashboardSettingKey, value: DashboardSettingValue): Promise<void> {
    const updated = await handleDashboardSettingUpdate(key, value);
    if (updated) {
      this.schedulePublishState();
    }
  }

  private async refreshDashboardData(): Promise<void> {
    // The refresh button is also the explicit cross-window convergence point
    // for the account index. Keep token caches intact; quota and credential
    // refresh remain separate actions.
    this.repo.invalidateExternalStateCaches({ invalidateTokens: false });

    const integrationHost = getActiveManagerIntegrationHost();
    const refreshTasks: Promise<unknown>[] = [this.announcements.forceRefresh(this.getAnnouncementOptions())];
    if (this.accountSharing?.isEnabled()) {
      refreshTasks.push(this.accountSharing.poll());
    }
    if (integrationHost) {
      refreshTasks.push(integrationHost.refreshRegisteredIntegrations());
    }

    const results = await Promise.allSettled(refreshTasks);
    results.forEach((result) => {
      if (result.status === "rejected") {
        console.warn(
          "[codexAccounts] Dashboard refresh source failed:",
          result.reason instanceof Error ? result.reason.message : String(result.reason)
        );
      }
    });
    await this.publishState(true);
  }

  private async refreshLocalUsage(): Promise<void> {
    if (this.accountSharing && "refreshLocalUsage" in this.accountSharing) {
      await this.accountSharing.refreshLocalUsage();
    } else {
      await this.getUsageAnalytics().refresh(() => this.schedulePublishState());
    }
    await this.publishState(true);
  }

  async publishThreadShareStatus(status: ThreadShareStatus): Promise<void> {
    if (!this.panel || !this.webviewReady) return;
    await this.panel.webview.postMessage({ type: "dashboard:threadShareStatus", status } satisfies DashboardHostMessage);
  }

  private watchActivityIfNeeded(needed: boolean): void {
    if (!needed || !this.panel || !this.webviewReady) {
      this.activityWatcher?.dispose();
      this.activityWatcher = undefined;
      return;
    }
    try {
      this.activityWatcher ??= this.getUsageAnalytics().watchActivity(() => this.schedulePublishState());
    } catch (error) {
      console.warn("[codexAccounts] cannot watch session activity", error);
    }
  }

  private async publishRuntimeStatus(): Promise<void> {
    if (!this.panel || !this.webviewReady || !this.hotSwitchRuntime) {
      return;
    }
    const runtime = await readDashboardSeamlessRuntime(this.hotSwitchRuntime);
    if (!this.panel || !this.webviewReady) return;
    this.watchActivityIfNeeded(!runtime.liveTokenProgress && runtime.providerKind !== "gateway");
    await this.panel.webview.postMessage({
      type: "dashboard:seamless-runtime",
      runtime
    } satisfies DashboardHostMessage);
  }

  private ensureRuntimeStatusPolling(): void {
    if (!this.hotSwitchRuntime || this.runtimeStatusTimer) {
      return;
    }
    this.runtimeStatusTimer = setInterval(() => {
      if (this.panel && this.webviewReady) {
        void this.publishRuntimeStatus().catch((error: unknown) => {
          console.warn(
            "[codexAccounts] Dashboard runtime status refresh failed:",
            error instanceof Error ? error.message : String(error)
          );
        });
      }
    }, 5_000);
    this.runtimeStatusTimer.unref?.();
  }

  private async pickCodexAppPath(): Promise<void> {
    await pickDashboardCodexAppPath(this.settingsStore);
  }

  private getAnnouncementOptions(): AnnouncementOptions {
    const packageJson = this.context.extension.packageJSON as { version?: string };
    return {
      version: packageJson.version ?? "0.0.0",
      locale: this.settingsStore.resolveLanguage()
    };
  }

  private getUsageAnalytics(): LocalUsageAnalyticsService {
    this.usageAnalytics ??= new LocalUsageAnalyticsService({
      globalStoragePath: getPrivateStatePaths(this.context).root,
      listAccounts: () => this.repo.listAccounts(),
      // Upgrade old profile and concurrency caches once. Normal Dashboard
      // refreshes remain user-triggered.
      backgroundRefreshEnabled: false,
      rebuildLegacyCache: true
    });
    this.usageAnalytics.setEnabledRanges(this.settingsStore.getDashboardSettings().localUsageEnabledRanges);
    return this.usageAnalytics;
  }
}

export function getDashboardLocalUsageRefreshDelay(nextRefreshAt: number, now = Date.now()): number {
  return Math.max(DASHBOARD_LOCAL_USAGE_MIN_REFRESH_DELAY_MS, nextRefreshAt - now);
}

export function openQuotaSummaryPanel(
  context: vscode.ExtensionContext,
  repo: AccountsRepository,
  accountSharing?: ManagerSharingController,
  requestQuotaCountdownAfterManualReset?: (accountId: string) => void,
  hotSwitchRuntime?: HotSwitchRuntimeStatusSource
): void {
  dashboardPanelController ??= new DashboardPanelController(
    context,
    repo,
    accountSharing,
    requestQuotaCountdownAfterManualReset,
    hotSwitchRuntime
  );
  dashboardPanelController.open();
}

export function publishThreadShareStatus(status: ThreadShareStatus): void {
  void dashboardPanelController?.publishThreadShareStatus(status).catch(() => undefined);
}

export async function refreshQuotaSummaryPanel(): Promise<void> {
  if (!dashboardPanelController) {
    return;
  }

  await dashboardPanelController.refresh();
}
