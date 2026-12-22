import { activeIdeHome, activeFollowerHome, isFollower } from "../../codex/followerHome";
import * as path from "path";
import * as vscode from "vscode";
import { loginWithOAuth } from "../../auth";
import { persistOAuthAccount } from "./oauthImport";
import { CodexHotSwitchRuntime, RuntimeAccountSwitchOutcome, getCodexHome } from "../../codex";
import { getErrorMessage } from "../../core";
import { CodexAccountRecord, SharedCodexAccountJson, isSub2ApiAccount } from "../../core/types";
import { AccountsRepository } from "../../storage";
import { buildAccountStorageId } from "../../utils/accountIdentity";
import { extractClaims } from "../../utils/jwt";
import { runWithConcurrencyLimit } from "../../utils/concurrency";
import {
  clearCurrentWindowRuntimeAccountIfMatches,
  needsWindowReloadForAccount
} from "../../presentation/workbench/windowRuntimeAccount";
import { getCommandCopy, getLanguage, logNetworkEvent, resolveLongQuotaLabel, t } from "../../utils";
import { openDetailsPanel } from "../../ui";
import { openQuotaSummaryPanel } from "../../ui/quotaSummary";
import {
  RefreshView,
  formatAccountToastLabel,
  maybeSwitchForActiveQuota,
  maybeWarnForActiveQuota,
  refreshImportedAccountQuota,
  refreshSingleQuota,
  refreshSingleQuotaSafely
} from "./quota";
import { handleCodexAppRestartPreference, promptWindowReloadForAccount } from "./switchEffects";
import type { ManagerSharingController } from "../../sharing";
import { removeSeamlessSwitchPriorityAccount } from "../../presentation/dashboard/accountPriority";
const REFRESH_ALL_SILENT_CONCURRENCY = 1;
const REFRESH_ALL_MANUAL_CONCURRENCY = 2;
const REFRESH_ALL_SILENT_DELAY_MS = 300;
const REFRESH_ALL_MANUAL_DELAY_MS = 150;

