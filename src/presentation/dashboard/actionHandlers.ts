import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { refreshSingleQuota } from "../../application/accounts/quota";
import { runAuthenticatedAccountRequest } from "../../application/accounts/authenticatedAccountRequest";
import { fetchResetCredits, consumeResetCredit } from "../../services/quota";
import { getDashboardCopy } from "../../application/dashboard/copy";
import type {
  DashboardActionName,
  DashboardActionPayload,
  DashboardBatchResultFailure,
  DashboardClientMessage,
  DashboardHostMessage,
  DashboardActionResultPayload
} from "../../domain/dashboard/types";
import { isSub2ApiAccount, type CodexAccountGroup, type CodexAccountRecord } from "../../core/types";
import type { DashboardLanguage } from "../../localization/languages";
import { AccountsRepository } from "../../storage";
import { AnnouncementService, type AnnouncementOptions } from "../../services/announcements";
import { runWithConcurrencyLimit } from "../../utils/concurrency";
import { getCommandCopy, t } from "../../utils";
import { clearAutoSwitchLock, setAutoSwitchLock } from "../workbench/autoSwitchState";
import { resetSeamlessSwitchRuntimeState } from "../workbench/seamlessSwitchState";
import { clearPendingRestartRecovery, markRestartRecoveryRequested } from "../workbench/restartRecovery";
import { promptForTags } from "../tagEditor";
import { parseSharedJsonInput, toFailureMessage, toImportActionPayload } from "./actionUtils";
import type { DashboardOAuthCoordinator } from "./oauthCoordinator";
import { getActiveManagerIntegrationHost, type DeactivatedMailboxCleanupResult } from "../../integrations";
import { startQuotaCountdownForAccount } from "../../application/accounts/quotaCountdown";
import { buildCodexImportFile } from "../../codex/authFile";
import type { HotSwitchRuntimeRepairResult } from "../../codex";
import { clearStaleCodexSessionLocks } from "../../sessions";
import type { ManagerSharingController } from "../../sharing";
import {
  getDashboardProxyAddress,
  getDashboardProxyAddresses,
  isAutoStartQuotaCountdownEnabled
} from "../../infrastructure/config/extensionSettings";
import { initializeCodexProxyEnvironment } from "../../infrastructure/config/proxyEnvironment";
import { testProxyCandidates, type ProxyProbeSummary } from "../../infrastructure/config/proxyHealth";
import { handleDashboardSettingUpdate } from "./settings";
import { getWakeupService } from "../workbench/wakeupRegistration";

export type DashboardActionContext = {
  context: vscode.ExtensionContext;
  repo: AccountsRepository;
  resolveLanguage: () => DashboardLanguage;
  schedulePublishState: () => void;
  publishState: (force?: boolean) => Promise<void>;
  refreshDashboard?: () => Promise<void>;
  refreshLocalUsage?: () => Promise<void>;
  oauth: DashboardOAuthCoordinator;
  announcements: AnnouncementService;
  getAnnouncementOptions: () => AnnouncementOptions;
  accountSharing?: ManagerSharingController;
  requestQuotaCountdownAfterManualReset?: (accountId: string) => void;
};

const CODEX_BATCH_REFRESH_CONCURRENCY = 1;
const CODEX_BATCH_REFRESH_DELAY_MS = 300;

export async function executeDashboardActionMessage(
  ctx: DashboardActionContext,
  message: Extract<DashboardClientMessage, { type: "dashboard:action" }>
): Promise<{
  status: Extract<DashboardHostMessage, { type: "dashboard:action-result" }>["status"];
  payload?: Extract<DashboardHostMessage, { type: "dashboard:action-result" }>["payload"];
  errorMessage?: string;
}> {
  let status: Extract<DashboardHostMessage, { type: "dashboard:action-result" }>["status"] = "completed";
  let payload: Extract<DashboardHostMessage, { type: "dashboard:action-result" }>["payload"];
  let errorMessage: string | undefined;

  try {
    const account = message.accountId ? await ctx.repo.getAccount(message.accountId) : undefined;
    payload = await runDashboardAction(ctx, message.action, message.payload, account);
  } catch (error) {
    status = "failed";
    errorMessage = toFailureMessage(error);
    console.error(`[codexAccounts] dashboard action failed: ${message.action}: ${errorMessage}`);
    if (message.action === "manageSharing") {
      void vscode.window.showErrorMessage(errorMessage);
    }
  }

  return {
    status,
    payload,
    errorMessage
  };
}

