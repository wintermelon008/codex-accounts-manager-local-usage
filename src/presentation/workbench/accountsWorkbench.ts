import { cleanFollowerDesktop, upgradeFollowers } from "../../codex/followerUpgrade";
import { homedir } from "node:os";
import { join } from "node:path";
import { activeFollowerHome, followerHome, isFollower, selectFollowerHome } from "../../codex/followerHome";
import * as vscode from "vscode";
import { loginWithOAuth } from "../../auth";
import {
  maybeSeamlessBalanceSwitchForActiveQuota,
  refreshImportedAccountQuota,
  refreshSingleQuota
} from "../../application/accounts/quota";
import { RuntimeSwitchCoordinator, RuntimeSwitchSource } from "../../application/accounts/runtimeSwitchCoordinator";
import { registerCommands } from "../../commands";
import {
  getCodexAccountsConfiguration,
  getExternalControlPort,
  getDashboardProxyAddress,
  isExternalControlEnabled,
  isForceFastModeEnabled,
  isLocalImportInboxEnabled,
  isSeamlessSwitchEnabled
} from "../../infrastructure/config/extensionSettings";
import { getConfiguredProxySettings } from "../../infrastructure/config/proxyEnvironment";
import { AccountsRepository, getPrivateStatePaths } from "../../storage";
import { AccountsStatusBarProvider } from "../../ui";
import { fetchWithConfiguredProxy, getLanguage, registerDebugOutput, runWithConcurrencyLimit, t } from "../../utils";
import {
  CodexHotSwitchRuntime,
  HotSwitchAuthTokenRevokedEvent,
  HotSwitchAuthTokenRevokedResult,
  HotSwitchCapacityRecoveryEvent,
  HotSwitchCapacityRecoveryResult,
  HotSwitchRuntimeRepairResult,
  RuntimeAccountSwitchOptions,
  RuntimeAccountSwitchOutcome
} from "../../codex";
import {
  isAutomaticAccount,
  isCurrentProviderAccount,
  isSub2ApiAccount,
  type SharedCodexAccountJson
} from "../../core/types";
import { getManagedAccountState, resolveAccountHealth } from "../../application/accounts/health";
import { observeAccountAvailability } from "../../application/accounts/observeAvailability";
import {
  clearAccountStates,
  initAccountStatePersistence,
  recordQuotaAuthenticationSuccess,
  recordRuntimeAuthenticationSuccess
} from "../../application/accounts/accountState";
import { getErrorMessage } from "../../core/errors";
import {
  importSharedAccountsIntoBalancePool,
  type BalancePoolImportSummary
} from "../../application/accounts/importIntoBalancePool";
import { initAutoSwitchRuntimeState } from "./autoSwitchState";
import { initSeamlessSwitchRuntimeState, resetSeamlessSwitchRuntimeState } from "./seamlessSwitchState";
import {
  clearSeamlessSwitchPriority,
  initSeamlessSwitchPriorityState,
  reconcileSeamlessSwitchPriority,
  removeSeamlessSwitchPriorityAccount
} from "../dashboard/accountPriority";
import {
  clearPendingRestartRecovery,
  formatRestartRecoveryReport,
  markRestartRecoveryRequested,
  readPendingRestartRecovery,
  runRestartRecoveryCheck,
  saveRestartRecoveryReport
} from "./restartRecovery";
import { enqueueLocalImportJob, LocalImportInbox, readLocalImportStatus } from "./localImportInbox";
import { LocalUsageAnalyticsService } from "../../services/localUsageAnalytics";
import { selectFreshGatewayFallbackCandidate } from "../../application/accounts/gatewayFallbackSelection";
import {
  ManagerControlServer,
  ManagerControlClient,
  ManagerIntegrationHost,
  setActiveManagerIntegrationHost,
  type CodexAccountsIntegrationApi,
  type ManagedAccountDirectoryEntry,
  type ManagerControlRefreshSummary,
  type OAuthAccountImportOptions,
  type OAuthAccountImportResult,
  type RegistrationBrowserOptions,
  type RegistrationBrowserResult
} from "../../integrations";
import { createMailboxIntegration, type MailboxIntegrationHandle } from "../../integrations/mailbox";
import { writeManagerMailboxEnabled } from "../../infrastructure/config/managerMailboxSettings";
import { launchIncognitoBrowser } from "../../integrations/registrationBrowser";
import { extractClaims } from "../../utils/jwt";
import { refreshQuotaSummaryPanel } from "../dashboard/panel";
import { getDashboardAccountScope } from "../dashboard/accountScope";
import { WorkbenchRefreshCoordinator } from "./refreshCoordinator";
import { selectAuthRevocationCandidates } from "../../application/accounts/authRevocationSwitch";
import { getCurrentWindowRuntimeAccountId } from "./windowRuntimeAccount";
import { getTokenAutomationSnapshot } from "./tokenAutomationState";
import {
  registerAutoRefreshScheduler,
  registerQuotaCountdownRefreshScheduler,
  registerSeamlessUsageLimitMonitor,
  registerTokenRefreshScheduler,
  type QuotaCountdownRefreshScheduler,
  type SeamlessUsageLimitMonitor
} from "./schedulerRegistration";
import { registerWakeupScheduler } from "./wakeupRegistration";
import { DeviceSharingService, type ManagerSharingController } from "../../sharing";
import { SHARING_ENABLED_KEY } from "../../sharing/sharingHost";
import { watchSharingNotices } from "../../sharing/sharingNotice";
import { ensureManagedDaemon } from "../../runtime/managedDaemonInstall";
import { DaemonSharingClient, readSharingPreferences } from "./daemonSharingClient";
import { persistOAuthAccount } from "../../application/accounts/oauthImport";
import { SessionHub, resolveSessionRegistryPath } from "../../sessions";
import {
  accountConcurrencyTracker,
  type AccountConcurrencySnapshot,
  type AccountSessionActivity
} from "../../application/accounts/accountConcurrency";

const TOKEN_REFRESH_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const TOKEN_REFRESH_SKEW_SECONDS = 5 * 60;
const MANAGER_CONTROL_RETRY_INITIAL_DELAY_MS = 1_000;
const MANAGER_CONTROL_RETRY_MAX_DELAY_MS = 10_000;
const OPENAI_REGISTRATION_URL = "https://auth.openai.com/create-account";
const AUTH_REVOKED_ACCOUNT_COOLDOWN_MS = 30 * 60 * 1000;

export class AccountsWorkbench {
  private readonly repo: AccountsRepository;
  private readonly statusBar: AccountsStatusBarProvider;
  private readonly refreshCoordinator: WorkbenchRefreshCoordinator;
  private readonly hotSwitchRuntime: CodexHotSwitchRuntime;
  private readonly runtimeSwitchCoordinator: RuntimeSwitchCoordinator;
  private readonly localImportInbox: LocalImportInbox | undefined;
  private readonly managerControlServer: ManagerControlServer;
  private readonly managerControlClient: ManagerControlClient;
  private readonly sessionHub: SessionHub | undefined;
  private readonly integrationHost: ManagerIntegrationHost;
  private readonly mailboxIntegration: MailboxIntegrationHandle;
  private readonly accountSharingSetting: vscode.Disposable;
  private accountSharing: ManagerSharingController;
  private managedDaemon = false;
  /** Mailbox only needs to reread credentials for new or changed accounts. */
  private readonly managedAccountTokenCache = new Map<
    string,
    Awaited<ReturnType<AccountsRepository["getTokens"]>>
  >();
  private readonly managedAccountTokenLoads = new Map<
    string,
    Promise<Awaited<ReturnType<AccountsRepository["getTokens"]>>>
  >();
  private managerControlRetryTimer: NodeJS.Timeout | undefined;
  private managerControlRetryAttempt = 0;
  private readonly oauthImportCancellationSources = new Map<string, vscode.CancellationTokenSource>();
  private readonly authRevokedAccountIds = new Map<string, number>();
  private seamlessUsageLimitMonitor: SeamlessUsageLimitMonitor | undefined;
  private accountConcurrencyPersistenceQueue: Promise<void> = Promise.resolve();
  private readonly privateStatePaths: ReturnType<typeof getPrivateStatePaths>;

