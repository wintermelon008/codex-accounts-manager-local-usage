import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import * as vscode from "vscode";
import { registerThreadSharing } from "../src/codex/threadSharing";
import { followerHome } from "../src/codex/followerHome";
import type { ThreadShareStatus } from "../src/domain/dashboard/types";

function events<T>() {
  const listeners = new Set<(e: T) => void>();
  return {
    on(listener: (e: T) => void) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    emit(value: T) {
      for (const listener of listeners) listener(value);
    }
  };
}

class Picker {
  step = 0;
  busy = false;
  title = "";
  canSelectMany = false;
  items: vscode.QuickPickItem[] = [];
  selectedItems: vscode.QuickPickItem[] = [];
  activeItems: vscode.QuickPickItem[] = [];
  buttons: vscode.QuickInputButton[] = [];
  accept = events<void>();
  hidden = events<void>();
  button = events<vscode.QuickInputButton>();
  selection = events<vscode.QuickPickItem[]>();
  onDidTriggerButton = this.button.on;
  onDidAccept = this.accept.on;
  onDidHide = this.hidden.on;
  onDidChangeSelection = this.selection.on;
  show = vi.fn();
  hide = () => this.hidden.emit();
  dispose = vi.fn(this.hide);
  choose(...indices: number[]) {
    this.selectedItems = indices.map((i) => this.items[i]!);
    this.selection.emit(this.selectedItems);
    if (!this.canSelectMany) this.accept.emit();
  }
}

let root: string;
let picker: Picker;
let start: () => Promise<void>;
let subscriptions: vscode.Disposable[];
let reports: ThreadShareStatus[];
let confirm: ReturnType<typeof vi.fn>;
const registry = () => JSON.parse(readFileSync(join(root, "ide-thread-shares.json"), "utf8"));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "manager-pick-"));
  const home = join(root, "ide-home");
  mkdirSync(join(home, "sessions"), { recursive: true });
  const file = join(home, "sessions", "chat.jsonl");
  writeFileSync(file, '{"type":"session_meta","payload":{"id":"chat"}}\n');
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, source TEXT, title TEXT, rollout_path TEXT)");
  db.prepare("INSERT INTO threads VALUES ('chat','vscode','标题',?)").run(file);
  db.close();
  subscriptions = [];
  reports = [];
  confirm = vi.fn(async (_text: string, _options: unknown, action: string) => action);
  Object.assign(vscode, {
    QuickInputButtons: { Back: {} },
    ThemeIcon: class {},
    ProgressLocation: { Notification: 15 }
  });
  Object.assign(vscode.commands, {
    registerCommand: (_name: string, cmd: typeof start) => {
      start = cmd;
      return { dispose: () => {} };
    }
  });
  Object.assign(vscode.window, {
    createQuickPick: () => (picker = new Picker()),
    showWarningMessage: confirm,
    // A VS Code notification may stay in the notification center indefinitely.
    showInformationMessage: vi.fn(() => new Promise(() => {})),
    withProgress: vi.fn((_opts: unknown, fn: () => Promise<void>) => fn())
  });
  vi.mocked(vscode.workspace.onDidChangeConfiguration).mockReturnValue({ dispose: () => {} });
  const repo = {
    getPrivateStateRoot: () => root,
    listAccounts: async () =>
      ["a", "b"].map((id) => ({ id, email: id + "@example.invalid", credentialSync: { role: "follower", syncId: id } }))
  };
  registerThreadSharing(
    { subscriptions, asAbsolutePath: (file: string) => resolve(file) } as never,
    repo as never,
    (status) => reports.push(status)
  );
});

afterEach(() => {
  for (const subscription of subscriptions) subscription.dispose();
  rmSync(root, { recursive: true, force: true });
});

async function step(n: number) {
  await vi.waitFor(() => expect([picker.step, picker.busy]).toEqual([n, false]), { interval: 5, timeout: 3000 });
}
async function targetStep() {
  await step(1);
  picker.choose(0);
  await step(2);
  picker.choose(0);
  await step(3);
  expect(picker.canSelectMany).toBe(true);
}

it("shows target count, requires confirmation and reports completion after the worker saves", async () => {
  const first = start();
  await targetStep();
  picker.accept.emit();
  expect(picker.title).toContain("至少一个");
  expect(confirm).not.toHaveBeenCalled();
  picker.choose(0, 1);
  expect(picker.title).toContain("已选 2 个");
  expect(reports.at(-1)?.message).toBe(picker.title);
  expect(picker.title).toContain("Enter");
  const current = picker;
  await start();
  expect(picker).toBe(current);
  expect(picker.show).toHaveBeenCalledTimes(2);
  picker.button.emit(picker.buttons[1]!);
  await first;
  expect(confirm).toHaveBeenCalledOnce();
  expect(reports.at(-2)?.phase).toBe("saving");
  expect(reports.at(-1)).toMatchObject({ phase: "done", message: expect.stringContaining("2 个目标环境") });
  expect(registry().links[0].members).toHaveLength(3);
  for (const id of ["a", "b"])
    expect(readFileSync(join(followerHome(root, id), "sessions", "chat.jsonl"), "utf8")).toContain("chat");
  const second = start();
  await targetStep();
  expect(picker.selectedItems).toHaveLength(2);
  picker.choose();
  expect(picker.title).toContain("停止分享");
  picker.accept.emit();
  await second;
  expect(registry().links).toEqual([]);
  expect(reports.at(-1)?.message).toContain("已停止分享");
});

it("supports back, empty sources, dismiss, cancel and immediate retry", async () => {
  const first = start();
  await step(1);
  picker.choose(1);
  await vi.waitFor(() => expect(picker.title).toContain("没有本机对话"));
  await targetStep();
  picker.button.emit(vscode.QuickInputButtons.Back);
  await step(2);
  picker.hide();
  await first;
  expect(picker.dispose).toHaveBeenCalledOnce();
  const second = start();
  await targetStep();
  confirm.mockResolvedValueOnce(undefined);
  picker.choose(1);
  picker.accept.emit();
  await second;
  expect(reports.at(-1)?.message).toContain("已取消");
  expect(() => registry()).toThrow();
});

it("reports a failed save in the dashboard and accepts the next share", async () => {
  const home = followerHome(root, "a");
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(join(home, "sessions", "chat.jsonl"), "existing");
  const first = start();
  await targetStep();
  picker.choose(0);
  picker.accept.emit();
  await first;
  expect(reports.at(-1)).toMatchObject({ phase: "error", message: expect.stringContaining("未覆盖") });
  const second = start();
  await targetStep();
  picker.choose(1);
  picker.accept.emit();
  await second;
  expect(reports.at(-1)?.phase).toBe("done");
  expect(registry().links[0].members).toHaveLength(2);
});