async function runDashboardAction(
  ctx: DashboardActionContext,
  action: DashboardActionName,
  payload: DashboardActionPayload | undefined,
  account?: Awaited<ReturnType<AccountsRepository["getAccount"]>>
): Promise<Extract<DashboardHostMessage, { type: "dashboard:action-result" }>["payload"] | undefined> {
  const translate = t(ctx.resolveLanguage());

  switch (action) {
    case "saveWakeupTask":
    case "removeWakeupTask":
    case "toggleWakeupTask":
    case "runWakeupTask": {
      const wakeup = getWakeupService();
      if (!wakeup) {
        throw new Error("Wakeup scheduler is unavailable");
      }
      if (action === "saveWakeupTask") {
        if (!payload?.wakeupTask) {
          throw new Error("Wakeup task is required");
        }
        await wakeup.saveTask(payload.wakeupTask);
      } else {
        if (!payload?.wakeupTaskId) {
          throw new Error("Wakeup task ID is required");
        }
        if (action === "removeWakeupTask") {
          await wakeup.removeTask(payload.wakeupTaskId);
        } else if (action === "toggleWakeupTask") {
          if (typeof payload.enabled !== "boolean") {
            throw new Error("Enabled state is required");
          }
          await wakeup.setTaskEnabled(payload.wakeupTaskId, payload.enabled);
        } else {
          await wakeup.runNow(payload.wakeupTaskId);
        }
      }
      ctx.schedulePublishState();
      return undefined;
    }
    case "addAccount":
      await vscode.commands.executeCommand("codexAccounts.addAccount");
      return undefined;
    case "importCurrent":
      await vscode.commands.executeCommand("codexAccounts.importCurrentAuth");
      return undefined;
    case "refreshAll":
      if (payload?.accountIds) {
        await vscode.commands.executeCommand("codexAccounts.refreshAllQuotas", { accountIds: payload.accountIds });
      } else {
        await vscode.commands.executeCommand("codexAccounts.refreshAllQuotas");
      }
      return undefined;
    case "refreshAnnouncements":
      await ctx.announcements.forceRefresh(ctx.getAnnouncementOptions());
      ctx.schedulePublishState();
      return undefined;
    case "markAnnouncementRead":
      await ctx.announcements.markAsRead(payload?.announcementId ?? "");
      ctx.schedulePublishState();
      return undefined;
    case "markAllAnnouncementsRead":
      await ctx.announcements.markAllAsRead(ctx.getAnnouncementOptions());
      ctx.schedulePublishState();
      return undefined;
    case "shareTokens":
      return handleShareTokens(ctx.repo, payload, translate);
    case "shareAccounts":
      if (!ctx.accountSharing) {
        throw new Error("账号共享服务尚未启动");
      }
      {
        const accountIds = payload?.accountIds ?? (account ? [account.id] : []);
        if (payload?.sharingMode === "renewalSync" && payload.sharingPeerUserId) {
          await ctx.accountSharing.startCredentialSyncWithPeer(accountIds, payload.sharingPeerUserId);
        } else if (payload?.sharingPeerUserId && Number.isFinite(payload.sharingDeadlineMs)) {
          await ctx.accountSharing.shareAccountsWithPeer(
            accountIds,
            payload.sharingPeerUserId,
            Date.now() + Math.max(1, payload.sharingDeadlineMs ?? 0)
          );
        } else {
          await ctx.accountSharing.shareAccountsWithPrompt(accountIds, ctx.resolveLanguage());
        }
      }
      ctx.schedulePublishState();
      return undefined;
    case "returnSharedAccount":
      if (!ctx.accountSharing) {
        throw new Error("账号共享服务尚未启动");
      }
      if (!account) {
        throw new Error("找不到要归还的共享账号");
      }
      // A version suspension clears the account marker. Its waiting row still
      // identifies the exact relationship that the owner wants to cancel.
      if (account.credentialSync || payload?.sharingSyncId?.trim()) {
        if (!(await ctx.accountSharing.stopCredentialSyncForAccount(account.id, payload?.sharingSyncId))) {
          throw new Error("该账号已停止续期同步");
        }
        ctx.schedulePublishState();
        return undefined;
      }
      if (!(await ctx.accountSharing.returnAccount(account.id))) {
        throw new Error("该账号已归还或不属于当前借入租约");
      }
      ctx.schedulePublishState();
      return undefined;
    case "manageSharing":
      if (!ctx.accountSharing) {
        throw new Error("账号共享服务尚未启动");
      }
      switch (payload?.sharingOperation) {
        case "addPeer":
          if (!payload.sharingUserId?.trim()) {
            throw new Error("共享用户 ID 不能为空");
          }
          await ctx.accountSharing.addPeerById(payload.sharingUserId);
          break;
        case "acceptRequest":
          if (!payload.sharingRequestId) {
            throw new Error("共享请求 ID 不能为空");
          }
          await ctx.accountSharing.acceptRequest(payload.sharingRequestId, true);
          break;
        case "rejectRequest":
          if (!payload.sharingRequestId) {
            throw new Error("共享请求 ID 不能为空");
          }
          await ctx.accountSharing.acceptRequest(payload.sharingRequestId, false);
          break;
        case "removePeer":
          if (!payload.sharingUserId) {
            throw new Error("共享好友 ID 不能为空");
          }
          await ctx.accountSharing.removePeer(payload.sharingUserId);
          break;
        case "setPeerNote":
          if (!payload.sharingUserId) {
            throw new Error("共享好友 ID 不能为空");
          }
          await ctx.accountSharing.setPeerNote(payload.sharingUserId, payload.sharingNote ?? "");
          break;
        case "configureRelay":
          if (payload.sharingRelayUrl !== undefined) {
            await ctx.accountSharing.setRelayUrl(payload.sharingRelayUrl);
          } else {
            await ctx.accountSharing.configureRelay();
          }
          break;
        case "configureDirect":
          if (!payload.url?.trim()) {
            throw new Error("请填写本机监听地址");
          }
          await ctx.accountSharing.configureDirect(payload.url);
          break;
        case "copyDirectInvitation":
          await ctx.accountSharing.copyDirectInvitation(payload.url);
          break;
        case "joinDirect":
          await ctx.accountSharing.joinDirect(payload.text);
          break;
        case "migrateLegacySharing":
          await ctx.accountSharing.migrateLegacySharing();
          break;
        case "migrateSync":
          if (!payload.sharingSyncId) {
            throw new Error("请选择要迁移的续期关系");
          }
          await ctx.accountSharing.migrateSync(payload.sharingSyncId);
          break;
        case "sync":
          await ctx.accountSharing.poll();
          break;
        case "refreshStatus":
          // The sharing poll can update the shared accounts index from a
          // different extension host. Force this Dashboard to reread that
          // index and publish the resulting account/lease state immediately.
          ctx.repo.invalidateExternalStateCaches({ invalidateTokens: false });
          await ctx.accountSharing.poll();
          ctx.repo.invalidateExternalStateCaches({ invalidateTokens: false });
          await ctx.publishState(true);
          break;
        case "resetIdentity":
          await ctx.accountSharing.resetIdentity();
          break;
        default:
          await ctx.accountSharing.openManagement(ctx.resolveLanguage());
          break;
      }
      ctx.schedulePublishState();
      return undefined;
    case "copyAccountImportJson":
      return handleCopyAccountImportJson(ctx.repo, account, ctx.resolveLanguage());
    case "restoreFromBackup":
      return handleRestoreFromBackup(ctx.repo, ctx.schedulePublishState, translate);
    case "restoreFromAuthJson":
      return handleRestoreFromAuthJson(ctx.repo, ctx.schedulePublishState, translate);
    case "copyText":
      return handleCopyText(payload);
    case "openExternalUrl":
      return handleOpenExternalUrl(payload);
    case "downloadJsonFile":
      return handleDownloadJsonFile(ctx.context, payload);
    case "importSharedJson":
      return handleImportSharedJson(ctx.repo, ctx.schedulePublishState, payload, translate);
    case "previewImportSharedJson":
      return handlePreviewImportSharedJson(ctx.repo, payload, translate);
    case "prepareOAuthSession":
      return ctx.oauth.prepareSession(translate);
    case "cancelOAuthSession":
      ctx.oauth.cancelSession(payload?.oauthSessionId);
      return undefined;
    case "startOAuthAutoFlow":
      return ctx.oauth.startAutoFlow(payload?.oauthSessionId, translate);
    case "completeOAuthSession":
      return ctx.oauth.completeSession(payload?.oauthSessionId, payload?.callbackUrl, translate);
    case "refreshView":
      if (ctx.refreshDashboard) {
        await ctx.refreshDashboard();
      } else {
        await ctx.publishState(true);
      }
      return undefined;
    case "testProxy": {
      const selectedAddress = getDashboardProxyAddress();
      const summary = await testProxyCandidates(getDashboardProxyAddresses(), selectedAddress);
      if (summary.fallbackAddress !== undefined) {
        const updated = await handleDashboardSettingUpdate("proxyAddress", summary.fallbackAddress);
        if (!updated) {
          throw new Error("无法保存可用代理地址");
        }
        await initializeCodexProxyEnvironment(summary.fallbackAddress || undefined);
        ctx.schedulePublishState();
      }
      showProxyTestResult(ctx.resolveLanguage(), summary);
      return undefined;
    }
    case "restartServices":
      // This action must not depend on the hot-switch socket: reloading the
      // VS Code window is the recovery path when that socket is missing or
      // the Codex extension host is wedged. Do not await the reload command;
      // the extension host is expected to be torn down immediately after the
      // command is accepted.
      await markRestartRecoveryRequested(ctx.context);
      scheduleRestartReload(
        ctx.context,
        "无法自动重启服务，请手动执行 Developer: Reload Window。",
        "service restart command failed"
      );
      return undefined;
    case "refreshLocalUsage":
      await ctx.refreshLocalUsage?.();
      return undefined;
    case "refreshSharedUsage":
      if (!ctx.accountSharing) {
        throw new Error("账号共享服务尚未启动");
      }
      if (!account) {
        throw new Error("请选择要刷新从设备用量的账号");
      }
      await ctx.accountSharing.refreshRemoteAccountUsage(account.id, payload?.sharingSyncId).catch(logFollowerUsageRefreshFailure);
      return undefined;
    case "repairRuntime": {
      const lockCleanup = await clearStaleCodexSessionLocks();
      const repairResult = await vscode.commands.executeCommand<HotSwitchRuntimeRepairResult>(
        "codexAccounts.resetSeamlessSwitchRuntime"
      );
      await ctx.publishState(true);
      showRuntimeRepairResult(ctx.resolveLanguage(), lockCleanup, repairResult);
      if (repairResult?.requiresReload) {
        await markRestartRecoveryRequested(ctx.context);
        scheduleRestartReload(
          ctx.context,
          "运行时已修复，但无法自动重载窗口，请手动执行 Developer: Reload Window。",
          "runtime repair reload failed"
        );
      }
      return undefined;
    }
    case "unlockCodexSessionLocks": {
      const result = await clearStaleCodexSessionLocks();
      showSessionLockCleanupResult(
        ctx.resolveLanguage(),
        result.removedSessionIds.length,
        result.terminatedSessionIds.length,
        result.activeSessionIds.length
      );
      return undefined;
    }
    case "resetSeamlessSwitchRuntime":
      {
        const result = await vscode.commands.executeCommand<{ requiresReload?: boolean }>(
          "codexAccounts.resetSeamlessSwitchRuntime"
        );
        await ctx.publishState(true);
        if (result?.requiresReload) {
          void Promise.resolve(vscode.commands.executeCommand("workbench.action.reloadWindow")).catch(
            (error: unknown) => {
              console.error(
                `[codexAccounts] runtime repair reload failed: ${error instanceof Error ? error.message : String(error)}`
              );
              void vscode.window.showErrorMessage(
                "运行时已回收，但无法自动重载窗口，请手动执行 Developer: Reload Window。"
              );
            }
          );
        }
      }
      return undefined;
    case "integrationAction":
      {
        const host = requireManagerIntegrationHost();
        const integrationId = requireDashboardIntegrationPayload(payload, "integrationId");
        const integrationActionId = requireDashboardIntegrationPayload(payload, "integrationActionId");
        if (account && isSub2ApiAccount(account)) {
          await host.runVirtualAccountAction(account.id, integrationActionId);
        } else {
          await host.runDashboardAction(integrationId, integrationActionId);
        }
      }
      ctx.schedulePublishState();
      return undefined;
    case "integrationSetting":
      await requireManagerIntegrationHost().updateIntegrationSetting(
        requireDashboardIntegrationPayload(payload, "integrationSettingId"),
        payload?.enabled === true
      );
      ctx.schedulePublishState();
      return undefined;
    case "updateTags":
      return handleUpdateTags(ctx.repo, ctx.resolveLanguage, ctx.schedulePublishState, payload, account, translate);
    case "setBalancePool":
      return handleSetBalancePool(ctx.repo, payload, ctx.schedulePublishState, ctx.resolveLanguage());
    case "removeFromBalancePool":
      return handleRemoveFromBalancePool(ctx.repo, payload, ctx.schedulePublishState, ctx.resolveLanguage());
    case "toggleBalancePool":
      return handleToggleBalancePool(ctx.repo, account, ctx.schedulePublishState);
    case "hideAccounts":
      return handleHideAccounts(ctx.repo, payload, ctx.schedulePublishState, ctx.resolveLanguage());
    case "unhideAccounts":
      return handleUnhideAccounts(ctx.repo, payload, ctx.schedulePublishState, ctx.resolveLanguage());
    case "setAccountGroup":
      return handleSetAccountGroup(ctx.repo, payload, ctx.schedulePublishState, ctx.resolveLanguage());
    case "setAutoSwitchLock":
      return handleAutoSwitchLock(payload, account, ctx.schedulePublishState);
    case "batchRefresh":
      return handleBatchRefresh(ctx.repo, ctx.schedulePublishState, payload, translate);
    case "batchResyncProfile":
      return handleBatchResync(ctx.repo, ctx.schedulePublishState, payload, translate);
    case "batchRemove":
      return handleBatchRemove(ctx.repo, payload, translate, ctx.schedulePublishState, ctx.resolveLanguage());
    case "reloadPrompt":
      return handleReloadPrompt(account);
    case "reauthorize":
      if (account) {
        await vscode.commands.executeCommand("codexAccounts.reauthorizeAccount", account);
      }
      return undefined;
    case "resyncProfile":
      if (account) {
        await resyncAccountInfo(ctx.repo, account.id);
        ctx.schedulePublishState();
      }
      return undefined;
    case "dismissHealthIssue":
      if (account) {
        await ctx.repo.dismissHealthIssue(account.id, payload?.issueKey);
        ctx.schedulePublishState();
      }
      return undefined;
    case "details":
      if (account) {
        await vscode.commands.executeCommand("codexAccounts.openDetails", account, {
          privacyMode: payload?.privacyMode === true
        });
      }
      return undefined;
    case "switch":
      if (account) {
        await vscode.commands.executeCommand("codexAccounts.switchAccount", account);
      }
      return undefined;
    case "refresh":
      if (account) {
        if (payload?.refreshFollowerUsage === true && ctx.accountSharing?.isEnabled()) {
          void ctx.accountSharing.refreshRemoteAccountUsage(account.id).catch(logFollowerUsageRefreshFailure);
        }
        await vscode.commands.executeCommand("codexAccounts.refreshQuota", account);
      }
      return undefined;
    case "sendQuotaCountdownOnce": {
      if (isAutoStartQuotaCountdownEnabled()) {
        throw new Error(
          ctx.resolveLanguage() === "zh"
            ? "自动额度倒计时已开启，请由自动调度发送。"
            : ctx.resolveLanguage() === "zh-hant"
              ? "自動額度倒數已啟用，請由自動排程傳送。"
              : "Automatic quota countdown is enabled; use the automatic scheduler."
        );
      }
      const accountIds = [
        ...new Set(
          (payload?.accountIds ?? (account ? [account.id] : [])).filter(
            (accountId): accountId is string => typeof accountId === "string" && accountId.trim().length > 0
          )
        )
      ];
      if (!accountIds.length) {
        throw new Error(
          ctx.resolveLanguage() === "zh"
            ? "请至少选择一个账号。"
            : ctx.resolveLanguage() === "zh-hant"
              ? "請至少選擇一個帳號。"
              : "Select at least one account."
        );
      }
      const failures: string[] = [];
      const succeeded: string[] = [];
      await runWithConcurrencyLimit(accountIds, CODEX_BATCH_REFRESH_CONCURRENCY, async (accountId) => {
        const target = await ctx.repo.getAccount(accountId);
        if (!target) {
          failures.push(`${accountId}: account no longer exists`);
          return;
        }
        try {
          await startQuotaCountdownForAccount(ctx.repo, accountId);
          succeeded.push(accountId);
        } catch (error) {
          failures.push(`${target.email || accountId}: ${toFailureMessage(error)}`);
        }
      });
      ctx.schedulePublishState();
      if (failures.length) {
        const detail = failures.slice(0, 3).join("; ");
        const suffix = failures.length > 3 ? `; +${failures.length - 3}` : "";
        throw new Error(
          ctx.resolveLanguage() === "zh"
            ? `单次发送部分失败：${detail}${suffix}`
            : ctx.resolveLanguage() === "zh-hant"
              ? `單次傳送部分失敗：${detail}${suffix}`
              : `One-time send partially failed: ${detail}${suffix}`
        );
      }
      return { affectedAccountIds: succeeded };
    }
    case "remove":
      if (account) {
        await vscode.commands.executeCommand("codexAccounts.removeAccount", account);
      }
      return undefined;
    case "toggleStatusBar":
      if (account) {
        await vscode.commands.executeCommand("codexAccounts.toggleStatusBarAccount", account);
      }
      return undefined;
    case "getResetCredits":
      return handleGetResetCredits(ctx.repo, account);
    case "consumeResetCredit":
      return handleConsumeResetCredit(
        ctx.repo,
        account,
        ctx.schedulePublishState,
        ctx.resolveLanguage(),
        ctx.requestQuotaCountdownAfterManualReset
      );
    default:
      return undefined;
  }
}

