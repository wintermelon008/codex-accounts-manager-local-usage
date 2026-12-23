import { describe, expect, it, vi } from "vitest";
import type { DashboardState } from "../src/domain/dashboard/types";

const { buildDashboardStateMock, backfillMissingResetCreditExpiriesMock } = vi.hoisted(() => ({
  buildDashboardStateMock: vi.fn(),
  backfillMissingResetCreditExpiriesMock: vi.fn()
}));

vi.mock("../src/application/dashboard/buildDashboardState", () => ({
  buildDashboardState: buildDashboardStateMock
}));

vi.mock("../src/presentation/dashboard/resetCreditsBackfill", () => ({
  backfillMissingResetCreditExpiries: backfillMissingResetCreditExpiriesMock
}));

import {
  DASHBOARD_LOCAL_USAGE_MIN_REFRESH_DELAY_MS,
  getDashboardLocalUsageRefreshDelay,
  publishDashboardSnapshot
} from "../src/presentation/dashboard/panel";
import {
  getDashboardAccountPage,
  getDashboardHealthFilter,
  getDashboardHealthFilterCounts,
  getDashboardSharingFilter,
  getDashboardSharingFilterCounts,
  getDashboardVisibleAccounts,
  getHighWeeklyQuotaHiddenAccountIds,
  getLowWeeklyQuotaAccountIds,
  getBlockedAccountIds,
  isDashboardAccountInvalid,
  isMailboxIntegrationActive,
  parsePercentageInput
} from "../webview-src/dashboard/helpers";
import { createInitialState, reducer } from "../webview-src/dashboard/state";
import { rotateAccountsAfterActive } from "../webview-src/dashboard/advancedAppearance";

const localUsage = {
  status: "ready" as const,
  isRefreshing: false,
  periodDays: 7,
  timeZone: "Asia/Shanghai",
  calculatedAt: 1,
  nextRefreshAt: 2,
  sourceFileCount: 1,
  eventCount: 1,
  total: {
    inputTokens: 10,
    cachedInputTokens: 2,
    outputTokens: 5,
    reasoningOutputTokens: 1,
    totalTokens: 15
  },
  by3Hour: [],
  by3HourAndModel: [],
  byDay: [],
  byModel: [],
  byDayAndModel: []
};

const accountTokenUsage = {
  status: "ready" as const,
  isRefreshing: false,
  calculatedAt: 1,
  nextRefreshAt: 2,
  windowsByAccount: {}
};

