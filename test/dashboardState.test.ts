import { describe, expect, it } from "vitest";
import {
  buildMetrics,
  resolveAccountUsageSources,
  resolveAccountLifetimeTokenUsage,
  resolveAccountTokenUsage,
  resolveWorkspaceDisplay,
  sortDashboardAccounts
} from "../src/application/dashboard/buildDashboardState";
import type { AccountTokenUsageSnapshot } from "../src/services/localUsageAnalytics";
import { formatPlanType, getDashboardCopy } from "../src/application/dashboard/copy";
import { sortDashboardAccountsForDisplay } from "../webview-src/dashboard/helpers";

describe("sortDashboardAccounts", () => {
  it("puts the current window account before active accounts", () => {
    const accounts = [
      { id: "active", isActive: true, createdAt: 3, email: "active@example.com" },
      { id: "current", isActive: false, createdAt: 2, email: "current@example.com" },
      { id: "other", isActive: false, createdAt: 1, email: "other@example.com" }
    ];

    const sorted = sortDashboardAccounts(accounts, "current");

    expect(sorted.map((account) => account.id)).toEqual(["current", "active", "other"]);
  });
});

describe("formatPlanType", () => {
  it("normalizes raw ChatGPT plan identifiers", () => {
    expect(formatPlanType("chatgptteamplan", "zh")).toBe("Business");
    expect(formatPlanType("chatgptbusinessplan", "zh")).toBe("Business");
    expect(formatPlanType("chatgptplusplan", "zh")).toBe("Plus");
  });
});

describe("resolveWorkspaceDisplay", () => {
  it("uses a neutral Workspace label for collaborative spaces", () => {
    expect(
      resolveWorkspaceDisplay({
        id: "workspace-account",
        email: "dev@example.com",
        accountName: "Platform",
        accountStructure: "organization",
        isActive: false,
        createdAt: 1,
        updatedAt: 1
      })
    ).toBe("Workspace | Platform");
  });
});

describe("buildMetrics", () => {
  it("labels a Free 30-day quota as monthly", () => {
    const metrics = buildMetrics(
      {
        id: "free-account",
        email: "free@example.com",
        isActive: true,
        planType: "chatgptfreeplan",
        createdAt: 1,
        updatedAt: 1,
        quotaSummary: {
          hourlyPercentage: 0,
          weeklyPercentage: 1,
          weeklyWindowMinutes: 43_200,
          weeklyWindowPresent: true
        }
      },
      getDashboardCopy("zh"),
      "zh"
    );

    expect(metrics).toHaveLength(1);
    expect(metrics[0]?.label).toBe("每月");
  });

  it.each(["chatgptfreeplan", "ChatGPT K-12 Plan", "plus", "pro"])(
    "keeps a restored 5-hour metric visible for %s accounts",
    (planType) => {
      const metrics = buildMetrics(
        {
          id: "free-windowed-account",
          email: "free-windowed@example.com",
          isActive: true,
          planType,
          createdAt: 1,
          updatedAt: 1,
          quotaSummary: {
            hourlyPercentage: 100,
            hourlyResetTime: 1_800_018_000,
            hourlyWindowMinutes: 300,
            hourlyWindowPresent: true,
            weeklyPercentage: 100,
            weeklyWindowMinutes: 43_200,
            weeklyWindowPresent: true
          }
        },
        getDashboardCopy("zh"),
        "zh"
      );

      expect(metrics.map((metric) => metric.key)).toEqual(["hourly", "weekly"]);
      expect(metrics[0]?.label).toBe("5小时");
      expect(metrics[1]?.label).toBe("每月");
    }
  );

  it("shows Code Review only when the API reports that window", () => {
    const metrics = buildMetrics(
      {
        id: "business-account",
        email: "business@example.com",
        isActive: true,
        planType: "business",
        createdAt: 1,
        updatedAt: 1,
        quotaSummary: {
          hourlyPercentage: 90,
          hourlyWindowPresent: true,
          weeklyPercentage: 80,
          weeklyWindowPresent: true,
          codeReviewPercentage: 65,
          codeReviewResetTime: 1_800_000_000,
          codeReviewWindowPresent: true
        }
      },
      getDashboardCopy("zh"),
      "zh"
    );

    expect(metrics).toContainEqual(
      expect.objectContaining({ key: "code-review", label: "代码审查", percentage: 65, visible: true })
    );
  });
});

