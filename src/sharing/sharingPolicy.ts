import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CodexAccountRecord } from "../core/types";
import { accountUsageInterval, type AccountUsageInterval } from "../domain/accountUsageInterval";
import type { AccountUsagePackageEntry } from "./types";
import { ACCOUNT_USAGE_RESET_DRIFT_TOLERANCE_SECONDS } from "../utils/quotaWindows";

export const VERSION_GRACE_MS = 24 * 60 * 60 * 1_000;
export type StopReason = "outdated" | "unknownExpired" | "cycleMismatch";
export type SharingAccess = {
  missingSince?: number;
  peerVersion?: string;
  checkedRevision?: number;
  recheck?: Array<{ id: string; resetAt: number; window: AccountUsageInterval["window"] }>;
  removed?: string[];
  stop?: StopReason;
};

function release(version: unknown) {
  if (typeof version !== "string") return undefined;
  const match = /^(\d{1,6}\.\d{1,6}\.\d{1,6})-l([1-9]\d{0,8})$/u.exec(version);
  return match ? { base: match[1], number: Number(match[2]) } : undefined;
}

export function reportedVersion(value: unknown): string {
  return typeof value === "string" && release(value) ? value : "";
}

export function canResumeVersion(local: string, reply: unknown, prior?: string): boolean {
  const primary = release(local);
  const peer = release(reply);
  const stopped = release(prior);
  if (!primary || !peer || primary.base !== peer.base) return false;
  if (prior !== undefined && (!stopped || stopped.base !== peer.base || peer.number <= stopped.number)) return false;
  return primary.number - peer.number < 3;
}

/** A managed Linux installation only contains out/ and its runtime manifest. */
export function installedManagerVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8")) as { version?: string };
    if (reportedVersion(manifest.version)) return manifest.version!;
  } catch { /* Managed daemon. */ }
  try {
    const manifest = JSON.parse(readFileSync(join(__dirname, "../runtime/daemon-package.json"), "utf8")) as { build?: string };
    return reportedVersion(manifest.build?.split(/-(?=\d{8}T)/u)[0]);
  } catch {
    return "";
  }
}

export function versionStopReason(local: string, access: SharingAccess, now: number): StopReason | undefined {
  if (access.missingSince !== undefined && now >= access.missingSince + VERSION_GRACE_MS) return "unknownExpired";
  const primary = release(local);
  const peer = release(access.peerVersion);
  return primary && peer && peer.base === primary.base && primary.number - peer.number >= 3 ? "outdated" : undefined;
}

export function isQuotaInterval(value: unknown): value is AccountUsageInterval {
  if (!value || typeof value !== "object") return false;
  const interval = value as AccountUsageInterval;
  return (interval.window === "weekly" || interval.window === "hourly") &&
    Number.isSafeInteger(interval.startAt) && Number.isSafeInteger(interval.resetAt) &&
    interval.startAt > 0 && interval.startAt < interval.resetAt;
}

export function comparisonInterval(
  account: CodexAccountRecord, entry: AccountUsagePackageEntry, now: number
): AccountUsageInterval | undefined {
  const current = accountUsageInterval(account, now);
  const legacyWindow = !entry.quotaInterval && entry.tokenUsage?.window;
  if (!current || !legacyWindow || current.window === legacyWindow || !account.quotaSummary) return current;
  // Legacy clients may report the weekly meter when there are no hourly
  // observations. Compare it only with the corresponding local meter.
  return accountUsageInterval({
    ...account,
    quotaSummary: { ...account.quotaSummary, [current.window + "WindowPresent"]: false }
  }, now);
}

export function sameCycle(
  first: Pick<AccountUsageInterval, "window" | "resetAt">,
  second: Pick<AccountUsageInterval, "window" | "resetAt">
): boolean {
  return first.window === second.window &&
    Math.abs(first.resetAt - second.resetAt) <= ACCOUNT_USAGE_RESET_DRIFT_TOLERANCE_SECONDS;
}

/** Only live reports can establish a mismatch. Neither a late pre-reset reply
 * nor the absence of a quota measurement is evidence against the device. */
export function cycleDisagrees(
  local: AccountUsageInterval | undefined, entry: AccountUsagePackageEntry, at: number | undefined, now: number
): boolean {
  if (!local || entry.quotaUnavailable || !at || at < local.startAt * 1000 || at > now + 60_000 ||
      now - at > 30 * 60_000) return false;
  const remote = entry.quotaInterval ?? entry.tokenUsage;
  if (!remote || (!entry.quotaInterval && entry.tokenUsage?.status !== "tracking")) return false;
  return !sameCycle(local, remote) ||
    (remote.startAt != null && Math.abs(remote.startAt - local.startAt) > ACCOUNT_USAGE_RESET_DRIFT_TOLERANCE_SECONDS);
}
