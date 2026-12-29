import type { ComponentChildren, VNode } from "preact";
import { describe, expect, it, vi } from "vitest";
import type { AccountHealthKind } from "../src/domain/accountHealth";
import type { DashboardAccountViewModel } from "../src/domain/dashboard/types";
import { ActionButton } from "../webview-src/dashboard/primitives";
import { SavedAccountCard } from "../webview-src/dashboard/savedAccountCard";
import { renderHealthPill } from "../webview-src/dashboard/accountMetricPrimitives";

vi.mock("preact/hooks", () => ({ useState: () => [false, vi.fn()] }));

type CardProps = Parameters<typeof SavedAccountCard>[0];
type ButtonProps = Parameters<typeof ActionButton>[0];

function renderCard(
  healthKind: AccountHealthKind,
  accountOverrides: Partial<DashboardAccountViewModel> = {},
  busy = false,
  cardOverrides: Partial<CardProps> = {}
) {
  const onAction = vi.fn();
  const tree = SavedAccountCard({
    account: {
      id: "selected-account",
      email: "test@example.invalid",
      accountKind: "chatgpt",
      healthKind,
      healthLabel: "状态提示",
      metrics: [],
      tags: [],
      ...accountOverrides
    } as DashboardAccountViewModel,
    lang: "zh",
    copy: { reauthorizeBtn: "重新认证", refreshBtn: "刷新配额" } as CardProps["copy"],
    settings: {} as CardProps["settings"],
    now: Date.now(),
    privacyMode: false,
    busy,
    reloadPromptPending: false,
    switchPending: false,
    reauthorizePending: false,
    refreshPending: false,
    copyImportJsonPending: false,
    copyImportJsonSucceeded: false,
    accountNameCopyPending: false,
    accountNameCopySucceeded: false,
    removePending: false,
    poolTogglePending: false,
    consumeResetCreditPending: false,
    providerActionPending: false,
    selected: false,
    onToggleSelected: vi.fn(),
    ...cardOverrides,
    onAction
  });
  const buttons: VNode<ButtonProps>[] = [];
  function visit(node: ComponentChildren): void {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== "object" || !("type" in node)) return;
    if (node.type === ActionButton) buttons.push(node as VNode<ButtonProps>);
    visit(node.props.children);
  }
  visit(tree);
  return { tree, buttons, button: buttons.find((node) => node.props.label === "重新认证"), onAction };
}

function collectText(node: ComponentChildren): string {
  if (node == null || typeof node === "boolean") {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(collectText).join("");
  }
  if (typeof node === "object" && "props" in node) {
    return collectText(node.props.children);
  }
  return "";
}