function showSessionLockCleanupResult(
  language: DashboardLanguage,
  removedCount: number,
  terminatedCount: number,
  activeCount: number
): void {
  if (activeCount > 0) {
    void vscode.window.showWarningMessage(
      language === "zh" || language === "zh-hant"
        ? `已清理 ${removedCount} 个失效 Codex 会话锁，并强制解锁 ${terminatedCount} 个由其他窗口运行时持有的会话锁；仍有 ${activeCount} 个会话锁被当前窗口或无法终止的进程占用。`
        : `${removedCount} stale Codex session lock(s) cleared and ${terminatedCount} lock(s) force-unlocked after terminating other-window runtimes; ${activeCount} session lock(s) are still held by the current window or a process that could not be terminated.`
    );
    return;
  }

  void vscode.window.showInformationMessage(
    language === "zh" || language === "zh-hant"
      ? removedCount > 0 || terminatedCount > 0
        ? `已解锁 ${removedCount + terminatedCount} 个 Codex 会话（其中强制终止其他窗口运行时后解锁 ${terminatedCount} 个）。`
        : "没有发现需要清理的失效 Codex 会话锁。"
      : removedCount > 0 || terminatedCount > 0
        ? `${removedCount + terminatedCount} Codex session(s) unlocked (${terminatedCount} lock(s) cleared after terminating other-window runtimes).`
        : "No stale Codex session locks were found."
  );
}