function createState(): DashboardState {
  return {
    lang: "en",
    panelTitle: "Quota Summary",
    brandSub: "sub",
    logoUri: "logo",
    settings: {
      dashboardTheme: "dark",
      advancedAppearanceEnabled: false,
      localUsageDefaultRange: "7d",
      localUsageEnabledRanges: ["24h", "7d"],
      proxyAddress: "",
      proxyAddresses: [""],
      localUsageShowEquivalentPrice: true,
      displayLanguage: "en",
      autoRefreshMinutes: 0,
      autoStartQuotaCountdownEnabled: false,
      backgroundTokenRefreshEnabled: true,
      forceFastModeEnabled: false,
      autoSwitchEnabled: false,
      hotSwitchEnabled: false,
      seamlessSwitchEnabled: false,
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
        isActive: true,
        showInStatusBar: false,
        healthKind: "healthy",
        dismissedHealth: false,
        metrics: [],
        resetCreditsAvailable: 1
      } as DashboardState["accounts"][number]
    ]
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | "timeout"> {
  return Promise.race([
    promise,
    new Promise<"timeout">((resolve) => {
      setTimeout(() => resolve("timeout"), timeoutMs);
    })
  ]);
}

describe("Dashboard account selection", () => {
  it("starts the solar-system order with the account after the active account", () => {
    const accounts = [
      { id: "account-a" },
      { id: "account-b" },
      { id: "account-c" },
      { id: "account-d" }
    ] as DashboardState["accounts"];

    expect(rotateAccountsAfterActive(accounts, "account-b").map((account) => account.id)).toEqual([
      "account-c",
      "account-d",
      "account-a"
    ]);
    expect(rotateAccountsAfterActive(accounts, "missing").map((account) => account.id)).toEqual([
      "account-a",
      "account-b",
      "account-c",
      "account-d"
    ]);
  });

  it("paginates the displayed account set and clamps a removed last page", () => {
    const accounts = Array.from({ length: 101 }, (_, index) => `account-${index + 1}`);

    expect(getDashboardAccountPage(accounts, 1)).toMatchObject({
      page: 1,
      pageCount: 11,
      startIndex: 0,
      endIndex: 10,
      accounts: accounts.slice(0, 10)
    });
    expect(getDashboardAccountPage(accounts, 3)).toMatchObject({
      page: 3,
      pageCount: 11,
      startIndex: 20,
      endIndex: 30,
      accounts: accounts.slice(20, 30)
    });
    expect(getDashboardAccountPage(accounts.slice(0, 50), 3, 50)).toMatchObject({
      page: 1,
      pageCount: 1,
      startIndex: 0,
      endIndex: 50,
      accounts: accounts.slice(0, 50)
    });
    expect(getDashboardAccountPage(accounts, 2, 10)).toMatchObject({
      page: 2,
      pageCount: 11,
      startIndex: 10,
      endIndex: 20,
      accounts: accounts.slice(10, 20)
    });
    expect(getDashboardAccountPage(accounts, 99, 20)).toMatchObject({
      page: 6,
      pageCount: 6,
      startIndex: 100,
      endIndex: 101,
      accounts: accounts.slice(100)
    });
  });

  it("targets all non-hidden accounts whose weekly quota is at or below 3%", () => {
    const accounts = [
      {
        id: "below-threshold",
        isHidden: false,
        metrics: [{ key: "weekly", label: "Weekly", percentage: 2.99, visible: true }]
      },
      {
        id: "at-threshold",
        isHidden: false,
        metrics: [{ key: "weekly", label: "Weekly", percentage: 3, visible: true }]
      },
      {
        id: "hidden-low-quota",
        isHidden: true,
        metrics: [{ key: "weekly", label: "Weekly", percentage: 1, visible: true }]
      },
      {
        id: "no-weekly-window",
        isHidden: false,
        metrics: [{ key: "weekly", label: "Weekly", percentage: 1, visible: false }]
      },
      {
        id: "outside-current-page",
        isHidden: false,
        metrics: [{ key: "weekly", label: "Weekly", percentage: 2, visible: true }]
      }
    ] as DashboardState["accounts"];

    const currentPage = getDashboardAccountPage(accounts, 1, 2).accounts;
    expect(getLowWeeklyQuotaAccountIds(currentPage)).toEqual(["below-threshold", "at-threshold"]);
    expect(getLowWeeklyQuotaAccountIds(accounts)).toEqual(["below-threshold", "at-threshold", "outside-current-page"]);
  });

  it("targets hidden accounts at or above 90% weekly quota across all groups", () => {
    const accounts = [
      {
        id: "above-threshold",
        isHidden: true,
        accountGroup: "A",
        metrics: [{ key: "weekly", label: "Weekly", percentage: 90.01, visible: true }]
      },
      {
        id: "at-threshold",
        isHidden: true,
        accountGroup: "B",
        metrics: [{ key: "weekly", label: "Weekly", percentage: 90, visible: true }]
      },
      {
        id: "visible-high-quota",
        isHidden: false,
        metrics: [{ key: "weekly", label: "Weekly", percentage: 99, visible: true }]
      },
      {
        id: "no-weekly-window",
        isHidden: true,
        metrics: [{ key: "weekly", label: "Weekly", percentage: 99, visible: false }]
      }
    ] as DashboardState["accounts"];

    expect(getHighWeeklyQuotaHiddenAccountIds(accounts)).toEqual(["above-threshold", "at-threshold"]);
  });

  it("uses custom inclusive weekly quota thresholds", () => {
    const accounts = [
      {
        id: "hide-at-custom-threshold",
        isHidden: false,
        metrics: [{ key: "weekly", label: "Weekly", percentage: 4.5, visible: true }]
      },
      {
        id: "show-at-custom-threshold",
        isHidden: true,
        metrics: [{ key: "weekly", label: "Weekly", percentage: 87.5, visible: true }]
      }
    ] as DashboardState["accounts"];

    expect(getLowWeeklyQuotaAccountIds(accounts, 4.5)).toEqual(["hide-at-custom-threshold"]);
    expect(getHighWeeklyQuotaHiddenAccountIds(accounts, 87.5)).toEqual(["show-at-custom-threshold"]);
  });

  it("targets every real account with a Mailbox deactivation notice", () => {
    const accounts = [
      { id: "eligible", accountKind: "chatgpt", healthKind: "reauthorize", mailboxDeactivated: true },
      { id: "refresh-token", accountKind: "chatgpt", healthKind: "refresh_token_invalid", mailboxDeactivated: true },
      { id: "access-token", accountKind: "chatgpt", healthKind: "access_token_invalid", mailboxDeactivated: true },
      { id: "missing-notice", accountKind: "chatgpt", healthKind: "reauthorize", mailboxDeactivated: false },
      { id: "refresh-failed", accountKind: "chatgpt", healthKind: "refresh_failed", mailboxDeactivated: true },
      { id: "virtual", accountKind: "sub2api", healthKind: "reauthorize", mailboxDeactivated: true }
    ] as DashboardState["accounts"];

    expect(getBlockedAccountIds(accounts)).toEqual(["eligible", "refresh-token", "access-token", "refresh-failed"]);
  });

  it("exposes blocked-account removal only while Mailbox is registered and usable", () => {
    expect(isMailboxIntegrationActive(undefined)).toBe(false);
    expect(isMailboxIntegrationActive([])).toBe(false);
    expect(isMailboxIntegrationActive([{ id: "mailbox", status: "inactive" }])).toBe(false);
    expect(isMailboxIntegrationActive([{ id: "mailbox", status: "error" }])).toBe(false);
    expect(isMailboxIntegrationActive([{ id: "mailbox", status: "ready" }])).toBe(true);
    expect(isMailboxIntegrationActive([{ id: "mailbox", status: "active" }])).toBe(true);
  });

  it("accepts only percentage-formatted values in the weekly quota inputs", () => {
    expect(parsePercentageInput("3%")).toBe(3);
    expect(parsePercentageInput(" 3.5% ")).toBe(3.5);
    expect(parsePercentageInput("0%")).toBe(0);
    expect(parsePercentageInput("100%")).toBe(100);
    expect(parsePercentageInput("3")).toBeUndefined();
    expect(parsePercentageInput("101%")).toBeUndefined();
    expect(parsePercentageInput("-1%")).toBeUndefined();
  });

  it("deselects only accounts that were actually hidden", () => {
    let state = createInitialState();
    state = reducer(state, { type: "toggle-select", accountId: "hidden-account" });
    state = reducer(state, { type: "toggle-select", accountId: "still-selected" });

    const nextState = reducer(state, { type: "deselect-accounts", accountIds: ["hidden-account"] });

    expect(nextState.selectedAccountIds).toEqual(["still-selected"]);
  });

  it("clears every selected account from the batch selection", () => {
    let state = createInitialState();
    state = reducer(state, { type: "toggle-select", accountId: "first-account" });
    state = reducer(state, { type: "toggle-select", accountId: "second-account" });

    expect(reducer(state, { type: "clear-selection" }).selectedAccountIds).toEqual([]);
  });

  it("clears accounts that leave the group filter while retaining visible selections", () => {
    const dashboardState = createState();
    dashboardState.settings = {
      ...dashboardState.settings,
      seamlessSwitchGroupAVisible: false
    };
    dashboardState.accounts = [
      {
        id: "ungrouped-account",
        isHidden: false
      },
      {
        id: "group-a-account-1",
        accountGroup: "A",
        isHidden: false
      },
      {
        id: "group-a-account-2",
        accountGroup: "A",
        isHidden: false
      },
      {
        id: "hidden-account",
        isHidden: true
      }
    ] as DashboardState["accounts"];

    let state = createInitialState();
    for (const accountId of ["ungrouped-account", "group-a-account-1", "group-a-account-2", "hidden-account"]) {
      state = reducer(state, { type: "toggle-select", accountId });
    }

    const visibleAccountIds = getDashboardVisibleAccounts(dashboardState.accounts, dashboardState.settings, false).map(
      (account) => account.id
    );
    const nextState = reducer(state, { type: "reconcile-selection-scope", visibleAccountIds });

    expect(nextState.selectedAccountIds).toEqual(["ungrouped-account"]);
  });

  it("intersects selected Free/Plus/Pro plans with the existing group and hidden-account filters", () => {
    const dashboardState = createState();
    dashboardState.settings = {
      ...dashboardState.settings,
      seamlessSwitchGroupBVisible: false
    };
    dashboardState.accounts = [
      { id: "free-a", planType: "free", accountGroup: "A", isHidden: false },
      { id: "plus-a", planType: "plus", accountGroup: "A", isHidden: false },
      { id: "pro-b", planType: "pro_20x", accountGroup: "B", isHidden: false },
      { id: "pro-hidden", planType: "pro", accountGroup: "A", isHidden: true },
      { id: "team-a", planType: "team", accountGroup: "A", isHidden: false }
    ] as DashboardState["accounts"];

    expect(
      getDashboardVisibleAccounts(dashboardState.accounts, dashboardState.settings, false, ["free", "pro"]).map(
        (account) => account.id
      )
    ).toEqual(["free-a"]);
    expect(
      getDashboardVisibleAccounts(dashboardState.accounts, dashboardState.settings, true, ["free", "pro"]).map(
        (account) => account.id
      )
    ).toEqual(["free-a", "pro-hidden"]);
    expect(
      getDashboardVisibleAccounts(dashboardState.accounts, dashboardState.settings, false).map((account) => account.id)
    ).toEqual(["free-a", "plus-a", "team-a"]);
  });

  it("filters the account panel to currently invalid accounts without including dismissed health issues", () => {
    const dashboardState = createState();
    dashboardState.accounts = [
      { id: "healthy", healthKind: "healthy", dismissedHealth: false, isHidden: false },
      { id: "reauthorize", healthKind: "reauthorize", dismissedHealth: false, isHidden: false },
      { id: "refresh-failed", healthKind: "refresh_failed", dismissedHealth: false, isHidden: false },
      { id: "dismissed", healthKind: "disabled", dismissedHealth: true, isHidden: false },
      { id: "disabled", healthKind: "disabled", dismissedHealth: false, isHidden: false },
      {
        id: "quota-usable",
        healthKind: "healthy",
        availability: "quota_limited",
        renewal: "succeeded",
        dismissedHealth: false,
        isHidden: false
      },
      { id: "hidden-invalid", healthKind: "access_token_invalid", dismissedHealth: false, isHidden: true }
    ] as DashboardState["accounts"];

    expect(isDashboardAccountInvalid(dashboardState.accounts[0])).toBe(false);
    expect(isDashboardAccountInvalid(dashboardState.accounts[1])).toBe(true);
    expect(isDashboardAccountInvalid(dashboardState.accounts[2])).toBe(false);
    expect(isDashboardAccountInvalid(dashboardState.accounts[3])).toBe(false);
    expect(isDashboardAccountInvalid(dashboardState.accounts[4])).toBe(true);
    expect(isDashboardAccountInvalid(dashboardState.accounts[5])).toBe(false);
    expect(
      getDashboardVisibleAccounts(dashboardState.accounts, dashboardState.settings, false, [], true).map(
        (account) => account.id
      )
    ).toEqual(["reauthorize", "disabled"]);
  });

  it("finds hidden outgoing shares and distinguishes them from received accounts", () => {
    const dashboardState = createState();
    dashboardState.accounts = [
      { id: "shared", sharingState: "shared", isHidden: true },
      { id: "received", sharingState: "received", isHidden: false },
      { id: "return-pending", sharingState: "return_pending", isHidden: false },
      { id: "ordinary", isHidden: false }
    ] as DashboardState["accounts"];

    expect(dashboardState.accounts.map(getDashboardSharingFilter)).toEqual([
      "shared",
      "received",
      "received",
      undefined
    ]);
    expect(getDashboardSharingFilterCounts(dashboardState.accounts)).toEqual({ shared: 1, received: 2 });
    expect(
      getDashboardVisibleAccounts(dashboardState.accounts, dashboardState.settings, false, [], [], ["shared"]).map(
        (account) => account.id
      )
    ).toEqual(["shared"]);
    expect(
      getDashboardVisibleAccounts(
        dashboardState.accounts,
        dashboardState.settings,
        false,
        [],
        [],
        ["received"]
      ).map((account) => account.id)
    ).toEqual(["received", "return-pending"]);
  });

  it("filters account cards by the four stable account states", () => {
    const dashboardState = createState();
    dashboardState.accounts = [
      { id: "unknown", healthKind: "unverified", dismissedHealth: false, isHidden: false },
      {
        id: "usable-no-renewal",
        healthKind: "refresh_unavailable",
        availability: "usable",
        renewal: "unavailable",
        dismissedHealth: false,
        isHidden: false
      },
      {
        id: "quota-usable",
        healthKind: "healthy",
        availability: "quota_limited",
        renewal: "succeeded",
        dismissedHealth: false,
        isHidden: false
      },
      { id: "error", healthKind: "reauthorize", dismissedHealth: false, isHidden: false },
      { id: "healthy", healthKind: "healthy", dismissedHealth: false, isHidden: false },
      { id: "dismissed", healthKind: "disabled", dismissedHealth: true, isHidden: false }
    ] as DashboardState["accounts"];

    expect(dashboardState.accounts.map(getDashboardHealthFilter)).toEqual([
      "unknown",
      "usable_no_renewal",
      "usable",
      "auth_invalid",
      "usable",
      undefined
    ]);
    expect(getDashboardHealthFilterCounts(dashboardState.accounts)).toEqual({
      unknown: 1,
      usable_no_renewal: 1,
      usable: 2,
      auth_invalid: 1
    });
    expect(
      getDashboardVisibleAccounts(
        dashboardState.accounts,
        dashboardState.settings,
        false,
        [],
        ["unknown", "auth_invalid"]
      ).map((account) => account.id)
    ).toEqual(["unknown", "error"]);
  });

  it("clears only selections that leave the selected plan scope", () => {
    const dashboardState = createState();
    dashboardState.accounts = [
      { id: "free-account", planType: "free", isHidden: false },
      { id: "plus-account", planType: "plus", isHidden: false }
    ] as DashboardState["accounts"];

    let state = createInitialState();
    state = reducer(state, { type: "toggle-select", accountId: "free-account" });
    state = reducer(state, { type: "toggle-select", accountId: "plus-account" });
    const visibleAccountIds = getDashboardVisibleAccounts(dashboardState.accounts, dashboardState.settings, false, [
      "free"
    ]).map((account) => account.id);

    expect(reducer(state, { type: "reconcile-selection-scope", visibleAccountIds }).selectedAccountIds).toEqual([
      "free-account"
    ]);
  });

  it("keeps hidden accounts selected only while the hidden-account view is enabled", () => {
    const dashboardState = createState();
    dashboardState.accounts = [
      {
        id: "hidden-account",
        isHidden: true
      }
    ] as DashboardState["accounts"];

    let state = createInitialState();
    state = reducer(state, { type: "toggle-select", accountId: "hidden-account" });

    const shownHiddenAccountIds = getDashboardVisibleAccounts(
      dashboardState.accounts,
      dashboardState.settings,
      true
    ).map((account) => account.id);
    expect(
      reducer(state, { type: "reconcile-selection-scope", visibleAccountIds: shownHiddenAccountIds }).selectedAccountIds
    ).toEqual(["hidden-account"]);

    const hiddenAccountIds = getDashboardVisibleAccounts(dashboardState.accounts, dashboardState.settings, false).map(
      (account) => account.id
    );
    expect(
      reducer(state, { type: "reconcile-selection-scope", visibleAccountIds: hiddenAccountIds }).selectedAccountIds
    ).toEqual([]);
  });
});

describe("publishDashboardSnapshot", () => {
  it("includes the sanitized local usage snapshot without delaying the dashboard", async () => {
    const state = createState();
    buildDashboardStateMock.mockResolvedValue(state);
    backfillMissingResetCreditExpiriesMock.mockResolvedValue(false);
    const usageAnalytics = {
      getSnapshots: vi.fn(async () => ({ localUsage, accountTokenUsage }))
    };
    const scheduleLocalUsageRefresh = vi.fn();

    await publishDashboardSnapshot({
      repo: {} as never,
      settingsStore: {} as never,
      logoUri: "logo",
      announcementsState: state.announcements,
      setPanelTitle: vi.fn(),
      postMessage: vi.fn(async () => true),
      schedulePublishState: vi.fn(),
      scheduleLocalUsageRefresh,
      usageAnalytics: usageAnalytics as never
    });

    expect(usageAnalytics.getSnapshots).toHaveBeenCalledTimes(1);
    expect(buildDashboardStateMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "logo",
      state.announcements,
      localUsage,
      accountTokenUsage
    );
    expect(scheduleLocalUsageRefresh).toHaveBeenCalledWith(localUsage.nextRefreshAt);
  });

  it("schedules the first activity expiry even when no new events arrive", async () => {
    const state = createState();
    state.accounts = [{ ...state.accounts[0], activityRefreshAt: 1_800_000_000_000 }];
    buildDashboardStateMock.mockResolvedValue(state);
    backfillMissingResetCreditExpiriesMock.mockResolvedValue(false);
    const scheduleActivityRefresh = vi.fn();
    await publishDashboardSnapshot({
      repo: {} as never, settingsStore: {} as never, logoUri: "logo", announcementsState: state.announcements,
      setPanelTitle: vi.fn(), postMessage: vi.fn(async () => true), schedulePublishState: vi.fn(), scheduleActivityRefresh
    });
    expect(scheduleActivityRefresh).toHaveBeenCalledWith(1_800_000_000_000);
  });

  it("uses the aggregate deadline for active refreshes and throttles overdue retries", () => {
    expect(getDashboardLocalUsageRefreshDelay(20_000, 15_000)).toBe(5_000);
    expect(getDashboardLocalUsageRefreshDelay(14_999, 15_000)).toBe(DASHBOARD_LOCAL_USAGE_MIN_REFRESH_DELAY_MS);
  });

  it("publishes the current snapshot without waiting for reset credits backfill", async () => {
    const state = createState();
    let resolveBackfill: (value: boolean) => void = () => undefined;

    buildDashboardStateMock.mockResolvedValue(state);
    backfillMissingResetCreditExpiriesMock.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveBackfill = resolve;
        })
    );

    const setPanelTitle = vi.fn();
    const postMessage = vi.fn(async () => true);
    const schedulePublishState = vi.fn();

    const result = await withTimeout(
      publishDashboardSnapshot({
        repo: {} as never,
        settingsStore: {} as never,
        logoUri: "logo",
        announcementsState: state.announcements,
        setPanelTitle,
        postMessage,
        schedulePublishState
      }),
      50
    );

    expect(result).not.toBe("timeout");
    expect(setPanelTitle).toHaveBeenCalledWith("Quota Summary");
    expect(postMessage).toHaveBeenCalledWith({
      type: "dashboard:snapshot",
      state
    });
    expect(schedulePublishState).not.toHaveBeenCalled();

    resolveBackfill(true);
  });

  it("schedules a follow-up publish after backfill updates the repository", async () => {
    const state = createState();
    buildDashboardStateMock.mockResolvedValue(state);
    backfillMissingResetCreditExpiriesMock.mockImplementation(async (_repo, _accounts, onUpdated) => {
      onUpdated();
      return true;
    });

    const schedulePublishState = vi.fn();

    await publishDashboardSnapshot({
      repo: {} as never,
      settingsStore: {} as never,
      logoUri: "logo",
      announcementsState: state.announcements,
      setPanelTitle: vi.fn(),
      postMessage: vi.fn(async () => true),
      schedulePublishState
    });

    await Promise.resolve();

    expect(schedulePublishState).toHaveBeenCalledTimes(1);
  });

  it("drops an older snapshot when a newer publish has started", async () => {
    const olderState = createState();
    olderState.panelTitle = "Older";
    const newerState = createState();
    newerState.panelTitle = "Newer";
    let resolveOlder!: (state: DashboardState) => void;
    buildDashboardStateMock
      .mockImplementationOnce(() => new Promise<DashboardState>((resolve) => (resolveOlder = resolve)))
      .mockResolvedValueOnce(newerState);
    backfillMissingResetCreditExpiriesMock.mockResolvedValue(false);

    let revision = 1;
    const postMessage = vi.fn(async () => true);
    const setPanelTitle = vi.fn();
    const first = publishDashboardSnapshot({
      repo: {} as never,
      settingsStore: {} as never,
      logoUri: "logo",
      announcementsState: olderState.announcements,
      setPanelTitle,
      postMessage,
      schedulePublishState: vi.fn(),
      isCurrent: () => revision === 1
    });

    revision = 2;
    await publishDashboardSnapshot({
      repo: {} as never,
      settingsStore: {} as never,
      logoUri: "logo",
      announcementsState: newerState.announcements,
      setPanelTitle,
      postMessage,
      schedulePublishState: vi.fn(),
      isCurrent: () => revision === 2
    });
    resolveOlder(olderState);
    await first;

    expect(setPanelTitle).toHaveBeenCalledTimes(1);
    expect(setPanelTitle).toHaveBeenCalledWith("Newer");
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ type: "dashboard:snapshot", state: newerState });
  });
});
