import { followerHome, registerFollowerRouter, SHARED_HOME_MARKER } from "../src/codex/followerHome";
import { appendFile, mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAccountConcurrencySnapshot } from "../src/application/accounts/accountConcurrency";
import { deriveLocalUsageRange, estimateStandardApiCost } from "../webview-src/dashboard/localUsageInsights";
import type { DashboardLocalUsageViewModel } from "../src/domain/dashboard/types";
import {
  ACCOUNT_TOKEN_USAGE_CACHE_FILE_NAME,
  LOCAL_USAGE_CACHE_FILE_NAME,
  LOCAL_USAGE_CACHE_TTL_MS,
  LOCAL_USAGE_SCAN_LEASE_FILE_NAME,
  LocalUsageAnalyticsService,
  findAccountTokenUsageWindow,
  isSnapshotFresh,
  readCachedAccountTokenUsage,
  restoreHistoricalDays,
  scanLocalUsageAndAccountTokenUsage,
  scanLocalUsageSessions
} from "../src/services/localUsageAnalytics";
import type {
  AccountTokenUsageSnapshot,
  AccountTokenUsageWindow,
  LocalUsageCombinedScanner,
  LocalUsageScanner
} from "../src/services/localUsageAnalytics";

const NOW = Date.parse("2026-07-14T12:00:00.000Z");
const TIME_ZONE = "Asia/Shanghai";
const tempDirectories: string[] = [];