function showRuntimeRepairResult(
  language: DashboardLanguage,
  cleanup: Awaited<ReturnType<typeof clearStaleCodexSessionLocks>>,
  repairResult: HotSwitchRuntimeRepairResult | undefined
): void {
  const clearedCount = cleanup.removedSessionIds.length + cleanup.terminatedSessionIds.length;
  const isChinese = language === "zh" || language === "zh-hant";
  const lockText = isChinese
    ? clearedCount > 0
      ? `清理 ${clearedCount} 个失效会话锁`
      : "未发现失效会话锁"
    : clearedCount > 0
      ? `${clearedCount} stale session lock(s) cleared`
      : "No stale session locks found";
  const runtimeText = isChinese
    ? repairResult?.recoveredOwnerPid !== undefined
      ? "已回收孤儿 Runtime"
      : repairResult?.providerRouteReconciled
        ? "已同步 Runtime 路由"
        : "已检查 Runtime 状态"
    : repairResult?.recoveredOwnerPid !== undefined
      ? "orphaned Runtime reclaimed"
      : repairResult?.providerRouteReconciled
        ? "Runtime route reconciled"
        : "Runtime state checked";
  const activeText =
    cleanup.activeSessionIds.length > 0
      ? isChinese
        ? `仍有 ${cleanup.activeSessionIds.length} 个会话锁未能清理`
        : `${cleanup.activeSessionIds.length} session lock(s) could not be cleared`
      : isChinese
        ? "没有残留活动会话锁"
        : "no active session locks remain";
  const reloadText = repairResult?.requiresReload
    ? isChinese
      ? "，正在重载窗口完成修复"
      : ", reloading the window to finish repair"
    : "";
  const message = isChinese
    ? `运行时修复完成：${lockText}；${runtimeText}；${activeText}${reloadText}。`
    : `Runtime repair completed: ${lockText}; ${runtimeText}; ${activeText}${reloadText}.`;

  if (cleanup.activeSessionIds.length > 0) {
    void vscode.window.showWarningMessage(message);
  } else {
    void vscode.window.showInformationMessage(message);
  }
}

function showProxyTestResult(language: DashboardLanguage, summary: ProxyProbeSummary): void {
  const isChinese = language === "zh" || language === "zh-hant";
  const selectedLabel = formatProxyLabel(summary.selectedAddress, language);
  const selectedLatency = summary.selectedResult.latencyMs;

  if (summary.selectedResult.ok) {
    const message = isChinese
      ? `${selectedLabel}可用，延迟 ${selectedLatency ?? "-"} ms。`
      : `${selectedLabel} is healthy (${selectedLatency ?? "-"} ms).`;
    void vscode.window.showInformationMessage(message);
    return;
  }

  if (summary.fallbackAddress !== undefined) {
    const fallbackResult = summary.results.find((result) => result.address === summary.fallbackAddress);
    const fallbackLabel = formatProxyLabel(summary.fallbackAddress, language);
    const message = isChinese
      ? `${selectedLabel}不可用，已自动切换到${fallbackLabel}（延迟 ${fallbackResult?.latencyMs ?? "-"} ms）。`
      : `${selectedLabel} is unavailable; switched to ${fallbackLabel} (${fallbackResult?.latencyMs ?? "-"} ms).`;
    void vscode.window.showWarningMessage(message);
    return;
  }

  const message = isChinese
    ? "当前代理和已配置的备用代理均不可用。"
    : "The selected proxy and all configured fallback proxies are unavailable.";
  void vscode.window.showWarningMessage(message);
}

function formatProxyLabel(address: string, language: DashboardLanguage): string {
  if (address) {
    let displayAddress = address;
    try {
      displayAddress = new URL(address).host;
    } catch {
      // The settings store normally validates proxy URLs; keep a safe fallback
      // for a malformed value returned by an older configuration.
    }
    return language === "zh" || language === "zh-hant" ? `代理 ${displayAddress}` : `proxy ${displayAddress}`;
  }
  return language === "zh" || language === "zh-hant" ? "默认代理" : "the default proxy";
}