export class AccountsCommandService {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly repo: AccountsRepository,
    private readonly view: RefreshView,
    private readonly hotSwitchRuntime: CodexHotSwitchRuntime,
    private readonly resetSeamlessSwitchRuntime?: () => void | Promise<void>,
    private readonly accountSharing?: ManagerSharingController,
    private readonly requestQuotaCountdownAfterManualReset?: (accountId: string) => void
  ) {}

  async enableHotSwitch(): Promise<void> {
    const result = await this.hotSwitchRuntime.enable();
    if (result.error) {
      void vscode.window.showErrorMessage(`Unable to install the Codex seamless-switch runtime: ${result.error}`);
      return;
    }
    if (result.requiresReload) {
      const choice = await vscode.window.showInformationMessage(
        "The Codex seamless-switch runtime is installed. Reload this window once to activate it.",
        "Reload once",
        "Later"
      );
      if (choice === "Reload once") {
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
      }
      return;
    }
    void vscode.window.showInformationMessage("The Codex seamless-switch runtime is installed.");
  }

  async addAccount(): Promise<void> {
    const copy = getCommandCopy();
    try {
      logNetworkEvent("account.add", { step: "started" });
      await this.withProgress(
        copy.progressAddAccount,
        async (_progress, cancellationToken) => {
          const tokens = await loginWithOAuth(cancellationToken);
          logNetworkEvent("account.add", {
            step: "oauth-complete",
            hasRefreshToken: Boolean(tokens.refreshToken),
            accountId: tokens.accountId
          });
          const account = await persistOAuthAccount(this.repo, tokens);
          logNetworkEvent("account.add", {
            step: "account-upserted",
            storedAccountId: account.accountId,
            organizationId: account.organizationId,
            email: account.email,
            planType: account.planType,
            accountName: account.accountName,
            accountStructure: account.accountStructure
          });
          const result = await refreshImportedAccountQuota(this.repo, account.id);
          this.view.refresh();
          logNetworkEvent("account.add", {
            step: "initial-refresh-finished",
            accountId: account.id,
            quotaOk: !result.error,
            quotaError: result.error?.message
          });

          if (result.error) {
            void vscode.window.showWarningMessage(copy.addedButQuotaFailed(account.email, result.error.message));
          } else {
            void vscode.window.showInformationMessage(copy.addedAndRefreshed(account.email));
          }
        },
        { cancellable: true }
      );
    } catch (error) {
      if (isOauthCancelled(error)) {
        logNetworkEvent("account.add", {
          step: "cancelled",
          message: getErrorMessage(error)
        });
        return;
      }
      logNetworkEvent("account.add", {
        step: "failed",
        message: getErrorMessage(error)
      });
      void vscode.window.showErrorMessage(copy.addAccountFailed(getErrorMessage(error)));
    }
  }

  async importCurrentAuth(): Promise<void> {
    const copy = getCommandCopy();
    await this.withProgress(copy.progressImportCurrent, async () => {
      const account = await this.repo.importCurrentAuth();
      this.view.markObservedAuthIdentity?.(account.id);
      const result = await refreshImportedAccountQuota(this.repo, account.id);
      this.view.refresh();
      await promptWindowReloadForAccount(account);
      if (result.error) {
        void vscode.window.showWarningMessage(copy.importedButQuotaFailed(account.email, result.error.message));
      } else {
        void vscode.window.showInformationMessage(copy.importedAndRefreshed(account.email));
      }
    });
  }

  async reauthorizeAccount(item?: CodexAccountRecord): Promise<void> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickAccount(copy.pickRefreshAccount));
    if (!account) {
      return;
    }
    if (isSub2ApiAccount(account)) {
      void vscode.window.showInformationMessage("Sub2API Gateway is manual-only and has no OAuth token to refresh.");
      return;
    }

    await this.withProgress(
      copy.progressAddAccount,
      async (_progress, cancellationToken) => {
        const tokens = await loginWithOAuth(cancellationToken);
        const claims = extractClaims(tokens.idToken, tokens.accessToken);
        const authorizedId = claims.email
          ? buildAccountStorageId(claims.email, claims.accountId, claims.organizationId)
          : undefined;

        if (!authorizedId || authorizedId !== account.id) {
          void vscode.window.showWarningMessage(
            getLanguage() === "zh"
              ? `认证账号与 ${account.email} 不一致，未作任何修改。`
              : `Authorized account does not match ${account.email}. No changes were applied.`
          );
          return;
        }

        const updated = await persistOAuthAccount(this.repo, tokens, { forceActive: account.isActive });
        if (account.isActive) {
          // The OAuth exchange already produced the replacement credentials.
          // Do not let switchAccount start/reuse a refresh for the superseded
          // token pair while committing the active auth.json.
          await this.repo.switchAccount(updated.id, { tokens });
          this.view.markObservedAuthIdentity?.(updated.id);
        }

        const result = await refreshImportedAccountQuota(this.repo, updated.id);
        this.view.refresh();

        if (result.error) {
          void vscode.window.showWarningMessage(copy.importedButQuotaFailed(updated.email, result.error.message));
          return;
        }

        if (account.isActive && needsWindowReloadForAccount(updated.id)) {
          const choice = await vscode.window.showInformationMessage(
            copy.switchedAndAskReload(updated.email),
            copy.reloadNow,
            copy.later
          );
          if (choice === copy.reloadNow) {
            await vscode.commands.executeCommand("workbench.action.reloadWindow");
          }
          return;
        }

        void vscode.window.showInformationMessage(copy.importedAndRefreshed(updated.email));
      },
      { cancellable: true }
    );
  }

  async switchAccount(item?: CodexAccountRecord): Promise<void> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickSwitchAccount(copy.pickActivateAccount));
    if (!account) {
      return;
    }

    const virtualAccount = isSub2ApiAccount(account);
    const gatewayRouteActive = this.hotSwitchRuntime.isGatewayActive();
    if ((account.providerActive || (account.isActive && !gatewayRouteActive)) && isFollower(account) === Boolean(activeFollowerHome())) {
      void vscode.window.showInformationMessage(copy.alreadyActive(formatAccountToastLabel(account)));
      return;
    }
    if (account.isHidden) {
      void vscode.window.showWarningMessage("This account is hidden. Unhide it before switching to it.");
      return;
    }

    let previousGatewayAccountId: string | undefined;
    if (!virtualAccount && gatewayRouteActive) {
      previousGatewayAccountId = (await this.repo.listAccounts()).find(
        (candidate) => isSub2ApiAccount(candidate) && candidate.providerActive
      )?.id;
    }

    const changingProfile = isFollower(account) || Boolean(activeFollowerHome());
    const runtimeOutcome = await this.withProgress<RuntimeAccountSwitchOutcome>(
      copy.progressSwitch(account.email),
      async () => {
        const outcome = (await this.view.switchRuntimeAccount?.(
          account.id,
          !virtualAccount && gatewayRouteActive ? { allowManualWhenSeamlessDisabled: true } : undefined,
          "manual"
        )) ?? {
          status: "unavailable" as const
        };
        if (outcome.status === "unavailable" && !virtualAccount && !gatewayRouteActive) {
          await this.repo.switchAccount(account.id);
          removeSeamlessSwitchPriorityAccount(account.id);
          try {
            await this.resetSeamlessSwitchRuntime?.();
          } catch (error) {
            console.warn(
              `[codexAccounts] fallback account switch completed but recovery state reset failed: ${getErrorMessage(error)}`
            );
          }
        }
        return outcome;
      }
    );

    if (
      gatewayRouteActive &&
      !virtualAccount &&
      runtimeOutcome.status !== "switched" &&
      !this.hotSwitchRuntime.isGatewayActive()
    ) {
      const restoreError = await this.restoreGatewayProvider(previousGatewayAccountId);
      if (restoreError) {
        void vscode.window.showWarningMessage(restoreError);
      }
    }

    if (runtimeOutcome.status === "deferred") {
      void vscode.window.showInformationMessage(
        `Account switch deferred because ${runtimeOutcome.activeTurns} ordinary Codex turn(s) remained active after the grace period.`
      );
      return;
    }
    if (runtimeOutcome.status === "failed") {
      void vscode.window.showWarningMessage(`Codex account switch was not applied: ${runtimeOutcome.message}`);
      return;
    }
    if (runtimeOutcome.status === "suppressed") {
      void vscode.window.showInformationMessage(
        "Codex account switch is waiting for the current runtime transaction to finish."
      );
      return;
    }

    if (!virtualAccount) {
      if (runtimeOutcome.status === "switched") {
        removeSeamlessSwitchPriorityAccount(account.id);
      }
      this.view.markObservedAuthIdentity?.(account.id);
    }
    if (runtimeOutcome.status === "switched") {
      this.view.refresh();
      void vscode.window.showInformationMessage(`Switched to ${formatAccountToastLabel(account)} without reloading.`);
      return;
    }

    if (changingProfile) {
      this.view.refresh();
      return;
    }
    await handleCodexAppRestartPreference({ allowManualPrompt: true });
    this.view.refresh();
    await promptWindowReloadForAccount(account);
  }

  async refreshQuota(item?: CodexAccountRecord): Promise<void> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickAccount(copy.pickRefreshAccount));
    if (!account) {
      return;
    }

    if (isSub2ApiAccount(account)) {
      void vscode.window.showInformationMessage("Sub2API Gateway does not expose ChatGPT quota.");
      return;
    }

    await refreshSingleQuota(this.repo, this.view, account.id);
  }

  async refreshAllQuotas(options?: { silent?: boolean; forceRefresh?: boolean; accountIds?: string[] }): Promise<void> {
    const copy = getCommandCopy();
    const allAccounts = await this.repo.listAccounts();
    const requestedAccountIds = options?.accountIds;
    const requestedAccountIdSet = requestedAccountIds ? new Set(requestedAccountIds) : undefined;
    const accounts = (requestedAccountIdSet
      ? allAccounts.filter((account) => requestedAccountIdSet.has(account.id))
      : allAccounts).filter((account) => !isSub2ApiAccount(account));
    let success = 0;
    let failed = 0;
    // The individual quota refresh path also updates reset-credit details in
    // the background. During a bounded batch, defer those view signals to the
    // single final refresh below instead of publishing one Dashboard snapshot
    // per account.
    const batchRefreshView: RefreshView = { refresh() {} };
    const refreshAll = async (progress?: vscode.Progress<{ message?: string; increment?: number }>) => {
      let started = 0;
      await runWithConcurrencyLimit(
        accounts,
        options?.silent ? REFRESH_ALL_SILENT_CONCURRENCY : REFRESH_ALL_MANUAL_CONCURRENCY,
        async (account) => {
          started += 1;
          progress?.report({ message: copy.refreshingStep(started, accounts.length, account.email) });
          if (options?.silent) {
            await refreshSingleQuotaSafely(this.repo, batchRefreshView, account.id, {
              forceRefresh: options.forceRefresh,
              // A minute-level quota sweep must respect subscription retry
              // backoff; explicit/manual refreshes still force the query.
              forceSubscriptionRefresh: false
            });
            return;
          }
          try {
            await refreshSingleQuota(this.repo, batchRefreshView, account.id, {
              announce: false,
              forceRefresh: options?.forceRefresh ?? true,
              refreshView: false,
              warnQuota: false
            });
            success += 1;
          } catch (error) {
            failed += 1;
            console.warn(`[codexAccounts] refresh all failed for ${account.email}: ${getErrorMessage(error)}`);
          }
        },
        { delayMs: options?.silent ? REFRESH_ALL_SILENT_DELAY_MS : REFRESH_ALL_MANUAL_DELAY_MS }
      );
    };

    if (options?.silent) {
      await refreshAll();
    } else {
      await this.withProgress(copy.progressRefreshAll, refreshAll);
    }

    this.view.refresh();
    if (accounts.length > 0) {
      const switched = await maybeSwitchForActiveQuota(this.repo, this.view);
      if (!switched) {
        await maybeWarnForActiveQuota(this.repo);
      }
    }
    if (!options?.silent) {
      const message = failed > 0 ? copy.refreshAllSummary(success, failed) : copy.refreshedCount(success);
      if (failed > 0) {
        void vscode.window.showWarningMessage(message);
      } else {
        void vscode.window.showInformationMessage(message);
      }
    }
  }

  async removeAccount(item?: CodexAccountRecord): Promise<void> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickAccount(copy.pickRemoveAccount));
    if (!account) {
      return;
    }

    const confirmed = await vscode.window.showWarningMessage(
      copy.confirmRemove(account.email),
      { modal: true },
      copy.remove
    );
    if (confirmed !== copy.remove) {
      return;
    }

    if (isSub2ApiAccount(account) && account.providerActive && this.hotSwitchRuntime.isGatewayActive()) {
      const routeResult = await this.hotSwitchRuntime.deactivateGateway();
      if (routeResult.error || routeResult.requiresReload) {
        void vscode.window.showWarningMessage(routeResult.error ?? "Return to ChatGPT Auth and reload once before removing the Gateway.");
        return;
      }
    }

    await this.repo.removeAccount(account.id);
    clearCurrentWindowRuntimeAccountIfMatches(account.id);
    this.view.refresh();
  }

  async toggleStatusBarAccount(item?: CodexAccountRecord): Promise<void> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickAccount(copy.pickStatusAccount));
    if (!account) {
      return;
    }

    if (account.isActive || account.providerActive) {
      void vscode.window.showInformationMessage(copy.activeAlwaysInStatus);
      return;
    }

    try {
      const updated = await this.repo.setStatusBarVisibility(account.id, !account.showInStatusBar);
      this.view.refresh();
      const accountLabel = formatAccountToastLabel(updated);
      void vscode.window.showInformationMessage(
        updated.showInStatusBar ? copy.addedToStatus(accountLabel) : copy.removedFromStatus(accountLabel)
      );
    } catch (error) {
      void vscode.window.showWarningMessage(getErrorMessage(error));
    }
  }

  async openDetails(item?: CodexAccountRecord, options?: { privacyMode?: boolean }): Promise<void> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickAccount(copy.pickInspectAccount));
    if (!account) {
      return;
    }

    openDetailsPanel(this.context, this.repo, account, options);
  }

  async openCodexHome(): Promise<void> {
    const codexHome = activeIdeHome() ?? getCodexHome();
    await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(path.join(codexHome, "auth.json")));
  }

  showQuotaSummary(): void {
    openQuotaSummaryPanel(
      this.context,
      this.repo,
      this.accountSharing,
      this.requestQuotaCountdownAfterManualReset,
      this.hotSwitchRuntime
    );
  }

  async restoreAccountsFromBackup(): Promise<void> {
    const translate = t();
    try {
      const restored = await this.repo.restoreIndexFromLatestBackup();
      this.view.refresh();
      void vscode.window.showInformationMessage(
        translate("message.restoreFromBackupSuccess", {
          count: restored.restoredCount
        })
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        translate("message.restoreFromBackupFailed", {
          message: getErrorMessage(error)
        })
      );
    }
  }

  async restoreAccountsFromAuthJson(): Promise<void> {
    const translate = t();
    try {
      const restored = await this.repo.restoreAccountsFromAuthFile();
      this.view.refresh();
      void vscode.window.showInformationMessage(
        translate("message.restoreFromAuthSuccess", {
          count: restored.restoredCount
        })
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        translate("message.restoreFromAuthFailed", {
          message: getErrorMessage(error)
        })
      );
    }
  }

  async restoreAccountsFromSharedJson(): Promise<void> {
    const translate = t();
    try {
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: {
          JSON: ["json"]
        },
        openLabel: "Select JSON File"
      });
      if (!picked?.[0]) {
        return;
      }

      const raw = await vscode.workspace.fs.readFile(picked[0]);
      const parsed = JSON.parse(Buffer.from(raw).toString("utf8")) as SharedCodexAccountJson | SharedCodexAccountJson[];
      const restored = await this.repo.restoreAccountsFromSharedJson(parsed);
      this.view.refresh();
      void vscode.window.showInformationMessage(
        translate("message.restoreFromSharedSuccess", {
          count: restored.restoredCount
        })
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        translate("message.restoreFromSharedFailed", {
          message: getErrorMessage(error)
        })
      );
    }
  }

  private async pickAccount(placeHolder: string): Promise<CodexAccountRecord | undefined> {
    const accounts = await this.repo.listAccounts();
    if (!accounts.length) {
      void vscode.window.showInformationMessage(getCommandCopy().noAccounts);
      return undefined;
    }

    const selected = await vscode.window.showQuickPick(
      accounts.map((account) => ({
        label: account.email,
        description: `${account.planType ?? "unknown"}${account.isActive ? " · active" : ""}`,
        account
      })),
      { placeHolder }
    );

    return selected?.account;
  }

  private async pickSwitchAccount(placeHolder: string): Promise<CodexAccountRecord | undefined> {
    const accounts = await this.repo.listAccounts();
    if (!accounts.length) {
      void vscode.window.showInformationMessage(getCommandCopy().noAccounts);
      return undefined;
    }
    const visibleAccounts = accounts.filter((account) => !account.isHidden);
    if (!visibleAccounts.length) {
      void vscode.window.showInformationMessage("All managed accounts are hidden. Unhide an account before switching.");
      return undefined;
    }

    const _t = t();
    const selected = await vscode.window.showQuickPick(
      visibleAccounts.map((account) => ({
        label: account.email,
        description: buildSwitchPickerDescription(account, _t("account.current")),
        detail: buildSwitchPickerDetail(
          account,
          _t("quota.hourly"),
          resolveLongQuotaLabel(
            account.planType,
            account.quotaSummary?.weeklyWindowMinutes,
            getLanguage(),
            _t("quota.weekly")
          )
        ),
        account
      })),
      {
        placeHolder,
        matchOnDescription: true,
        matchOnDetail: true
      }
    );

    return selected?.account;
  }

  private async withProgress<T>(
    title: string,
    callback: (
      progress: vscode.Progress<{ message?: string; increment?: number }>,
      token: vscode.CancellationToken
    ) => Promise<T>,
    options?: { cancellable?: boolean }
  ): Promise<T> {
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title,
        cancellable: options?.cancellable ?? false
      },
      callback
    );
  }

  private async restoreGatewayProvider(accountId: string | undefined): Promise<string | undefined> {
    if (!accountId || !this.view.switchRuntimeAccount) {
      return undefined;
    }
    try {
      const outcome = await this.view.switchRuntimeAccount(accountId, undefined, "manual");
      if (outcome.status === "switched") {
        return undefined;
      }
      const reason = outcome.status === "failed" ? outcome.message : `status=${outcome.status}`;
      return `The previous Gateway route could not be restored: ${reason}`;
    } catch (error) {
      return `The previous Gateway route could not be restored: ${getErrorMessage(error)}`;
    }
  }
}

