import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexAccountRecord } from "../src/core/types";
import {
  AccountConcurrencyTracker,
  accountConcurrencyTracker,
  resolveAccountConcurrencySnapshot,
  ACTIVITY_HOUR_MS,
  recordHourlyActivity
} from "../src/application/accounts/accountConcurrency";

describe("AccountConcurrencyTracker", () => {
  let tracker: AccountConcurrencyTracker;

  beforeEach(() => {
    tracker = new AccountConcurrencyTracker();
    vi.spyOn(Date, "now").mockReturnValue(500_000);
  });

  afterEach(() => {
    accountConcurrencyTracker.reset();
    vi.restoreAllMocks();
  });

  it("keeps the window high-water mark and aggregates token rate by total time", () => {
    tracker.record({ sessionId: "session-1", accountId: "account-a", active: true });
    tracker.record({ sessionId: "session-2", accountId: "account-a", active: true });
    tracker.record({
      sessionId: "session-1",
      accountId: "account-a",
      active: false,
      tokens: 100,
      durationMs: 10_000
    });
    tracker.record({
      sessionId: "session-2",
      accountId: "account-a",
      active: false,
      tokens: 300,
      durationMs: 30_000
    });

    expect(tracker.get("account-a")).toEqual({
      current: 0,
      max: 2,
      totalTokens: 400,
      totalDurationMs: 40_000,
      averageTokenRate: 10
    });
  });

  it("does not count duplicate activity reports twice", () => {
    tracker.record({ sessionId: "session-1", accountId: "account-a", active: true });
    tracker.record({ sessionId: "session-1", accountId: "account-a", active: true });
    tracker.record({
      sessionId: "session-1",
      accountId: "account-a",
      active: false,
      tokens: 50,
      durationMs: 5_000
    });

    expect(tracker.get("account-a")).toMatchObject({ current: 0, max: 1, totalTokens: 50, totalDurationMs: 5_000 });
  });

  it("returns the account that owns a late inactive report", () => {
    tracker.record({ sessionId: "session-1", accountId: "account-a", active: true });

    const result = tracker.record({
      sessionId: "session-1",
      accountId: "account-b",
      active: false,
      tokens: 25,
      durationMs: 2_500
    });

    expect(result).toMatchObject({ changed: true, accountId: "account-a" });
    expect(result.snapshot).toMatchObject({ current: 0, totalTokens: 25, totalDurationMs: 2_500 });
  });

  function sampleAccount(): CodexAccountRecord {
    return {
      id: "test",
      email: "test@example.com",
      isActive: true,
      createdAt: 1,
      updatedAt: 1,
      quotaSummary: {
        hourlyPercentage: 80,
        hourlyWindowPresent: true,
        hourlyResetTime: 1_000,
        hourlyWindowMinutes: 300,
        weeklyPercentage: 100,
        codeReviewPercentage: 100
      }
    };
  }

  function report(
    account: CodexAccountRecord,
    sessionId: string,
    active: boolean,
    tokens?: number,
    durationMs?: number
  ) {
    const activity = { sessionId, accountId: account.id, active, tokens, durationMs };
    const result = tracker.record(activity);
    if (result.changed)
      account.hourlyActivity = recordHourlyActivity(
        account.hourlyActivity,
        result.activity,
        result.activity.observedAt,
        result.snapshot?.current
      );
  }

  it("uses the rolling hour for both metrics regardless of weekly quota and expires peaks while idle", () => {
    const account = sampleAccount();
    account.quotaSummary = {
      ...account.quotaSummary!,
      hourlyWindowPresent: false,
      weeklyWindowPresent: true,
      weeklyWindowMinutes: 10080,
      weeklyResetTime: 2_000_000_000
    };
    const now = Date.parse("2026-12-23T10:20:00Z");
    const start = now - ACTIVITY_HOUR_MS;
    vi.mocked(Date.now).mockReturnValue(start);
    for (const id of ["old-a", "old-b", "old-c"]) {
      report(account, id, true);
      report(account, id, false, 10_000, 5000);
    }
    vi.mocked(Date.now).mockReturnValue(start + 50_000);
    report(account, "a", true);
    vi.mocked(Date.now).mockReturnValue(start + 55_000);
    report(account, "b", true);
    vi.mocked(Date.now).mockReturnValue(start + 60_000);
    report(account, "a", false, 200, 10_000);
    report(account, "b", false, 100, 5000);
    vi.mocked(Date.now).mockReturnValue(now);
    report(account, "c", true);
    report(account, "c", true, 100, 5000);
    const current = { period: "current", window: "hourly", windowMinutes: 60 };
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      max: 2,
      maxConcurrencySource: current,
      totalTokens: 400,
      totalDurationMs: 20_000,
      averageTokenRate: 20,
      averageTokenRateSource: current,
      nextChangeAt: now + 50_000
    });
    vi.mocked(Date.now).mockReturnValue(now + 60_000);
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      max: 1,
      totalTokens: 100,
      totalDurationMs: 5000,
      averageTokenRate: 20,
      averageTokenRateSource: current
    });
    expect(tracker.get(account.id)).toMatchObject({ max: 1, current: 1, totalTokens: 100 });
  });

  it("keeps the previous hourly reading separate when a new hour has no measured tokens", () => {
    const account = sampleAccount();
    report(account, "a", true);
    report(account, "a", false, 80, 1000);
    vi.mocked(Date.now).mockReturnValue(500_000 + ACTIVITY_HOUR_MS + 1);
    const previous = { period: "previous", windowMinutes: 60 };
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      maxConcurrencySource: previous,
      averageTokenRateSource: previous,
      averageTokenRate: 80
    });
    report(account, "b", true);
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      maxConcurrencySource: { period: "current", windowMinutes: 60 },
      averageTokenRateSource: previous
    });
    report(account, "b", true, 40, 2000);
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      totalTokens: 40,
      totalDurationMs: 2000,
      averageTokenRate: 20,
      averageTokenRateSource: { period: "current" }
    });
  });

  it("does not reset the rolling hour when the quota changes or disappears", () => {
    const account = sampleAccount();
    report(account, "a", true);
    report(account, "a", false, 10, 1000);
    account.quotaSummary!.hourlyResetTime = 19_000;
    report(account, "b", true);
    report(account, "b", false, 5_000, 0);
    account.quotaSummary = undefined;
    report(account, "c", true);
    report(account, "c", false, 200, 2000);
    report(account, "c", false, 200, 2000);
    expect(resolveAccountConcurrencySnapshot(structuredClone(account))).toMatchObject({
      totalTokens: 210,
      totalDurationMs: 3000,
      averageTokenRate: 70,
      averageTokenRateSource: { period: "current", windowMinutes: 60 }
    });
  });

  it("shows the first usage during a turn, then settles concurrent turns without double counting", () => {
    const account = sampleAccount();
    report(account, "a", true);
    report(account, "a", true, 120, 3_000);
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      max: 1,
      averageTokenRate: 40,
      totalTokens: 120,
      totalDurationMs: 3_000,
      averageTokenRateSource: { period: "current" }
    });
    report(account, "b", true);
    report(account, "b", true, 80, 1_000);
    report(account, "a", true, 120, 3_000);
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      max: 2,
      averageTokenRate: 50,
      totalTokens: 200,
      totalDurationMs: 4_000
    });
    report(account, "a", true, 300, 6_000);
    report(account, "a", false, 300, 8_000);
    report(account, "b", false, 100, 2_000);
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      max: 2,
      averageTokenRate: 40,
      totalTokens: 400,
      totalDurationMs: 10_000
    });
    expect(account.hourlyActivity).toHaveLength(2);
    expect(tracker.get(account.id)).toMatchObject({ current: 0, averageTokenRate: 40 });
  });

  it("clips both elapsed time and token increments when a running turn crosses the left edge", () => {
    const account = sampleAccount();
    const start = 500_000;
    report(account, "a", true);
    vi.mocked(Date.now).mockReturnValue(start + 10_000);
    report(account, "a", true, 1000, 10_000);
    vi.mocked(Date.now).mockReturnValue(start + ACTIVITY_HOUR_MS + 10_000);
    report(account, "a", true, 8200, ACTIVITY_HOUR_MS + 10_000);
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      max: 1,
      totalTokens: 7200,
      totalDurationMs: ACTIVITY_HOUR_MS,
      averageTokenRate: 2
    });
    vi.mocked(Date.now).mockReturnValue(start + ACTIVITY_HOUR_MS + 15_000);
    report(account, "a", false, 8200, ACTIVITY_HOUR_MS + 15_000);
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      max: 1,
      totalTokens: 7200,
      totalDurationMs: ACTIVITY_HOUR_MS,
      averageTokenRate: 2
    });
  });

  it("does not replay an old cumulative count after an idle turn ages out", () => {
    const account = sampleAccount();
    report(account, "idle", true, 1000, 10_000);
    vi.mocked(Date.now).mockReturnValue(500_000 + ACTIVITY_HOUR_MS + 10_000);
    report(account, "busy", true, 100, 5_000);
    report(account, "idle", true, 1020, ACTIVITY_HOUR_MS + 20_000);
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      max: 2,
      totalTokens: 120,
      totalDurationMs: ACTIVITY_HOUR_MS + 5000
    });
    expect(tracker.get(account.id)).toMatchObject({ current: 2, totalTokens: 120 });
  });

  it("does not label legacy quota aggregates as hourly readings or leak live activity to another account", () => {
    const account = {
      ...sampleAccount(),
      concurrencyWindows: [
        {
          window: "weekly",
          windowMinutes: 10080,
          resetAt: 1000,
          maxConcurrency: 9,
          totalTokens: 8888,
          totalDurationMs: 20_000
        }
      ]
    };
    expect(resolveAccountConcurrencySnapshot(account)).toBeUndefined();
    accountConcurrencyTracker.record({ sessionId: "a", accountId: account.id, active: true });
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({
      max: 1,
      maxConcurrencySource: { period: "current", windowMinutes: 60 }
    });
    expect(resolveAccountConcurrencySnapshot({ ...account, id: "other" })).toBeUndefined();
  });

  it("keeps sequential turns separate when precise durations cross a rounded timestamp", () => {
    const account = sampleAccount();
    report(account, "a", true);
    vi.mocked(Date.now).mockReturnValue(500_001);
    report(account, "a", false, 30, 1.25);
    report(account, "b", true);
    vi.mocked(Date.now).mockReturnValue(500_002);
    report(account, "b", false, 20, 1.25);
    expect(resolveAccountConcurrencySnapshot(account)).toMatchObject({ max: 1, totalDurationMs: 2.5, totalTokens: 50 });
    expect(tracker.get(account.id)?.max).toBe(1);
  });

  it("deduplicates a turn across sources and counts distinct overlapping sessions", () => {
    const account = sampleAccount();
    vi.mocked(Date.now).mockReturnValue(498_000);
    report(account, "a", true);
    vi.mocked(Date.now).mockReturnValue(500_000);
    report(account, "a", false, 60, 2_000);
    const scanned = structuredClone(account.hourlyActivity!);
    scanned.push({ id: "b", session: "b", start: 495_000, end: 499_000, totalTokens: 30, samples: [[499_000, 30]] });
    expect(resolveAccountConcurrencySnapshot(account, scanned)).toMatchObject({
      max: 2,
      totalTokens: 90,
      totalDurationMs: 6_000,
      averageTokenRate: 15
    });
  });
});
