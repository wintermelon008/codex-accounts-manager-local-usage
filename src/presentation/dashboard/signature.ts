import type { DashboardState } from "../../domain/dashboard/types";

export function buildDashboardStateSignature(state: DashboardState): string {
  const accountSignature = state.accounts
    .map((account) =>
      [
        account.id,
        account.accountKind ?? "chatgpt",
        account.manualOnly ? "1" : "0",
        account.providerActive ? "1" : "0",
        account.email,
        account.displayName,
        account.accountName ?? "",
        account.planTypeLabel,
        account.workspaceLabel ?? "",
        account.subscriptionText ?? "",
        account.subscriptionTitle ?? "",
        account.subscriptionColor ?? "",
        account.planType ?? "",
        account.accountId ?? "",
        account.organizationId ?? "",
        account.userId ?? "",
        account.accountTimeLabel ?? "",
        account.accountTimeSource ?? "import",
        account.maxConcurrency ?? "",
        JSON.stringify(account.maxConcurrencySource),
        account.averageTokenRate ?? "",
        JSON.stringify(account.averageTokenRateSource),
        account.tags.join(","),
        account.isActive ? "1" : "0",
        account.isCurrentWindowAccount ? "1" : "0",
        account.isHidden ? "1" : "0",
        account.accountGroup ?? "",
        account.balancePoolEnabled ? "1" : "0",
        account.sharingState ?? "",
        account.credentialSyncRole ?? "",
        account.sharingPeerUserId ?? "",
        account.sharingPeerDisplayName ?? "",
        account.sharingExpiresAt ?? "",
        account.showInStatusBar ? "1" : "0",
        account.lastQuotaAt ?? 0,
        account.resetCreditsAvailable ?? "",
        account.resetCreditsNextExpiresAt ?? "",
        account.quotaCountdownStartAvailable ? "1" : "0",
        account.tokenUsage
          ? [
              account.tokenUsage.status,
              account.tokenUsage.window,
              account.tokenUsage.resetAt,
              account.tokenUsage.calculatedAt ?? "",
              account.tokenUsage.inputTokens,
              account.tokenUsage.cachedInputTokens,
              account.tokenUsage.outputTokens,
              account.tokenUsage.reasoningOutputTokens,
              account.tokenUsage.totalTokens,
              JSON.stringify(account.tokenUsage.byModel)
            ].join(",")
          : "",
        account.lifetimeTokenUsage
          ? [
              account.lifetimeTokenUsage.windowCount,
              account.lifetimeTokenUsage.lastObservedAt ?? "",
              account.lifetimeTokenUsage.inputTokens,
              account.lifetimeTokenUsage.cachedInputTokens,
              account.lifetimeTokenUsage.outputTokens,
              account.lifetimeTokenUsage.reasoningOutputTokens,
              account.lifetimeTokenUsage.totalTokens,
              JSON.stringify(account.lifetimeTokenUsage.byModel)
            ].join(",")
          : "",
        account.tokenUsageSources ? JSON.stringify(account.tokenUsageSources) : "",
        account.healthKind,
        account.availability ?? "",
        account.renewal ?? "",
        account.availabilityObservedAt ?? "",
        account.healthMessage ?? "",
        account.mailboxDeactivated ? "1" : "0",
        account.dismissedHealth ? "1" : "0",
        account.lastTokenCheckAt ?? "",
        account.lastTokenRefreshAt ?? "",
        account.lastTokenRefreshError ?? "",
        account.autoSwitchLockedUntil ?? "",
        account.providerCard ? JSON.stringify(account.providerCard) : "",
        account.metrics
          .filter((metric) => metric.visible)
          .map(
            (metric) =>
              `${metric.key}:${metric.percentage ?? ""}:${metric.requestsLeft ?? ""}:${metric.requestsLimit ?? ""}:${metric.resetAt ?? ""}:${metric.windowMinutes ?? ""}`
          )
          .join(",")
      ].join(":")
    )
    .join("|");
  const announcementSignature = [
    state.announcements.unreadIds.join(","),
    state.announcements.popupAnnouncement?.id ?? "",
    state.announcements.announcements
      .map(
        (item) =>
          `${item.id}:${item.title}:${item.summary}:${item.createdAt}:${item.releaseVersion ?? ""}:${item.restartRequired ? "1" : "0"}:${item.restartHint ?? ""}:${item.pinned ? "1" : "0"}`
      )
      .join("|")
  ].join(":");
  const localUsageSignature = state.localUsage
    ? JSON.stringify({
        status: state.localUsage.status,
        isRefreshing: state.localUsage.isRefreshing,
        periodDays: state.localUsage.periodDays,
        timeZone: state.localUsage.timeZone,
        calculatedAt: state.localUsage.calculatedAt,
        nextRefreshAt: state.localUsage.nextRefreshAt,
        sourceFileCount: state.localUsage.sourceFileCount,
        eventCount: state.localUsage.eventCount,
        total: state.localUsage.total,
        by3Hour: state.localUsage.by3Hour,
        by3HourAndModel: state.localUsage.by3HourAndModel,
        byDay: state.localUsage.byDay,
        byModel: state.localUsage.byModel,
        byDayAndModel: state.localUsage.byDayAndModel
      })
    : "";
  const integrationsSignature = JSON.stringify(state.integrations ?? []);
  const seamlessRuntimeSignature = JSON.stringify(state.seamlessRuntime ?? null);
  const sharingSignature = JSON.stringify(state.sharing ?? null);
  const wakeupSignature = JSON.stringify(state.wakeup ?? null);

  return [
    state.lang,
    state.panelTitle,
    state.brandSub,
    state.settings.dashboardTheme,
    state.settings.accountIsolationEnabled ? "1" : "0",
    state.settings.localIdeProfilesAvailable ? "1" : "0",
    state.settings.advancedAppearanceEnabled ? "1" : "0",
    state.settings.displayLanguage,
    state.settings.localUsageDefaultRange,
    (state.settings.localUsageEnabledRanges ?? [state.settings.localUsageDefaultRange ?? "24h"]).join(","),
    state.settings.localUsageShowEquivalentPrice ? "1" : "0",
    state.settings.sharedUsageSyncIntervalMinutes ?? 10,
    state.settings.autoRefreshMinutes,
    state.settings.autoStartQuotaCountdownEnabled ? "1" : "0",
    state.settings.autoSwitchEnabled ? "1" : "0",
    state.settings.hotSwitchEnabled ? "1" : "0",
    state.settings.seamlessSwitchEnabled ? "1" : "0",
    state.settings.seamlessSwitchQuotaBandsEnabled ? "1" : "0",
    state.settings.seamlessSwitchLowQuotaEnabled ? "1" : "0",
    state.settings.seamlessSwitchQuotaBandSize,
    state.settings.seamlessSwitchThreshold,
    state.settings.seamlessSwitchGroupAVisible ? "1" : "0",
    state.settings.seamlessSwitchGroupBVisible ? "1" : "0",
    state.settings.seamlessSwitchGroupCVisible ? "1" : "0",
    state.settings.hotSwitchGraceSeconds,
    state.settings.hotSwitchLongTurnPolicy,
    state.settings.hourlyQuotaControlEnabled ? "1" : "0",
    state.settings.autoSwitchReloadWindowEnabled ? "1" : "0",
    state.settings.autoSwitchHourlyThreshold,
    state.settings.autoSwitchWeeklyThreshold,
    state.settings.hideWeeklyQuotaThreshold,
    state.settings.unhideWeeklyQuotaThreshold,
    state.settings.autoSwitchLockMinutes,
    state.settings.quotaWarningEnabled ? "1" : "0",
    state.settings.quotaWarningThreshold,
    state.settings.quotaGreenThreshold,
    state.settings.quotaYellowThreshold,
    state.settings.proxyAddress ?? "",
    JSON.stringify(state.settings.proxyAddresses ?? []),
    state.tokenAutomation.enabled ? "1" : "0",
    state.tokenAutomation.lastCheckAt ?? "",
    state.tokenAutomation.nextCheckAt ?? "",
    state.tokenAutomation.lastRefreshAt ?? "",
    state.tokenAutomation.lastFailureMessage ?? "",
    state.indexHealth.status,
    state.indexHealth.availableBackups,
    state.indexHealth.lastRestoreSource ?? "",
    state.indexHealth.lastErrorMessage ?? "",
    state.indexHealth.lastRecoveredAt ?? "",
    announcementSignature,
    (state.accountPriorityIds ?? []).join(","),
    accountSignature,
    localUsageSignature,
    JSON.stringify(state.daemon ?? null),
    integrationsSignature,
    JSON.stringify(state.integrationSettings ?? []),
    seamlessRuntimeSignature,
    sharingSignature,
    wakeupSignature
  ].join("||");
}
