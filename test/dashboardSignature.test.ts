import { describe, expect, it } from "vitest";
import { buildDashboardStateSignature } from "../src/presentation/dashboard/signature";
import type { DashboardState } from "../src/domain/dashboard/types";

function createState(overrides?: {
  resetCreditsAvailable?: number;
  resetCreditsNextExpiresAt?: number;
  isHidden?: boolean;
  accountGroup?: "A" | "B" | "C";
  planType?: string;
  tokenUsage?: { totalTokens: number; resetAt: number };
  lifetimeUsageTotal?: number;
  quotaCountdownStartAvailable?: boolean;
  metricWindowMinutes?: number;
  mailboxDeactivated?: boolean;
}): DashboardState {
  return {
    lang: "zh",
    panelTitle: "title",
    brandSub: "sub",
    logoUri: "logo",
    settings: {
      dashboardTheme: "dark",
      advancedAppearanceEnabled: false,
      localUsageDefaultRange: "7d",
      localUsageEnabledRanges: ["7d"],
      proxyAddress: "",
      proxyAddresses: [""],
      localUsageShowEquivalentPrice: true,
      displayLanguage: "zh",
      autoRefreshMinutes: 0,
      autoStartQuotaCountdownEnabled: false,
      backgroundTokenRefreshEnabled: true,
      forceFastModeEnabled: false,
      autoSwitchEnabled: false,
      hotSwitchEnabled: true,
      seamlessSwitchEnabled: true,
      seamlessSwitchQuotaBandsEnabled: false,
      seamlessSwitchLowQuotaEnabled: false,
      seamlessSwitchQuotaBandSize: 20,
      seamlessSwitchThreshold: 3,
      seamlessSwitchGroupAVisible: true,
      seamlessSwitchGroupBVisible: true,
      seamlessSwitchGroupCVisible: true,
      hotSwitchGraceSeconds: 60,
      hotSwitchLongTurnPolicy: "defer",
      hourlyQuotaControlEnabled: false,
      autoSwitchReloadWindowEnabled: false,
      autoSwitchHourlyThreshold: 20,
      autoSwitchWeeklyThreshold: 20,
      hideWeeklyQuotaThreshold: 3,
      unhideWeeklyQuotaThreshold: 90,
      autoSwitchLockMinutes: 0,
      quotaWarningEnabled: false,
      quotaWarningThreshold: 20,
      quotaGreenThreshold: 60,
      quotaYellowThreshold: 20,
      codexAppRestartEnabled: false,
      codexAppRestartMode: "manual",
      codexAppPath: "",
      resolvedCodexAppPath: ""
    },
    copy: {} as DashboardState["copy"],
    tokenAutomation: {
      enabled: true
    },
    announcements: {
      announcements: [],
      unreadIds: []
    },
    indexHealth: {
      status: "healthy",
      availableBackups: 0
    },
    accounts: [
      {
        id: "account-1",
        email: "dev@example.com",
        displayName: "dev@example.com",
        tags: [],
        planTypeLabel: "Plus",
        planType: overrides?.planType ?? "plus",
        isActive: true,
        isHidden: overrides?.isHidden ?? false,
        accountGroup: overrides?.accountGroup,
        balancePoolEnabled: false,
        showInStatusBar: false,
        healthKind: "healthy",
        mailboxDeactivated: overrides?.mailboxDeactivated ?? false,
        dismissedHealth: false,
        metrics:
          overrides?.metricWindowMinutes == null
            ? []
            : [
                {
                  key: "weekly",
                  label: "Weekly",
                  percentage: 100,
                  resetAt: 1_800_000_000,
                  windowMinutes: overrides.metricWindowMinutes,
                  visible: true
                }
              ],
        quotaCountdownStartAvailable: overrides?.quotaCountdownStartAvailable ?? false,
        resetCreditsAvailable: overrides?.resetCreditsAvailable,
        resetCreditsNextExpiresAt: overrides?.resetCreditsNextExpiresAt,
        tokenUsage: overrides?.tokenUsage
          ? {
              status: "tracking",
              window: "hourly",
              resetAt: overrides.tokenUsage.resetAt,
              byModel: [],
              inputTokens: overrides.tokenUsage.totalTokens,
              cachedInputTokens: 0,
              outputTokens: 0,
              reasoningOutputTokens: 0,
              totalTokens: overrides.tokenUsage.totalTokens
            }
          : undefined,
        lifetimeTokenUsage:
          overrides?.lifetimeUsageTotal == null
            ? undefined
            : {
                inputTokens: overrides.lifetimeUsageTotal,
                cachedInputTokens: 0,
                outputTokens: 0,
                reasoningOutputTokens: 0,
                totalTokens: overrides.lifetimeUsageTotal,
                byModel: [],
                windowCount: 2
              }
      } as DashboardState["accounts"][number]
    ]
  };
}