function scheduleRestartReload(context: vscode.ExtensionContext, errorMessage: string, logLabel: string): void {
  void (async () => {
    try {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    } catch (error: unknown) {
      void clearPendingRestartRecovery(context).catch((clearError: unknown) => {
        console.warn(
          `[codexAccounts] failed to clear restart recovery marker: ${
            clearError instanceof Error ? clearError.message : String(clearError)
          }`
        );
      });
      console.error(`[codexAccounts] ${logLabel}: ${error instanceof Error ? error.message : String(error)}`);
      void vscode.window.showErrorMessage(errorMessage);
    }
  })();
}

function requireManagerIntegrationHost() {
  const integrationHost = getActiveManagerIntegrationHost();
  if (!integrationHost) {
    throw new Error("No optional Manager integration is currently available");
  }
  return integrationHost;
}

function requireDashboardIntegrationPayload(
  payload: DashboardActionPayload | undefined,
  key: "integrationId" | "integrationActionId" | "integrationSettingId"
): string {
  const value = payload?.[key];
  if (!value?.trim()) {
    throw new Error("The requested Manager integration action is incomplete");
  }
  return value;
}

function logFollowerUsageRefreshFailure(error: unknown): void {
  console.warn("[codexAccounts] follower usage refresh failed", toFailureMessage(error));
}

async function handleShareTokens(
  repo: AccountsRepository,
  payload: DashboardActionPayload | undefined,
  translate: ReturnType<typeof t>
) {
  try {
    const accountIds = payload?.accountIds ?? [];
    const shared = await repo.exportSharedAccounts(accountIds);
    if (shared.length === 0) {
      const message = translate("message.shareTokensFailed", { message: "No accounts selected" });
      void vscode.window.showErrorMessage(message);
      throw new Error(message);
    }

    void vscode.window.showInformationMessage(
      translate("message.shareTokensReady", {
        count: shared.length
      })
    );
    return {
      sharedJson: JSON.stringify(shared, null, 2)
    };
  } catch (error) {
    const message = translate("message.shareTokensFailed", {
      message: toFailureMessage(error)
    });
    void vscode.window.showErrorMessage(message);
    throw new Error(message);
  }
}

async function handleCopyAccountImportJson(
  repo: AccountsRepository,
  account: CodexAccountRecord | undefined,
  language: DashboardLanguage
): Promise<undefined> {
  try {
    if (!account || isSub2ApiAccount(account)) {
      throw new Error(resolveCopyAccountImportJsonUnavailableMessage(language));
    }
    if (account.sharing || account.credentialSync) {
      throw new Error("共享或续期同步中的账号不能再次导出凭据，请先停止同步");
    }

    const tokens = await repo.getTokens(account.id);
    if (!tokens?.idToken || !tokens.accessToken) {
      throw new Error(resolveCopyAccountImportJsonUnavailableMessage(language));
    }

    const importFile = buildCodexImportFile(tokens, account.accountId);
    await vscode.env.clipboard.writeText(JSON.stringify(importFile, null, 2));
    void vscode.window.showInformationMessage(resolveCopyAccountImportJsonSuccessMessage(language));
    return undefined;
  } catch (error) {
    const message = resolveCopyAccountImportJsonErrorMessage(language, toFailureMessage(error));
    void vscode.window.showErrorMessage(message);
    throw new Error(message);
  }
}

function resolveCopyAccountImportJsonSuccessMessage(language: DashboardLanguage): string {
  if (language === "zh") {
    return "已复制该账号的 Codex 导入凭据 JSON。";
  }
  if (language === "zh-hant") {
    return "已複製該帳號的 Codex 匯入憑證 JSON。";
  }
  return "Copied this account's Codex import JSON.";
}

function resolveCopyAccountImportJsonUnavailableMessage(language: DashboardLanguage): string {
  if (language === "zh") {
    return "该账号没有可导出的 Codex OAuth 凭据";
  }
  if (language === "zh-hant") {
    return "該帳號沒有可匯出的 Codex OAuth 憑證";
  }
  return "This account has no exportable Codex OAuth credentials";
}

function resolveCopyAccountImportJsonErrorMessage(language: DashboardLanguage, message: string): string {
  if (language === "zh") {
    return `复制 Codex 导入凭据失败：${message}`;
  }
  if (language === "zh-hant") {
    return `複製 Codex 匯入憑證失敗：${message}`;
  }
  return `Failed to copy Codex import JSON: ${message}`;
}

async function handleRestoreFromBackup(
  repo: AccountsRepository,
  schedulePublishState: () => void,
  translate: ReturnType<typeof t>
) {
  try {
    const restored = await repo.restoreIndexFromLatestBackup();
    schedulePublishState();
    void vscode.window.showInformationMessage(
      translate("message.restoreFromBackupSuccess", {
        count: restored.restoredCount
      })
    );
    return {
      restoredCount: restored.restoredCount
    };
  } catch (error) {
    const message = translate("message.restoreFromBackupFailed", {
      message: toFailureMessage(error)
    });
    void vscode.window.showErrorMessage(message);
    throw new Error(message);
  }
}

async function handleRestoreFromAuthJson(
  repo: AccountsRepository,
  schedulePublishState: () => void,
  translate: ReturnType<typeof t>
) {
  try {
    const restored = await repo.restoreAccountsFromAuthFile();
    schedulePublishState();
    void vscode.window.showInformationMessage(
      translate("message.restoreFromAuthSuccess", {
        count: restored.restoredCount
      })
    );
    return {
      restoredCount: restored.restoredCount
    };
  } catch (error) {
    const message = translate("message.restoreFromAuthFailed", {
      message: toFailureMessage(error)
    });
    void vscode.window.showErrorMessage(message);
    throw new Error(message);
  }
}

async function handleCopyText(payload: DashboardActionPayload | undefined) {
  const text = payload?.text ?? "";
  if (!text) {
    return undefined;
  }
  await vscode.env.clipboard.writeText(text);
  return undefined;
}

async function handleOpenExternalUrl(payload: DashboardActionPayload | undefined) {
  const url = payload?.url?.trim();
  if (!url) {
    return undefined;
  }
  await vscode.env.openExternal(vscode.Uri.parse(url));
  return undefined;
}

async function handleDownloadJsonFile(context: vscode.ExtensionContext, payload: DashboardActionPayload | undefined) {
  const text = payload?.text ?? "";
  const defaultName = payload?.filename?.trim() ?? "codex-accounts-manager-share.json";
  if (!text) {
    return undefined;
  }

  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.joinPath(context.globalStorageUri, defaultName),
    filters: {
      JSON: ["json"]
    },
    saveLabel: "Save JSON"
  });
  if (!target) {
    return undefined;
  }

  await vscode.workspace.fs.writeFile(target, Buffer.from(text, "utf8"));
  return undefined;
}