afterEach(async () => {
  registerFollowerRouter(undefined);
  vi.restoreAllMocks();
  await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("readCachedAccountTokenUsage", () => {
  it("reads the persisted account snapshot without requiring session files", async () => {
    const root = await createTempDirectory();
    const window = buildTestAccountUsageWindow(1_800_000_000, 42, NOW);
    await writeFile(
      path.join(root, ACCOUNT_TOKEN_USAGE_CACHE_FILE_NAME),
      JSON.stringify({
        schemaVersion: 5,
        snapshot: {
          status: "ready",
          isRefreshing: false,
          calculatedAt: NOW,
          windowsByAccount: { "account-cached": [window] },
          lifetimeWindowsByAccount: { "account-cached": [window] }
        }
      })
    );

    await expect(readCachedAccountTokenUsage(root)).resolves.toMatchObject({
      status: "ready",
      windowsByAccount: { "account-cached": [expect.objectContaining({ totalTokens: 42 })] },
      lifetimeByAccount: { "account-cached": expect.objectContaining({ totalTokens: 42 }) }
    });
  });

  it("drops an invalid quota interval without losing the existing lifetime cache", async () => {
    const root = await createTempDirectory();
    const window = buildTestAccountUsageWindow(NOW / 1_000, 42, NOW);
    await writeFile(path.join(root, ACCOUNT_TOKEN_USAGE_CACHE_FILE_NAME), JSON.stringify({
      schemaVersion: 5,
      snapshot: {
        status: "ready", isRefreshing: false, calculatedAt: NOW, windowsByAccount: { account: [window] },
        exactByAccount: { account: { ...window, startAt: window.resetAt - 18_000 } }
      }
    }));
    const cached = await readCachedAccountTokenUsage(root);
    expect(cached?.exactByAccount).toBeUndefined();
    expect(cached?.lifetimeByAccount?.["account"]?.totalTokens).toBe(42);
  });
});

describe("scanLocalUsageSessions", () => {
  it("refreshes measured progress when a profile without a live bridge appends its first token", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const usageAttributionDirectory = path.join(root, "attribution");
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: root, sessionsPath, usageAttributionDirectory, backgroundRefreshEnabled: false
    });
    const start = Date.now() - 10_000;
    const at = (ms: number) => new Date(start + ms).toISOString();
    await writeUsageAttribution(usageAttributionDirectory, [{ v: 1, t: start, th: "running", a: "owner" }]);
    const file = await writeSession(sessionsPath, "running.jsonl", [
      { type: "session_meta", payload: { id: "running" } },
      { type: "event_msg", timestamp: at(0), payload: { type: "task_started", turn_id: "turn" } }
    ]);
    const changed = vi.fn();
    const watcher = service.watchActivity(changed);
    expect(watcher).toBeDefined();
    const read = async () => resolveAccountConcurrencySnapshot(
      {id: "owner", email: "a@example.com", isActive: true, createdAt: 1, updatedAt: 1},
      (await service.getSnapshots()).accountTokenUsage.hourlyActivityByAccount?.["owner"]
    );
    try {
      const totals = { inputTokens: 75, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 75 };
      const usage = cumulativeTokenCountEvent(at(3000), totals, totals, {
        primary: { resets_at: Math.floor(start / 1000) + 600, window_minutes: 10080 }
      });
      await appendFile(file, JSON.stringify(usage) + "\n");
      await vi.waitFor(async () => {
        expect(await read()).toMatchObject({ maxConcurrencySource: { period: "current", windowMinutes: 60 }, max: 1, totalTokens: 75, totalDurationMs: 3000 });
      }, { timeout: 4000 });
      await appendFile(file, JSON.stringify({
        type: "event_msg", timestamp: at(5000), payload: { type: "task_complete", turn_id: "turn" }
      }) + "\n");
      await vi.waitFor(async () => {
        expect(await read()).toMatchObject({ max: 1, totalTokens: 75, totalDurationMs: 5000 });
      }, { timeout: 4000 });
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      watcher?.dispose();
    }
  }, 10_000);

  it("includes open turns through the latest token update and skips ambiguous or duplicate turns", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const usageAttributionDirectory = path.join(root, "attribution");
    const start = NOW - 60_000;
    const at = (s: number) => new Date(start + s * 1_000).toISOString();
    const resetAt = Math.floor(NOW / 1_000) + 600;
    const marker = (id: string, s: number, type: string) => ({
      type: "event_msg", timestamp: at(s), payload: { type, turn_id: id }
    });
    const usage = (s: number, tokens: number) => {
      const totals = { totalTokens: tokens, inputTokens: tokens, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0 };
      return cumulativeTokenCountEvent(at(s), totals, totals, { primary: { resets_at: resetAt, window_minutes: 300 } });
    };
    const records = (id: string, from: number, to: number, tokens: number) => [
      { type: "session_meta", payload: { id } },
      marker(id, from, "task_started"),
      usage(from + 1, tokens),
      marker(id, to, "task_complete")
    ];
    await writeSession(sessionsPath, "a.jsonl", records("a", 0, 10, 100));
    await writeSession(sessionsPath, "b.jsonl", records("b", 5, 15, 200));
    await writeSession(sessionsPath, "c.jsonl", records("c", 10, 30, 50));
    await writeSession(sessionsPath, "copy.jsonl", records("a", 0, 10, 100));
    await writeSession(sessionsPath, "other.jsonl", records("other", 0, 30, 300));
    await writeSession(sessionsPath, "partial.jsonl", records("partial", 0, 45, 600).slice(0, -1));
    await writeSession(sessionsPath, "mixed.jsonl", [
      ...records("mixed", 0, 30, 400).slice(0, -1), usage(20, 800), marker("mixed", 30, "task_complete")
    ]);
    await writeUsageAttribution(usageAttributionDirectory, [
      ...["a", "b", "c", "mixed", "partial"].map((th) => ({ v: 1, t: start, th, a: "first" })),
      { v: 1, t: start, th: "other", a: "second" },
      { v: 1, t: start + 10_000, th: "mixed", a: "second" }
    ]);
    const result = await scanLocalUsageAndAccountTokenUsage({
      sessionsPath, usageAttributionDirectory, periodDays: 1, timeZone: TIME_ZONE, now: NOW
    });
    const read = (id: string) => resolveAccountConcurrencySnapshot(
      { id, email: "a@example.com", isActive: true, createdAt: 1, updatedAt: 1 },
      result.accountTokenUsage.hourlyActivityByAccount?.[id], NOW
    );
    expect(read("first")).toMatchObject({
      max: 2, totalTokens: 950, totalDurationMs: 41_000, averageTokenRateSource: { period: "current", windowMinutes: 60 }
    });
    expect(read("second")).toMatchObject({ max: 1, totalTokens: 300, totalDurationMs: 30_000 });
  });

  it("attributes incremental token events to the most recent session model", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    await writeSession(sessionsPath, "2026/07/14/rollout.jsonl", [
      { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      {
        type: "event_msg",
        timestamp: "2026-07-13T00:10:00.000Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 10,
              output_tokens: 40,
              reasoning_output_tokens: 8,
              total_tokens: 140
            },
            total_token_usage: { total_tokens: 140 }
          }
        }
      },
      { type: "turn_context", payload: { model: "gpt-5.6-luna" } },
      {
        type: "event_msg",
        timestamp: "2026-07-14T01:10:00.000Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 50,
              cached_input_tokens: 5,
              output_tokens: 20,
              reasoning_output_tokens: 3,
              total_tokens: 70
            },
            total_token_usage: { total_tokens: 210 }
          }
        }
      }
    ]);

    const result = await scanLocalUsageSessions({
      sessionsPath,
      periodDays: 3,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.status).toBe("ready");
    expect(result.eventCount).toBe(2);
    expect(result.sourceFileCount).toBe(1);
    expect(result.total).toMatchObject({
      inputTokens: 150,
      cachedInputTokens: 15,
      outputTokens: 60,
      reasoningOutputTokens: 11,
      totalTokens: 210
    });
    expect(result.byModel).toEqual([
      expect.objectContaining({ model: "gpt-5.6-sol", totalTokens: 140 }),
      expect.objectContaining({ model: "gpt-5.6-luna", totalTokens: 70 })
    ]);
    expect(result.byDay.find((day) => day.date === "2026-07-13")?.totalTokens).toBe(140);
    expect(result.byDay.find((day) => day.date === "2026-07-14")?.totalTokens).toBe(70);
    expect(result.byDay.find((day) => day.date === "2026-07-13")?.eventCount).toBe(1);
    expect(result.byDay.find((day) => day.date === "2026-07-14")?.eventCount).toBe(1);
    expect(result.byDayAndModel).toEqual([
      expect.objectContaining({ date: "2026-07-13", model: "gpt-5.6-sol", totalTokens: 140 }),
      expect.objectContaining({ date: "2026-07-14", model: "gpt-5.6-luna", totalTokens: 70 })
    ]);
  });

  it("includes archived sibling sessions and de-duplicates a session visible in both roots", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const archivedPath = path.join(root, "archived_sessions");
    await writeSession(sessionsPath, "2026/07/14/active.jsonl", [
      { type: "turn_context", payload: { model: "active-model" } },
      tokenCountEvent("2026-07-14T01:00:00.000Z", 10)
    ]);
    await writeSession(archivedPath, "2026/07/14/archived.jsonl", [
      { type: "turn_context", payload: { model: "archived-model" } },
      tokenCountEvent("2026-07-14T02:00:00.000Z", 20)
    ]);
    const duplicate = [
      { type: "turn_context", payload: { model: "duplicate-model" } },
      tokenCountEvent("2026-07-14T03:00:00.000Z", 30)
    ];
    await writeSession(sessionsPath, "2026/07/14/duplicate.jsonl", duplicate);
    await writeSession(archivedPath, "2026/07/14/duplicate.jsonl", duplicate);

    const result = await scanLocalUsageSessions({
      sessionsPath,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.sourceFileCount).toBe(3);
    expect(result.eventCount).toBe(3);
    expect(result.total.totalTokens).toBe(60);
    expect(result.byModel).toEqual([
      expect.objectContaining({ model: "duplicate-model", totalTokens: 30 }),
      expect.objectContaining({ model: "archived-model", totalTokens: 20 }),
      expect.objectContaining({ model: "active-model", totalTokens: 10 })
    ]);
  });

  it("scans archived sessions when the active sessions root is absent", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    await writeSession(path.join(root, "archived_sessions"), "2026/07/14/archived-only.jsonl", [
      { type: "turn_context", payload: { model: "archived-model" } },
      tokenCountEvent("2026-07-14T01:00:00.000Z", 20)
    ]);

    const result = await scanLocalUsageSessions({
      sessionsPath,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.sourceFileCount).toBe(1);
    expect(result.eventCount).toBe(1);
    expect(result.total.totalTokens).toBe(20);
  });

  it("assigns recent usage to local three-hour boundaries and preserves model buckets", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    await writeSession(sessionsPath, "2026/07/14/three-hour.jsonl", [
      { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      tokenCountEvent("2026-07-14T09:59:00.000Z", 10),
      { type: "turn_context", payload: { model: "gpt-5.6-luna" } },
      tokenCountEvent("2026-07-14T10:00:00.000Z", 20),
      tokenCountEvent("2026-07-14T12:00:00.000Z", 30)
    ]);

    const result = await scanLocalUsageSessions({
      sessionsPath,
      periodDays: 4,
      shortPeriodDays: 4,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.by3Hour).toHaveLength(31);
    expect(result.by3Hour.find((row) => row.startAt === Date.parse("2026-07-14T07:00:00.000Z"))).toMatchObject({
      eventCount: 1,
      totalTokens: 10
    });
    expect(result.by3Hour.find((row) => row.startAt === Date.parse("2026-07-14T10:00:00.000Z"))).toMatchObject({
      eventCount: 2,
      totalTokens: 50
    });
    expect(result.by3HourAndModel).toEqual([
      expect.objectContaining({
        startAt: Date.parse("2026-07-14T07:00:00.000Z"),
        model: "gpt-5.6-sol",
        totalTokens: 10
      }),
      expect.objectContaining({
        startAt: Date.parse("2026-07-14T10:00:00.000Z"),
        model: "gpt-5.6-luna",
        totalTokens: 50
      })
    ]);
  });

  it("keeps the short-range start at local midnight across a DST transition", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const now = Date.parse("2026-03-09T16:00:00.000Z");
    await writeSession(sessionsPath, "2026/03/09/dst.jsonl", [
      { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      tokenCountEvent("2026-03-06T04:30:00.000Z", 10),
      tokenCountEvent("2026-03-06T05:00:00.000Z", 20),
      tokenCountEvent("2026-03-09T15:00:00.000Z", 30)
    ]);

    const result = await scanLocalUsageSessions({
      sessionsPath,
      periodDays: 1,
      shortPeriodDays: 4,
      timeZone: "America/New_York",
      now
    });

    expect(result.eventCount).toBe(1);
    expect(result.total.totalTokens).toBe(30);
    expect(result.by3Hour.find((row) => row.startAt === Date.parse("2026-03-06T05:00:00.000Z"))).toMatchObject({
      eventCount: 1,
      totalTokens: 20
    });
  });

  it("uses cumulative high-water deltas, deduplicates repeats, and rebases after a counter reset", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    await writeSession(sessionsPath, "2026/07/14/root.jsonl", [
      { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      cumulativeTokenCountEvent("2026-07-13T01:00:00.000Z", {
        inputTokens: 80,
        cachedInputTokens: 60,
        outputTokens: 20,
        reasoningOutputTokens: 5,
        totalTokens: 100
      }),
      cumulativeTokenCountEvent("2026-07-14T01:00:00.000Z", {
        inputTokens: 80,
        cachedInputTokens: 60,
        outputTokens: 20,
        reasoningOutputTokens: 5,
        totalTokens: 100
      }),
      cumulativeTokenCountEvent("2026-07-14T01:01:00.000Z", {
        inputTokens: 72,
        cachedInputTokens: 54,
        outputTokens: 18,
        reasoningOutputTokens: 4,
        totalTokens: 90
      }),
      cumulativeTokenCountEvent(
        "2026-07-14T01:02:00.000Z",
        {
          inputTokens: 120,
          cachedInputTokens: 90,
          outputTokens: 30,
          reasoningOutputTokens: 7,
          totalTokens: 150
        },
        {
          inputTokens: 40,
          cachedInputTokens: 30,
          outputTokens: 10,
          reasoningOutputTokens: 2,
          totalTokens: 50
        }
      ),
      cumulativeTokenCountEvent(
        "2026-07-14T01:03:00.000Z",
        {
          inputTokens: 120,
          cachedInputTokens: 90,
          outputTokens: 30,
          reasoningOutputTokens: 7,
          totalTokens: 150
        },
        {
          inputTokens: 40,
          cachedInputTokens: 30,
          outputTokens: 10,
          reasoningOutputTokens: 2,
          totalTokens: 50
        }
      ),
      cumulativeTokenCountEvent(
        "2026-07-14T12:00:01.000Z",
        {
          inputTokens: 160,
          cachedInputTokens: 120,
          outputTokens: 40,
          reasoningOutputTokens: 9,
          totalTokens: 200
        },
        {
          inputTokens: 40,
          cachedInputTokens: 30,
          outputTokens: 10,
          reasoningOutputTokens: 2,
          totalTokens: 50
        }
      )
    ]);

    const result = await scanLocalUsageSessions({
      sessionsPath,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.eventCount).toBe(2);
    expect(result.total).toEqual({
      inputTokens: 120,
      cachedInputTokens: 90,
      outputTokens: 30,
      reasoningOutputTokens: 7,
      totalTokens: 150
    });
  });

  it("expires the current-day aggregate at the next local midnight", async () => {
    const root = await createTempDirectory();
    const beforeMidnight = Date.parse("2026-07-14T15:59:00.000Z");
    const result = await scanLocalUsageSessions({
      sessionsPath: path.join(root, "sessions"),
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: beforeMidnight
    });

    const midnight = Date.parse("2026-07-14T16:00:00.000Z");
    expect(result.nextRefreshAt).toBe(midnight);
    expect(isSnapshotFresh(result, midnight - 1)).toBe(true);
    expect(isSnapshotFresh(result, midnight)).toBe(false);
  });

  it("does not count inherited history copied into a spawned subagent rollout", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    await writeSession(sessionsPath, "2026/07/14/subagent.jsonl", [
      {
        type: "session_meta",
        timestamp: "2026-07-14T01:00:00.000Z",
        payload: {
          id: "child-thread",
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: "parent-thread",
                depth: 1
              }
            }
          }
        }
      },
      {
        type: "session_meta",
        timestamp: "2026-07-14T01:00:00.001Z",
        payload: { id: "parent-thread", source: "vscode" }
      },
      { type: "turn_context", payload: { model: "parent-model" } },
      { type: "inter_agent_communication_metadata", payload: { trigger_turn: false } },
      cumulativeTokenCountEvent("2026-07-14T01:00:00.010Z", {
        inputTokens: 80,
        cachedInputTokens: 60,
        outputTokens: 20,
        reasoningOutputTokens: 5,
        totalTokens: 100
      }),
      cumulativeTokenCountEvent("2026-07-14T01:00:00.020Z", {
        inputTokens: 120,
        cachedInputTokens: 90,
        outputTokens: 30,
        reasoningOutputTokens: 7,
        totalTokens: 150
      }),
      { type: "turn_context", payload: { model: "child-model" } },
      { type: "inter_agent_communication_metadata", payload: { trigger_turn: true } },
      cumulativeTokenCountEvent(
        "2026-07-14T01:01:00.000Z",
        {
          inputTokens: 145,
          cachedInputTokens: 110,
          outputTokens: 35,
          reasoningOutputTokens: 9,
          totalTokens: 180
        },
        {
          inputTokens: 25,
          cachedInputTokens: 20,
          outputTokens: 5,
          reasoningOutputTokens: 2,
          totalTokens: 30
        }
      ),
      cumulativeTokenCountEvent(
        "2026-07-14T01:02:00.000Z",
        {
          inputTokens: 175,
          cachedInputTokens: 135,
          outputTokens: 45,
          reasoningOutputTokens: 11,
          totalTokens: 220
        },
        {
          inputTokens: 30,
          cachedInputTokens: 25,
          outputTokens: 10,
          reasoningOutputTokens: 2,
          totalTokens: 40
        }
      )
    ]);

    const result = await scanLocalUsageSessions({
      sessionsPath,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.eventCount).toBe(2);
    expect(result.sourceFileCount).toBe(1);
    expect(result.total).toEqual({
      inputTokens: 55,
      cachedInputTokens: 45,
      outputTokens: 15,
      reasoningOutputTokens: 4,
      totalTokens: 70
    });
    expect(result.byModel).toEqual([expect.objectContaining({ model: "child-model", totalTokens: 70 })]);
  });

  it("counts an unmarked spawned subagent after its own task boundary and attributes it", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const attributionDirectory = path.join(root, "usage-attribution");
    const rateLimits = {
      primary: { resets_at: 1_800_000_000 },
      secondary: { resets_at: 1_800_604_800 }
    };
    await writeSession(sessionsPath, "2026/07/14/unmarked-subagent.jsonl", [
      {
        type: "session_meta",
        payload: {
          id: "child-thread",
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: "parent-thread",
                depth: 1
              }
            }
          }
        }
      },
      { type: "event_msg", payload: { type: "task_started" } },
      cumulativeTokenCountEvent(
        "2026-07-14T00:00:10.000Z",
        {
          inputTokens: 80,
          cachedInputTokens: 60,
          outputTokens: 20,
          reasoningOutputTokens: 5,
          totalTokens: 100
        },
        undefined,
        rateLimits
      ),
      { type: "turn_context", payload: { model: "child-model" } },
      cumulativeTokenCountEvent(
        "2026-07-14T01:00:00.000Z",
        {
          inputTokens: 110,
          cachedInputTokens: 80,
          outputTokens: 30,
          reasoningOutputTokens: 7,
          totalTokens: 140
        },
        {
          inputTokens: 30,
          cachedInputTokens: 20,
          outputTokens: 10,
          reasoningOutputTokens: 2,
          totalTokens: 40
        },
        rateLimits
      ),
      cumulativeTokenCountEvent(
        "2026-07-14T02:00:00.000Z",
        {
          inputTokens: 140,
          cachedInputTokens: 105,
          outputTokens: 40,
          reasoningOutputTokens: 9,
          totalTokens: 180
        },
        {
          inputTokens: 30,
          cachedInputTokens: 25,
          outputTokens: 10,
          reasoningOutputTokens: 2,
          totalTokens: 40
        },
        rateLimits
      )
    ]);
    await writeUsageAttribution(attributionDirectory, [
      { v: 1, t: Date.parse("2026-07-14T00:00:00.000Z"), th: "child-thread", a: "local-account" }
    ]);

    const result = await scanLocalUsageAndAccountTokenUsage({
      sessionsPath,
      usageAttributionDirectory: attributionDirectory,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.localUsage.total).toEqual({
      inputTokens: 60,
      cachedInputTokens: 45,
      outputTokens: 20,
      reasoningOutputTokens: 4,
      totalTokens: 80
    });
    expect(
      findAccountTokenUsageWindow(result.accountTokenUsage, "local-account", "hourly", 1_800_000_000)
    ).toMatchObject({
      totalTokens: 80,
      byModel: [expect.objectContaining({ model: "child-model", totalTokens: 80 })]
    });
  });

  it("counts a fresh spawned subagent rollout when the trigger metadata is absent", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    await writeSession(sessionsPath, "2026/07/14/fresh-subagent.jsonl", [
      {
        type: "session_meta",
        timestamp: "2026-07-14T01:00:00.000Z",
        payload: {
          id: "child-thread",
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: "parent-thread",
                depth: 1
              }
            }
          }
        }
      },
      { type: "session_meta", timestamp: "2026-07-14T01:00:00.001Z", payload: { id: "parent-thread" } },
      { type: "turn_context", payload: { model: "child-model" } },
      cumulativeTokenCountEvent("2026-07-14T01:00:00.200Z", {
        inputTokens: 80,
        cachedInputTokens: 60,
        outputTokens: 20,
        reasoningOutputTokens: 5,
        totalTokens: 100
      }),
      cumulativeTokenCountEvent("2026-07-14T01:00:00.800Z", {
        inputTokens: 120,
        cachedInputTokens: 90,
        outputTokens: 30,
        reasoningOutputTokens: 7,
        totalTokens: 150
      })
    ]);

    const result = await scanLocalUsageSessions({
      sessionsPath,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.eventCount).toBe(2);
    expect(result.total).toEqual({
      inputTokens: 120,
      cachedInputTokens: 90,
      outputTokens: 30,
      reasoningOutputTokens: 7,
      totalTokens: 150
    });
    expect(result.byModel).toEqual([expect.objectContaining({ model: "child-model", totalTokens: 150 })]);
  });

  it("drops a dense copied startup prefix when a spawned rollout has no trigger metadata", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const startupRecords = Array.from({ length: 16 }, (_, index) => {
      const inputTokens = (index + 1) * 10;
      const outputTokens = (index + 1) * 2;
      return cumulativeTokenCountEvent(new Date(Date.parse("2026-07-14T01:00:00.100Z") + index * 25).toISOString(), {
        inputTokens,
        cachedInputTokens: inputTokens - 2,
        outputTokens,
        reasoningOutputTokens: 1,
        totalTokens: inputTokens + outputTokens
      });
    });
    await writeSession(sessionsPath, "2026/07/14/copied-subagent.jsonl", [
      {
        type: "session_meta",
        timestamp: "2026-07-14T01:00:00.000Z",
        payload: {
          id: "child-thread",
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: "parent-thread",
                depth: 1
              }
            }
          }
        }
      },
      { type: "session_meta", timestamp: "2026-07-14T01:00:00.001Z", payload: { id: "parent-thread" } },
      { type: "turn_context", payload: { model: "parent-model" } },
      ...startupRecords,
      { type: "turn_context", payload: { model: "child-model" } },
      cumulativeTokenCountEvent("2026-07-14T01:00:02.000Z", {
        inputTokens: 200,
        cachedInputTokens: 180,
        outputTokens: 40,
        reasoningOutputTokens: 3,
        totalTokens: 240
      })
    ]);

    const result = await scanLocalUsageSessions({
      sessionsPath,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.eventCount).toBe(1);
    expect(result.total).toEqual({
      inputTokens: 40,
      cachedInputTokens: 22,
      outputTokens: 8,
      reasoningOutputTokens: 2,
      totalTokens: 48
    });
    expect(result.byModel).toEqual([expect.objectContaining({ model: "child-model", totalTokens: 48 })]);
  });

  it("attributes a fresh unmarked spawned subagent to its account", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const attributionDirectory = path.join(root, "usage-attribution");
    const rateLimits = {
      primary: { resets_at: 1_800_000_000 },
      secondary: { resets_at: 1_800_604_800 }
    };
    await writeSession(sessionsPath, "2026/07/14/fresh-attributed-subagent.jsonl", [
      {
        type: "session_meta",
        timestamp: "2026-07-14T01:00:00.000Z",
        payload: {
          id: "child-thread",
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: "parent-thread",
                depth: 1
              }
            }
          }
        }
      },
      { type: "turn_context", payload: { model: "child-model" } },
      cumulativeTokenCountEvent(
        "2026-07-14T01:00:00.200Z",
        {
          inputTokens: 80,
          cachedInputTokens: 60,
          outputTokens: 20,
          reasoningOutputTokens: 5,
          totalTokens: 100
        },
        undefined,
        rateLimits
      ),
      cumulativeTokenCountEvent(
        "2026-07-14T01:00:00.800Z",
        {
          inputTokens: 120,
          cachedInputTokens: 90,
          outputTokens: 30,
          reasoningOutputTokens: 7,
          totalTokens: 150
        },
        {
          inputTokens: 40,
          cachedInputTokens: 30,
          outputTokens: 10,
          reasoningOutputTokens: 2,
          totalTokens: 50
        },
        rateLimits
      )
    ]);
    await writeUsageAttribution(attributionDirectory, [
      { v: 1, t: Date.parse("2026-07-14T00:00:00.000Z"), th: "child-thread", a: "local-account" }
    ]);

    const result = await scanLocalUsageAndAccountTokenUsage({
      sessionsPath,
      usageAttributionDirectory: attributionDirectory,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.localUsage.total.totalTokens).toBe(150);
    expect(
      findAccountTokenUsageWindow(result.accountTokenUsage, "local-account", "hourly", 1_800_000_000)
    ).toMatchObject({
      totalTokens: 150,
      byModel: [expect.objectContaining({ model: "child-model", totalTokens: 150 })],
      eventCount: 2
    });
  });

  it("skips session files that cannot contain records in the requested period", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const oldFile = await writeSession(sessionsPath, "old.jsonl", [
      { type: "turn_context", payload: { model: "old-model" } },
      tokenCountEvent("2026-07-14T01:00:00.000Z", 900)
    ]);
    await utimes(oldFile, new Date(NOW - 6 * 24 * 60 * 60 * 1000), new Date(NOW - 6 * 24 * 60 * 60 * 1000));
    await writeSession(sessionsPath, "recent.jsonl", [
      { type: "turn_context", payload: { model: "recent-model" } },
      tokenCountEvent("2026-07-14T01:00:00.000Z", 100)
    ]);

    const result = await scanLocalUsageSessions({
      sessionsPath,
      periodDays: 3,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.sourceFileCount).toBe(1);
    expect(result.eventCount).toBe(1);
    expect(result.total.totalTokens).toBe(100);
    expect(result.byModel).toEqual([expect.objectContaining({ model: "recent-model", totalTokens: 100 })]);
  });

  it("parses only records that can affect usage aggregation", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    await writeSession(sessionsPath, "mixed.jsonl", [
      { type: "event_msg", payload: { type: "user_message", message: "large conversation payload" } },
      { type: "response_item", payload: { type: "function_call_output", output: "large tool payload" } },
      { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      tokenCountEvent("2026-07-14T01:00:00.000Z", 100)
    ]);
    const parseSpy = vi.spyOn(JSON, "parse");

    const result = await scanLocalUsageSessions({
      sessionsPath,
      periodDays: 3,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.eventCount).toBe(1);
    expect(parseSpy).toHaveBeenCalledTimes(2);
  });

  it("assigns token deltas to the latest Manager-attributed account and quota window", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const attributionDirectory = path.join(root, "usage-attribution");
    await writeSession(sessionsPath, "2026/07/14/attributed.jsonl", [
      { type: "session_meta", payload: { id: "thread-a", session_id: "thread-a" } },
      { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      cumulativeTokenCountEvent(
        "2026-07-14T01:00:00.000Z",
        {
          inputTokens: 70,
          cachedInputTokens: 20,
          outputTokens: 30,
          reasoningOutputTokens: 4,
          totalTokens: 100
        },
        undefined,
        {
          primary: { resets_at: 1_800_000_000 },
          secondary: { resets_at: 1_800_604_800 }
        }
      ),
      { type: "turn_context", payload: { model: "gpt-5.6-terra" } },
      cumulativeTokenCountEvent(
        "2026-07-14T01:01:00.000Z",
        {
          inputTokens: 105,
          cachedInputTokens: 30,
          outputTokens: 45,
          reasoningOutputTokens: 6,
          totalTokens: 150
        },
        {
          inputTokens: 35,
          cachedInputTokens: 10,
          outputTokens: 15,
          reasoningOutputTokens: 2,
          totalTokens: 50
        },
        {
          primary: { resets_at: 1_800_001_000 },
          secondary: { resets_at: 1_800_605_000 }
        }
      )
    ]);
    await writeUsageAttribution(attributionDirectory, [
      { v: 1, t: Date.parse("2026-07-14T00:59:00.000Z"), th: "thread-a", a: "local-account-a" },
      { v: 1, t: Date.parse("2026-07-14T01:00:30.000Z"), th: "thread-a", a: "local-account-b" }
    ]);

    const result = await scanLocalUsageAndAccountTokenUsage({
      sessionsPath,
      usageAttributionDirectory: attributionDirectory,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.localUsage.total.totalTokens).toBe(150);
    expect(result.accountTokenUsage.status).toBe("ready");
    expect(result.accountTokenUsage.windowsByAccount["local-account-a"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          window: "hourly",
          resetAt: 1_800_000_000,
          totalTokens: 100,
          byModel: [expect.objectContaining({ model: "gpt-5.6-sol", totalTokens: 100 })]
        }),
        expect.objectContaining({ window: "weekly", resetAt: 1_800_604_800, totalTokens: 100 })
      ])
    );
    expect(result.accountTokenUsage.windowsByAccount["local-account-b"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          window: "hourly",
          resetAt: 1_800_001_000,
          totalTokens: 50,
          byModel: [expect.objectContaining({ model: "gpt-5.6-terra", totalTokens: 50 })]
        }),
        expect.objectContaining({ window: "weekly", resetAt: 1_800_605_000, totalTokens: 50 })
      ])
    );
    expect(
      findAccountTokenUsageWindow(result.accountTokenUsage, "local-account-b", "hourly", 1_800_001_000)
    ).toMatchObject({ totalTokens: 50 });
    expect(
      findAccountTokenUsageWindow(result.accountTokenUsage, "local-account-b", "hourly", 1_800_001_600)
    ).toBeUndefined();
  });

  it("treats a lone long primary quota window as the long-term account window", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const attributionDirectory = path.join(root, "usage-attribution");
    await writeSession(sessionsPath, "2026/07/14/long-window.jsonl", [
      { type: "session_meta", payload: { id: "thread-long-window" } },
      cumulativeTokenCountEvent(
        "2026-07-14T01:00:00.000Z",
        {
          inputTokens: 70,
          cachedInputTokens: 20,
          outputTokens: 30,
          reasoningOutputTokens: 4,
          totalTokens: 100
        },
        undefined,
        {
          primary: {
            resets_at: 1_800_604_800,
            window_minutes: 43_200
          }
        }
      )
    ]);
    await writeUsageAttribution(attributionDirectory, [
      { v: 1, t: Date.parse("2026-07-14T00:59:00.000Z"), th: "thread-long-window", a: "local-account-plus" }
    ]);

    const result = await scanLocalUsageAndAccountTokenUsage({
      sessionsPath,
      usageAttributionDirectory: attributionDirectory,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.accountTokenUsage.windowsByAccount["local-account-plus"]).toEqual([
      expect.objectContaining({ window: "weekly", resetAt: 1_800_604_800, totalTokens: 100 })
    ]);
    expect(
      findAccountTokenUsageWindow(result.accountTokenUsage, "local-account-plus", "weekly", 1_800_604_800)
    ).toMatchObject({ totalTokens: 100 });
  });

  it("uses an explicit five-hour duration before the provider window slot name", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const attributionDirectory = path.join(root, "usage-attribution");
    await writeSession(sessionsPath, "2026/07/14/restored-five-hour.jsonl", [
      { type: "session_meta", payload: { id: "thread-restored-five-hour" } },
      cumulativeTokenCountEvent(
        "2026-07-14T01:00:00.000Z",
        {
          inputTokens: 70,
          cachedInputTokens: 20,
          outputTokens: 30,
          reasoningOutputTokens: 4,
          totalTokens: 100
        },
        undefined,
        {
          secondary: {
            resets_at: 1_800_000_000,
            window_minutes: 300
          }
        }
      )
    ]);
    await writeUsageAttribution(attributionDirectory, [
      { v: 1, t: Date.parse("2026-07-14T00:59:00.000Z"), th: "thread-restored-five-hour", a: "local-account" }
    ]);

    const result = await scanLocalUsageAndAccountTokenUsage({
      sessionsPath,
      usageAttributionDirectory: attributionDirectory,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.accountTokenUsage.windowsByAccount["local-account"]).toEqual([
      expect.objectContaining({ window: "hourly", resetAt: 1_800_000_000, totalTokens: 100 })
    ]);
  });

  it("keeps per-model totals when one account uses multiple models in one quota window", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const attributionDirectory = path.join(root, "usage-attribution");
    const rateLimits = {
      primary: { resets_at: 1_800_000_000 },
      secondary: { resets_at: 1_800_604_800 }
    };
    await writeSession(sessionsPath, "2026/07/14/multi-model.jsonl", [
      { type: "session_meta", payload: { id: "thread-multi-model" } },
      { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      cumulativeTokenCountEvent(
        "2026-07-14T01:00:00.000Z",
        {
          inputTokens: 80,
          cachedInputTokens: 20,
          outputTokens: 20,
          reasoningOutputTokens: 3,
          totalTokens: 100
        },
        undefined,
        rateLimits
      ),
      { type: "turn_context", payload: { model: "gpt-5.6-terra" } },
      cumulativeTokenCountEvent(
        "2026-07-14T01:01:00.000Z",
        {
          inputTokens: 120,
          cachedInputTokens: 30,
          outputTokens: 30,
          reasoningOutputTokens: 5,
          totalTokens: 150
        },
        {
          inputTokens: 40,
          cachedInputTokens: 10,
          outputTokens: 10,
          reasoningOutputTokens: 2,
          totalTokens: 50
        },
        rateLimits
      )
    ]);
    await writeUsageAttribution(attributionDirectory, [
      { v: 1, t: Date.parse("2026-07-14T00:59:00.000Z"), th: "thread-multi-model", a: "local-account" }
    ]);

    const result = await scanLocalUsageAndAccountTokenUsage({
      sessionsPath,
      usageAttributionDirectory: attributionDirectory,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(
      findAccountTokenUsageWindow(result.accountTokenUsage, "local-account", "hourly", 1_800_000_000)
    ).toMatchObject({
      totalTokens: 150,
      byModel: [
        expect.objectContaining({ model: "gpt-5.6-sol", totalTokens: 100 }),
        expect.objectContaining({ model: "gpt-5.6-terra", totalTokens: 50 })
      ]
    });
  });

  it("accumulates primary account usage across quota resets", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const attributionDirectory = path.join(root, "usage-attribution");
    const firstRateLimits = {
      primary: { resets_at: 1_800_000_000 },
      secondary: { resets_at: 1_800_604_800 }
    };
    const secondRateLimits = {
      primary: { resets_at: 1_800_018_000 },
      secondary: { resets_at: 1_801_209_600 }
    };
    await writeSession(sessionsPath, "2026/07/14/reset.jsonl", [
      { type: "session_meta", payload: { id: "thread-reset" } },
      { type: "turn_context", payload: { model: "gpt-5.6-luna" } },
      cumulativeTokenCountEvent(
        "2026-07-14T01:00:00.000Z",
        {
          inputTokens: 80,
          cachedInputTokens: 20,
          outputTokens: 20,
          reasoningOutputTokens: 2,
          totalTokens: 100
        },
        undefined,
        firstRateLimits
      ),
      cumulativeTokenCountEvent(
        "2026-07-14T06:00:00.000Z",
        {
          inputTokens: 30,
          cachedInputTokens: 10,
          outputTokens: 10,
          reasoningOutputTokens: 1,
          totalTokens: 40
        },
        undefined,
        secondRateLimits
      )
    ]);
    await writeUsageAttribution(attributionDirectory, [
      { v: 1, t: Date.parse("2026-07-14T00:59:00.000Z"), th: "thread-reset", a: "local-account" }
    ]);

    const result = await scanLocalUsageAndAccountTokenUsage({
      sessionsPath,
      usageAttributionDirectory: attributionDirectory,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now: NOW
    });

    expect(result.accountTokenUsage.lifetimeByAccount?.["local-account"]).toMatchObject({
      totalTokens: 140,
      windowCount: 2
    });
  });

  it("keeps the full current account quota window despite local-range trimming and reset timestamp jitter", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const attributionDirectory = path.join(root, "usage-attribution");
    const now = Date.parse("2026-07-31T12:00:00.000Z");
    const resetAt = 1_900_000_000;
    await writeSession(sessionsPath, "2026/07/31/long-window-history.jsonl", [
      { type: "session_meta", payload: { id: "thread-long-window-history" } },
      cumulativeTokenCountEvent(
        "2026-07-01T12:00:00.000Z",
        {
          inputTokens: 70,
          cachedInputTokens: 20,
          outputTokens: 30,
          reasoningOutputTokens: 4,
          totalTokens: 100
        },
        undefined,
        {
          primary: { resets_at: resetAt - 18, window_minutes: 43_200 }
        }
      ),
      cumulativeTokenCountEvent(
        "2026-07-31T01:00:00.000Z",
        {
          inputTokens: 105,
          cachedInputTokens: 30,
          outputTokens: 45,
          reasoningOutputTokens: 6,
          totalTokens: 150
        },
        {
          inputTokens: 35,
          cachedInputTokens: 10,
          outputTokens: 15,
          reasoningOutputTokens: 2,
          totalTokens: 50
        },
        {
          primary: { resets_at: resetAt + 1, window_minutes: 43_200 }
        }
      )
    ]);
    await writeUsageAttribution(attributionDirectory, [
      { v: 1, t: Date.parse("2026-07-01T11:59:00.000Z"), th: "thread-long-window-history", a: "local-account" }
    ]);

    const result = await scanLocalUsageAndAccountTokenUsage({
      sessionsPath,
      usageAttributionDirectory: attributionDirectory,
      periodDays: 1,
      timeZone: TIME_ZONE,
      now
    });

    expect(result.localUsage.total.totalTokens).toBe(50);
    expect(findAccountTokenUsageWindow(result.accountTokenUsage, "local-account", "weekly", resetAt)).toMatchObject({
      resetAt,
      inputTokens: 105,
      cachedInputTokens: 30,
      outputTokens: 45,
      reasoningOutputTokens: 6,
      totalTokens: 150,
      eventCount: 2
    });
    expect(
      findAccountTokenUsageWindow(result.accountTokenUsage, "local-account", "weekly", resetAt + 62)
    ).toBeUndefined();

    const storagePath = path.join(root, "storage");
    await mkdir(storagePath);
    const previousWindow = result.accountTokenUsage.windowsByAccount["local-account"]!.find(
      (window) => window.totalTokens === 100
    );
    expect(previousWindow).toBeDefined();
    await writeFile(path.join(storagePath, ACCOUNT_TOKEN_USAGE_CACHE_FILE_NAME), JSON.stringify({
      schemaVersion: 5,
      snapshot: {
        ...result.accountTokenUsage,
        lifetimeWindowsByAccount: { "local-account": [previousWindow] },
        lifetimeByAccount: undefined
      }
    }));
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      sessionsPath,
      usageAttributionDirectory: attributionDirectory,
      timeZone: TIME_ZONE,
      now: () => now
    });

    await expect(readCachedAccountTokenUsage(storagePath)).resolves.toMatchObject({
      lifetimeByAccount: { "local-account": { totalTokens: 100 } }
    });
    const refreshedUsage = await service.refreshAccountTokenUsage(1_000);
    expect(refreshedUsage.lifetimeByAccount?.["local-account"]).toMatchObject({
      totalTokens: 150,
      windowCount: 1,
      byModel: [expect.objectContaining({ totalTokens: 150 })]
    });
    await expect(service.refreshAccountTokenUsage(1_000)).resolves.toMatchObject({
      lifetimeByAccount: { "local-account": { totalTokens: 150 } }
    });
  });
});