describe("buildDashboardStateSignature", () => {
  it("publishes a changed source even when the metric values are unchanged", () => {
    const state = createState();
    const account = state.accounts[0]!;
    account.maxConcurrency = 1;
    account.averageTokenRate = 120;
    const before = buildDashboardStateSignature(state);
    account.maxConcurrencySource = { period: "previous", window: "hourly", windowMinutes: 60 };
    const afterPeak = buildDashboardStateSignature(state);
    expect(afterPeak).not.toBe(before);
    account.averageTokenRateSource = { period: "previous", window: "hourly", windowMinutes: 60 };
    expect(buildDashboardStateSignature(state)).not.toBe(afterPeak);
  });

  it("changes when reset credits expiry changes", () => {
    const before = buildDashboardStateSignature(createState({ resetCreditsAvailable: 1 }));
    const after = buildDashboardStateSignature(
      createState({ resetCreditsAvailable: 1, resetCreditsNextExpiresAt: 1_800_000_000 })
    );

    expect(after).not.toBe(before);
  });

  it("changes when an account is hidden or unhidden", () => {
    expect(buildDashboardStateSignature(createState({ isHidden: true }))).not.toBe(
      buildDashboardStateSignature(createState({ isHidden: false }))
    );
  });

  it("changes when the Mailbox deactivation marker changes", () => {
    expect(buildDashboardStateSignature(createState({ mailboxDeactivated: true }))).not.toBe(
      buildDashboardStateSignature(createState({ mailboxDeactivated: false }))
    );
  });

  it("changes when an account group or its visible-group setting changes", () => {
    const base = createState();
    const grouped = createState({ accountGroup: "A" });
    const groupFilterChanged: DashboardState = {
      ...base,
      settings: { ...base.settings, seamlessSwitchGroupAVisible: false }
    };

    expect(buildDashboardStateSignature(grouped)).not.toBe(buildDashboardStateSignature(base));
    expect(buildDashboardStateSignature(groupFilterChanged)).not.toBe(buildDashboardStateSignature(base));
  });

  it("changes when a shared account usage source changes", () => {
    const before = createState();
    const after: DashboardState = {
      ...before,
      accounts: [
        {
          ...before.accounts[0],
          tokenUsageSources: [
            {
              sourceUserId: "rw_follower_1234567890",
              sourceLabel: "U280",
              sourceRole: "follower",
              tokenUsage: {
                status: "tracking",
                window: "hourly",
                resetAt: 1_800_000_000,
                byModel: [],
                inputTokens: 40,
                cachedInputTokens: 0,
                outputTokens: 10,
                reasoningOutputTokens: 0,
                totalTokens: 50
              }
            }
          ]
        }
      ]
    };

    expect(buildDashboardStateSignature(after)).not.toBe(buildDashboardStateSignature(before));
  });

  it("changes when an account's raw plan type changes", () => {
    expect(buildDashboardStateSignature(createState({ planType: "free" }))).not.toBe(
      buildDashboardStateSignature(createState({ planType: "pro_20x" }))
    );
  });

  it("changes when the quota countdown starter becomes unavailable", () => {
    expect(buildDashboardStateSignature(createState({ quotaCountdownStartAvailable: true }))).not.toBe(
      buildDashboardStateSignature(createState({ quotaCountdownStartAvailable: false }))
    );
  });

  it("changes when a quota window reports a different duration", () => {
    expect(buildDashboardStateSignature(createState({ metricWindowMinutes: 7 * 24 * 60 }))).not.toBe(
      buildDashboardStateSignature(createState({ metricWindowMinutes: 30 * 24 * 60 }))
    );
  });

  it("changes when local usage settings or the cached aggregate changes", () => {
    const base = createState();
    const rangeChanged: DashboardState = {
      ...base,
      settings: {
        ...base.settings,
        localUsageEnabledRanges: ["14d"]
      }
    };
    const usageChanged: DashboardState = {
      ...base,
      localUsage: {
        status: "ready",
        isRefreshing: false,
        periodDays: 14,
        timeZone: "Asia/Shanghai",
        calculatedAt: 100,
        nextRefreshAt: 200,
        sourceFileCount: 1,
        eventCount: 1,
        total: {
          inputTokens: 10,
          cachedInputTokens: 2,
          outputTokens: 3,
          reasoningOutputTokens: 1,
          totalTokens: 13
        },
        by3Hour: [],
        by3HourAndModel: [],
        byDay: [
          {
            date: "2026-07-14",
            eventCount: 1,
            inputTokens: 10,
            cachedInputTokens: 2,
            outputTokens: 3,
            reasoningOutputTokens: 1,
            totalTokens: 13
          }
        ],
        byModel: [
          {
            model: "gpt-5.6-sol",
            inputTokens: 10,
            cachedInputTokens: 2,
            outputTokens: 3,
            reasoningOutputTokens: 1,
            totalTokens: 13
          }
        ],
        byDayAndModel: [
          {
            date: "2026-07-14",
            model: "gpt-5.6-sol",
            inputTokens: 10,
            cachedInputTokens: 2,
            outputTokens: 3,
            reasoningOutputTokens: 1,
            totalTokens: 13
          }
        ]
      }
    };

    const baseSignature = buildDashboardStateSignature(base);
    expect(buildDashboardStateSignature(rangeChanged)).not.toBe(baseSignature);
    expect(buildDashboardStateSignature(usageChanged)).not.toBe(baseSignature);
  });

  it("changes when an optional integration changes its status or metrics", () => {
    const base = createState();
    const ready: DashboardState = {
      ...base,
      integrations: [
        {
          id: "example.gateway",
          title: "Example Gateway",
          status: "ready",
          statusMessage: "Ready",
          details: [{ label: "Route", value: "local" }],
          metrics: [{ label: "Requests", value: "0" }],
          actions: [{ id: "activate", label: "Activate" }]
        }
      ]
    };
    const usedMore: DashboardState = {
      ...ready,
      integrations: [
        {
          ...ready.integrations![0]!,
          status: "active",
          metrics: [{ label: "Requests", value: "1" }]
        }
      ]
    };

    expect(buildDashboardStateSignature(ready)).not.toBe(buildDashboardStateSignature(base));
    expect(buildDashboardStateSignature(usedMore)).not.toBe(buildDashboardStateSignature(ready));
  });

  it("changes when quota-band balancing or pool membership changes", () => {
    const base = createState();
    const settingChanged: DashboardState = {
      ...base,
      settings: { ...base.settings, seamlessSwitchQuotaBandsEnabled: true }
    };
    const poolChanged: DashboardState = {
      ...base,
      accounts: [{ ...base.accounts[0]!, balancePoolEnabled: true }]
    };

    const baseSignature = buildDashboardStateSignature(base);
    expect(buildDashboardStateSignature(settingChanged)).not.toBe(baseSignature);
    expect(buildDashboardStateSignature(poolChanged)).not.toBe(baseSignature);
  });

  it("changes when an account sharing lease changes", () => {
    const base = createState();
    const shared: DashboardState = {
      ...base,
      accounts: [
        {
          ...base.accounts[0]!,
          sharingState: "shared",
          sharingPeerUserId: "rw_peer_1234567890",
          sharingExpiresAt: 1_800_000_000_000
        }
      ]
    };
    expect(buildDashboardStateSignature(shared)).not.toBe(buildDashboardStateSignature(base));
  });

  it("changes when the unified seamless switch threshold changes", () => {
    const base = createState();
    const changed: DashboardState = {
      ...base,
      settings: { ...base.settings, seamlessSwitchThreshold: 1 }
    };

    expect(buildDashboardStateSignature(changed)).not.toBe(buildDashboardStateSignature(base));
  });

  it("changes when quota-band, low-quota, or threshold settings change", () => {
    const base = createState();
    const sizeChanged: DashboardState = {
      ...base,
      settings: { ...base.settings, seamlessSwitchQuotaBandSize: 33 }
    };
    const thresholdChanged: DashboardState = {
      ...base,
      settings: { ...base.settings, seamlessSwitchThreshold: 5 }
    };
    const lowQuotaChanged: DashboardState = {
      ...base,
      settings: { ...base.settings, seamlessSwitchLowQuotaEnabled: true }
    };

    const baseSignature = buildDashboardStateSignature(base);
    expect(buildDashboardStateSignature(sizeChanged)).not.toBe(baseSignature);
    expect(buildDashboardStateSignature(thresholdChanged)).not.toBe(baseSignature);
    expect(buildDashboardStateSignature(lowQuotaChanged)).not.toBe(baseSignature);
  });

  it("changes when the hot-switch grace period or long-turn policy changes", () => {
    const base = createState();
    const graceChanged: DashboardState = {
      ...base,
      settings: { ...base.settings, hotSwitchGraceSeconds: 30 }
    };
    const policyChanged: DashboardState = {
      ...base,
      settings: { ...base.settings, hotSwitchLongTurnPolicy: "interruptAndContinue" }
    };

    const baseSignature = buildDashboardStateSignature(base);
    expect(buildDashboardStateSignature(graceChanged)).not.toBe(baseSignature);
    expect(buildDashboardStateSignature(policyChanged)).not.toBe(baseSignature);
  });

  it("changes when seamless switching is disabled", () => {
    const base = createState();
    const disabled: DashboardState = {
      ...base,
      settings: { ...base.settings, seamlessSwitchEnabled: false }
    };

    expect(buildDashboardStateSignature(disabled)).not.toBe(buildDashboardStateSignature(base));
  });

  it("changes when the advanced appearance is enabled", () => {
    const base = createState();
    const advanced = {
      ...base,
      settings: { ...base.settings, advancedAppearanceEnabled: true }
    };

    expect(buildDashboardStateSignature(advanced)).not.toBe(buildDashboardStateSignature(base));
  });

  it("changes when the selected proxy or proxy choices change", () => {
    const base = createState();
    const selected = {
      ...base,
      settings: {
        ...base.settings,
        proxyAddress: "http://proxy-a:7890",
        proxyAddresses: ["", "http://proxy-a:7890"]
      }
    };
    const choicesChanged = {
      ...base,
      settings: {
        ...base.settings,
        proxyAddresses: ["", "http://proxy-b:7890"]
      }
    };

    expect(buildDashboardStateSignature(selected)).not.toBe(buildDashboardStateSignature(base));
    expect(buildDashboardStateSignature(choicesChanged)).not.toBe(buildDashboardStateSignature(base));
  });

  it("changes when the current quota-window token counter changes or resets", () => {
    const before = createState({ tokenUsage: { totalTokens: 100, resetAt: 1_800_000_000 } });
    const usedMore = createState({ tokenUsage: { totalTokens: 200, resetAt: 1_800_000_000 } });
    const reset = createState({ tokenUsage: { totalTokens: 0, resetAt: 1_800_001_000 } });

    expect(buildDashboardStateSignature(usedMore)).not.toBe(buildDashboardStateSignature(before));
    expect(buildDashboardStateSignature(reset)).not.toBe(buildDashboardStateSignature(usedMore));
  });

  it("changes when cumulative account usage grows", () => {
    const before = createState({ lifetimeUsageTotal: 100 });
    const after = createState({ lifetimeUsageTotal: 200 });

    expect(buildDashboardStateSignature(after)).not.toBe(buildDashboardStateSignature(before));
  });

  it("changes when visible subscription or workspace fields change", () => {
    const beforeState = createState();
    const afterState = createState();
    afterState.accounts[0] = {
      ...afterState.accounts[0]!,
      subscriptionText: "2026-12-31 (90d)",
      workspaceLabel: "Workspace | Platform"
    };

    expect(buildDashboardStateSignature(afterState)).not.toBe(buildDashboardStateSignature(beforeState));
  });
});
