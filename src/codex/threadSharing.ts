import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { basename, join } from "node:path";
import { Worker } from "node:worker_threads";
import { lock } from "proper-lockfile";
import * as vscode from "vscode";
import type { ThreadShareStatus } from "../domain/dashboard/types";
import type { AccountsRepository } from "../storage/accounts";
import { activeFollowerHome, activeIdeHome, followerHome, isFollower, setProfileSync } from "./followerHome";

type Profile = vscode.QuickPickItem & { key: string; home: string };
type Thread = {
  id: string;
  title?: string;
  cwd?: string;
  updated_at?: number;
  archived?: number;
  members: string[];
};

export function registerThreadSharing(
  context: vscode.ExtensionContext,
  repo: AccountsRepository,
  report: (status: ThreadShareStatus) => void
): void {
  const root = repo.getPrivateStateRoot();
  const registry = join(root, "ide-thread-shares.json");
  const isolated = () =>
    vscode.workspace.getConfiguration("codexAccounts").get<boolean>("accountIsolationEnabled", false);
  const available = () =>
    !vscode.env.remoteName &&
    !vscode.workspace.getConfiguration("chatgpt").get<boolean>("runCodexInWindowsSubsystemForLinux");

  async function profiles(): Promise<Profile[]> {
    const result: Profile[] = [
      {
        key: "personal",
        home: join(root, "ide-home"),
        label: isolated() ? "个人账号" : "VS Code 共用环境（所有账号）"
      }
    ];
    for (const account of await repo.listAccounts()) {
      if (!isFollower(account) || !account.credentialSync) continue;
      const home = followerHome(root, account.id);
      // Re-pairing the same account must not silently restore an old share.
      const pair = createHash("sha256").update(account.credentialSync.syncId).digest("hex");
      result.push({
        key: basename(home) + ":" + pair,
        home,
        label: [account.accountName, account.email].filter(Boolean).join(" · "),
        description: isolated() ? "从账号" : "从账号独立环境"
      });
    }
    const current = activeIdeHome();
    return result.sort((a, b) => Number(b.home === current) - Number(a.home === current));
  }

  async function run<T>(mode: "list" | "sync" | "set", data: object = {}): Promise<T> {
    if (!available()) throw Error("请在本机 VS Code 窗口操作。");
    // Listing reads the atomically published registry and a SQLite snapshot.
    // It must not wait for a long-running sync. Saving revalidates membership.
    const release =
      mode === "list"
        ? undefined
        : await lock(registry, {
            realpath: false,
            retries: { retries: 15, minTimeout: 100, maxTimeout: 300 }
          });
    try {
      const allowed = (await profiles()).map((p) => p.key);
      return await new Promise<T>((resolve, reject) => {
        const worker = new Worker(context.asAbsolutePath("runtime/ide-sharing.cjs"), {
          workerData: { ideSharing: true, root, mode, allowed, ...data }
        });
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", () => reject(Error("本机对话同步中断")));
      });
    } finally {
      await release?.();
    }
  }

  let lastError = "";
  let emptyAt: number | undefined;
  let pending: Promise<void> | undefined;
  function sync(): Promise<void> {
    if (!available()) return Promise.resolve();
    let updated: number | undefined;
    try {
      updated = statSync(registry, { throwIfNoEntry: false })?.mtimeMs;
    } catch {
      if (lastError !== "registry") void vscode.window.showWarningMessage("无法读取本机对话分享设置。");
      lastError = "registry";
      return Promise.resolve();
    }
    if (updated === undefined || updated === emptyAt) return Promise.resolve();
    pending ??= run<{ errors: string[]; empty: boolean }>("sync")
      .then(
        (r) => {
          emptyAt = r.empty ? updated : undefined;
          return r.errors[0] ?? "";
        },
        (e: Error) => e.message
      )
      .then((message) => {
        if (message && message !== lastError) void vscode.window.showWarningMessage("部分本机对话未同步。" + message);
        lastError = message;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  }

  let picker: vscode.QuickPick<vscode.QuickPickItem> | undefined;
  let committing = false;

  async function share(): Promise<void> {
    if (!available()) {
      throw Error("请在本机 VS Code 窗口分享对话。");
    }
    if (picker) {
      picker.show();
      return;
    }
    if (committing) {
      void vscode.window.showInformationMessage("正在处理上一次分享，请稍候。");
      return;
    }

    const wasIsolated = isolated();
    report({ phase: "select", message: "正在读取账号环境…" });
    const input = vscode.window.createQuickPick();
    picker = input;
    let selection: Selection | undefined;
    try {
      selection = await new ThreadPicker(input, (message) => report({ phase: "select", message })).choose(
        profiles,
        (key) => run<Thread[]>("list", { key })
      );
    } finally {
      if (picker === input) picker = undefined;
      input.dispose();
    }
    if (!selection) {
      report({ phase: "done", message: "已取消，分享设置未改变。" });
      return;
    }
    const { source, chat, targets } = selection;
    const confirm = targets.length ? "保存分享" : "停止分享";
    const detail = targets.length
      ? [source, ...targets].map((p) => p.label).join(" ↔ ") +
        "\n这些环境将共用这条对话及后续消息。请勿同时续写。取消分享后，已同步的记录会保留。"
      : "各环境将保留已同步的记录，后续消息各自独立。";
    committing = true;
    try {
      report({ phase: "select", message: `请在弹窗中确认“${confirm}”。` });
      const answer = await vscode.window.showWarningMessage(
        confirm + "「" + chat.label.slice(0, 100) + "」？",
        { modal: true, detail },
        confirm
      );
      if (answer !== confirm) {
        report({ phase: "done", message: "已取消，分享设置未改变。" });
        return;
      }
      if (wasIsolated !== isolated()) throw Error("隔离设置已变化，请重新选择环境。");
      const title = targets.length ? `正在同步到 ${targets.length} 个目标环境…` : "正在停止分享…";
      report({ phase: "saving", message: title });
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title
        },
        () =>
          run("set", {
            key: source.key,
            id: chat.thread.id,
            targets: targets.map((p) => p.key),
            previous: chat.thread.members
          })
      );
      const message = targets.length
        ? `已与 ${targets.length} 个目标环境开启双向同步。若列表尚未更新，请重新打开对话或重载目标窗口。`
        : "已停止分享，原有记录已保留。";
      report({ phase: "done", message });
      void vscode.window.showInformationMessage(message);
    } finally {
      committing = false;
    }
  }

  context.subscriptions.push(
    { dispose: () => picker?.hide() },
    vscode.commands.registerCommand("codexAccounts.shareIdeThread", async () => {
      try {
        await share();
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        const message = "对话分享未完成。" + reason;
        report({ phase: "error", message });
        void vscode.window.showErrorMessage(message);
      }
    })
  );
  if (vscode.env.remoteName) return;
  setProfileSync(sync);
  context.subscriptions.push({ dispose: () => setProfileSync() });
  const timer = setInterval(() => void sync(), 15000);
  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (!event.affectsConfiguration("codexAccounts.accountIsolationEnabled") || !available()) return;
      try {
        const current = activeFollowerHome();
        if (!current) return;
        const account = (await repo.listAccounts()).find((a) => isFollower(a) && followerHome(root, a.id) === current);
        if (account && current === activeFollowerHome() && (current === activeIdeHome()) !== isolated()) {
          await sync();
          if (current === activeFollowerHome() && (current === activeIdeHome()) !== isolated()) {
            await repo.switchAccount(account.id);
          }
        }
      } catch (error) {
        void vscode.window.showWarningMessage("账号环境切换未完成，请重新选择账号。" + String(error));
      }
    })
  );
  void sync();
}

