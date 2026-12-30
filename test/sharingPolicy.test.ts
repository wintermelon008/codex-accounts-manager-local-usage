import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { CodexAccountRecord } from "../src/core/types";
import type { AccountUsagePackageEntry } from "../src/sharing/types";
import {
  comparisonInterval, cycleDisagrees, installedManagerVersion, isQuotaInterval,
  reportedVersion, sameCycle, versionStopReason, VERSION_GRACE_MS
} from "../src/sharing/sharingPolicy";

describe("shared account access", () => {
  it("reads the running release, compares numeric suffixes and keeps an exact 24 hour deadline", () => {
    const version = JSON.parse(readFileSync("package.json", "utf8")).version;
    expect(installedManagerVersion()).toBe(version);
    expect(reportedVersion("0.1.22-l4-dev")).toBe("");
    expect(reportedVersion("")).toBe("");
    expect(versionStopReason("0.1.22-l10", { peerVersion: "0.1.22-l7" }, 10)).toBe("outdated");
    expect(versionStopReason("0.1.22-l10", { peerVersion: "0.1.22-l8" }, 10)).toBeUndefined();
    expect(versionStopReason("0.1.22-l5", { peerVersion: "0.1.22-l10" }, 10)).toBeUndefined();
    expect(versionStopReason("0.1.22-l5", {}, 1e12)).toBeUndefined();
    const start = 1000;
    expect(VERSION_GRACE_MS).toBe(86_400_000);
    expect(versionStopReason(version, { missingSince: start }, start + VERSION_GRACE_MS - 1)).toBeUndefined();
    expect(versionStopReason(version, { missingSince: start }, start + VERSION_GRACE_MS)).toBe("unknownExpired");
  });

  const now = Date.parse("2026-12-30T06:00:00Z");
  const end = now / 1000 + 3600;
  const current = { window: "weekly" as const, startAt: end - 604800, resetAt: end };
  const previous = { ...current, startAt: current.startAt - 604800, resetAt: current.startAt };
  const entry = { accountId: "account", quotaInterval: previous };
  it("ignores late reports, network failures, invalid cycles and countdown drift", () => {
    expect(isQuotaInterval(current)).toBe(true);
    expect(isQuotaInterval({ ...current, startAt: end })).toBe(false);
    expect(cycleDisagrees(current, entry, now, now)).toBe(true);
    expect(cycleDisagrees(current, entry, current.startAt * 1000 - 1, now)).toBe(false);
    expect(cycleDisagrees(current, entry, now - 31 * 60_000, now)).toBe(false);
    expect(cycleDisagrees(current, { ...entry, quotaUnavailable: true }, now, now)).toBe(false);
    expect(cycleDisagrees(undefined, entry, now, now)).toBe(false);
    expect(cycleDisagrees(current, { accountId: "account" }, now, now)).toBe(false);
    expect(sameCycle(current, { ...current, resetAt: end + 1 })).toBe(true);
    expect(sameCycle(current, previous)).toBe(false);
  });

  it("checks an older client's weekly fallback against the weekly meter, even when a short meter is active", () => {
    const account = { quotaSummary: {
      hourlyWindowPresent: true, hourlyResetTime: end, hourlyWindowMinutes: 300,
      weeklyWindowPresent: true, weeklyResetTime: end, weeklyWindowMinutes: 10080
    } } as CodexAccountRecord;
    const legacy = { accountId: "account", tokenUsage: { ...current, status: "tracking" } } as AccountUsagePackageEntry;
    expect(comparisonInterval(account, legacy, now)).toEqual(current);
    expect(cycleDisagrees(comparisonInterval(account, legacy, now), legacy, now, now)).toBe(false);
  });
});
