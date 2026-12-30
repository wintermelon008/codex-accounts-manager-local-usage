import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearSharingNotice, queueSharingNotice, watchSharingNotices, type SharingNotice
} from "../src/sharing/sharingNotice";

let root: string;
const watchers: Array<{ dispose(): void }> = [];
const notice: SharingNotice = {
  id: "warning-id", role: "primary", peer: "设备甲", localVersion: "0.1.22-l5", reason: "missingVersion",
  account: "private-account@example.invalid", deadline: Date.now() + 86_400_000
};
const file = () => readFile(join(root, "sharing-notices-v1.json"), "utf8");
const delivered = async () => vi.waitFor(async () => {
  expect(JSON.parse(await file()).pending).toHaveLength(0);
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "manager-policy-notice-"));
});

afterEach(async () => {
  watchers.splice(0).forEach((watcher) => watcher.dispose());
  vi.restoreAllMocks();
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function openWindow() {
  const window = { showWarningMessage: vi.fn(async () => undefined), state: { focused: true, active: true } };
  watchers.push(watchSharingNotices(root, window));
  return window;
}

it("delivers a daemon notice once in a focused window and persists only the display text and opaque keys", async () => {
  await Promise.all([queueSharingNotice(root, notice), queueSharingNotice(root, notice)]);
  expect(await file()).not.toContain(notice.account);
  expect(await file()).not.toContain(notice.id);
  const a = openWindow();
  const b = openWindow();
  await delivered();
  const calls = [...a.showWarningMessage.mock.calls, ...b.showWarningMessage.mock.calls];
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject([
    expect.stringContaining("设备甲"),
    { modal: true, detail: expect.stringContaining(new Date(notice.deadline!).toLocaleString("zh-CN", { hour12: false })) },
    { title: "知道了", isCloseAffordance: true }
  ]);
  expect(JSON.stringify(calls)).toContain("24 小时");
  expect(JSON.stringify(calls)).toContain("升级到 l5");
  expect(JSON.stringify(calls)).toContain("重载 VS Code");
  await queueSharingNotice(root, notice);
  expect(JSON.parse(await file()).pending).toHaveLength(0);
});

it("does not redisplay resolved or expired grace warnings on the next startup", async () => {
  await queueSharingNotice(root, notice);
  await clearSharingNotice(root, notice.id);
  await queueSharingNotice(root, { ...notice, id: "expired", deadline: Date.now() - 1 });
  await queueSharingNotice(root, { ...notice, id: "expiry", reason: "unknownExpired", deadline: undefined });
  const window = openWindow();
  await delivered();
  expect(window.showWarningMessage).toHaveBeenCalledOnce();
  const text = JSON.stringify(window.showWarningMessage.mock.calls);
  expect(text).toContain("宽限期已结束");
  expect(text).not.toContain("宽限期将于");
});

it.each(["outdated", "unknownExpired"] as const)("distinguishes recoverable %s restrictions from legacy stops", async (reason) => {
  await queueSharingNotice(root, { ...notice, reason, deadline: undefined, autoRestore: true });
  const window = openWindow();
  await delivered();
  const text = JSON.stringify(window.showWarningMessage.mock.calls);
  expect(text).toContain("支持自动恢复的 l5");
  expect(text).toContain("自动恢复");
  expect(text).not.toContain("重新共享");
});

it("keeps the manual recovery instruction for quota mismatches", async () => {
  await queueSharingNotice(root, { ...notice, reason: "cycleMismatch", deadline: undefined, autoRestore: true });
  const window = openWindow();
  await delivered();
  const text = JSON.stringify(window.showWarningMessage.mock.calls);
  expect(text).toContain("重新共享");
  expect(text).not.toContain("自动恢复");
});

it("can queue other restrictions while the first modal is open, without overlapping across windows", async () => {
  let dismiss!: () => void;
  const held = new Promise<void>((resolve) => { dismiss = resolve; });
  const show = vi.fn(async () => { await held; return undefined; });
  await queueSharingNotice(root, notice);
  watchers.push(watchSharingNotices(root, { showWarningMessage: show, state: { focused: true, active: true } }));
  await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
  const other = openWindow();
  await queueSharingNotice(root, { ...notice, id: "policy", reason: "cycleMismatch", partial: true });
  expect(other.showWarningMessage).not.toHaveBeenCalled();
  dismiss();
  await delivered();
  expect(show).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(show.mock.calls[1])).toContain("其他账号不受影响");
});

it("groups simultaneous notices and retries after a failed delivery without an open Dashboard", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const window = openWindow();
  window.state.focused = false;
  await queueSharingNotice(root, { ...notice, id: "first", role: "follower", reason: "outdated", peerVersion: "0.1.22-l8" });
  await queueSharingNotice(root, { ...notice, id: "second", role: "follower", reason: "stopped", peer: "设备乙" });
  expect(window.showWarningMessage).not.toHaveBeenCalled();
  window.state.focused = true;
  window.showWarningMessage.mockRejectedValueOnce(new Error("window shutting down"));
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() => expect(console.warn).toHaveBeenCalledOnce());
  expect(JSON.parse(await file()).pending).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(5_000);
  await delivered();
  expect(window.showWarningMessage).toHaveBeenCalledTimes(2);
  const text = JSON.stringify(window.showWarningMessage.mock.calls[1]);
  expect(text).toContain("更新 Account Manager");
  expect(text).toContain("从设备版本 0.1.22-l5 比主设备版本 0.1.22-l8");
  expect(text).toContain("设备乙");
  expect(text).toContain("重新共享");
});