type ThreadItem = vscode.QuickPickItem & { thread: Thread };
type Selection = { source: Profile; chat: ThreadItem; targets: Profile[] };
const back = Symbol("back");

// Keep one native picker open across reads, changing its contents in place.
// Escape also releases the command while a previous list request finishes.
class ThreadPicker {
  private readonly closed: Promise<undefined>;
  private readonly next = { iconPath: new vscode.ThemeIcon("check"), tooltip: "确认所选环境" };

  constructor(
    private readonly input: vscode.QuickPick<vscode.QuickPickItem>,
    private readonly describe: (message: string) => void
  ) {
    input.ignoreFocusOut = true;
    input.matchOnDetail = true;
    input.matchOnDescription = true;
    input.totalSteps = 3;
    this.closed = new Promise((resolve) => input.onDidHide(() => resolve(undefined)));
  }

  private async load<T>(step: number, title: string, request: () => Promise<T>) {
    const q = this.input;
    q.enabled = false;
    q.busy = true;
    q.buttons = [];
    q.step = step;
    q.title = title;
    q.placeholder = title;
    q.value = "";
    q.items = [];
    if (step === 1) q.show();
    return Promise.race([this.closed, request()]);
  }

  private async pick<T extends vscode.QuickPickItem>(
    step: number,
    title: string,
    placeholder: string,
    items: T[],
    members?: string[]
  ): Promise<T[] | typeof back | undefined> {
    const q = this.input;
    const multiple = members !== undefined;
    q.step = step;
    q.title = title;
    q.value = "";
    q.placeholder = placeholder;
    q.canSelectMany = multiple;
    q.items = items;
    q.selectedItems = multiple ? items.filter((item) => item.picked) : [];
    q.buttons =
      step === 1 ? [] : multiple ? [vscode.QuickInputButtons.Back, this.next] : [vscode.QuickInputButtons.Back];
    q.busy = false;
    q.enabled = true;
    const listeners: vscode.Disposable[] = [];
    const answer = new Promise<T[] | typeof back>((resolve) => {
      const accept = () => {
        const choices = multiple || q.selectedItems.length ? q.selectedItems : q.activeItems;
        const selected = items.filter((item) => choices.includes(item));
        if (!selected.length && !members?.length) {
          q.title = multiple ? "请先勾选至少一个目标环境" : "请先选择一项";
          this.describe(q.title);
          return;
        }
        resolve(selected);
      };
      if (multiple) {
        const update = () => {
          const count = q.selectedItems.length;
          q.title =
            count === 0 && members.length
              ? "已取消全部勾选 · 按 Enter 确认停止分享"
              : `已选 ${count} 个环境 · 按 Enter 或点 ✓ 确认`;
          this.describe(q.title);
        };
        update();
        listeners.push(q.onDidChangeSelection(update));
      }
      listeners.push(
        q.onDidAccept(accept),
        q.onDidTriggerButton((button) => {
          if (button === vscode.QuickInputButtons.Back) resolve(back);
          else if (button === this.next) accept();
        })
      );
    });
    try {
      return await Promise.race([this.closed, answer]);
    } finally {
      for (const listener of listeners) listener.dispose();
    }
  }

