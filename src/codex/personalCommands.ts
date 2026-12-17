import * as vscode from "vscode";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { Worker } from "node:worker_threads";
import { activeFollowerHome } from "./followerHome";
import { syncPersonalAssets } from "./personalAssets";

type Preview = { count: number; skipped: number; stale: number; fingerprint: string; backup?: string };
export async function installPersonalCommands(context: vscode.ExtensionContext, root: string): Promise<void> {
  const desktop = join(homedir(), ".codex"),
    personal = join(root, "ide-home");
  function available() {
    const cli = vscode.workspace.getConfiguration("chatgpt").get<string>("cliExecutable");
    return (
      !!cli &&
      !relative(join(personal, process.platform === "win32" ? "codex-ide-v3.exe" : "codex"), cli) &&
      !vscode.env.remoteName &&
      !activeFollowerHome() &&
      !vscode.workspace.getConfiguration("chatgpt").get<boolean>("runCodexInWindowsSubsystemForLinux")
    );
  }
  async function sync(manual = false) {
    if (!available()) return;
    try {
      const { linked, conflicts } = await syncPersonalAssets(desktop, root);
      if (conflicts.length)
        void vscode.window.showWarningMessage(
          `已关联 ${linked} 项。以下项目有冲突或无法链接，已保留原件。 ${conflicts.join("、")}`
        );
      else if (manual)
        void vscode.window.showInformationMessage(`个人 Skills 和全局指令已检查，新增 ${linked} 个链接。`);
    } catch (e) {
      void vscode.window.showErrorMessage("个人配置关联失败。" + String(e));
    }
  }
  function history(mode: string, expected?: string) {
    return vscode.window.withProgress(
      {
        title: mode === "preview" ? "检查本机 VS Code 会话" : "正在迁移本机会话，请保持窗口打开",
        location: vscode.ProgressLocation.Notification
      },
      () =>
        new Promise<Preview>((resolve, reject) => {
          const worker = new Worker(context.asAbsolutePath("runtime/ide-history.cjs"), {
            workerData: { ideHistory: true, desktop, personal, mode, expected }
          });
          worker.once("message", resolve);
          worker.once("error", reject);
          worker.once("exit", () => reject(new Error("迁移进程已结束")));
        })
    );
  }
  async function migrate() {
    const p = await history("preview");
    const detail = `最近 15 分钟更新的 ${p.skipped} 条会话会保留。另有 ${p.stale} 条残留侧栏索引。\n仅复制会保留桌面原件。移出前请退出桌面端、暂停其他插件会话。移出会先备份本地数据库，再清理对应记录和索引。云端记录不变。`;
    if (!p.count && !p.stale) {
      void vscode.window.showInformationMessage(`没有可迁移的本机会话。近期活动 ${p.skipped} 条。`);
      return;
    }
    const copy = "仅复制",
      move = "备份后移出";
    const answer = await vscode.window.showWarningMessage(
      p.count ? `将 ${p.count} 条 VS Code 会话迁入个人插件目录？` : `移出桌面侧栏的 ${p.stale} 条残留索引？`,
      { modal: true, detail },
      ...(p.count ? [copy, move] : [move])
    );
    if (!answer || !available()) return;
    const result = await history(answer === copy ? "copy" : "move", p.fingerprint);
    const text = result.backup
      ? `已移出 ${result.count} 条会话，清理 ${result.stale} 条残留索引。请重开桌面端并重载插件窗口。`
      : `已复制 ${result.count} 条会话。重载插件窗口以刷新列表。`;
    if (result.backup) {
      const open = "查看备份";
      if ((await vscode.window.showInformationMessage(text, open)) === open)
        await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(result.backup));
    } else void vscode.window.showInformationMessage(text);
  }
  let busy = false;
  for (const [name, action] of [
    ["migrateIdeHistory", migrate],
    ["syncPersonalAssets", () => sync(true)]
  ] as const) {
    context.subscriptions.push(
      vscode.commands.registerCommand("codexAccounts." + name, async () => {
        if (!available()) return vscode.window.showWarningMessage("请在本机个人账号窗口使用此命令。");
        if (busy) return vscode.window.showInformationMessage("正在处理个人配置，请稍后重试。");
        busy = true;
        try {
          await action();
        } catch (e) {
          void vscode.window.showErrorMessage("历史迁移未完成。" + String(e));
        } finally {
          busy = false;
        }
        return undefined;
      })
    );
  }
  if (!vscode.env.remoteName) {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(desktop, "{AGENTS.md,skills/*/SKILL.md}"),
      false,
      true,
      true
    );
    context.subscriptions.push(
      watcher,
      watcher.onDidCreate(() => void sync())
    );
    await sync();
  }
}
