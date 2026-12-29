import type { CodexAccountRecord } from "../core/types";

/** Service quota boundaries are Unix seconds. Usage observations are milliseconds. */
export type AccountUsageInterval = {
  window: "hourly" | "weekly";
  startAt: number;
  resetAt: number;
};

export function accountUsageInterval(
  account: Pick<CodexAccountRecord, "quotaSummary" | "credentialSync">,
  nowMs: number
): AccountUsageInterval | undefined {
  const quota = account.quotaSummary;
  if (!quota || account.credentialSync?.quotaCheckFailed) return undefined;
  for (const window of ["hourly", "weekly"] as const) {
    const present = window === "hourly" ? quota.hourlyWindowPresent : quota.weeklyWindowPresent;
    const resetAt = window === "hourly" ? quota.hourlyResetTime : quota.weeklyResetTime;
    const minutes = window === "hourly" ? quota.hourlyWindowMinutes : quota.weeklyWindowMinutes;
    if (!present || !resetAt || !minutes || !Number.isSafeInteger(resetAt) || !Number.isFinite(minutes) || minutes <= 0) {
      continue;
    }
    const startAt = resetAt - minutes * 60;
    if (startAt > 0 && startAt * 1000 <= nowMs && nowMs < resetAt * 1000) {
      return { window, startAt, resetAt };
    }
  }
  return undefined;
}