  constructor(private readonly context: vscode.ExtensionContext) {
    accountConcurrencyTracker.reset();
    this.privateStatePaths = getPrivateStatePaths(context);
    this.repo = new AccountsRepository(context);
    this.managerControlClient = new ManagerControlClient({
      getPort: () => getExternalControlPort(),
      getToken: () => process.env["CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN"]?.trim()
    });
    this.statusBar = new AccountsStatusBarProvider(context, this.repo);
    this.accountSharing = new DeviceSharingService(context, this.repo, () => {
      void refreshQuotaSummaryPanel();
    }, {
      switchAway: (accountId) => this.switchAwayFromSharedAccount(accountId)
    });
    this.refreshCoordinator = new WorkbenchRefreshCoordinator(context, this.repo, this.statusBar);
    const refreshAccountConcurrency = (activity: AccountSessionActivity, snapshot?: AccountConcurrencySnapshot) => {
      this.handleAccountConcurrencyChanged(activity, snapshot);
    };
    this.hotSwitchRuntime = new CodexHotSwitchRuntime(
      context,
      this.repo,
      (event) => this.handleAuthTokenRevoked(event),
      refreshAccountConcurrency,
      async (event) => {
        await observeAccountAvailability(this.repo, event);
        this.refreshCoordinator.createRefreshView().refresh();
      },
      (event) => this.handleCapacityRecovery(event),
      (accountId) => {
        const refreshView = this.refreshCoordinator.createRefreshView();
        refreshView.markObservedAuthIdentity(accountId);
        refreshView.refresh();
      }
    );
    this.runtimeSwitchCoordinator = new RuntimeSwitchCoordinator(this.repo, this.hotSwitchRuntime, () =>
      isSeamlessSwitchEnabled()
    );
    this.integrationHost = new ManagerIntegrationHost(
      {
        isActive: () => this.hotSwitchRuntime.isGatewayActive(),
        isConfigured: () => this.hotSwitchRuntime.isGatewayConfigured(),
        activate: (config, credential, options) => this.hotSwitchRuntime.activateGateway(config, credential, options),
        deactivate: (options) => this.hotSwitchRuntime.deactivateGateway(options),
        configureCredential: (credential) => this.hotSwitchRuntime.configureGatewayCredential(credential),
        getStatus: () => this.hotSwitchRuntime.getGatewayStatus(),
        fallbackToChatGpt: () => this.fallbackGatewayToChatGpt()
      },
      {
        upsert: async (descriptor, displayName) => {
          await this.repo.upsertVirtualAccount(descriptor, displayName);
        },
        activate: async (accountId) => {
          await this.repo.switchProviderRoute(accountId);
        },
        deactivate: async () => {
          await this.repo.switchProviderRoute();
        }
      },
      {
        getManagedAccountEmails: async () => {
          const accounts = await this.repo.listAccounts();
          return [
            ...new Set(
              accounts
                .filter((account) => !isSub2ApiAccount(account))
                .map((account) => normalizeEmail(account.email))
                .filter((email): email is string => Boolean(email))
            )
          ];
        },
        getManagedAccountDirectory: () => this.getManagedAccountDirectory(),
        removeManagedAccount: async (accountId) => {
          const account = await this.repo.getAccount(accountId);
          if (!account) {
            throw new Error(`Codex account '${accountId}' was not found`);
          }
          if (isSub2ApiAccount(account)) {
            throw new Error("Gateway virtual accounts cannot be removed through the 邮箱管理集成");
          }
          await this.repo.removeAccount(accountId);
          void this.statusBar.refresh();
          void refreshQuotaSummaryPanel();
        },
        startOAuthAccountImport: (options) => this.startOAuthAccountImport(options),
        cancelOAuthAccountImport: (operationId) => this.cancelOAuthAccountImport(operationId),
        openRegistrationBrowser: (options) => this.openRegistrationBrowser(options),
        importSharedAccountsToBalancePool: (input) => this.importSharedAccountsToBalancePool(input),
        fetchWithManagerProxy: (input, init) => fetchWithConfiguredProxy(input, init)
      }
    );
    this.mailboxIntegration = createMailboxIntegration(
      context,
      this.integrationHost.api,
      (enabled) => writeManagerMailboxEnabled(this.privateStatePaths.root, enabled),
      () => this.managedDaemon
    );
    this.accountSharingSetting = this.integrationHost.registerFeatureSetting({
      id: "account-sharing",
      title: "账号共享",
      description: "关闭后隐藏共享入口并停止 Relay 同步；不会删除共享身份、好友关系或历史状态。存在活动租约时必须先归还账号。",
      getEnabled: () => this.accountSharing.isEnabled(),
      setEnabled: (enabled) => this.accountSharing.setEnabled(enabled)
    });
    this.localImportInbox = isLocalImportInboxEnabled() || isExternalControlEnabled()
      ? new LocalImportInbox(this.repo, () => {
          void this.statusBar.refresh();
        }, { queuePath: this.privateStatePaths.importInbox })
      : undefined;
    this.sessionHub = isExternalControlEnabled()
      ? new SessionHub(resolveSessionRegistryPath(this.privateStatePaths.root))
      : undefined;
    this.managerControlServer = new ManagerControlServer({
      repo: this.repo,
      getAccountHealth: async (account) => {
        const tokens = isSub2ApiAccount(account)
          ? undefined
          : await this.repo.getTokens(account.id);
        const deactivatedMailboxEmails = new Set(
          this.integrationHost.getDeactivatedMailboxEmails().map((email) => normalizeEmail(email)).filter(Boolean)
        );
        return resolveAccountHealth(account, tokens, getTokenAutomationSnapshot(), {
          mailboxDeactivated: deactivatedMailboxEmails.has(normalizeEmail(account.email))
        });
      },
      usage: new LocalUsageAnalyticsService({
        globalStoragePath: this.privateStatePaths.root,
        listAccounts: () => this.repo.listAccounts(),
        backgroundRefreshEnabled: true
      }),
      sessionHub: this.sessionHub,
      refreshQuotas: (accountIds) => this.refreshQuotasForControl(accountIds),
      enqueueImport: (accounts) => enqueueLocalImportJob(accounts, this.privateStatePaths.importInbox),
      getImportStatus: (jobId) => readLocalImportStatus(jobId, this.privateStatePaths.importInbox),
      getCodexExecProviderConfig: () => this.hotSwitchRuntime.getCodexExecProviderConfig(),
      getDeactivatedMailboxEmails: () => this.integrationHost.getDeactivatedMailboxEmails(),
      onAccountConcurrencyChanged: refreshAccountConcurrency,
      getProxySettings: async () => {
        const proxy = await getConfiguredProxySettings(getDashboardProxyAddress() || undefined);
        return {
          httpsProxy: proxy.httpsProxy,
          noProxy: proxy.noProxy
        };
      },
      switchAccount: (accountId, options) => this.switchAccountForControl(accountId, options)
    });
  }