describe("LocalUsageAnalyticsService", () => {
  it("does not keep an expired quota window open through the scan time", () => {
    const resetAt = NOW / 1_000 - 19 * 86_400;
    const observed = { ...buildTestAccountUsageWindow(resetAt, 99, NOW), window: "weekly" as const };
    const snapshot: AccountTokenUsageSnapshot = {
      status: "ready", isRefreshing: false, calculatedAt: NOW, windowsByAccount: { account: [observed] }
    };
    expect(findAccountTokenUsageWindow(snapshot, "account", "weekly", resetAt, 10_080)).toBeUndefined();
    expect(findAccountTokenUsageWindow(snapshot, "account", "weekly", resetAt)).toBeUndefined();
    observed.lastObservedAt = resetAt * 1_000 - 1;
    snapshot.calculatedAt = resetAt * 1_000;
    expect(findAccountTokenUsageWindow(snapshot, "account", "weekly", resetAt, 10_080)).toBeUndefined();
    snapshot.calculatedAt -= 1;
    expect(findAccountTokenUsageWindow(snapshot, "account", "weekly", resetAt, 10_080)?.totalTokens).toBe(99);
  });

  it("counts each event once across a quota reset even with missing or conflicting rate limits", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const usageAttributionDirectory = path.join(root, "attribution");
    const resetAt = NOW / 1_000 - 60;
    const startAt = resetAt - 604_800;
    let now = resetAt * 1_000 - 1;
    const interval = { window: "weekly" as const, startAt, resetAt };
    const limits = {
      primary: { resets_at: resetAt - 18_000, window_minutes: 300 },
      secondary: { resets_at: resetAt - 604_800, window_minutes: 10_080 }
    };
    const event = (at: number, n: number, rateLimits?: unknown) =>
      cumulativeTokenCountEvent(new Date(at).toISOString(), testTotals(n), undefined, rateLimits);
    await writeSession(sessionsPath, "mixed.jsonl", [
      { type: "session_meta", payload: { id: "mixed" } },
      { type: "turn_context", payload: { model: "model-a" } },
      event(startAt * 1_000 - 1, 100, limits),
      event(startAt * 1_000, 110, limits),
      { type: "turn_context", payload: { model: "model-b" } },
      event(resetAt * 1_000 - 1, 130),
      event(resetAt * 1_000, 170, limits),
      event(NOW, 250),
      event(NOW + 1, 410)
    ]);
    await writeUsageAttribution(usageAttributionDirectory, [{ v: 1, t: startAt * 1_000 - 10, th: "mixed", a: "a" }]);
    const quotaSummary = {
      hourlyPercentage: 100, weeklyPercentage: 80, codeReviewPercentage: 100,
      weeklyWindowPresent: true, weeklyResetTime: resetAt, weeklyWindowMinutes: 10_080
    };
    let currentQuota: typeof quotaSummary | undefined = quotaSummary;
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: root, sessionsPath, usageAttributionDirectory, now: () => now, timeZone: TIME_ZONE,
      listAccounts: async () => ["a", "b"].map((id) => ({
        id, quotaSummary: id === "a" ? currentQuota : quotaSummary,
        credentialSync: { role: "primary" as const, syncId: id, peerUserId: "peer", since: 1 }
      }))
    });
    const usage = await service.refreshAccountTokenUsage(1_000);
    expect(usage.exactByAccount).toMatchObject({
      a: {
        ...interval, eventCount: 2, totalTokens: 30, lastObservedAt: resetAt * 1_000 - 1,
        byModel: [{ model: "model-b", totalTokens: 20 }, { model: "model-a", totalTokens: 10 }]
      },
      b: { ...interval, totalTokens: 0, eventCount: 0, lastObservedAt: 0 }
    });
    expect((await readCachedAccountTokenUsage(root))?.exactByAccount).toEqual(usage.exactByAccount);
    now = resetAt * 1_000;
    expect((await service.refreshAccountTokenUsage(1_000)).exactByAccount).toBeUndefined();
    now = NOW;
    currentQuota = { ...quotaSummary, weeklyResetTime: resetAt + 604_800 };
    const next = await service.refreshAccountTokenUsage(1_000);
    expect(next.exactByAccount?.["a"]).toMatchObject({
      startAt: resetAt, resetAt: resetAt + 604_800, eventCount: 2, totalTokens: 120, lastObservedAt: NOW
    });
    expect(next.exactByAccount?.["b"]).toBeUndefined();
    currentQuota = undefined;
    const ordinary = await service.refreshAccountTokenUsage(1_000);
    expect(ordinary.exactByAccount).toBeUndefined();
    expect(ordinary.windowsByAccount).toEqual(next.windowsByAccount);
    expect(ordinary.lifetimeByAccount).toEqual(next.lifetimeByAccount);
    expect(ordinary.lifetimeByAccount?.["a"]).toMatchObject({
      totalTokens: 250, windowCount: 1, lastObservedAt: NOW,
      byModel: [{ model: "model-b", totalTokens: 140 }, { model: "model-a", totalTokens: 110 }]
    });
  });

  it("backfills untagged events over a legacy cache without adding the same quota records twice", async () => {
    const root = await createTempDirectory();
    const day = 86_400_000;
    const prior = NOW - 50 * day;
    const id = "shared";
    const home = followerHome(root, id);
    const sessions = path.join(home, "sessions");
    const resetAt = Math.floor(prior / 1000) + 3600;
    const tagged = buildTestAccountUsageWindow(resetAt, 60, prior);
    await writeFile(path.join(root, ACCOUNT_TOKEN_USAGE_CACHE_FILE_NAME), JSON.stringify({
      schemaVersion: 5,
      snapshot: {
        status: "ready", isRefreshing: false, calculatedAt: NOW - day, windowsByAccount: {},
        lifetimeWindowsByAccount: { [id]: [tagged] }, hourlyActivityByAccount: {}
      }
    }));
    const file = await writeSession(sessions, "history.jsonl", [
      { type: "turn_context", payload: { model: tagged.byModel[0]!.model } },
      cumulativeTokenCountEvent(new Date(prior).toISOString(), testTotals(60), undefined,
        { primary: { resets_at: resetAt, window_minutes: 300 } }),
      cumulativeTokenCountEvent(new Date(prior + 1).toISOString(), testTotals(100))
    ]);
    await utimes(file, prior / 1000, prior / 1000);
    let now = NOW;
    const options = {
      globalStoragePath: root, now: () => now, timeZone: TIME_ZONE, backgroundRefreshEnabled: false,
      listAccounts: async () => [{ id, credentialSync: {
        role: "follower" as const, peerUserId: "peer", since: prior - day, syncId: "sync", quotaCheckFailed: true
      } }]
    };
    const upgrade = waitForRefresh();
    const dashboard = new LocalUsageAnalyticsService({ ...options, rebuildLegacyCache: true });
    await dashboard.getSnapshots(upgrade.resolve);
    await upgrade.promise;
    const snapshot = await readCachedAccountTokenUsage(root);
    expect(snapshot?.lifetimeByAccount?.[id]).toMatchObject({
      totalTokens: 100, windowCount: 1, lastObservedAt: prior + 1,
      byModel: [expect.objectContaining({ totalTokens: 100 })]
    });
    expect(snapshot?.windowsByAccount).toEqual({});
    expect(snapshot?.exactByAccount).toBeUndefined();
    expect(JSON.stringify(snapshot)).not.toContain("history.jsonl");
    const refresh = async () => (await new LocalUsageAnalyticsService(options).refreshAccountTokenUsage(1000));
    expect((await refresh()).lifetimeByAccount?.[id]?.totalTokens).toBe(100);
    // A long gap since the last scan must include the first missed month.
    now += 50 * day;
    const missed = await writeSession(sessions, "missed.jsonl", [
      tokenCountEvent(new Date(NOW + day).toISOString(), 5)
    ]);
    await utimes(missed, (NOW + day) / 1000, (NOW + day) / 1000);
    expect((await refresh()).lifetimeByAccount?.[id]?.totalTokens).toBe(105);
    await rm(file);
    await rm(missed);
    expect((await refresh()).lifetimeByAccount?.[id]?.totalTokens).toBe(105);
  });

  it("includes the part of a quota window before a long scan gap and newly recognized shared profiles", async () => {
    const root = await createTempDirectory();
    const day = 86_400_000;
    let now = NOW;
    const ids = ["one"];
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: root, now: () => now, timeZone: TIME_ZONE,
      listAccounts: async () => ids.map((id) => ({
        id, credentialSync: { role: "follower" as const, peerUserId: "peer", since: 1, syncId: id }
      }))
    });
    const at = NOW - 2 * day;
    const reset = (NOW + 5 * day) / 1000;
    const write = async (name: string, time: number, tokens: number) => {
      const file = await writeSession(path.join(followerHome(root, "one"), "sessions"), name, [
        cumulativeTokenCountEvent(new Date(time).toISOString(), testTotals(tokens), undefined,
          { primary: { resets_at: reset, window_minutes: 10080 } })
      ]);
      await utimes(file, time / 1000, time / 1000);
    };
    await write("before.jsonl", at, 60);
    const refresh = async () => (await service.refreshAccountTokenUsage(1000)).lifetimeByAccount;
    expect((await refresh())?.["one"]?.totalTokens).toBe(60);
    await write("after.jsonl", NOW + day, 40);
    now += 60 * day;
    expect((await refresh())?.["one"]?.totalTokens).toBe(100);

    const old = await writeSession(path.join(root, "ide-home", "sessions"), "shared.jsonl", [
      tokenCountEvent(new Date(at).toISOString(), 17)
    ]);
    await utimes(old, at / 1000, at / 1000);
    await writeFile(path.join(root, "ide-usage-windows.json"), JSON.stringify([
      { at: at - 1, profile: path.basename(followerHome(root, "two")) }
    ]));
    ids.push("two");
    expect(await refresh()).toMatchObject({ one: { totalTokens: 100 }, two: { totalTokens: 17 } });
  });

  it("counts an unwindowed session once across archives, restarts, and newly appended activity", async () => {
    const root = await createTempDirectory();
    const id = "offline";
    const home = followerHome(root, id);
    const sessions = path.join(home, "sessions");
    const data = [tokenCountEvent(new Date(NOW - 2000).toISOString(), 30)];
    const file = await writeSession(sessions, "usage.jsonl", data);
    const refresh = async () => new LocalUsageAnalyticsService({
      globalStoragePath: root, now: () => NOW, timeZone: TIME_ZONE,
      listAccounts: async () => [{ id, credentialSync: {
        role: "follower", peerUserId: "peer", since: 1, syncId: "sync"
      } }]
    }).refreshAccountTokenUsage(1000);
    const first = await refresh();
    expect(first.lifetimeByAccount?.[id]).toMatchObject({ totalTokens: 30, windowCount: 0 });
    expect(first.windowsByAccount).toEqual({});
    expect(first.exactByAccount).toBeUndefined();
    const archived = await writeSession(path.join(home, "archived_sessions"), "usage.jsonl", data);
    expect((await refresh()).lifetimeByAccount?.[id]?.totalTokens).toBe(30);
    await rm(file);
    await appendFile(archived, JSON.stringify(tokenCountEvent(new Date(NOW).toISOString(), 12)) + "\n");
    expect((await refresh()).lifetimeByAccount?.[id]?.totalTokens).toBe(42);
    await rm(archived);
    await writeSession(sessions, "later.jsonl", data);
    expect((await refresh()).lifetimeByAccount?.[id]?.totalTokens).toBe(72);
  });

  it("uses both native scope identifiers and gives the runtime journal precedence", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const usageAttributionDirectory = path.join(root, "attribution");
    const first = { id: "first", userId: "alice", accountId: "workspace" };
    const second = { id: "second", userId: "bob", accountId: "workspace" };
    const duplicate = { id: "duplicate", userId: "eve", accountId: "workspace" };
    const resetAt = Math.floor(NOW / 1_000) + 300;
    const timestamp = new Date(NOW - 1_000).toISOString();
    const usage = { inputTokens: 42, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 42 };
    const event = cumulativeTokenCountEvent(timestamp, usage, usage, {
      primary: { resets_at: resetAt, window_minutes: 300 }
    });
    const write = (id: string, extra: Record<string, unknown> = {}) => writeSession(sessionsPath, id + ".jsonl", [
      { type: "session_meta", payload: {
        id, model_provider: "openai", account_scoped: true,
        creator_user_id: first.userId, creator_account_id: first.accountId, ...extra
      } },
      event
    ]);
    await Promise.all([
      write("first"),
      write("second", { creator_user_id: second.userId }),
      write("legacy", { account_scoped: undefined, creator_user_id: undefined }),
      write("other-provider", { model_provider: "custom" }),
      write("other-workspace", { creator_account_id: "different" }),
      write("ambiguous", { creator_user_id: duplicate.userId }),
      write("runtime"),
      write("before-runtime"),
      writeUsageAttribution(usageAttributionDirectory, [
        { v: 1, t: NOW - 2_000, th: "runtime", a: second.id },
        { v: 1, t: NOW, th: "before-runtime", a: second.id }
      ])
    ]);

    const { localUsage, accountTokenUsage } = await scanLocalUsageAndAccountTokenUsage({
      sessionsPath, usageAttributionDirectory, now: NOW, timeZone: TIME_ZONE, periodDays: 4,
      sessionAccounts: [first, second, duplicate, { ...duplicate, id: "another-eve" }]
    });
    expect(localUsage.total.totalTokens).toBe(8 * 42);
    expect(accountTokenUsage.windowsByAccount).toEqual({
      first: [expect.objectContaining({ totalTokens: 42 })],
      second: [expect.objectContaining({ totalTokens: 84 })]
    });
  });

  it("returns a completed empty snapshot when there are no attributable sessions", async () => {
    const root = await createTempDirectory();
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: root,
      sessionsPath: path.join(root, "sessions"),
      now: () => NOW,
      timeZone: TIME_ZONE
    });
    await expect(service.refreshAccountTokenUsage(1_000)).resolves.toMatchObject({
      status: "unavailable", calculatedAt: NOW, windowsByAccount: {}
    });
  });

  it("derives distinct intervals for shared accounts only and counts older events during a short scan", async () => {
    const root = await createTempDirectory();
    const resetAt = NOW / 1_000 + 300;
    const quotaSummary = {
      hourlyWindowPresent: true, hourlyPercentage: 100, hourlyResetTime: resetAt, hourlyWindowMinutes: 300,
      weeklyPercentage: 80, codeReviewPercentage: 100
    };
    const at = NOW - 6 * 86_400_000;
    const early = await writeSession(path.join(followerHome(root, "follower"), "sessions"), "early.jsonl", [
      { type: "session_meta", payload: { id: "early" } },
      cumulativeTokenCountEvent(new Date(at).toISOString(), testTotals(75))
    ]);
    await utimes(early, at / 1_000, at / 1_000);
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: root,
      sessionsPath: path.join(root, "sessions"),
      listAccounts: async () => [
        {
          id: "primary", quotaSummary,
          credentialSync: { role: "primary", syncId: "first", peerUserId: "peer", since: 1 }
        },
        {
          id: "follower",
          quotaSummary: {
            ...quotaSummary, hourlyWindowPresent: false,
            weeklyWindowPresent: true, weeklyWindowMinutes: 10_080, weeklyResetTime: resetAt
          },
          credentialSync: { role: "follower", syncId: "second", peerUserId: "peer", since: 1 }
        },
        { id: "personal", quotaSummary }
      ],
      now: () => NOW, timeZone: TIME_ZONE, backgroundRefreshEnabled: false
    });
    await service.refreshNow();
    const ordinary = (await service.getSnapshots()).accountTokenUsage;
    const empty = { window: "hourly", startAt: resetAt - 18_000, resetAt, totalTokens: 0 };
    const weekly = { window: "weekly", startAt: resetAt - 604_800, resetAt, totalTokens: 75, eventCount: 1 };
    expect(ordinary.exactByAccount).toMatchObject({ primary: empty, follower: weekly });
    expect(ordinary.exactByAccount?.["personal"]).toBeUndefined();
    expect((await service.refreshAccountTokenUsage(1_000)).exactByAccount).toEqual(ordinary.exactByAccount);
  });

  it("limits a peer request to recent usage and retains the cache if its scan fails", async () => {
    const root = await createTempDirectory();
    let now = NOW;
    const scanner = vi.fn<LocalUsageCombinedScanner>(async ({ periodDays, now: scannedAt }) => ({
      localUsage: readySnapshot(periodDays, scannedAt, 42),
      accountTokenUsage: {
        status: "ready",
        isRefreshing: false,
        calculatedAt: scannedAt,
        windowsByAccount: { account: [buildTestAccountUsageWindow(1_800_000_000, 42, scannedAt)] }
      }
    }));
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: root,
      now: () => now,
      timeZone: TIME_ZONE,
      enabledRanges: ["7m"],
      backgroundRefreshEnabled: false,
      combinedScanner: scanner
    });
    await expect(service.refreshAccountTokenUsage(1_000)).resolves.toMatchObject({
      calculatedAt: NOW,
      windowsByAccount: { account: [expect.objectContaining({ totalTokens: 42 })] }
    });
    expect(scanner).toHaveBeenCalledWith(expect.objectContaining({ periodDays: 4 }));
    await expect(readFile(path.join(root, LOCAL_USAGE_CACHE_FILE_NAME))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(service.getSnapshots()).resolves.toMatchObject({
      localUsage: { status: "loading" },
      accountTokenUsage: { status: "ready", calculatedAt: NOW }
    });

    now += 100;
    scanner.mockRejectedValueOnce(new Error("Scan failed"));
    await expect(service.refreshAccountTokenUsage(1_000)).rejects.toThrow("Scan failed");
    await expect(readCachedAccountTokenUsage(root)).resolves.toMatchObject({ calculatedAt: NOW });
  });

  it("rebuilds old shared caches and follows a reset while the local dashboard is still warm", async () => {
    const root = await createTempDirectory();
    let now = NOW;
    const settings = {
      globalStoragePath: root,
      sessionsPath: path.join(root, "sessions"),
      timeZone: TIME_ZONE,
      now: () => now,
      backgroundRefreshEnabled: false
    };
    await writeSession(settings.sessionsPath, "warm.jsonl", [tokenCountEvent(new Date(now).toISOString(), 42)]);
    await new LocalUsageAnalyticsService(settings).refreshNow();
    const quotaSummary = {
      hourlyWindowPresent: true, hourlyPercentage: 100, hourlyResetTime: now / 1_000 + 1,
      hourlyWindowMinutes: 300, weeklyPercentage: 100, codeReviewPercentage: 100
    };
    const listAccounts = async () => [{
      id: "a", quotaSummary, credentialSync: { role: "primary" as const, syncId: "a", peerUserId: "peer", since: 1 }
    }];
    const combinedScanner = vi.fn(scanLocalUsageAndAccountTokenUsage);
    now += 1;
    await new LocalUsageAnalyticsService({ ...settings, listAccounts, combinedScanner }).getSnapshots();
    expect(combinedScanner).not.toHaveBeenCalled();
    const dashboard = new LocalUsageAnalyticsService({
      ...settings, listAccounts, combinedScanner, rebuildLegacyCache: true
    });
    const upgrade = waitForRefresh();
    const initial = await dashboard.getSnapshots(upgrade.resolve);
    expect(initial.localUsage.total.totalTokens).toBe(42);
    expect(initial.accountTokenUsage.hourlyActivityByAccount).toBeDefined();
    expect(initial.accountTokenUsage.exactByAccount).toBeUndefined();
    await upgrade.promise;
    expect((await dashboard.getSnapshots()).accountTokenUsage.exactByAccount?.["a"]?.resetAt)
      .toBe(quotaSummary.hourlyResetTime);
    expect(combinedScanner).toHaveBeenCalledOnce();

    now = quotaSummary.hourlyResetTime * 1_000;
    await dashboard.getSnapshots();
    expect(combinedScanner).toHaveBeenCalledOnce();
    quotaSummary.hourlyResetTime += 18_000;
    const rolled = waitForRefresh();
    await dashboard.getSnapshots(rolled.resolve);
    await rolled.promise;
    expect((await dashboard.getSnapshots()).accountTokenUsage.exactByAccount?.["a"]?.startAt).toBe(now / 1_000);
    expect(combinedScanner).toHaveBeenCalledTimes(2);

    now += 18_000_000;
    quotaSummary.hourlyResetTime += 18_000;
    combinedScanner.mockRejectedValueOnce(new Error("temporarily unavailable"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failed = waitForRefresh();
    await dashboard.getSnapshots(failed.resolve);
    await failed.promise;
    await dashboard.getSnapshots();
    expect(combinedScanner).toHaveBeenCalledTimes(3);
    now += 30_000;
    const retry = waitForRefresh();
    await dashboard.getSnapshots(retry.resolve);
    await retry.promise;
    expect(combinedScanner).toHaveBeenCalledTimes(4);
  });

  it("retains lifetime account usage across refreshes without double counting a window", async () => {
    const root = await createTempDirectory();
    const storagePath = path.join(root, "storage");
    let now = NOW;
    let scanCount = 0;
    const combinedScanner: LocalUsageCombinedScanner = vi.fn(async ({ periodDays, now: scannedAt }) => {
      scanCount += 1;
      const window = buildTestAccountUsageWindow(
        scanCount === 1 ? 1_800_000_000 : 1_800_018_000,
        scanCount === 1 ? 100 : 40,
        scannedAt
      );
      return {
        localUsage: readySnapshot(periodDays, scannedAt, window.totalTokens),
        accountTokenUsage: {
          status: "ready",
          isRefreshing: false,
          calculatedAt: scannedAt,
          nextRefreshAt: scannedAt + LOCAL_USAGE_CACHE_TTL_MS,
          windowsByAccount: { account: [window] },
          lifetimeWindowsByAccount: { account: [window] }
        }
      };
    });
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      sessionsPath: path.join(root, "sessions"),
      timeZone: TIME_ZONE,
      now: () => now,
      combinedScanner
    });

    const firstRefresh = waitForRefresh();
    await service.getSnapshots(firstRefresh.resolve);
    await firstRefresh.promise;
    expect((await service.getSnapshots()).accountTokenUsage.lifetimeByAccount?.account?.totalTokens).toBe(100);

    now += LOCAL_USAGE_CACHE_TTL_MS + 1;
    const secondRefresh = waitForRefresh();
    await service.getSnapshots(secondRefresh.resolve);
    await secondRefresh.promise;
    expect((await service.getSnapshots()).accountTokenUsage.lifetimeByAccount?.account?.totalTokens).toBe(140);

    now += LOCAL_USAGE_CACHE_TTL_MS + 1;
    const thirdRefresh = waitForRefresh();
    await service.getSnapshots(thirdRefresh.resolve);
    await thirdRefresh.promise;
    expect((await service.getSnapshots()).accountTokenUsage.lifetimeByAccount?.account?.totalTokens).toBe(140);
    expect(combinedScanner).toHaveBeenCalledTimes(3);
  });

  it("uses the persisted aggregate for 15 minutes and only starts one refresh after expiry", async () => {
    const root = await createTempDirectory();
    const storagePath = path.join(root, "storage");
    let now = NOW;
    let refreshCount = 0;
    const scanner: LocalUsageScanner = vi.fn(async ({ periodDays, now: scannedAt }) => {
      refreshCount += 1;
      return readySnapshot(periodDays, scannedAt, refreshCount * 100);
    });
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      sessionsPath: path.join(root, "sessions"),
      timeZone: TIME_ZONE,
      now: () => now,
      scanner
    });

    const initialRefresh = waitForRefresh();
    const initial = await service.getSnapshot(initialRefresh.resolve);
    expect(initial.status).toBe("loading");
    await initialRefresh.promise;

    const firstCached = await service.getSnapshot();
    expect(firstCached.total.totalTokens).toBe(100);
    expect(scanner).toHaveBeenCalledTimes(1);
    await expect(readFile(path.join(storagePath, LOCAL_USAGE_CACHE_FILE_NAME), "utf8")).resolves.toContain(
      '"totalTokens":100'
    );

    now += LOCAL_USAGE_CACHE_TTL_MS - 1;
    await service.getSnapshot();
    await service.getSnapshot();
    expect(scanner).toHaveBeenCalledTimes(1);

    now += 2;
    const expiredRefresh = waitForRefresh();
    const stale = await service.getSnapshot(expiredRefresh.resolve);
    expect(stale.isRefreshing).toBe(true);
    await service.getSnapshot();
    await expiredRefresh.promise;
    expect(scanner).toHaveBeenCalledTimes(2);

    const restored = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      sessionsPath: path.join(root, "sessions"),
      timeZone: TIME_ZONE,
      now: () => now,
      scanner: vi.fn(async () => {
        throw new Error("a fresh cache must not scan");
      })
    });
    expect((await restored.getSnapshot()).total.totalTokens).toBe(200);
  });

  it("forces a fresh scan when local usage is manually refreshed inside the cache window", async () => {
    const root = await createTempDirectory();
    const storagePath = path.join(root, "storage");
    let scanCount = 0;
    const scanner: LocalUsageScanner = vi.fn(async ({ periodDays, now: scannedAt }) => {
      scanCount += 1;
      return readySnapshot(periodDays, scannedAt, scanCount * 100);
    });
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      sessionsPath: path.join(root, "sessions"),
      timeZone: TIME_ZONE,
      now: () => NOW,
      scanner
    });

    const initialRefresh = waitForRefresh();
    await service.getSnapshot(initialRefresh.resolve);
    await initialRefresh.promise;
    expect(scanner).toHaveBeenCalledTimes(1);

    await service.refresh();

    expect(scanner).toHaveBeenCalledTimes(2);
    expect((await service.getSnapshot()).total.totalTokens).toBe(200);
  });

  it("backfills a long range once and reuses daily coverage on later refreshes", async () => {
    const root = await createTempDirectory();
    const storagePath = path.join(root, "storage");
    let now = NOW;
    const periods: number[] = [];
    const scanner: LocalUsageScanner = vi.fn(async ({ periodDays, now: scannedAt }) => {
      periods.push(periodDays);
      return readySnapshotWithDailyCoverage(periodDays, scannedAt);
    });
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      sessionsPath: path.join(root, "sessions"),
      timeZone: TIME_ZONE,
      now: () => now,
      scanner,
      enabledRanges: ["7m"],
      backgroundRefreshEnabled: false
    });

    await service.refresh();
    await service.refresh();
    now += 24 * 60 * 60 * 1000;
    await service.refresh();

    expect(periods[0]).toBeGreaterThan(180);
    expect(periods[1]).toBe(4);
    expect(periods[2]).toBe(4);
    expect((await service.getSnapshot()).byDay.some((row) => row.date === "2026-01-01")).toBe(true);
  });

  it("keeps the Dashboard cache read-only until an explicit refresh", async () => {
    const root = await createTempDirectory();
    const storagePath = path.join(root, "storage");
    let scanCount = 0;
    const scanner: LocalUsageScanner = vi.fn(async ({ periodDays, now: scannedAt }) => {
      scanCount += 1;
      return readySnapshot(periodDays, scannedAt, scanCount * 100);
    });
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      sessionsPath: path.join(root, "sessions"),
      timeZone: TIME_ZONE,
      now: () => NOW,
      scanner,
      backgroundRefreshEnabled: false
    });

    expect((await service.getSnapshot()).status).toBe("loading");
    expect(scanner).not.toHaveBeenCalled();

    await service.refresh();
    expect(scanner).toHaveBeenCalledOnce();
    expect((await service.getSnapshot()).total.totalTokens).toBe(100);

    const stale = await new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      sessionsPath: path.join(root, "sessions"),
      timeZone: TIME_ZONE,
      now: () => NOW + LOCAL_USAGE_CACHE_TTL_MS + 1,
      scanner,
      backgroundRefreshEnabled: false
    }).getSnapshot();
    expect(stale.isRefreshing).toBe(false);
    expect(scanner).toHaveBeenCalledOnce();
  });

  it("adopts a newer shared cache snapshot after its first in-memory load", async () => {
    const root = await createTempDirectory();
    const storagePath = path.join(root, "storage");
    let now = NOW;
    let primaryScanCount = 0;
    const primary = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      timeZone: TIME_ZONE,
      now: () => now,
      scanner: vi.fn(async ({ periodDays, now: scannedAt }) => {
        primaryScanCount += 1;
        return readySnapshot(periodDays, scannedAt, primaryScanCount * 100);
      })
    });
    const secondaryScanner: LocalUsageScanner = vi.fn(async () => {
      throw new Error("the secondary host should adopt the shared aggregate");
    });
    const secondary = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      timeZone: TIME_ZONE,
      now: () => now,
      scanner: secondaryScanner
    });

    const initialRefresh = waitForRefresh();
    await primary.getSnapshot(initialRefresh.resolve);
    await initialRefresh.promise;
    expect((await secondary.getSnapshot()).total.totalTokens).toBe(100);

    now += LOCAL_USAGE_CACHE_TTL_MS + 1;
    const nextRefresh = waitForRefresh();
    await primary.getSnapshot(nextRefresh.resolve);
    await nextRefresh.promise;

    expect((await secondary.getSnapshot()).total.totalTokens).toBe(200);
    expect(secondaryScanner).not.toHaveBeenCalled();
  });

  it("serializes scans across hosts and reaps an expired scan lease", async () => {
    const root = await createTempDirectory();
    const storagePath = path.join(root, "storage");
    let now = NOW;
    const scanStarted = waitForRefresh();
    const allowScanToFinish = waitForRefresh();
    const firstScanner: LocalUsageScanner = vi.fn(async ({ periodDays, now: scannedAt }) => {
      scanStarted.resolve();
      await allowScanToFinish.promise;
      return readySnapshot(periodDays, scannedAt, 100);
    });
    const secondScanner: LocalUsageScanner = vi.fn(async ({ periodDays, now: scannedAt }) =>
      readySnapshot(periodDays, scannedAt, 200)
    );
    const first = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      timeZone: TIME_ZONE,
      now: () => now,
      scanner: firstScanner
    });
    const second = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      timeZone: TIME_ZONE,
      now: () => now,
      scanner: secondScanner
    });

    const firstRefresh = waitForRefresh();
    await first.getSnapshot(firstRefresh.resolve);
    await scanStarted.promise;
    const secondRefresh = waitForRefresh();
    await second.getSnapshot(secondRefresh.resolve);
    allowScanToFinish.resolve();
    await Promise.all([firstRefresh.promise, secondRefresh.promise]);

    expect(firstScanner).toHaveBeenCalledTimes(1);
    expect(secondScanner).not.toHaveBeenCalled();
    expect((await second.getSnapshot()).total.totalTokens).toBe(100);

    now += LOCAL_USAGE_CACHE_TTL_MS + 1;
    const leasePath = path.join(storagePath, LOCAL_USAGE_SCAN_LEASE_FILE_NAME);
    await mkdir(leasePath, { recursive: true });
    await writeFile(
      path.join(leasePath, "owner.json"),
      JSON.stringify({ token: "expired", pid: -1, expiresAt: Date.now() - 1 }),
      "utf8"
    );
    const recoveryScanner: LocalUsageScanner = vi.fn(async ({ periodDays, now: scannedAt }) =>
      readySnapshot(periodDays, scannedAt, 300)
    );
    const recovery = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      timeZone: TIME_ZONE,
      now: () => now,
      scanner: recoveryScanner
    });
    const recoveredRefresh = waitForRefresh();
    await recovery.getSnapshot(recoveredRefresh.resolve);
    await recoveredRefresh.promise;

    expect(recoveryScanner).toHaveBeenCalledTimes(1);
    expect((await recovery.getSnapshot()).total.totalTokens).toBe(300);
  });

  it("persists sanitized aggregate and account-window caches without session content or thread identifiers", async () => {
    const root = await createTempDirectory();
    const sessionsPath = path.join(root, "sessions");
    const storagePath = path.join(root, "storage");
    const attributionDirectory = path.join(root, "usage-attribution");
    const secretMessage = "private-conversation-marker";
    const secretAccountId = "account-sensitive-marker";
    const secretCredential = "credential-sensitive-marker";
    const secretPathMarker = "private-session-path-marker";
    const secretThreadId = "private-thread-marker";
    const localAccountId = "local-account-marker";
    await writeSession(sessionsPath, `2026/07/14/${secretPathMarker}.jsonl`, [
      { type: "session_meta", payload: { id: secretThreadId, session_id: secretThreadId } },
      {
        type: "event_msg",
        timestamp: "2026-07-14T01:00:00.000Z",
        payload: { type: "user_message", message: secretMessage }
      },
      { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      {
        type: "event_msg",
        timestamp: "2026-07-14T01:10:00.000Z",
        payload: {
          type: "token_count",
          account_id: secretAccountId,
          access_token: secretCredential,
          rate_limits: {
            primary: { resets_at: 1_800_000_000 },
            secondary: { resets_at: 1_800_604_800 }
          },
          info: {
            last_token_usage: {
              input_tokens: 10,
              cached_input_tokens: 2,
              output_tokens: 3,
              reasoning_output_tokens: 1,
              total_tokens: 13
            }
          }
        }
      }
    ]);
    await writeUsageAttribution(attributionDirectory, [
      { v: 1, t: Date.parse("2026-07-14T01:00:00.000Z"), th: secretThreadId, a: localAccountId }
    ]);
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: storagePath,
      sessionsPath,
      timeZone: TIME_ZONE,
      now: () => NOW,
      usageAttributionDirectory: attributionDirectory
    });
    const refreshed = waitForRefresh();
    await service.getSnapshot(refreshed.resolve);
    await refreshed.promise;

    const persisted = await readFile(path.join(storagePath, LOCAL_USAGE_CACHE_FILE_NAME), "utf8");
    expect(persisted).toContain('"totalTokens":13');
    expect(persisted).not.toContain(secretMessage);
    expect(persisted).not.toContain(secretAccountId);
    expect(persisted).not.toContain(secretCredential);
    expect(persisted).not.toContain(secretPathMarker);
    expect(persisted).not.toContain(secretThreadId);
    expect(persisted).not.toContain(localAccountId);

    const accountWindowCache = await readFile(path.join(storagePath, ACCOUNT_TOKEN_USAGE_CACHE_FILE_NAME), "utf8");
    expect(accountWindowCache).toContain(localAccountId);
    expect(accountWindowCache).toContain('"totalTokens":13');
    expect(accountWindowCache).not.toContain(secretMessage);
    expect(accountWindowCache).not.toContain(secretAccountId);
    expect(accountWindowCache).not.toContain(secretCredential);
    expect(accountWindowCache).not.toContain(secretPathMarker);
    expect(accountWindowCache).not.toContain(secretThreadId);
  });
});