describe("saved account reauthorization key", () => {
  it("uses the existing quota refresh button to request usage from all followers", () => {
    const account: Partial<DashboardAccountViewModel> = {
      credentialSyncRole: "primary",
      tokenUsageSources: [{
        sourceUserId: "online",
        syncId: "sync-online",
        sourceLabel: "U280",
        sourceRole: "follower",
        refreshStatus: "pending",
        refreshExpiresAt: 100
      }, {
        sourceUserId: "offline",
        syncId: "sync-offline",
        sourceLabel: "Lab",
        sourceRole: "follower",
        stale: true
      }]
    };
    const props = { sharedUsageRefreshAvailable: true, now: 90 };
    const { tree, buttons, onAction } = renderCard("healthy", account, false, props);
    expect(collectText(tree)).toContain("等待设备更新");
    expect(buttons.every((node) => !node.props.label?.startsWith("更新从设备"))).toBe(true);
    const refresh = buttons.find((node) => node.props.label === "刷新配额");
    expect(refresh?.props).toMatchObject({ disabled: false, iconOnly: true });
    refresh?.props.onClick();
    expect(onAction).toHaveBeenCalledExactlyOnceWith("refresh", "selected-account", { refreshFollowerUsage: true });

    const ready = renderCard("healthy", {
      ...account,
      tokenUsageSources: account.tokenUsageSources?.map((source) => ({ ...source, refreshStatus: undefined }))
    }, false, props);
    expect(ready.buttons.find((node) => node.props.label === "刷新配额")?.props.disabled).toBe(false);

    const expired = renderCard("healthy", account, false, { ...props, now: 100 });
    expect(collectText(expired.tree)).toContain("本次未收到更新");
    const refreshButton = (card: ReturnType<typeof renderCard>) =>
      card.buttons.find((node) => node.props.label === "刷新配额");
    expect(refreshButton(expired)?.props.disabled).toBe(false);

    // A queued offline peer has no expiry. It must never lock local quota refresh.
    const queued = { ...account, tokenUsageSources: account.tokenUsageSources?.map((source) => ({
      ...source, refreshExpiresAt: undefined
    })) };
    expect(refreshButton(renderCard("healthy", queued, false, props))?.props.disabled).toBe(false);
    expect(refreshButton(renderCard("healthy", queued, true, { ...props, refreshPending: true }))?.props.disabled)
      .toBe(true);
    const follower = renderCard("healthy", { ...account, credentialSyncRole: "follower" }, false, props);
    follower.buttons.find((node) => node.props.label === "刷新配额")?.props.onClick();
    expect(follower.onAction).toHaveBeenCalledExactlyOnceWith("refresh", "selected-account");
  });

  it.each(["Enter", " "])("only intercepts %j when the card itself has focus", (key) => {
    const { tree } = renderCard("healthy");
    const sides = tree.props.children.props.children as VNode<{ onKeyDown: (event: KeyboardEvent) => void }>[];
    const face = {};
    for (const side of sides) {
      const preventDefault = vi.fn();
      const event = { key, currentTarget: face, target: {}, preventDefault };
      side.props.onKeyDown(event as unknown as KeyboardEvent);
      expect(preventDefault).not.toHaveBeenCalled();
      side.props.onKeyDown({ ...event, target: face } as unknown as KeyboardEvent);
      expect(preventDefault).toHaveBeenCalledOnce();
    }
  });

  it("keeps device totals separate and never labels an expired device report as current", () => {
    const { tree } = renderCard("healthy", {
      credentialSyncRole: "primary",
      metrics: [{ key: "hourly", visible: true, label: "5h", windowMinutes: 300 }],
      tokenUsageSources: [
        {
          sourceUserId: "rw_primary_1234567890",
          sourceLabel: "主设备（本机）",
          sourceRole: "primary",
          tokenUsage: {
            status: "tracking",
            window: "hourly",
            resetAt: new Date(2026, 11, 17, 21, 8).getTime() / 1000,
            byModel: [],
            inputTokens: 100,
            cachedInputTokens: 0,
            outputTokens: 20,
            reasoningOutputTokens: 0,
            totalTokens: 120
          }
        },
        {
          sourceUserId: "rw_follower_1234567890",
          sourceLabel: "U280",
          sourceRole: "follower",
          calculatedAt: new Date(2026, 11, 16, 18, 13, 22).getTime(),
          tokenUsage: {
            status: "tracking",
            window: "hourly",
            resetAt: new Date(2026, 11, 16, 19, 10).getTime() / 1000,
            byModel: [],
            inputTokens: 50,
            cachedInputTokens: 0,
            outputTokens: 10,
            reasoningOutputTokens: 0,
            totalTokens: 60
          }
        }
      ]
    }, false, { now: new Date(2026, 11, 17, 18, 30).getTime() });

    const text = collectText(tree);
    expect(text).toContain("主设备（本机）");
    expect(text).toContain("U280");
    expect(text).toContain("本轮开始 12/17 16:08");
    expect(text).not.toContain("本轮开始 12/16 14:10");
    expect(text).toContain("周期不一致");
    expect(text).toContain("最后刷新 12/16 18:13");
    expect(text).not.toContain("2026");
    expect(text).not.toContain("本轮窗口 Token: 180");
  });

  it.each<AccountHealthKind>(["refresh_failed", "refresh_token_invalid"])(
    "offers the existing key on yellow %s cards without making them red",
    (kind) => {
      const { tree, button, onAction } = renderCard(kind);
      expect(tree.props.class).toContain("health-warning");
      expect(tree.props.class).not.toContain("health-error");
      expect(button?.props.disabled).toBe(false);
      button?.props.onClick();
      expect(onAction).toHaveBeenCalledExactlyOnceWith("reauthorize", "selected-account");
    }
  );

  it.each([{}, { isActive: true }, { isHidden: true }])(
    "uses cyan for confirmed-usable renewal failure: %j",
    (overrides) => {
      const { tree, button, onAction } = renderCard("refresh_unavailable", overrides);
      expect(tree.props.class).toContain("health-usable");
      expect(tree.props.class).not.toContain("health-warning");
      expect(tree.props.class).not.toContain("health-unknown");
      expect(button?.props.disabled).toBe(false);
      button?.props.onClick();
      expect(onAction).toHaveBeenCalledExactlyOnceWith("reauthorize", "selected-account");
    }
  );

  it.each([{}, { isActive: true }, { isHidden: true }])(
    "gives unknown availability its own yellow card and an account-bound key: %j",
    (overrides) => {
      const { tree, button, onAction } = renderCard("refresh_unavailable_unverified", overrides);
      expect(tree.props.class).toContain("health-unknown");
      expect(tree.props.class).not.toContain("health-warning");
      expect(tree.props.class).not.toContain("health-error");
      expect(button?.props.disabled).toBe(false);
      button?.props.onClick();
      expect(onAction).toHaveBeenCalledExactlyOnceWith("reauthorize", "selected-account");
    }
  );

  it.each<AccountHealthKind>(["reauthorize", "access_token_invalid"])("keeps the existing key for %s", (kind) => {
    expect(renderCard(kind).button).toBeDefined();
  });

  it("never renders a separate gray unknown state", () => {
    const { tree, button, onAction } = renderCard("unverified", { isHidden: true });
    expect(tree.props.class).toContain("health-unknown");
    expect(button?.props.disabled).toBe(false);
    button?.props.onClick();
    expect(onAction).toHaveBeenCalledExactlyOnceWith("reauthorize", "selected-account");
  });

  it.each([
    ["healthy", "pill ok", "正常"],
    ["refresh_unavailable", "pill health-usable", "不可续期"],
    ["refresh_unavailable_unverified", "pill health-unknown", "未知"],
    ["unverified", "pill health-unknown", "未知"],
    ["refresh_failed", "pill health-unknown", "未知"],
    ["reauthorize", "pill error", "失效"]
  ] as const)("maps %s to a short four-state tag", (kind, className, label) => {
    const pill = renderHealthPill({ healthKind: kind, healthLabel: "原中文标签" } as DashboardAccountViewModel, "zh");
    expect(pill?.props.class).toBe(className);
    expect(pill?.props.children).toBe(label);
  });

  it.each<AccountHealthKind>(["healthy", "expiring"])("does not add a key to %s", (kind) => {
    expect(renderCard(kind).button).toBeUndefined();
  });

  it("preserves dismissed, virtual, manual-only and busy behavior", () => {
    expect(renderCard("refresh_unavailable", { dismissedHealth: true }).button).toBeUndefined();
    expect(renderCard("refresh_unavailable", { accountKind: "sub2api" }).button).toBeUndefined();
    expect(renderCard("refresh_unavailable", { manualOnly: true }).button).toBeUndefined();
    expect(renderCard("refresh_unavailable", {}, true).button?.props.disabled).toBe(true);
  });
});