async function handleImportSharedJson(
  repo: AccountsRepository,
  schedulePublishState: () => void,
  payload: DashboardActionPayload | undefined,
  translate: ReturnType<typeof t>
) {
  let parsed: ReturnType<typeof parseSharedJsonInput>;
  try {
    parsed = parseSharedJsonInput(payload?.jsonText ?? "", (message) =>
      translate("message.sharedJsonParseFailed", { message })
    );
  } catch (error) {
    const message = toFailureMessage(error);
    void vscode.window.showErrorMessage(message);
    throw error;
  }

  try {
    const result = payload?.recoveryMode
      ? await repo.restoreAccountsFromSharedJson(parsed)
      : await repo.importSharedAccountsWithSummary(parsed);
    schedulePublishState();
    void vscode.window.showInformationMessage(
      translate(payload?.recoveryMode ? "message.restoreFromSharedSuccess" : "message.importSharedJsonSuccess", {
        count: "successCount" in result ? result.successCount : result.restoredCount
      })
    );
    return toImportActionPayload(result);
  } catch (error) {
    const message = translate(
      payload?.recoveryMode ? "message.restoreFromSharedFailed" : "message.importSharedJsonFailed",
      {
        message: toFailureMessage(error)
      }
    );
    void vscode.window.showErrorMessage(message);
    throw new Error(message);
  }
}

async function handlePreviewImportSharedJson(
  repo: AccountsRepository,
  payload: DashboardActionPayload | undefined,
  translate: ReturnType<typeof t>
) {
  const jsonText = payload?.jsonText?.trim();
  if (!jsonText) {
    return {
      importPreview: {
        total: 0,
        valid: 0,
        overwriteCount: 0,
        invalidCount: 0,
        invalidEntries: []
      }
    };
  }

  const parsed = parseSharedJsonInput(jsonText, (message) => translate("message.sharedJsonParseFailed", { message }));
  return {
    importPreview: await repo.previewSharedAccountsImport(parsed)
  };
}

async function handleUpdateTags(
  repo: AccountsRepository,
  resolveLanguage: () => DashboardLanguage,
  schedulePublishState: () => void,
  payload: DashboardActionPayload | undefined,
  account: CodexAccountRecord | undefined,
  translate: ReturnType<typeof t>
) {
  const targetIds = payload?.accountIds?.length ? payload.accountIds : account ? [account.id] : [];
  if (!targetIds.length) {
    return undefined;
  }
  const dashboardCopy = getDashboardCopy(resolveLanguage());
  const targetAccount = targetIds.length === 1 ? (account ?? (await repo.getAccount(targetIds[0]!))) : undefined;
  const mode = payload?.mode === "add" || payload?.mode === "remove" ? payload.mode : "set";
  const tags = await promptForTags({
    copy: dashboardCopy,
    mode,
    initialTags: targetAccount?.tags ?? [],
    label: targetIds.length === 1 ? targetAccount?.email : undefined
  });
  if (tags === undefined) {
    return undefined;
  }

  if (mode === "add") {
    await repo.addAccountTags(targetIds, tags);
  } else if (mode === "remove") {
    await repo.removeAccountTags(targetIds, tags);
  } else if (targetIds.length === 1) {
    await repo.setAccountTags(targetIds[0]!, tags);
  } else {
    await repo.addAccountTags(targetIds, tags);
  }
  schedulePublishState();
  void vscode.window.showInformationMessage(
    translate("message.batchTagsSummary", {
      count: targetIds.length,
      action:
        mode === "add"
          ? dashboardCopy.addTagsBtn
          : mode === "remove"
            ? dashboardCopy.removeTagsBtn
            : dashboardCopy.editTagsBtn
    })
  );
  return undefined;
}

function handleAutoSwitchLock(
  payload: DashboardActionPayload | undefined,
  account: CodexAccountRecord | undefined,
  schedulePublishState: () => void
) {
  const lockAccountId = account?.id ?? payload?.accountIds?.[0];
  const lockMinutes = typeof payload?.lockMinutes === "number" ? payload.lockMinutes : 0;
  if (!lockAccountId) {
    return undefined;
  }

  if (lockMinutes > 0) {
    setAutoSwitchLock(lockAccountId, lockMinutes);
  } else {
    clearAutoSwitchLock(lockAccountId);
  }
  schedulePublishState();
  return undefined;
}

async function handleSetBalancePool(
  repo: AccountsRepository,
  payload: DashboardActionPayload | undefined,
  schedulePublishState: () => void,
  language: DashboardLanguage
): Promise<undefined> {
  const accountIds = [...new Set(payload?.accountIds ?? [])];
  if (accountIds.length < 2) {
    throw new Error(
      language === "zh" || language === "zh-hant"
        ? "无感切号池至少需要两个账号"
        : "Select at least two accounts for the seamless-switch pool"
    );
  }
  await repo.setBalancePool(accountIds);
  resetSeamlessSwitchRuntimeState();
  schedulePublishState();
  void vscode.window.showInformationMessage(
    language === "zh" || language === "zh-hant"
      ? `已将 ${accountIds.length} 个账号设为五小时额度无感切号池`
      : `${accountIds.length} accounts are now in the 5-hour quota seamless-switch pool`
  );
  return undefined;
}

async function handleRemoveFromBalancePool(
  repo: AccountsRepository,
  payload: DashboardActionPayload | undefined,
  schedulePublishState: () => void,
  language: DashboardLanguage
): Promise<undefined> {
  const accountIds = [...new Set(payload?.accountIds ?? [])];
  if (!accountIds.length) {
    return undefined;
  }
  await repo.removeFromBalancePool(accountIds);
  resetSeamlessSwitchRuntimeState();
  schedulePublishState();
  void vscode.window.showInformationMessage(
    language === "zh" || language === "zh-hant"
      ? `已将 ${accountIds.length} 个账号移出无感切号池`
      : `${accountIds.length} accounts were removed from the seamless-switch pool`
  );
  return undefined;
}

async function handleToggleBalancePool(
  repo: AccountsRepository,
  account: CodexAccountRecord | undefined,
  schedulePublishState: () => void
): Promise<undefined> {
  if (!account || account.isHidden) {
    return undefined;
  }
  if (isSub2ApiAccount(account)) {
    return undefined;
  }
  await repo.setBalancePoolMembership(account.id, account.balancePoolEnabled !== true);
  resetSeamlessSwitchRuntimeState();
  schedulePublishState();
  return undefined;
}

async function handleHideAccounts(
  repo: AccountsRepository,
  payload: DashboardActionPayload | undefined,
  schedulePublishState: () => void,
  language: DashboardLanguage
): Promise<DashboardActionResultPayload | undefined> {
  const accountIds = [...new Set(payload?.accountIds ?? [])];
  if (!accountIds.length) {
    return undefined;
  }
  await repo.hideAccounts(accountIds);
  resetSeamlessSwitchRuntimeState();
  schedulePublishState();
  void vscode.window.showInformationMessage(
    language === "zh" || language === "zh-hant"
      ? `已隐藏 ${accountIds.length} 个账号，并移出无感切号池`
      : `${accountIds.length} account(s) were hidden and removed from the seamless-switch pool`
  );
  return { affectedAccountIds: accountIds };
}