describe("resolveAccountTokenUsage", () => {
  it("keeps waiting relationships out of shared usage even if a stale marker is still in the index", () => {
    const account = { id: "a", email: "fixture@example.invalid", isActive: false, createdAt: 1, updatedAt: 1 };
    const waiting = { syncId: "waiting", state: "awaitingUpgrade" as const, role: "primary" as const,
      peerUserId: "old", accountIds: ["a"], version: 7 };
    const source = { syncId: "waiting", accountId: "a", sourceRole: "follower" as const, sourceLabel: "Old", sourceUserId: "old" };
    const sharing = {
      userId: "primary", displayName: "Primary", relayConfigured: true, peers: [], pendingRequests: [],
      credentialSyncs: [waiting], accountUsageSources: [source]
    };
    expect(resolveAccountUsageSources(account, undefined, undefined, sharing, "en")).toBeUndefined();
    const stale = { ...account, credentialSync: { ...waiting, since: 1 } };
    expect(resolveAccountUsageSources(stale, undefined, undefined, sharing, "en")).toBeUndefined();
    const rows = resolveAccountUsageSources(stale, undefined, undefined, {
      ...sharing,
      credentialSyncs: [waiting, { ...waiting, state: "active", syncId: "other", peerUserId: "other" }],
      accountUsageSources: [source, { ...source, syncId: "other", sourceUserId: "other" }]
    }, "en");
    expect(rows?.map((row) => row.sourceUserId)).toEqual(["primary", "other"]);
  });

  it("does not reuse a legacy report from a past week even after a fresh scan", () => {
    const startAt = Date.parse("2026-12-29T07:35:42+08:00") / 1000;
    const resetAt = startAt + 7 * 86400;
    const now = (startAt + 60) * 1000;
    const totals = {
      byModel: [], cachedInputTokens: 0, reasoningOutputTokens: 0, outputTokens: 0,
      eventCount: 1, lastObservedAt: now - 1, window: "weekly" as const, startAt, resetAt
    };
    const account = {
      id: "shared", email: "account@example.com", isActive: true, createdAt: 1, updatedAt: 1,
      credentialSync: { role: "primary" as const, syncId: "sync", peerUserId: "peer", since: 1 },
      quotaSummary: { weeklyWindowPresent: true, weeklyWindowMinutes: 10080, weeklyResetTime: resetAt,
        hourlyPercentage: 100, weeklyPercentage: 65, codeReviewPercentage: 100 }
    };
    const localUsage = resolveAccountTokenUsage(account, {
      status: "ready", isRefreshing: false, calculatedAt: now, windowsByAccount: {},
      exactByAccount: { shared: { ...totals, totalTokens: 31, inputTokens: 31 } }
    }, now);
    const peer = { accountId: account.id, syncId: "sync", sourceRole: "follower" as const,
      sourceUserId: "peer", sourceLabel: "peer", calculatedAt: now };
    const usage = { ...totals, totalTokens: 27, inputTokens: 27, status: "tracking" as const };
    const rows = resolveAccountUsageSources(account, localUsage, undefined, {
      userId: "self", displayName: "Self", relayConfigured: true, peers: [], pendingRequests: [],
      accountUsageSources: [
        { ...peer, tokenUsage: usage },
        { ...peer, tokenUsage: { ...usage, startAt: undefined, resetAt: startAt - 19 * 86400 } },
        { ...peer, tokenUsage: { ...usage, startAt: startAt - 86400 } }
      ]
    }, "zh", now);
    expect(rows?.map((row) => row.tokenUsage?.totalTokens)).toEqual([31, 27, undefined, undefined]);
    expect(rows?.map((row) => row.windowStartedAt)).toEqual([startAt * 1000, startAt * 1000, undefined, undefined]);
    expect(rows?.slice(2).every((row) => row.cycleMismatch)).toBe(true);
    expect(account.quotaSummary.weeklyPercentage).toBe(65);
  });

  it("keeps follower cards local even when a shared usage source is present in state", () => {
    const localTokenUsage = {
      status: "waiting" as const,
      window: "hourly" as const,
      resetAt: 1_800_000_000,
      calculatedAt: 1_800_000_123_000,
      byModel: [],
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0
    };
    const account = {
      id: "account",
      email: "account@example.com",
      isActive: true,
      createdAt: 1,
      updatedAt: 1,
      credentialSync: {
        syncId: "sync-follower",
        role: "follower" as const,
        peerUserId: "rw_primary_1234567890",
        since: 1
      }
    };
    const sources = resolveAccountUsageSources(
      account,
      localTokenUsage,
      undefined,
      {
        userId: "rw_follower_1234567890",
        displayName: "Follower",
        relayConfigured: true,
        peers: [],
        pendingRequests: [],
        accountUsageSources: [
          {
            accountId: "account",
            syncId: "sync-follower",
            sourceUserId: "rw_other_1234567890",
            sourceLabel: "Other",
            sourceRole: "follower",
            receivedAt: 2
          }
        ]
      },
      "zh"
    );

    expect(sources).toHaveLength(1);
    expect(sources?.[0]).toMatchObject({
      sourceRole: "follower",
      sourceUserId: "rw_follower_1234567890",
      calculatedAt: localTokenUsage.calculatedAt
    });

    const primarySources = resolveAccountUsageSources(
      { ...account, credentialSync: { ...account.credentialSync, role: "primary" as const } },
      localTokenUsage,
      undefined,
      {
        userId: "rw_primary_1234567890",
        displayName: "Primary",
        relayConfigured: true,
        peers: [],
        pendingRequests: [],
        accountUsageSources: [
          {
            accountId: "account",
            syncId: "sync-follower",
            sourceUserId: "rw_follower_1234567890",
            sourceLabel: "U280",
            sourceRole: "follower",
            receivedAt: 2
          }
        ]
      },
      "zh"
    );
    expect(primarySources).toHaveLength(2);
    expect(primarySources?.[0]).toMatchObject({ sourceLabel: "主设备（本机）", calculatedAt: localTokenUsage.calculatedAt });
    expect(primarySources?.[1]).toMatchObject({ sourceLabel: "U280", sourceRole: "follower" });
  });

  it("renders every follower source when one primary account is synced to multiple devices", () => {
    const account = {
      id: "account",
      email: "account@example.com",
      isActive: true,
      createdAt: 1,
      updatedAt: 1,
      credentialSync: {
        syncId: "sync-follower-a",
        role: "primary" as const,
        peerUserId: "rw_follower_a1234567890",
        since: 1
      }
    };
    const sources = resolveAccountUsageSources(
      account,
      undefined,
      undefined,
      {
        userId: "rw_primary_1234567890",
        displayName: "Primary",
        relayConfigured: true,
        peers: [],
        pendingRequests: [],
        credentialSyncs: [
          {
            syncId: "sync-follower-a",
            role: "primary",
            state: "active",
            peerUserId: "rw_follower_a1234567890",
            accountIds: [account.id],
            version: 2
          },
          {
            syncId: "sync-follower-b",
            role: "primary",
            state: "active",
            peerUserId: "rw_follower_b1234567890",
            accountIds: [account.id],
            version: 3
          }
        ],
        accountUsageSources: [
          {
            accountId: account.id,
            syncId: "sync-follower-a",
            sourceUserId: "rw_follower_a1234567890",
            sourceLabel: "U280",
            sourceRole: "follower",
            receivedAt: 2
          },
          {
            accountId: account.id,
            syncId: "sync-follower-b",
            sourceUserId: "rw_follower_b1234567890",
            sourceLabel: "Lab502",
            sourceRole: "follower",
            receivedAt: 3
          }
        ]
      },
      "zh"
    );

    expect(sources?.map((source) => source.sourceLabel)).toEqual(["主设备（本机）", "U280", "Lab502"]);
  });

  it("falls back to and aggregates the current weekly window when reset timestamps drift", () => {
    const weeklyResetAt = 1_800_604_800;
    const snapshot: AccountTokenUsageSnapshot = {
      status: "ready",
      isRefreshing: false,
      calculatedAt: weeklyResetAt * 1_000 - 1,
      windowsByAccount: {
        account: [
          {
            window: "weekly",
            resetAt: weeklyResetAt - 300,
            eventCount: 2,
            lastObservedAt: 1_800_000_100 * 1_000,
            byModel: [
              {
                model: "gpt-5.6-luna",
                inputTokens: 90,
                cachedInputTokens: 10,
                outputTokens: 20,
                reasoningOutputTokens: 5,
                totalTokens: 110
              }
            ],
            inputTokens: 90,
            cachedInputTokens: 10,
            outputTokens: 20,
            reasoningOutputTokens: 5,
            totalTokens: 110
          },
          {
            window: "weekly",
            resetAt: weeklyResetAt - 900,
            eventCount: 1,
            lastObservedAt: 1_800_100_000 * 1_000,
            byModel: [],
            inputTokens: 60,
            cachedInputTokens: 0,
            outputTokens: 10,
            reasoningOutputTokens: 0,
            totalTokens: 70
          }
        ]
      }
    };

    const usage = resolveAccountTokenUsage(
      {
        id: "account",
        email: "account@example.com",
        isActive: true,
        createdAt: 1,
        updatedAt: 1,
        quotaSummary: {
          hourlyWindowPresent: true,
          hourlyResetTime: 1_800_000_000,
          weeklyWindowPresent: true,
          weeklyResetTime: weeklyResetAt,
          weeklyWindowMinutes: 10_080
        }
      },
      snapshot
    );

    expect(usage).toMatchObject({
      status: "tracking",
      window: "weekly",
      resetAt: weeklyResetAt,
      totalTokens: 180
    });
  });

  it("resolves lifetime account usage independently of the current quota window", () => {
    const snapshot: AccountTokenUsageSnapshot = {
      status: "ready",
      isRefreshing: false,
      windowsByAccount: {},
      lifetimeByAccount: {
        account: {
          inputTokens: 100,
          cachedInputTokens: 10,
          outputTokens: 20,
          reasoningOutputTokens: 2,
          totalTokens: 120,
          byModel: [],
          windowCount: 2,
          lastObservedAt: 1_800_000_000 * 1_000
        }
      }
    };

    expect(
      resolveAccountLifetimeTokenUsage(
        {
          id: "account",
          email: "account@example.com",
          isActive: true,
          createdAt: 1,
          updatedAt: 1
        },
        snapshot
      )
    ).toMatchObject({ totalTokens: 120, windowCount: 2 });
  });
});