  private invalidateManagedAccountTokenCache(accountIds?: readonly string[]): void {
    if (accountIds === undefined) {
      this.managedAccountTokenCache.clear();
      this.managedAccountTokenLoads.clear();
      return;
    }
    for (const accountId of accountIds) {
      this.managedAccountTokenCache.delete(accountId);
      this.managedAccountTokenLoads.delete(accountId);
    }
  }

  private async getManagedAccountDirectory(): Promise<readonly ManagedAccountDirectoryEntry[]> {
    const automation = getTokenAutomationSnapshot();
    const accounts = await this.repo.listAccounts();
    const managedAccounts = accounts.filter((account) => !isSub2ApiAccount(account));
    const managedIds = new Set(managedAccounts.map((account) => account.id));
    for (const accountId of this.managedAccountTokenCache.keys()) {
      if (!managedIds.has(accountId)) {
        this.managedAccountTokenCache.delete(accountId);
      }
    }

    const missingAccounts = managedAccounts.filter((account) => !this.managedAccountTokenCache.has(account.id));
    await runWithConcurrencyLimit(missingAccounts, 3, async (account) => {
      let load = this.managedAccountTokenLoads.get(account.id);
      if (!load) {
        load = this.repo.getTokens(account.id);
        this.managedAccountTokenLoads.set(account.id, load);
      }
      try {
        this.managedAccountTokenCache.set(account.id, await load);
      } finally {
        if (this.managedAccountTokenLoads.get(account.id) === load) {
          this.managedAccountTokenLoads.delete(account.id);
        }
      }
    });

    return managedAccounts.map((account) => {
      const tokens = this.managedAccountTokenCache.get(account.id);
      const health = resolveAccountHealth(account, tokens, automation);
      const accountState = getManagedAccountState(health);
      const reauthorizationRequired = accountState === "auth_invalid";
      return {
        accountId: account.id,
        email: account.email,
        requiresReauthorization: reauthorizationRequired,
        accountState,
        quotaLimited: health.availability === "quota_limited",
        reauthorizationRecommended: reauthorizationRequired || accountState === "usable_no_renewal",
        reauthorizationRequired,
        healthKind: health.kind
      };
    });
  }