async function handleUnhideAccounts(
  repo: AccountsRepository,
  payload: DashboardActionPayload | undefined,
  schedulePublishState: () => void,
  language: DashboardLanguage
): Promise<undefined> {
  const accountIds = [...new Set(payload?.accountIds ?? [])];
  if (!accountIds.length) {
    return undefined;
  }
  const clearAccountGroup = payload?.clearAccountGroup === true;
  if (clearAccountGroup) {
    await repo.unhideAccounts(accountIds, { clearAccountGroup: true });
  } else {
    await repo.unhideAccounts(accountIds);
  }
  resetSeamlessSwitchRuntimeState();
  schedulePublishState();
  void vscode.window.showInformationMessage(
    language === "zh" || language === "zh-hant"
      ? clearAccountGroup
        ? `已解除隐藏 ${accountIds.length} 个账号，加入无感切号池并移出分组`
        : `已解除隐藏 ${accountIds.length} 个账号，并加入无感切号池`
      : clearAccountGroup
        ? `${accountIds.length} account(s) were unhidden, added to the seamless-switch pool, and ungrouped`
        : `${accountIds.length} account(s) were unhidden and added to the seamless-switch pool`
  );
  return undefined;
}

async function handleSetAccountGroup(
  repo: AccountsRepository,
  payload: DashboardActionPayload | undefined,
  schedulePublishState: () => void,
  language: DashboardLanguage
): Promise<undefined> {
  const accountIds = [...new Set(payload?.accountIds ?? [])];
  if (!accountIds.length) {
    return undefined;
  }
  const accountGroup = payload?.accountGroup;
  if (accountGroup !== undefined && !isCodexAccountGroup(accountGroup)) {
    throw new Error("Invalid seamless-switch account group");
  }

  await repo.setAccountGroup(accountIds, accountGroup);
  resetSeamlessSwitchRuntimeState();
  schedulePublishState();
  const groupLabel = accountGroup ?? (language === "zh" ? "未分组" : language === "zh-hant" ? "未分組" : "Ungrouped");
  void vscode.window.showInformationMessage(
    language === "zh" || language === "zh-hant"
      ? `已将 ${accountIds.length} 个账号设为分组 ${groupLabel}`
      : `${accountIds.length} account(s) are now in group ${groupLabel}`
  );
  return undefined;
}

function isCodexAccountGroup(value: unknown): value is CodexAccountGroup {
  return value === "A" || value === "B" || value === "C";
}

async function handleBatchRefresh(
  repo: AccountsRepository,
  schedulePublishState: () => void,
  payload: DashboardActionPayload | undefined,
  translate: ReturnType<typeof t>
) {
  const targetIds = payload?.accountIds ?? [];
  const accountsById = new Map(
    await Promise.all(targetIds.map(async (id) => [id, await repo.getAccount(id)] as const))
  );
  let success = 0;
  let failed = 0;
  const failures: DashboardBatchResultFailure[] = [];
  await runWithConcurrencyLimit(
    targetIds,
    CODEX_BATCH_REFRESH_CONCURRENCY,
    async (id) => {
      try {
        if (accountsById.get(id) && isSub2ApiAccount(accountsById.get(id)!)) {
          return;
        }
        await refreshSingleQuota(repo, { refresh() {} }, id, {
          announce: false,
          forceRefresh: true,
          refreshView: false,
          warnQuota: false
        });
        success += 1;
      } catch (error) {
        failed += 1;
        failures.push({
          accountId: id,
          email: accountsById.get(id)?.email,
          message: toFailureMessage(error)
        });
        console.warn(`[codexAccounts] batch quota refresh failed for ${id}: ${toFailureMessage(error)}`);
      }
    },
    { delayMs: CODEX_BATCH_REFRESH_DELAY_MS }
  );
  schedulePublishState();
  const message = translate("message.batchRefreshSummary", {
    success,
    failed
  });
  if (failed > 0) {
    void vscode.window.showWarningMessage(message);
  } else {
    void vscode.window.showInformationMessage(message);
  }
  return {
    batchResult: {
      kind: "batch_refresh" as const,
      successCount: success,
      failedCount: failed,
      failures
    }
  };
}

async function handleBatchResync(
  repo: AccountsRepository,
  schedulePublishState: () => void,
  payload: DashboardActionPayload | undefined,
  translate: ReturnType<typeof t>
) {
  const targetIds = payload?.accountIds ?? [];
  const accountsById = new Map(
    await Promise.all(targetIds.map(async (id) => [id, await repo.getAccount(id)] as const))
  );
  let success = 0;
  let failed = 0;
  const failures: DashboardBatchResultFailure[] = [];
  await runWithConcurrencyLimit(
    targetIds,
    4,
    async (id) => {
      try {
        if (accountsById.get(id) && isSub2ApiAccount(accountsById.get(id)!)) {
          return;
        }
        await resyncAccountInfo(repo, id);
        success += 1;
      } catch (error) {
        failed += 1;
        failures.push({
          accountId: id,
          email: accountsById.get(id)?.email,
          message: toFailureMessage(error)
        });
        console.warn(`[codexAccounts] batch profile resync failed for ${id}: ${toFailureMessage(error)}`);
      }
    },
    { delayMs: CODEX_BATCH_REFRESH_DELAY_MS }
  );
  schedulePublishState();
  const message = translate("message.batchResyncSummary", {
    success,
    failed
  });
  if (failed > 0) {
    void vscode.window.showWarningMessage(message);
  } else {
    void vscode.window.showInformationMessage(message);
  }
  return {
    batchResult: {
      kind: "batch_resync" as const,
      successCount: success,
      failedCount: failed,
      failures
    }
  };
}

async function resyncAccountInfo(repo: AccountsRepository, accountId: string): Promise<void> {
  const account = await repo.getAccount(accountId);
  if (account && isSub2ApiAccount(account)) {
    throw new Error("Gateway accounts do not expose OAuth profile or quota details");
  }
  await repo.refreshAccountProfileMetadata(accountId);
  await refreshSingleQuota(repo, { refresh() {} }, accountId, {
    announce: false,
    awaitSubscriptionRefresh: true,
    forceRefresh: true,
    refreshView: false,
    warnQuota: false
  });
}