  async choose(
    profiles: () => Promise<Profile[]>,
    list: (key: string) => Promise<Thread[]>
  ): Promise<Selection | undefined> {
    const items = await this.load(1, "正在读取账号环境…", profiles);
    if (!items) return;
    const current = activeIdeHome();
    const sources = items.map((p) => ({ ...p, detail: p.home === current ? "当前环境" : undefined }));
    let sourceTitle: string | undefined;
    for (;;) {
      this.describe(sourceTitle ?? "请在窗口顶部选择对话所在的环境。");
      const from = await this.pick(1, sourceTitle ?? "分享单条对话", "选择对话所在的环境", sources);
      if (!from || from === back || !from[0]) return;
      const source = from[0];
      const rows = await this.load(2, "正在读取本机对话…", () => list(source.key));
      if (!rows) return;
      if (!rows.length) {
        sourceTitle = "该环境没有本机对话，请选择其他环境";
        continue;
      }
      const threads = rows.map((thread) => ({
        thread,
        label: thread.title?.replace(/\s+/g, " ").trim() || thread.id,
        description: [
          thread.members.length ? "已分享" : "",
          thread.archived ? "已归档" : "",
          thread.updated_at ? new Date(thread.updated_at * 1000).toLocaleString() : ""
        ]
          .filter(Boolean)
          .join(" · "),
        detail: [thread.cwd, thread.id].filter(Boolean).join(" · ")
      }));
      sourceTitle = undefined;
      for (;;) {
        this.describe("请在窗口顶部选择要分享的对话。");
        const chosen = await this.pick(2, source.label, "搜索标题、项目路径或对话 ID", threads);
        if (!chosen) return;
        if (chosen === back) break;
        const chat = chosen[0]!;
        const { members } = chat.thread;
        const options = items
          .filter((p) => p.key !== source.key)
          .map((p) => ({ ...p, picked: members.includes(p.key) }));
        if (!options.length && !members.length) throw Error("还没有其他从账号环境。");
        const targets = options.length
          ? await this.pick(
              3,
              "选择目标环境",
              members.length ? "取消勾选可停止同步，已同步的记录会保留" : "勾选目标环境，可多选",
              options,
              members
            )
          : [];
        if (!targets) return;
        if (targets !== back) return { source, chat, targets };
      }
    }
  }
}