function isOauthCancelled(error: unknown): boolean {
  return getErrorMessage(error).toLowerCase().includes("cancelled");
}

function buildSwitchPickerDescription(account: CodexAccountRecord, currentLabel: string): string {
  if (isSub2ApiAccount(account)) {
    return account.providerActive ? "Gateway · 手动 · 当前" : "Gateway · 手动";
  }
  const parts = [account.accountName?.trim(), account.planType?.trim()];
  if (account.isActive) {
    parts.push(currentLabel);
  }

  return parts.filter(Boolean).join(" · ");
}

function buildSwitchPickerDetail(account: CodexAccountRecord, hourlyLabel: string, weeklyLabel: string): string {
  if (isSub2ApiAccount(account)) {
    return "Sub2API Gateway · 仅手动切换";
  }
  const quota = account.quotaSummary;
  const parts = [
    ...(quota?.hourlyWindowPresent ? [`${hourlyLabel} ${formatQuickPickQuota(quota.hourlyPercentage)}`] : []),
    ...(quota?.weeklyWindowPresent ? [`${weeklyLabel} ${formatQuickPickQuota(quota.weeklyPercentage)}`] : [])
  ];
  return parts.join(" · ");
}

function formatQuickPickQuota(value: number | undefined): string {
  return typeof value === "number" ? `${value}%` : "--";
}