  async activate(): Promise<void> {
    const activationStartedAt = Date.now();
    const activationSteps: Array<{ name: string; durationMs: number }> = [];
    const measureStep = async <T>(name: string, task: () => T | Promise<T>): Promise<T> => {
      const startedAt = Date.now();
      try {
        return await task();
      } finally {
        activationSteps.push({ name, durationMs: Date.now() - startedAt });
      }
    };

    registerDebugOutput(this.context);
    initAccountStatePersistence(this.context.globalState);
    initSeamlessSwitchRuntimeState(this.context);
    initSeamlessSwitchPriorityState(this.context);
    if (!isSeamlessSwitchEnabled()) {
      clearSeamlessSwitchPriority();
    }
    initAutoSwitchRuntimeState(this.context);
    // Remember the previously selected Manager identity before an empty IDE
    // home is reconciled. Never bootstrap from desktop auth.json.
    const initialAccount = !vscode.env.remoteName && !activeFollowerHome()
      ? (await this.repo.listAccounts()).find(item => item.providerActive ?? item.isActive)
      : undefined;
    await measureStep("repo.init", async () => {
      await this.repo.init();
    });
    if (vscode.env.remoteName === "ssh-remote" && activeFollowerHome()) {
      // Restore only a previously selected login. Never infer consent from a pairing.
      try {
        const home = activeFollowerHome();
        const accounts = await this.repo.listAccounts();
        const selected = accounts.find(item => isFollower(item) &&
          followerHome(this.privateStatePaths.root, item.id) === home);
        if (home && activeFollowerHome() === home) {
          if (selected) await this.repo.switchAccount(selected.id);
          else if (accounts.length) await selectFollowerHome();
        }
      } catch (error) {
        void vscode.window.showWarningMessage("远程从账号登录未恢复，请在账号管理器中重新选择。" + getErrorMessage(error));
      }
    }
    if (!vscode.env.remoteName) {
      const accounts = await this.repo.listAccounts();
      const desktop = join(homedir(), ".codex");
      let retryTimer: NodeJS.Timeout | undefined;
      let disposed = false;
      const cleanDesktop = async () => {
        if (disposed) return;
        try {
          if (await cleanFollowerDesktop(desktop, await this.repo.listAccounts())) {
            void vscode.window.showInformationMessage("已清理旧版共享登录。请完全退出并重新打开桌面端，插件共享关系已保留。");
          }
        } catch {
          if (!disposed && !retryTimer) {
            void vscode.window.showWarningMessage("桌面共享登录清理未完成，请退出桌面端。Manager 将自动重试。");
            const retry = () => {
              retryTimer = undefined;
              void cleanDesktop();
            };
            retryTimer = setTimeout(retry, 60_000);
          }
        }
      };
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(desktop, "auth.json"));
      this.context.subscriptions.push(watcher, watcher.onDidCreate(cleanDesktop), watcher.onDidChange(cleanDesktop), {
        dispose: () => { disposed = true; clearTimeout(retryTimer); }
      });
      await cleanDesktop();
      const currentHome = activeFollowerHome();
      const selected = currentHome
        ? accounts.find(item => isFollower(item) && followerHome(this.privateStatePaths.root, item.id) === currentHome)
        : accounts.find(item => isFollower(item) && (item.providerActive ?? item.isActive));
      try {
        // Also refresh the real CLI path after an official extension update.
        if (selected) await this.repo.switchAccount(selected.id);
        else if (!currentHome || accounts.length) {
          await selectFollowerHome();
          if (!currentHome && initialAccount && !isSub2ApiAccount(initialAccount) &&
              !accounts.some(item => item.isActive) && !initialAccount.isHidden) {
            await this.repo.switchAccount(initialAccount.id);
          }
        }
      } catch (error) {
        void vscode.window.showWarningMessage("从端隔离未就绪，请重新选择账号。" + getErrorMessage(error));
      }
      if (accounts.some(isFollower)) {
        const result = await upgradeFollowers(
          this.privateStatePaths.root, desktop, this.context.asAbsolutePath("runtime/ide-history.cjs"),
          accounts
        ).catch(() => {
          void vscode.window.showWarningMessage("从账号升级未完成，请退出桌面端后重载本机窗口重试。");
        });
        if (result) {
          const notes = [
            result.moved && `已备份并迁移 ${result.moved} 条从账号插件会话。备份在 Manager 私有目录的 history-backups 下。`,
            result.unidentified && "无法核实归属的历史已保留。",
            result.retry && "部分项目尚未处理，请退出桌面端并等待会话空闲 15 分钟后重载窗口重试。"
          ].filter(Boolean).join(" ");
          if (result.retry) void vscode.window.showWarningMessage(notes);
          else if (notes) void vscode.window.showInformationMessage(notes);
        }
      }
    }
    await measureStep("daemon.ensure", () => this.initializeManagedDaemon());
    this.context.subscriptions.push(watchSharingNotices(this.privateStatePaths.root, vscode.window));
    await measureStep("accountSharing.init", async () => {
      try {
        await this.accountSharing.initialize();
      } catch (error) {
        if (!this.managedDaemon) {
          throw error;
        }
        console.warn("[codexAccounts] could not load daemon sharing view:", getErrorMessage(error));
      }
      if (this.accountSharing.isEnabled()) {
        this.accountSharing.start();
      }
    });
    const sessionHub = this.sessionHub;
    if (sessionHub) {
      await measureStep("sessionHub.init", () => sessionHub.init());
    }
    this.context.subscriptions.push(this.managerControlServer, this.accountSharing);
    await measureStep("managerControlServer.start", () => this.startManagerControlServer());
    await measureStep("notifyIndexHealth", async () => {
      await this.notifyIndexHealth();
    });
    await measureStep("refreshCoordinator.initObservedAuthIdentity", async () => {
      await this.refreshCoordinator.initializeObservedAuthIdentity();
    });
    const hotSwitchSetup = await measureStep("hotSwitchRuntime.initialize", () => this.hotSwitchRuntime.initialize());
    await measureStep("reconcileRuntimeProviderRoute", async () => {
      try {
        await this.hotSwitchRuntime.reconcileProviderRoute();
      } catch (error) {
        console.warn(`[codexAccounts] provider route reconciliation skipped: ${getErrorMessage(error)}`);
      }
    });
    this.context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("codexAccounts.seamlessSwitchEnabled") && !isSeamlessSwitchEnabled()) {
          clearSeamlessSwitchPriority();
        }
        if (event.affectsConfiguration("codexAccounts.forceFastModeEnabled")) {
          void this.hotSwitchRuntime.setForceFastMode(isForceFastModeEnabled()).catch((error) => {
            console.warn(`[codexAccounts] failed to update Fast mode in the active runtime: ${getErrorMessage(error)}`);
          });
        }
      })
    );
    this.context.subscriptions.push({ dispose: () => this.repo.dispose() });
    this.context.subscriptions.push({ dispose: () => this.refreshCoordinator.dispose() });
    this.context.subscriptions.push(this.hotSwitchRuntime);
    setActiveManagerIntegrationHost(this.integrationHost);
    this.context.subscriptions.push(this.integrationHost);
    this.context.subscriptions.push(
      this.repo.onDidChangeTokens((accountIds) => {
        this.invalidateManagedAccountTokenCache(accountIds);
      })
    );
    this.context.subscriptions.push(
      this.repo.onDidChangeAccountDirectory((accountIds) => {
        this.invalidateManagedAccountTokenCache(accountIds);
        this.integrationHost.notifyAccountDirectoryChanged(accountIds);
      })
    );
    this.context.subscriptions.push(
      this.integrationHost.onDidChange(() => {
        void refreshQuotaSummaryPanel();
      })
    );
    if (this.localImportInbox) {
      this.context.subscriptions.push(this.localImportInbox);
    }

    const refreshers = {
      ...this.refreshCoordinator.createRefreshView(),
      switchRuntimeAccount: (
        accountId: string,
        options?: RuntimeAccountSwitchOptions,
        source: RuntimeSwitchSource = "automatic"
      ): Promise<RuntimeAccountSwitchOutcome> => this.switchRuntimeAccount(accountId, options, source)
    };
    let quotaCountdownScheduler: QuotaCountdownRefreshScheduler | undefined;
    await measureStep("registerCommands", () => {
      registerCommands(this.context, this.repo, refreshers, this.hotSwitchRuntime, {
        resetSeamlessSwitchRuntime: () => this.resetSeamlessSwitchRuntime(),
        repairSeamlessSwitchRuntime: () => this.repairSeamlessSwitchRuntime(),
        accountSharing: this.accountSharing,
        requestQuotaCountdownAfterManualReset: (accountId) => {
          quotaCountdownScheduler?.requestManualReset(accountId);
        }
      });
    });
    await measureStep("registerAuthFileWatcher", () => {
      this.context.subscriptions.push(this.refreshCoordinator.registerAuthFileWatcher(refreshers));
    });
    await measureStep("registerAutoRefreshScheduler", () => {
      this.context.subscriptions.push(
        registerAutoRefreshScheduler({
          context: this.context,
          repo: this.repo,
          onRefresh: refreshers.refresh,
          refreshThroughDaemon: (accountIds) => this.refreshQuotasThroughDaemon(accountIds)
        })
      );
    });
    await measureStep("registerQuotaCountdownRefreshScheduler", () => {
      quotaCountdownScheduler = registerQuotaCountdownRefreshScheduler({
        context: this.context,
        repo: this.repo,
        onRefresh: refreshers.refresh,
        refreshThroughDaemon: (accountIds) => this.refreshQuotasThroughDaemon(accountIds)
      });
      this.context.subscriptions.push(quotaCountdownScheduler);
    });
    await measureStep("registerSeamlessUsageLimitMonitor", () => {
      this.seamlessUsageLimitMonitor = registerSeamlessUsageLimitMonitor({
        context: this.context,
        runtime: this.hotSwitchRuntime,
        onUsageLimitExceeded: (activeAccountId, trigger) =>
          maybeSeamlessBalanceSwitchForActiveQuota(this.repo, refreshers, {
            trigger,
            activeAccountId
          })
      });
      this.context.subscriptions.push(this.seamlessUsageLimitMonitor);
    });
    await measureStep("registerTokenRefreshScheduler", () => {
      if (this.managedDaemon) {
        return;
      }
      this.context.subscriptions.push(
        registerTokenRefreshScheduler({
          context: this.context,
          repo: this.repo,
          view: refreshers,
          checkIntervalMs: TOKEN_REFRESH_CHECK_INTERVAL_MS,
          skewSeconds: TOKEN_REFRESH_SKEW_SECONDS
        })
      );
    });
    await measureStep("registerWakeupScheduler", async () => {
      try {
        await registerWakeupScheduler(this.context, this.repo, () => {
          refreshers.refresh();
          void refreshQuotaSummaryPanel();
        });
      } catch (error) {
        console.warn(
          `[codexAccounts] wakeup scheduler initialization failed: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    });
    const localImportInbox = this.localImportInbox;
    if (localImportInbox && !this.managedDaemon) {
      await measureStep("localImportInbox.start", () => localImportInbox.start());
    }
    await measureStep("statusBar.refresh", async () => {
      await this.statusBar.refresh();
    });
    if (hotSwitchSetup.error) {
      void vscode.window.showWarningMessage(
        `Codex seamless-switch runtime could not be configured: ${hotSwitchSetup.error}`
      );
    } else if (hotSwitchSetup.requiresReload) {
      const reload = "Reload once";
      const later = "Later";
      void vscode.window
        .showInformationMessage(
          "The Codex seamless-switch runtime is installed. Reload this window once to activate the runtime bridge.",
          reload,
          later
        )
        .then((choice) => {
          if (choice === reload) {
            void vscode.commands.executeCommand("workbench.action.reloadWindow");
          }
        });
    }
    console.info(
      `[codexAccounts] activation completed in ${Date.now() - activationStartedAt}ms`,
      activationSteps.map((step) => `${step.name}=${step.durationMs}ms`).join(", ")
    );
    // An optional import prompt must not hold the Extension Host activation
    // open while it waits for a user choice. Keeping it outside the critical
    // path also lets the official Codex extension finish its own startup.
    void this.refreshCoordinator.promptImportCurrentAccountIfNeeded(refreshers).catch((error) => {
      console.warn(`[codexAccounts] startup account import prompt failed: ${getErrorMessage(error)}`);
    });
    // Mailbox state is optional for Manager startup and can be several
    // megabytes on a long-lived installation. Do not keep the Extension Host
    // activation pending while it parses and restores that state.
    void this.mailboxIntegration.initialize().catch((error) => {
      console.warn(`[codexAccounts] mailbox initialization failed: ${getErrorMessage(error)}`);
    });
    void this.verifyPendingRestartRecovery();
  }

  dispose(): void {
    if (this.managerControlRetryTimer) {
      clearTimeout(this.managerControlRetryTimer);
      this.managerControlRetryTimer = undefined;
    }
    this.oauthImportCancellationSources.forEach((source) => {
      source.cancel();
      source.dispose();
    });
    this.oauthImportCancellationSources.clear();
    this.authRevokedAccountIds.clear();
    this.refreshCoordinator.dispose();
    this.hotSwitchRuntime.dispose();
    void Promise.resolve(this.accountSharing.dispose()).catch((error: unknown) => {
      console.warn("[codexAccounts] sharing disposal failed:", getErrorMessage(error));
    });
    this.accountSharingSetting.dispose();
    this.mailboxIntegration.dispose();
    this.localImportInbox?.dispose();
    this.managerControlServer.dispose();
    setActiveManagerIntegrationHost(undefined);
    this.integrationHost.dispose();
    clearAccountStates();
    this.repo.dispose();
  }

  getIntegrationApi(): CodexAccountsIntegrationApi {
    return this.integrationHost.api;
  }

  private async initializeManagedDaemon(): Promise<void> {
    if (this.context.extensionMode !== vscode.ExtensionMode.Production || !isExternalControlEnabled()) {
      return;
    }
    const state = await ensureManagedDaemon({
      extensionRoot: this.context.extensionUri.fsPath,
      privateRoot: this.privateStatePaths.root,
      port: getExternalControlPort(),
      sharingEnabled: this.context.globalState.get<boolean>(SHARING_ENABLED_KEY, true),
      sharingPreferences: readSharingPreferences(),
      repo: this.repo,
      control: this.managerControlClient
    }).catch((error: unknown) => {
      console.warn("[codexAccounts] could not reconcile background Manager service:", getErrorMessage(error));
      return this.managerControlClient.readDaemonStatus();
    });
    if (state?.ready && state.sharing) {
      this.managedDaemon = true;
      this.accountSharing = new DaemonSharingClient(
        this.context,
        this.managerControlClient,
        this.repo,
        () => {
          this.repo.invalidateExternalStateCaches({ invalidateTokens: false });
          void refreshQuotaSummaryPanel();
        },
        (accountId) => this.switchAwayFromSharedAccount(accountId),
        this.privateStatePaths.root
      );
    }
  }

  private async switchAwayFromSharedAccount(accountId: string): Promise<boolean> {
    const candidates = (await this.repo.listAccounts()).filter(
      (candidate) =>
        candidate.id !== accountId &&
        !candidate.isHidden &&
        !isSub2ApiAccount(candidate) &&
        candidate.sharing?.direction !== "outgoing" &&
        candidate.sharing?.direction !== "incoming"
    );
    const candidate = candidates.find((item) => item.balancePoolEnabled) ?? candidates[0];
    if (!candidate) {
      return false;
    }
    const outcome = await this.switchRuntimeAccount(
      candidate.id,
      { gracePeriodMs: 0, longTurnPolicy: "defer" },
      "automatic"
    );
    return outcome.status === "switched";
  }

  private async refreshQuotasThroughDaemon(accountIds: readonly string[]): Promise<boolean> {
    if (!isExternalControlEnabled()) {
      return false;
    }

    const dispatch = await this.managerControlClient.refreshQuotas(accountIds);
    if (!dispatch) {
      return false;
    }
    if (dispatch.timedOut) {
      console.warn("[codexAccounts] manager quota refresh job is still running; local fallback was skipped");
    }
    if (dispatch.job.state === "failed") {
      console.warn("[codexAccounts] manager quota refresh job failed; local fallback was skipped");
    }
    if (dispatch.job.result?.busy) {
      console.info("[codexAccounts] manager quota refresh is busy on another host; it will be retried");
    }
    if (!dispatch.timedOut && dispatch.job.state === "completed") {
      await this.recordDaemonQuotaSuccesses(dispatch.job.result?.succeededAccountIds ?? []);
    }
    return true;
  }

  private async recordDaemonQuotaSuccesses(accountIds: readonly string[]): Promise<void> {
    await runWithConcurrencyLimit(accountIds, 4, async (accountId) => {
      try {
        const account = await this.repo.getAccount(accountId);
        const tokens = await this.repo.getTokens(accountId, { forceReload: true });
        const providerAccountId = account?.accountId ?? tokens?.accountId;
        if (!account || !providerAccountId || !tokens?.accessToken) {
          return;
        }
        recordQuotaAuthenticationSuccess(accountId, {
          ...tokens,
          accountId: providerAccountId
        });
      } catch (error) {
        console.warn(`[codexAccounts] could not record daemon quota evidence for ${accountId}: ${getErrorMessage(error)}`);
      }
    });
  }

  private async startManagerControlServer(): Promise<void> {
    if (!isExternalControlEnabled()) {
      return;
    }
    const token = process.env["CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN"]?.trim();
    if (!token) {
      console.warn(
        "[codexAccounts] external control is enabled but CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN is not set; the local API remains disabled"
      );
      void vscode.window.showWarningMessage(
        "Manager 外部控制接口未启动：请设置 CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN 后重新加载窗口。"
      );
      return;
    }

    this.managerControlRetryAttempt = 0;
    await this.tryStartManagerControlServer(getExternalControlPort(), token);
  }

  private async tryStartManagerControlServer(port: number, token: string): Promise<void> {
    try {
      const address = await this.managerControlServer.start(port, token);
      this.managerControlRetryAttempt = 0;
      console.info(`[codexAccounts] manager control API listening on ${address.host}:${address.port}`);
    } catch (error) {
      if (isAddressInUseError(error)) {
        if (await isManagerDaemonControlServer(port, token)) {
          this.managerControlRetryAttempt = 0;
          console.info(
            `[codexAccounts] manager daemon owns control port ${port}; the Extension Host will use its local UI/runtime without starting a second control server`
          );
          return;
        }
        if (this.managerControlRetryAttempt === 0) {
          console.warn(
            `[codexAccounts] manager control port ${port} is already in use; waiting for the previous Manager host to exit before retrying`
          );
        }
        this.scheduleManagerControlRetry(port, token);
        return;
      }
      console.warn(`[codexAccounts] manager control API could not start: ${getErrorMessage(error)}`);
      void vscode.window.showWarningMessage(`Manager 外部控制接口启动失败：${describeControlError(error)}`);
    }
  }

  private scheduleManagerControlRetry(port: number, token: string): void {
    if (this.managerControlRetryTimer) {
      return;
    }
    const delay = Math.min(
      MANAGER_CONTROL_RETRY_INITIAL_DELAY_MS * 2 ** Math.min(this.managerControlRetryAttempt, 4),
      MANAGER_CONTROL_RETRY_MAX_DELAY_MS
    );
    this.managerControlRetryAttempt += 1;
    this.managerControlRetryTimer = setTimeout(() => {
      this.managerControlRetryTimer = undefined;
      void this.tryStartManagerControlServer(port, token);
    }, delay);
  }

  private async refreshQuotasForControl(accountIds?: readonly string[]): Promise<ManagerControlRefreshSummary> {
    const allAccounts = await this.repo.listAccounts();
    const requestedIds = accountIds === undefined ? undefined : new Set(accountIds);
    const unknownAccountIds =
      requestedIds === undefined
        ? []
        : [...requestedIds].filter((accountId) => !allAccounts.some((account) => account.id === accountId));
    const requestedAccounts =
      requestedIds === undefined ? allAccounts : allAccounts.filter((account) => requestedIds.has(account.id));
    const refreshableAccounts = requestedAccounts.filter((account) => !isSub2ApiAccount(account));
    const failedAccountIds = requestedAccounts
      .filter((account) => isSub2ApiAccount(account))
      .map((account) => account.id);
    let succeeded = 0;
    const succeededAccountIds: string[] = [];

    await runWithConcurrencyLimit(refreshableAccounts, 3, async (account) => {
      try {
        await refreshSingleQuota(this.repo, { refresh: () => undefined }, account.id, {
          announce: false,
          forceRefresh: true,
          refreshView: false,
          warnQuota: false
        });
        succeeded += 1;
        succeededAccountIds.push(account.id);
      } catch {
        failedAccountIds.push(account.id);
      }
    });

    void this.statusBar.refresh();
    void refreshQuotaSummaryPanel();
    return {
      total: requestedAccounts.length + unknownAccountIds.length,
      succeeded,
      succeededAccountIds,
      failed: failedAccountIds.length,
      unknownAccountIds,
      failedAccountIds
    };
  }

  private handleAccountConcurrencyChanged(
    activity: AccountSessionActivity,
    snapshot?: AccountConcurrencySnapshot
  ): void {
    this.accountConcurrencyPersistenceQueue = this.accountConcurrencyPersistenceQueue
      .then(() => this.repo.recordAccountActivity(activity, snapshot))
      .then(() => refreshQuotaSummaryPanel())
      .catch((error: unknown) => {
        console.warn(`[codexAccounts] failed to persist account concurrency statistics: ${getErrorMessage(error)}`);
        void refreshQuotaSummaryPanel();
      });
  }

  private async switchAccountForControl(
    accountId: string,
    options: { force?: boolean; gracePeriodMs?: number; longTurnPolicy?: "defer" | "interrupt" | "interruptAndContinue" } = {}
  ): Promise<RuntimeAccountSwitchOutcome> {
    const account = await this.repo.getAccount(accountId);
    if (!account) {
      return { status: "failed", message: "The requested Manager account was not found" };
    }
    if (isSub2ApiAccount(account)) {
      return { status: "failed", message: "Gateway session switching only supports ChatGPT accounts" };
    }

    const runtimeOutcome = await this.switchRuntimeAccount(
      accountId,
      options.force
        ? {
            gracePeriodMs: 0,
            longTurnPolicy: "interruptAndContinue"
          }
        : {
            gracePeriodMs: options.gracePeriodMs,
            longTurnPolicy: options.longTurnPolicy
          },
      "external"
    );
    if (runtimeOutcome.status !== "unavailable") {
      return runtimeOutcome;
    }

    const switched = await this.repo.switchAccount(accountId);
    await this.resetControlSwitchRecoveryState();
    return {
      status: "switched",
      accountId: switched.id,
      email: switched.email,
      activeTurns: 0,
      interruptedTurns: 0,
      continuedThreads: 0
    };
  }

  private async resetControlSwitchRecoveryState(): Promise<void> {
    try {
      await this.resetSeamlessSwitchRuntime();
    } catch (error) {
      console.warn(`[codexAccounts] manual Gateway switch completed but recovery cache reset failed: ${getErrorMessage(error)}`);
    }
  }

  private async startOAuthAccountImport(options: OAuthAccountImportOptions = {}): Promise<OAuthAccountImportResult> {
    const operationId = options.operationId?.trim();
    const cancellationSource = operationId ? new vscode.CancellationTokenSource() : undefined;
    if (operationId && cancellationSource) {
      this.oauthImportCancellationSources.get(operationId)?.cancel();
      this.oauthImportCancellationSources.get(operationId)?.dispose();
      this.oauthImportCancellationSources.set(operationId, cancellationSource);
    }
    const expectedEmail = normalizeEmail(options.expectedEmail);
    const clipboardText = options.clipboardText?.trim() || expectedEmail;
    if (clipboardText) {
      try {
        await vscode.env.clipboard.writeText(clipboardText);
      } catch {
        // Clipboard convenience must not block OAuth account import.
      }
    }

    try {
      throwIfOAuthImportCancelled(cancellationSource);
      const tokens = await loginWithOAuth(cancellationSource?.token);
      throwIfOAuthImportCancelled(cancellationSource);
      const claims = extractClaims(tokens.idToken, tokens.accessToken);
      const authorizedEmail = normalizeEmail(claims.email);
      if (expectedEmail && authorizedEmail !== expectedEmail) {
        throw new Error(`OAuth account does not match mailbox ${expectedEmail}. No changes were applied.`);
      }

      throwIfOAuthImportCancelled(cancellationSource);
      const account = await persistOAuthAccount(this.repo, tokens, {
        registrationAt: normalizeTimestamp(options.registrationAt),
        addedVia: options.addedVia
      });
      throwIfOAuthImportCancelled(cancellationSource);
      const quota = await refreshImportedAccountQuota(this.repo, account.id);
      void refreshQuotaSummaryPanel();
      return {
        accountId: account.id,
        email: account.email,
        quotaRefreshed: !quota.error,
        quotaError: quota.error?.message
      };
    } finally {
      if (operationId && this.oauthImportCancellationSources.get(operationId) === cancellationSource) {
        this.oauthImportCancellationSources.delete(operationId);
        cancellationSource?.dispose();
      }
    }
  }

  private async openRegistrationBrowser(
    options: RegistrationBrowserOptions = {}
  ): Promise<RegistrationBrowserResult> {
    const clipboardText = options.clipboardText?.trim();
    if (clipboardText) {
      try {
        await vscode.env.clipboard.writeText(clipboardText);
      } catch {
        // Copying the mailbox is a convenience and must not block opening the page.
      }
    }

    if (options.incognito === true && !vscode.env.remoteName) {
      const openedPrivately = await launchIncognitoBrowser(OPENAI_REGISTRATION_URL);
      if (openedPrivately) {
        return { opened: true, incognito: true };
      }
    }

    const opened = await vscode.env.openExternal(vscode.Uri.parse(OPENAI_REGISTRATION_URL));
    if (!opened) {
      throw new Error(
        "Unable to open the GPT registration page automatically. The registration page was not opened."
      );
    }
    return { opened: true, incognito: false };
  }

  private cancelOAuthAccountImport(operationId: string): void {
    const normalizedId = typeof operationId === "string" ? operationId.trim() : "";
    if (!normalizedId) {
      return;
    }
    const source = this.oauthImportCancellationSources.get(normalizedId);
    if (!source) {
      return;
    }
    source.cancel();
    source.dispose();
    this.oauthImportCancellationSources.delete(normalizedId);
  }

  private async importSharedAccountsToBalancePool(
    input: SharedCodexAccountJson | SharedCodexAccountJson[]
  ): Promise<BalancePoolImportSummary> {
    const result = await importSharedAccountsIntoBalancePool(this.repo, input);
    void this.statusBar.refresh();
    void refreshQuotaSummaryPanel();
    return result;
  }

  private async fallbackGatewayToChatGpt(): Promise<RuntimeAccountSwitchOutcome> {
    const excludedAccountIds = new Set<string>();
    const refreshedAccountIds = new Set<string>();
    let lastCandidateFailure: string | undefined;
    try {
      const accounts = await this.repo.listAccounts();
      reconcileSeamlessSwitchPriority(accounts);
      const maximumCandidateAttempts = accounts.length;
      for (let candidateAttempt = 0; candidateAttempt < maximumCandidateAttempts; candidateAttempt += 1) {
        const candidate = await selectFreshGatewayFallbackCandidate(
          {
            listAccounts: () => this.repo.listAccounts(),
            refreshQuota: (accountId) =>
              refreshSingleQuota(this.repo, { refresh: () => undefined }, accountId, {
                announce: false,
                forceRefresh: true,
                refreshView: false,
                warnQuota: false
              })
          },
          getCodexAccountsConfiguration(),
          {
            excludedAccountIds,
            refreshedAccountIds,
            visibleAccountIds: getDashboardAccountScope()
          }
        );
        if (!candidate) {
          break;
        }
        excludedAccountIds.add(candidate.id);
        try {
          const tokens = await this.repo.getTokens(candidate.id);
          if (!tokens?.accessToken) {
            lastCandidateFailure = "The selected fallback account has no usable Codex credentials";
            continue;
          }
          const outcome = await this.runtimeSwitchCoordinator.fallbackGatewayToChatGpt(candidate.id);
          if (outcome.status === "switched") {
            removeSeamlessSwitchPriorityAccount(candidate.id);
          }
          return outcome;
        } catch (error) {
          lastCandidateFailure = error instanceof Error ? error.message : String(error);
        }
      }
    } finally {
      void this.statusBar.refresh();
      void refreshQuotaSummaryPanel();
    }
    return {
      status: "failed",
      message:
        lastCandidateFailure === undefined
          ? "No eligible ChatGPT Auth account completed the mandatory quota refresh for Gateway fallback"
          : `No eligible ChatGPT Auth fallback completed safely: ${lastCandidateFailure}`
    };
  }

  private async handleAuthTokenRevoked(
    event: HotSwitchAuthTokenRevokedEvent
  ): Promise<HotSwitchAuthTokenRevokedResult> {
    if (!isSeamlessSwitchEnabled() || !this.hotSwitchRuntime.isEnabled()) {
      return { handled: false, reason: "seamless switching is not enabled" };
    }
    if (this.hotSwitchRuntime.isGatewayActive()) {
      return { handled: false, reason: "Gateway route is active" };
    }
    if (!event.localAccountId) {
      return { handled: false, reason: "the revoked token is not tied to a managed active account" };
    }

    const currentWindowAccountId = getCurrentWindowRuntimeAccountId();
    if (currentWindowAccountId && currentWindowAccountId !== event.localAccountId) {
      return { handled: false, reason: "the revoked token is not from this window's active account" };
    }

    const accounts = await this.repo.listAccounts();
    const activeAccount = accounts.find((account) => account.id === event.localAccountId);
    if (!activeAccount || !isCurrentProviderAccount(activeAccount) || !isAutomaticAccount(activeAccount)) {
      return { handled: false, reason: "the revoked token is not from the current active ChatGPT account" };
    }

    this.pruneAuthRevokedAccountIds();
    this.authRevokedAccountIds.set(activeAccount.id, Date.now());
    const candidates = selectAuthRevocationCandidates(
      accounts,
      activeAccount.id,
      getCodexAccountsConfiguration(),
      undefined,
      new Set(this.authRevokedAccountIds.keys()),
      getDashboardAccountScope()
    );
    if (candidates.length === 0) {
      return { handled: false, reason: "no eligible seamless-switch account is available" };
    }

    let lastFailure: string | undefined;
    for (const candidate of candidates) {
      const outcome = await this.switchRuntimeAccount(
        candidate.id,
        {
          gracePeriodMs: 0,
          longTurnPolicy: "interruptAndContinue",
          recoverRecentAuthRevokedTurns: true
        },
        "automatic"
      );
      if (outcome.status === "switched") {
        removeSeamlessSwitchPriorityAccount(candidate.id);
        const refreshView = this.refreshCoordinator.createRefreshView();
        refreshView.markObservedAuthIdentity?.(candidate.id);
        refreshView.refresh();
        void refreshQuotaSummaryPanel();
        return {
          handled: true,
          accountId: candidate.id,
          continuedThreads: outcome.continuedThreads
        };
      }
      if (outcome.status === "suppressed" || outcome.status === "deferred" || outcome.status === "unavailable") {
        return {
          handled: false,
          reason:
            outcome.status === "suppressed"
              ? "another runtime switch is already in progress"
              : outcome.status === "deferred"
                ? "the runtime could not reach a safe switch boundary"
                : "the seamless-switch runtime is unavailable"
        };
      }
      lastFailure = outcome.message;
    }

    return {
      handled: false,
      reason:
        lastFailure === undefined
          ? "no eligible account completed the automatic switch"
          : "no eligible account completed the automatic switch: " + lastFailure
    };
  }

  private async handleCapacityRecovery(
    event: HotSwitchCapacityRecoveryEvent
  ): Promise<HotSwitchCapacityRecoveryResult> {
    if (!isSeamlessSwitchEnabled() || !this.hotSwitchRuntime.isEnabled()) {
      return { handled: false, reason: "seamless switching is not enabled" };
    }
    if (this.hotSwitchRuntime.isGatewayActive()) {
      return { handled: false, reason: "Gateway route is active" };
    }

    const switched = await maybeSeamlessBalanceSwitchForActiveQuota(
      this.repo,
      this.refreshCoordinator.createRefreshView(),
      {
        trigger: "runtimeCapacityRecovery",
        activeAccountId: event.localAccountId
      }
    );
    return switched
      ? { handled: true, switched: true }
      : { handled: false, reason: "no eligible seamless-switch account was available" };
  }

  private pruneAuthRevokedAccountIds(): void {
    const cutoff = Date.now() - AUTH_REVOKED_ACCOUNT_COOLDOWN_MS;
    for (const [accountId, observedAt] of this.authRevokedAccountIds) {
      if (observedAt < cutoff) {
        this.authRevokedAccountIds.delete(accountId);
      }
    }
  }

  private async resetSeamlessSwitchRuntime(): Promise<void> {
    resetSeamlessSwitchRuntimeState();
    if (this.seamlessUsageLimitMonitor) {
      await this.seamlessUsageLimitMonitor.reset();
      return;
    }
    await this.hotSwitchRuntime.resetUsageLimitObservation();
  }

  private async repairSeamlessSwitchRuntime(): Promise<HotSwitchRuntimeRepairResult> {
    await this.resetSeamlessSwitchRuntime();
    const result = await this.hotSwitchRuntime.repairRuntimeState();
    void this.statusBar.refresh();
    return result;
  }

  private async switchRuntimeAccount(
    accountId: string,
    options: RuntimeAccountSwitchOptions | undefined,
    source: RuntimeSwitchSource
  ): Promise<RuntimeAccountSwitchOutcome> {
    if (source !== "automatic") {
      this.authRevokedAccountIds.delete(accountId);
    }
    const account = await this.repo.getAccount(accountId);
    if (isFollower(account) || activeFollowerHome()) {
      if (source !== "manual" || this.hotSwitchRuntime.isGatewayActive() || (account && isSub2ApiAccount(account))) {
        return { status: "failed", message: "请在本地手动切换从端账号，跨目录切换需要重载窗口。" };
      }
      return { status: "unavailable" };
    }
    if (account && isSub2ApiAccount(account)) {
      if (source !== "manual") {
        return { status: "suppressed", reason: "gatewayActive" };
      }
      const outcome = await this.runtimeSwitchCoordinator.runProviderSwitch(options, (transactionOptions) =>
        this.integrationHost.switchVirtualAccount(accountId, transactionOptions)
      );
      await this.recordRuntimeSwitchAuthentication(accountId, outcome);
      if (outcome.status === "switched") {
        removeSeamlessSwitchPriorityAccount(accountId);
      }
      return this.resetRecoveryStateAfterExplicitSwitch(outcome, source);
    }
    if (source === "manual" && this.hotSwitchRuntime.isGatewayActive()) {
      const gatewayAccount = (await this.repo.listAccounts()).find(
        (candidate) => isSub2ApiAccount(candidate) && candidate.providerActive
      );
      if (!gatewayAccount) {
        return {
          status: "failed",
          message: "The Gateway route is active, but its selected virtual account is unavailable"
        };
      }
      const outcome = await this.runtimeSwitchCoordinator.returnFromGatewayAndSwitchAccount(
        accountId,
        options,
        (transactionOptions) => this.integrationHost.deactivateVirtualAccount(gatewayAccount.id, transactionOptions)
      );
      await this.recordRuntimeSwitchAuthentication(accountId, outcome);
      if (outcome.status === "switched") {
        removeSeamlessSwitchPriorityAccount(accountId);
      }
      return this.resetRecoveryStateAfterExplicitSwitch(outcome, source);
    }
    const outcome = await this.runtimeSwitchCoordinator.switchAccount(accountId, options, source);
    await this.recordRuntimeSwitchAuthentication(accountId, outcome);
    if (outcome.status === "switched") {
      removeSeamlessSwitchPriorityAccount(accountId);
    }
    return this.resetRecoveryStateAfterExplicitSwitch(outcome, source);
  }

  private async recordRuntimeSwitchAuthentication(
    accountId: string,
    outcome: RuntimeAccountSwitchOutcome
  ): Promise<void> {
    if (outcome.status !== "switched") {
      return;
    }

    try {
      const account = await this.repo.getAccount(accountId);
      if (!account || isSub2ApiAccount(account)) {
        return;
      }
      const tokens = await this.repo.getTokens(accountId, { forceReload: true });
      const providerAccountId = account.accountId ?? tokens?.accountId;
      if (!tokens?.accessToken || !providerAccountId) {
        return;
      }
      recordRuntimeAuthenticationSuccess(accountId, { ...tokens, accountId: providerAccountId });
    } catch (error) {
      console.warn(
        `[codexAccounts] successful runtime switch could not record authentication evidence: ${getErrorMessage(error)}`
      );
    }
  }

  private async resetRecoveryStateAfterExplicitSwitch(
    outcome: RuntimeAccountSwitchOutcome,
    source: RuntimeSwitchSource
  ): Promise<RuntimeAccountSwitchOutcome> {
    if (source === "automatic" || outcome.status !== "switched") {
      return outcome;
    }

    try {
      // A user- or control-plane initiated switch establishes a new runtime
      // boundary. Do not let a quota batch or retry from the previous account
      // trigger another switch after this commit.
      await this.resetSeamlessSwitchRuntime();
    } catch (error) {
      console.warn(
        `[codexAccounts] explicit account switch completed but recovery state reset failed: ${getErrorMessage(error)}`
      );
    }
    return outcome;
  }

  private async notifyIndexHealth(): Promise<void> {
    const summary = await this.repo.getIndexHealthSummary();
    const translate = t();
    if (summary.status === "restored_from_backup") {
      void vscode.window.showInformationMessage(translate("message.indexAutoRestored"));
      return;
    }

    if (summary.status === "corrupted_unrecoverable") {
      void vscode.window.showWarningMessage(translate("message.indexRecoveryFailed"));
    }
  }

  private async verifyPendingRestartRecovery(): Promise<void> {
    let marker: Awaited<ReturnType<typeof readPendingRestartRecovery>>;
    try {
      marker = await readPendingRestartRecovery(this.context);
    } catch (error) {
      console.warn(`[codexAccounts] restart recovery marker could not be read: ${getErrorMessage(error)}`);
      return;
    }
    if (!marker) {
      return;
    }

    let report: Awaited<ReturnType<typeof runRestartRecoveryCheck>>;
    try {
      report = await runRestartRecoveryCheck(marker.requestedAt, {
        readIndexHealth: () => this.repo.getIndexHealthSummary(),
        managerControlEnabled: isExternalControlEnabled(),
        managerControlReady: () => this.isManagerControlReady(),
        runtimeEnabled: this.hotSwitchRuntime.isEnabled(),
        readRuntimeStatus: async () => {
          const status = await this.hotSwitchRuntime.getStatus();
          return { ready: status.ready };
        }
      });
      await saveRestartRecoveryReport(this.context, report);
    } catch (error) {
      console.warn(`[codexAccounts] restart recovery check failed: ${getErrorMessage(error)}`);
      return;
    }

    const language = getLanguage();
    const message = formatRestartRecoveryReport(report, language);
    if (report.status === "passed") {
      void vscode.window.showInformationMessage(message);
      return;
    }

    const retry = language === "zh" || language === "zh-hant" ? "再次重载" : "Reload again";
    const openDashboard = language === "zh" || language === "zh-hant" ? "打开 Dashboard" : "Open Dashboard";
    const choice = await vscode.window.showWarningMessage(message, retry, openDashboard);
    if (choice === retry) {
      try {
        await markRestartRecoveryRequested(this.context);
        void (async () => {
          try {
            await vscode.commands.executeCommand("workbench.action.reloadWindow");
          } catch (reloadError: unknown) {
            void clearPendingRestartRecovery(this.context).catch((clearError: unknown) => {
              console.warn(
                `[codexAccounts] failed to clear retry restart recovery marker: ${
                  clearError instanceof Error ? clearError.message : String(clearError)
                }`
              );
            });
            console.error(
              `[codexAccounts] retry restart command failed: ${
                reloadError instanceof Error ? reloadError.message : String(reloadError)
              }`
            );
            void vscode.window.showErrorMessage("无法自动重载，请手动执行 Developer: Reload Window。");
          }
        })();
      } catch (error) {
        void vscode.window.showErrorMessage(`无法记录重载恢复状态：${getErrorMessage(error)}`);
      }
    } else if (choice === openDashboard) {
      void vscode.commands.executeCommand("codexAccounts.showQuotaSummary");
    }
  }

  private async isManagerControlReady(): Promise<boolean> {
    if (this.managerControlServer.isRunning()) {
      return true;
    }

    const token = process.env["CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN"]?.trim();
    if (!token || !isExternalControlEnabled()) {
      return false;
    }

    return isManagerDaemonControlServer(getExternalControlPort(), token);
  }
}

function throwIfOAuthImportCancelled(source: vscode.CancellationTokenSource | undefined): void {
  if (source?.token.isCancellationRequested) {
    throw new Error("OAuth login cancelled by user.");
  }
}

function normalizeEmail(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized || undefined;
}

function normalizeTimestamp(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function describeControlError(error: unknown): string {
  return getErrorMessage(error);
}

function isAddressInUseError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as NodeJS.ErrnoException).code === "EADDRINUSE");
}

async function isManagerDaemonControlServer(port: number, token: string): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 500);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal
    });
    if (!response.ok) {
      return false;
    }
    const body = (await response.json().catch(() => undefined)) as {
      service?: unknown;
      api?: unknown;
    } | undefined;
    return body?.service === "codex-accounts-manager" && body.api === "manager-control";
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}
