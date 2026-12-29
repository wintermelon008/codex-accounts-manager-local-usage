import type { CodexAccountRecord } from "../../core/types";
import { accountUsageInterval } from "../../domain/accountUsageInterval";
import type { DashboardAccountViewModel } from "../../domain/dashboard/types";
import { currentIntervalUsage, findAccountTokenUsageWindow, type AccountTokenUsageSnapshot } from "../../services/localUsageAnalytics";

export function resolveAccountTokenUsage(
  account: CodexAccountRecord,
  snapshot: AccountTokenUsageSnapshot | undefined,
  nowMs = Date.now()
): DashboardAccountViewModel["tokenUsage"] {
  if (!snapshot) {
    return undefined;
  }

  if (account.credentialSync) {
    const current = accountUsageInterval(account, nowMs);
    if (!current) return undefined;
    // Never re-label a retained aggregate when quota rolled over between scans.
    const usage = currentIntervalUsage(snapshot, account.id, current);
    return usage ? { ...usage, calculatedAt: snapshot.calculatedAt, status: "tracking" } : undefined;
  }

  const quota = account.quotaSummary;
  const quotaWindows: Array<{ window: "hourly" | "weekly"; resetAt: number; windowMinutes?: number }> = [];
  if (quota?.hourlyWindowPresent && quota.hourlyResetTime != null) {
    quotaWindows.push({
      window: "hourly",
      resetAt: quota.hourlyResetTime,
      windowMinutes: quota.hourlyWindowMinutes
    });
  }
  if (quota?.weeklyWindowPresent && quota.weeklyResetTime != null) {
    quotaWindows.push({
      window: "weekly",
      resetAt: quota.weeklyResetTime,
      windowMinutes: quota.weeklyWindowMinutes
    });
  }
  const preferredQuotaWindow = quotaWindows[0];
  if (!preferredQuotaWindow) {
    return undefined;
  }

  // The app-server may expose the active primary limit as a long-term window
  // even when the Manager quota response also has a five-hour window. Try all
  // current account windows so that a weekly observation is not hidden behind
  // the five-hour preference.
  for (const quotaWindow of quotaWindows) {
    const observed = findAccountTokenUsageWindow(
      snapshot,
      account.id,
      quotaWindow.window,
      quotaWindow.resetAt,
      quotaWindow.windowMinutes
    );
    if (observed) {
      return {
        ...observed,
        calculatedAt: snapshot.calculatedAt,
        status: "tracking"
      };
    }
  }

  return {
    window: preferredQuotaWindow.window,
    resetAt: preferredQuotaWindow.resetAt,
    calculatedAt: snapshot.calculatedAt,
    status: snapshot.status === "loading" ? "loading" : "waiting",
    byModel: [],
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0
  };
}

export function resolveAccountLifetimeTokenUsage(
  account: CodexAccountRecord,
  snapshot: AccountTokenUsageSnapshot | undefined
): DashboardAccountViewModel["lifetimeTokenUsage"] {
  return snapshot?.lifetimeByAccount?.[account.id];
}