async function handleBatchRemove(
  repo: AccountsRepository,
  payload: DashboardActionPayload | undefined,
  translate: ReturnType<typeof t>,
  schedulePublishState: () => void,
  language: DashboardLanguage
) {
  const targetIds = payload?.accountIds ?? [];
  if (!targetIds.length) {
    return undefined;
  }
  const accountsById = new Map(
    await Promise.all(targetIds.map(async (id) => [id, await repo.getAccount(id)] as const))
  );
  const choice = await vscode.window.showWarningMessage(
    translate("message.batchRemoveConfirm", { count: targetIds.length }),
    { modal: true },
    translate("confirm.removeButton")
  );
  if (choice !== translate("confirm.removeButton")) {
    return undefined;
  }
  let removed = 0;
  let failed = 0;
  const failures: DashboardBatchResultFailure[] = [];
  const removedMailboxEmails: string[] = [];
  for (const id of targetIds) {
    try {
      await repo.removeAccount(id);
      removed += 1;
      if (payload?.removeLinkedMailboxes === true) {
        const email = accountsById.get(id)?.email;
        if (email) {
          removedMailboxEmails.push(email);
        }
      }
    } catch (error) {
      failed += 1;
      failures.push({
        accountId: id,
        email: accountsById.get(id)?.email,
        message: toFailureMessage(error)
      });
      console.warn(`[codexAccounts] batch remove failed for ${id}: ${toFailureMessage(error)}`);
    }
  }
  let mailboxCleanup: DeactivatedMailboxCleanupResult | undefined;
  if (payload?.removeLinkedMailboxes === true && removedMailboxEmails.length > 0) {
    const integrationHost = getActiveManagerIntegrationHost();
    if (integrationHost) {
      try {
        mailboxCleanup = await integrationHost.removeDeactivatedMailboxes(removedMailboxEmails);
      } catch (error) {
        const message = toFailureMessage(error);
        mailboxCleanup = {
          requested: removedMailboxEmails.length,
          removed: 0,
          failed: removedMailboxEmails.length,
          failures: [{ message }]
        };
        console.warn(`[codexAccounts] linked 邮箱管理 cleanup failed: ${message}`);
      }
    }
    mailboxCleanup ??= {
      requested: removedMailboxEmails.length,
      removed: 0,
      failed: removedMailboxEmails.length,
      failures: [
        {
          message:
            language === "zh"
              ? "邮箱管理未提供封禁邮箱清理能力，请更新邮箱管理扩展"
              : language === "zh-hant"
                ? "郵箱管理未提供封禁郵箱清理能力，請更新郵箱管理擴充功能"
                : "The installed mailbox manager extension does not provide blocked-mailbox cleanup"
        }
      ]
    };
  }
  schedulePublishState();
  const message = translate("message.batchRemoveSummary", {
    count: removed,
    failed
  });
  const mailboxMessage = describeMailboxCleanup(language, mailboxCleanup);
  if (failed > 0 || mailboxCleanup?.failed) {
    void vscode.window.showWarningMessage([message, mailboxMessage].filter(Boolean).join(" "));
  } else {
    void vscode.window.showInformationMessage([message, mailboxMessage].filter(Boolean).join(" "));
  }
  return {
    batchResult: {
      kind: "batch_remove" as const,
      successCount: removed,
      failedCount: failed,
      failures,
      mailboxCleanup: mailboxCleanup
        ? {
            requested: mailboxCleanup.requested,
            removed: mailboxCleanup.removed,
            failed: mailboxCleanup.failed,
            failures: mailboxCleanup.failures.map((failure) => ({
              email: failure.email,
              message: failure.message
            }))
          }
        : undefined
    }
  };
}

function describeMailboxCleanup(
  language: DashboardLanguage,
  cleanup: DeactivatedMailboxCleanupResult | undefined
): string {
  if (!cleanup) {
    return "";
  }
  if (cleanup.failed > 0) {
    const detail = cleanup.failures[0]?.message;
    if (language === "zh") {
      return `邮箱管理清理失败 ${cleanup.failed} 个${detail ? `：${detail}` : "。"}`;
    }
    if (language === "zh-hant") {
      return `郵箱管理清理失敗 ${cleanup.failed} 個${detail ? `：${detail}` : "。"}`;
    }
    return `Mailbox manager cleanup failed for ${cleanup.failed} mailbox(es)${detail ? `: ${detail}` : "."}`;
  }
  if (language === "zh") {
    return `已同步清理邮箱管理中的 ${cleanup.removed} 个邮箱。`;
  }
  if (language === "zh-hant") {
    return `已同步清理郵箱管理中的 ${cleanup.removed} 個郵箱。`;
  }
  return `Mailbox manager cleanup completed for ${cleanup.removed} mailbox(es).`;
}

async function handleReloadPrompt(account: CodexAccountRecord | undefined) {
  if (account) {
    const copy = getCommandCopy();
    const choice = await vscode.window.showInformationMessage(
      copy.switchedAndAskReload(account.email),
      copy.reloadNow,
      copy.later
    );
    if (choice === copy.reloadNow) {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }
  }
  return undefined;
}

async function handleGetResetCredits(
  repo: AccountsRepository,
  account?: Awaited<ReturnType<AccountsRepository["getAccount"]>>
) {
  if (!account) {
    throw new Error("Account not found");
  }
  if (isSub2ApiAccount(account)) {
    throw new Error("Gateway accounts do not expose reset credits");
  }

  const accountId = account.accountId ?? undefined;
  const snapshot = await runAuthenticatedAccountRequest(repo, account.id, (tokens) =>
    fetchResetCredits(tokens.accessToken, accountId)
  );
  return { resetCredits: snapshot };
}

async function handleConsumeResetCredit(
  repo: AccountsRepository,
  account?: Awaited<ReturnType<AccountsRepository["getAccount"]>>,
  schedulePublishState?: () => void,
  lang?: string,
  requestQuotaCountdownAfterManualReset?: (accountId: string) => void
) {
  if (!account) {
    throw new Error("Account not found");
  }
  if (isSub2ApiAccount(account)) {
    throw new Error("Gateway accounts do not expose reset credits");
  }

  const available = account.quotaSummary?.resetCreditsAvailable;
  if (available == null || available <= 0) {
    throw new Error("No reset credits available");
  }

  // 使用 Dashboard 语言设置而非 VS Code UI 语言
  const isZh = (lang ?? vscode.env.language).toLowerCase().startsWith("zh");
  const title = isZh ? "要重置你的使用量吗？" : "Reset your usage?";
  const body = isZh
    ? `重置速率限制后，继续不间断地工作。你还有 ${available} 次重置 可用。`
    : `Reset your rate limit and keep working without interruption. You have ${available} reset(s) available.`;
  const confirmBtn = isZh ? "重置速率限制" : "Reset Rate Limit";

  const choice = await vscode.window.showWarningMessage(`${title}\n\n${body}`, { modal: true }, confirmBtn);
  if (choice !== confirmBtn) {
    return undefined;
  }

  const accountId = account.accountId ?? undefined;
  const redeemRequestId = randomUUID();
  await runAuthenticatedAccountRequest(repo, account.id, (tokens) =>
    consumeResetCredit(tokens.accessToken, accountId, redeemRequestId)
  );

  void vscode.window.showInformationMessage(
    isZh ? "速率限制已重置，你可以继续工作了。" : "Rate limit has been reset. You can continue working."
  );

  if (account) {
    try {
      await vscode.commands.executeCommand("codexAccounts.refreshQuota", account);
    } catch (error) {
      console.warn(`[codexAccounts] refresh quota after consuming reset credit failed: ${toFailureMessage(error)}`);
      schedulePublishState?.();
    } finally {
      requestQuotaCountdownAfterManualReset?.(account.id);
    }
  }
  return undefined;
}