function buildTestAccountUsageWindow(
  resetAt: number,
  totalTokens: number,
  lastObservedAt: number
): AccountTokenUsageWindow {
  const modelUsage = {
    model: "gpt-5.6-luna",
    inputTokens: totalTokens,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens
  };
  return {
    window: "hourly",
    resetAt,
    eventCount: 1,
    lastObservedAt,
    byModel: [modelUsage],
    ...modelUsage
  };
}

function readySnapshot(periodDays: number, calculatedAt: number, totalTokens: number): DashboardLocalUsageViewModel {
  return {
    status: "ready",
    isRefreshing: false,
    periodDays,
    timeZone: TIME_ZONE,
    calculatedAt,
    nextRefreshAt: calculatedAt + LOCAL_USAGE_CACHE_TTL_MS,
    sourceFileCount: 1,
    eventCount: 1,
    total: {
      inputTokens: totalTokens,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens
    },
    by3Hour: [],
    by3HourAndModel: [],
    byDay: [],
    byModel: [],
    byDayAndModel: []
  };
}

function readySnapshotWithDailyCoverage(periodDays: number, calculatedAt: number): DashboardLocalUsageViewModel {
  const today = new Date(calculatedAt + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const [year, month, day] = today.split("-").map(Number);
  const dates = Array.from({ length: Math.max(1, Math.floor(periodDays)) }, (_, index) => {
    const date = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, (day ?? 1) - (periodDays - index - 1)));
    return date.toISOString().slice(0, 10);
  });
  const byDay = dates.map((date) => ({
    date,
    eventCount: date === today ? 1 : 0,
    ...testTotals(date === today ? 1 : 0)
  }));
  const activeModel = {
    model: "gpt-5.6-sol",
    ...testTotals(1)
  };
  return {
    status: "ready",
    isRefreshing: false,
    periodDays,
    timeZone: TIME_ZONE,
    calculatedAt,
    nextRefreshAt: calculatedAt + LOCAL_USAGE_CACHE_TTL_MS,
    sourceFileCount: 1,
    eventCount: 1,
    total: testTotals(1),
    by3Hour: [],
    by3HourAndModel: [],
    byDay,
    byModel: [activeModel],
    byDayAndModel: [{ date: today, ...activeModel }]
  };
}