describe("sortDashboardAccountsForDisplay", () => {
  const account = (
    id: string,
    displayName: string,
    createdAt: number | undefined,
    quota: number | undefined,
    quotaResetAt: number | undefined,
    isActive = false,
    lastQuotaAt: number | undefined = undefined
  ) =>
    ({
      id,
      displayName,
      email: `${id}@example.com`,
      createdAt,
      isActive,
      lastQuotaAt,
      metrics: [
        {
          key: "weekly",
          label: "Weekly",
          percentage: quota,
          resetAt: quotaResetAt,
          visible: quota !== undefined
        }
      ]
    }) as DashboardState["accounts"][number];

  const accounts = [
    account("beta", "Beta", 200, 40, 30, false, 300),
    account("alpha", "Alpha", 100, 90, 20, false, 100),
    account("gamma", "Gamma", 300, 10, 40, false, 200)
  ];

  it("sorts by name, import time, remaining quota, and displayed quota reset time in both directions", () => {
    expect(sortDashboardAccountsForDisplay(accounts, { key: "name", direction: "asc" }).map((item) => item.id)).toEqual(
      ["alpha", "beta", "gamma"]
    );
    expect(
      sortDashboardAccountsForDisplay(accounts, { key: "name", direction: "desc" }).map((item) => item.id)
    ).toEqual(["gamma", "beta", "alpha"]);
    expect(
      sortDashboardAccountsForDisplay(accounts, { key: "createdAt", direction: "asc" }).map((item) => item.id)
    ).toEqual(["alpha", "beta", "gamma"]);
    expect(
      sortDashboardAccountsForDisplay(accounts, { key: "createdAt", direction: "desc" }).map((item) => item.id)
    ).toEqual(["gamma", "beta", "alpha"]);
    expect(
      sortDashboardAccountsForDisplay(accounts, { key: "quota", direction: "asc" }).map((item) => item.id)
    ).toEqual(["gamma", "beta", "alpha"]);
    expect(
      sortDashboardAccountsForDisplay(accounts, { key: "quota", direction: "desc" }).map((item) => item.id)
    ).toEqual(["alpha", "beta", "gamma"]);
    expect(
      sortDashboardAccountsForDisplay(accounts, { key: "quotaUpdatedAt", direction: "asc" }).map((item) => item.id)
    ).toEqual(["alpha", "beta", "gamma"]);
    expect(
      sortDashboardAccountsForDisplay(accounts, { key: "quotaUpdatedAt", direction: "desc" }).map((item) => item.id)
    ).toEqual(["gamma", "beta", "alpha"]);
  });

  it("uses the reset time shown below the main quota bar instead of the hourly bar", () => {
    const hourlyFirst = {
      ...account("hourly-first", "Hourly first", 100, 50, 2),
      metrics: [
        { key: "hourly", label: "5-hour", resetAt: 2, visible: true },
        { key: "weekly", label: "Weekly", resetAt: 200, visible: true }
      ]
    } as DashboardState["accounts"][number];
    const weeklyFirst = {
      ...account("weekly-first", "Weekly first", 200, 50, 1),
      metrics: [
        { key: "hourly", label: "5-hour", resetAt: 100, visible: true },
        { key: "weekly", label: "Weekly", resetAt: 50, visible: true }
      ]
    } as DashboardState["accounts"][number];

    expect(
      sortDashboardAccountsForDisplay([hourlyFirst, weeklyFirst], { key: "quotaUpdatedAt", direction: "asc" }).map(
        (item) => item.id
      )
    ).toEqual(["weekly-first", "hourly-first"]);
  });

  it("sorts names by the visible account email instead of the workspace label", () => {
    const zuluEmail = { ...account("zulu", "Personal", 100, 50, 100), email: "zulu@example.com" };
    const alphaEmail = { ...account("alpha", "Personal", 200, 50, 100), email: "alpha@example.com" };

    expect(
      sortDashboardAccountsForDisplay([zuluEmail, alphaEmail], { key: "name", direction: "asc" }).map((item) => item.id)
    ).toEqual(["alpha", "zulu"]);
  });

  it("keeps accounts without a sortable value at the end in either direction", () => {
    const withMissingQuota = [...accounts, account("missing", "Missing", 400, undefined, undefined)];

    expect(sortDashboardAccountsForDisplay(withMissingQuota, { key: "quota", direction: "asc" }).at(-1)?.id).toBe(
      "missing"
    );
    expect(sortDashboardAccountsForDisplay(withMissingQuota, { key: "quota", direction: "desc" }).at(-1)?.id).toBe(
      "missing"
    );
  });

  it("keeps the active account first and uses a stable identity tie-breaker", () => {
    const active = account("active", "Zulu", 500, 1, 500, true);
    const sameValue = account("same-value", "Alpha", 100, 50, 100);
    const other = account("other", "Beta", 100, 50, 100);

    expect(
      sortDashboardAccountsForDisplay([sameValue, active, other], { key: "name", direction: "asc" }).map(
        (item) => item.id
      )
    ).toEqual(["active", "other", "same-value"]);
    expect(
      sortDashboardAccountsForDisplay([other, sameValue], { key: "quotaUpdatedAt", direction: "desc" }).map(
        (item) => item.id
      )
    ).toEqual(["other", "same-value"]);
  });

  it("keeps the account loaded by this window before the globally active account", () => {
    const currentWindow = { ...account("current-window", "Zulu", 1, 10, 1), isCurrentWindowAccount: true };
    const globallyActive = account("global-active", "Alpha", 2, 90, 2, true);

    expect(
      sortDashboardAccountsForDisplay([globallyActive, currentWindow], { key: "name", direction: "asc" }).map(
        (item) => item.id
      )
    ).toEqual(["current-window", "global-active"]);
  });
});