function testTotals(totalTokens: number) {
  return {
    inputTokens: totalTokens,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens
  };
}

function waitForRefresh(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codex-accounts-local-usage-"));
  tempDirectories.push(directory);
  return directory;
}

async function writeSession(sessionsPath: string, relativePath: string, records: unknown[]): Promise<string> {
  const filePath = path.join(sessionsPath, relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  return filePath;
}

async function writeUsageAttribution(directory: string, records: unknown[]): Promise<string> {
  await mkdir(directory, { recursive: true });
  const filePath = path.join(directory, "test.jsonl");
  await writeFile(filePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  return filePath;
}

function tokenCountEvent(timestamp: string, totalTokens: number): unknown {
  return {
    type: "event_msg",
    timestamp,
    payload: {
      type: "token_count",
      info: {
        last_token_usage: {
          input_tokens: totalTokens,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: totalTokens
        }
      }
    }
  };
}

type TestTokenTotals = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
};

function cumulativeTokenCountEvent(
  timestamp: string,
  cumulative: TestTokenTotals,
  last: TestTokenTotals = cumulative,
  rateLimits?: unknown
): unknown {
  return {
    type: "event_msg",
    timestamp,
    payload: {
      type: "token_count",
      ...(rateLimits ? { rate_limits: rateLimits } : {}),
      info: {
        total_token_usage: {
          input_tokens: cumulative.inputTokens,
          cached_input_tokens: cumulative.cachedInputTokens,
          output_tokens: cumulative.outputTokens,
          reasoning_output_tokens: cumulative.reasoningOutputTokens,
          total_tokens: cumulative.totalTokens
        },
        last_token_usage: {
          input_tokens: last.inputTokens,
          cached_input_tokens: last.cachedInputTokens,
          output_tokens: last.outputTokens,
          reasoning_output_tokens: last.reasoningOutputTokens,
          total_tokens: last.totalTokens
        }
      }
    }
  };
}

it("counts each registered follower once and sums all local history across account switches", async () => {
  const root = await createTempDirectory();
  const personal = path.join(root, "ide-home");
  const a = followerHome(root, "a");
  const b = followerHome(root, "b");
  let current: string | undefined = a;
  registerFollowerRouter({ personal, current: () => current, select: async () => {} });
  const accounts = ["a", "b"].map((id) => ({
    id,
    credentialSync: { role: "follower" as const, syncId: id, peerUserId: "peer", since: 1 }
  }));
  const service = new LocalUsageAnalyticsService({
    globalStoragePath: root,
    listAccounts: async () => accounts,
    now: () => NOW,
    timeZone: TIME_ZONE,
    backgroundRefreshEnabled: false
  });
  const write = (home: string, totalTokens: number, archived = false) =>
    writeSession(path.join(home, archived ? "archived_sessions" : "sessions"), "same.jsonl", [
      { type: "session_meta", payload: { id: "reused-id" } },
      { type: "turn_context", payload: { model: home === personal ? "gpt-5.5" : "gpt-5.6-sol" } },
      cumulativeTokenCountEvent(
        "2026-07-14T01:00:00.000Z",
        { inputTokens: totalTokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens },
        undefined,
        {
          primary: { resets_at: 1800000000, window_minutes: 300 },
          secondary: { resets_at: 1800604800, window_minutes: 10080 }
        }
      )
    ]);
  await write(a, 100);
  await write(a, 100, true);
  await write(b, 50, true);
  await write(personal, 500);
  await write(followerHome(root, "removed"), 700);
  await writeUsageAttribution(path.join(root, "hot-switch-runtime", "account-usage-attribution"), [
    { v: 1, t: Date.parse("2026-07-14T00:59:00.000Z"), th: "reused-id", a: "a" }
  ]);
  for (const home of [a, b, undefined]) {
    current = home;
    await service.refreshNow();
    const { localUsage, accountTokenUsage: usage } = await service.getSnapshots();
    expect(localUsage.sourceFileCount).toBe(4);
    expect(localUsage.eventCount).toBe(4);
    expect(localUsage.total.totalTokens).toBe(1350);
    for (const range of ["24h", "3d", "7d", "14d", "7w", "7m"] as const) {
      const view = deriveLocalUsageRange(localUsage, range);
      expect(view.total.totalTokens).toBe(1350);
      expect(view.eventCount).toBe(4);
      expect(view.byModel).toEqual([
        expect.objectContaining({ model: "gpt-5.6-sol", totalTokens: 850 }),
        expect.objectContaining({ model: "gpt-5.5", totalTokens: 500 })
      ]);
      expect(estimateStandardApiCost(view.byModel).pricedTokens).toBe(1350);
    }
    expect(Object.keys(usage.windowsByAccount).sort()).toEqual(["a", "b"]);
    for (const [id, total] of [
      ["a", 100],
      ["b", 50]
    ] as const) {
      expect(usage.windowsByAccount[id]?.map((w) => w.totalTokens)).toEqual([total, total]);
      expect(usage.lifetimeByAccount?.[id]?.totalTokens).toBe(total);
    }
  }
  current = b;
  await writeFile(path.join(b, SHARED_HOME_MARKER), "");
  await service.refreshNow();
  expect((await service.getSnapshot()).total.totalTokens).toBe(1350);
  await write(a, 125);
  const updated = await service.refreshAccountTokenUsage(1000);
  expect(updated.lifetimeByAccount?.["a"]?.totalTokens).toBe(125);
  expect(updated.lifetimeByAccount?.["b"]?.totalTokens).toBe(50);
  accounts.pop();
  expect(Object.keys((await service.refreshAccountTokenUsage(1000)).windowsByAccount)).toEqual(["a"]);
  await service.refreshNow();
  expect((await service.getSnapshot()).total.totalTokens).toBe(1375);
});

it("charges continued shared turns to the login at that time and ignores synchronized lines", async () => {
  const root = await createTempDirectory();
  const personal = path.join(root, "ide-home");
  const a = followerHome(root, "a"),
    b = followerHome(root, "b");
  const event = (timestamp: number, n: number) =>
    cumulativeTokenCountEvent(
      new Date(timestamp).toISOString(),
      { inputTokens: n, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: n },
      undefined,
      { primary: { resets_at: 1800000000, window_minutes: 300 } }
    );
  const rows = [
    { type: "session_meta", payload: { id: "chat" } },
    event(NOW - 3000, 10),
    event(NOW - 2000, 30),
    event(NOW - 1000, 60)
  ];
  await writeSession(path.join(personal, "sessions"), "chat.jsonl", rows);
  await writeSession(path.join(b, "sessions"), "chat.jsonl", rows);
  await writeFile(
    path.join(root, "ide-usage-windows.json"),
    JSON.stringify([
      { at: NOW - 4000, profile: path.basename(a) },
      { at: NOW - 2500, profile: path.basename(b) },
      { at: NOW - 1500 }
    ])
  );
  await writeFile(
    path.join(root, "ide-thread-shares.json"),
    JSON.stringify({
      ignored: [
        { id: "chat", profile: path.basename(b), start: 1, end: 3 },
        { id: "chat", profile: "personal", start: 4, end: 4 }
      ]
    })
  );
  for (const home of [personal, b]) {
    const result = await scanLocalUsageAndAccountTokenUsage({
      sessionsPath: path.join(home, "sessions"),
      profileRoot: root,
      usageAttributionDirectory: path.join(root, "usage"),
      intervals: new Map(["a", "b"].map((id) => [id, {
        window: "hourly" as const, startAt: NOW / 1_000 - 3, resetAt: NOW / 1_000 + 17_997
      }])),
      followerProfiles: new Map([
        ["a", a],
        ["b", b]
      ]),
      now: NOW,
      timeZone: TIME_ZONE,
      periodDays: 4
    });
    const direct = await scanLocalUsageSessions({
      sessionsPath: path.join(home, "sessions"),
      now: NOW,
      timeZone: TIME_ZONE,
      periodDays: 4
    });
    expect(direct.total.totalTokens).toBe(60);
    expect(result.localUsage.total.totalTokens).toBe(60);
    expect(result.localUsage.eventCount).toBe(3);
    expect(result.accountTokenUsage.windowsByAccount["a"]?.[0]?.totalTokens).toBe(10);
    expect(result.accountTokenUsage.windowsByAccount["b"]?.[0]?.totalTokens).toBe(50);
    expect(result.accountTokenUsage.exactByAccount).toMatchObject({ a: { totalTokens: 10 }, b: { totalTokens: 50 } });
  }
});

it("sums retained IDE profiles without an account list and never follows a profile link into desktop history", async () => {
  const root = await createTempDirectory();
  const desktop = path.join(root, "desktop");
  const ide = path.join(root, "ide-home");
  const old = followerHome(root, "previous");
  const now = new Date(NOW - 1000).toISOString();
  const record = async (home: string, n: number) =>
    writeSession(path.join(home, "sessions"), "rollout.jsonl", [tokenCountEvent(now, n)]);
  await record(desktop, 9999);
  await record(ide, 20);
  await record(old, 42);
  await record(path.join(root, "follower-homes", "backup"), 9999);
  await symlink(desktop, followerHome(root, "linked"), "junction");
  await symlink(path.join(desktop, "sessions"), path.join(old, "archived_sessions"), "junction");
  vi.stubEnv("CODEX_HOME", desktop);
  try {
    const service = new LocalUsageAnalyticsService({
      globalStoragePath: root,
      timeZone: TIME_ZONE,
      now: () => NOW,
      backgroundRefreshEnabled: false
    });
    await service.refreshNow();
    const { localUsage, accountTokenUsage } = await service.getSnapshots();
    expect(localUsage.total.totalTokens).toBe(62);
    expect(localUsage.eventCount).toBe(2);
    expect(accountTokenUsage.windowsByAccount).toEqual({});
  } finally {
    vi.unstubAllEnvs();
  }
});

it("backfills a warm pre-concurrency cache once without clearing the displayed usage", async () => {
  const root = await createTempDirectory();
  const original = new LocalUsageAnalyticsService({
    globalStoragePath: root, timeZone: TIME_ZONE, now: () => NOW, scanner: async () => readySnapshot(4, NOW, 42)
  });
  await original.refreshNow();
  const cachePath = path.join(root, ACCOUNT_TOKEN_USAGE_CACHE_FILE_NAME);
  const old = JSON.parse(await readFile(cachePath, "utf8"));
  delete old.snapshot.hourlyActivityByAccount;
  old.snapshot.includesTurnProgress = true;
  old.snapshot.concurrencyByAccount = {};
  await writeFile(cachePath, JSON.stringify(old));
  const scanner = vi.fn(async () => readySnapshot(4, NOW + 100, 42));
  const options = {
    globalStoragePath: root, timeZone: TIME_ZONE, now: () => NOW + 100, scanner,
    backgroundRefreshEnabled: false, rebuildLegacyCache: true
  };
  const updated = waitForRefresh();
  const dashboard = new LocalUsageAnalyticsService(options);
  expect((await dashboard.getSnapshot(updated.resolve)).status).toBe("ready");
  await updated.promise;
  const refreshed = await new LocalUsageAnalyticsService(options).getSnapshots();
  expect(refreshed.accountTokenUsage.hourlyActivityByAccount).toEqual({});
  expect(scanner).toHaveBeenCalledOnce();
});

describe("local usage history recovery", () => {
  const past = (days: number) => new Date(NOW - days * 86_400_000).toISOString().slice(0, 10);
  const model = "gpt-5.6-sol";

  function day(snapshot: DashboardLocalUsageViewModel, age: number, count: number, name = model) {
    const date = past(age);
    Object.assign(snapshot.byDay.find((row) => row.date === date)!, testTotals(count), { eventCount: 1 });
    snapshot.byDayAndModel.push({ date, model: name, ...testTotals(count) });
  }

  it.each([false, true])("restores absent and partial dates once across repeated scans (warm v10: %s)", async (warm) => {
    const root = await createTempDirectory();
    const previous = readySnapshotWithDailyCoverage(100, NOW);
    day(previous, 70, 100);
    day(previous, 12, 40);
    day(previous, 10, 5);
    const current = readySnapshotWithDailyCoverage(100, NOW);
    day(current, 12, 20);
    day(current, 10, 30);
    const coverage = { dailyStartDate: past(99), dailyEndDate: past(0) };
    const legacy = JSON.stringify({ schemaVersion: 9, snapshot: previous, coverage });
    await writeFile(path.join(root, "local-usage-analytics-v9.json"), legacy);
    if (warm) {
      await writeFile(path.join(root, LOCAL_USAGE_CACHE_FILE_NAME), JSON.stringify({ schemaVersion: 10, snapshot: current, coverage }));
    }
    const options = {
      globalStoragePath: root,
      timeZone: TIME_ZONE,
      now: () => NOW,
      backgroundRefreshEnabled: false,
      scanner: vi.fn(async () => structuredClone(current))
    };
    const service = new LocalUsageAnalyticsService(options);
    if (warm) {
      expect((await service.getSnapshot()).total.totalTokens).toBe(171);
      expect(options.scanner).not.toHaveBeenCalled();
    }
    await service.refresh();
    await service.refresh();
    const restored = await new LocalUsageAnalyticsService(options).getSnapshot();
    expect(deriveLocalUsageRange(restored, "7m").total.totalTokens).toBe(171);
    expect(deriveLocalUsageRange(restored, "7w").total.totalTokens).toBe(71);
    expect(deriveLocalUsageRange(restored, "14d").total.totalTokens).toBe(71);
    expect(restored.byModel).toEqual([{ model, ...testTotals(171) }]);
    expect(restored.eventCount).toBe(4);
    expect(await readFile(path.join(root, "local-usage-analytics-v9.json"), "utf8")).toBe(legacy);
  });

  it("keeps recent, conflicting and unverifiable rows out of the backfill", () => {
    const previous = readySnapshotWithDailyCoverage(100, NOW);
    const current = readySnapshotWithDailyCoverage(100, NOW);
    day(previous, 1, 100);
    day(previous, 10, 200);
    day(current, 10, 80, "new-model");
    day(previous, 20, 300);
    previous.byDayAndModel.at(-1)!.totalTokens = 10;
    expect(restoreHistoricalDays(current, previous, NOW)).toBe(current);
    day(previous, 50, 400);
    expect(restoreHistoricalDays(current, { ...previous, timeZone: "UTC" }, NOW)).toBe(current);
    const result = restoreHistoricalDays(current, previous, NOW);
    expect(result.total.totalTokens).toBe(481);
    expect(result.by3Hour).toBe(current.by3Hour);
    expect(result.by3HourAndModel).toBe(current.by3HourAndModel);
    expect(restoreHistoricalDays(result, previous, NOW)).toBe(result);
  });
});

it("replaces a fresh single-profile cache once and rebuilds its longer history from all profiles", async () => {
  const root = await createTempDirectory();
  const legacy = path.join(root, "local-usage-analytics-v9.json");
  const snapshot = readySnapshotWithDailyCoverage(60, NOW);
  await writeFile(
    legacy,
    JSON.stringify({
      schemaVersion: 9,
      snapshot,
      coverage: { dailyStartDate: snapshot.byDay[0]!.date, dailyEndDate: snapshot.byDay.at(-1)!.date }
    })
  );
  const old = new Date(NOW - 40 * 86400000).toISOString();
  const recent = new Date(NOW - 1000).toISOString();
  for (const [home, amount] of [
    [path.join(root, "ide-home"), 10],
    [followerHome(root, "old"), 20]
  ] as const) {
    await writeSession(path.join(home, "sessions"), "same.jsonl", [
      { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      tokenCountEvent(old, amount),
      tokenCountEvent(recent, 2 * amount)
    ]);
  }
  const combinedScanner = vi.fn(scanLocalUsageAndAccountTokenUsage);
  const options = {
    globalStoragePath: root,
    timeZone: TIME_ZONE,
    now: () => NOW,
    combinedScanner,
    backgroundRefreshEnabled: false,
    rebuildLegacyCache: true
  };
  const dashboard = new LocalUsageAnalyticsService(options);
  const updated = waitForRefresh();
  expect((await dashboard.getSnapshot(updated.resolve)).status).toBe("loading");
  await updated.promise;
  const aggregate = await new LocalUsageAnalyticsService(options).getSnapshot();
  expect(deriveLocalUsageRange(aggregate, "24h").total.totalTokens).toBe(60);
  expect(deriveLocalUsageRange(aggregate, "7m").total.totalTokens).toBe(90);
  expect(combinedScanner).toHaveBeenCalledOnce();
  expect(await readFile(legacy, "utf8")).toContain('"schemaVersion":9');
});
