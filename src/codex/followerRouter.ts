import { randomUUID } from "node:crypto";
import { childPolicy } from "./childEnvironment";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { posixFollowerCli, registerFollowerRouter, writePrivateFile } from "./followerHome";
import { resolveOpenAiCodexCliPath } from "./hotSwitchRuntime";

export function installFollowerRouter(context: vscode.ExtensionContext, root: string): void {
  const personal = path.join(root, "ide-home");
  const directory = path.join(root, "follower-homes");
  const binary = process.platform === "win32" ? "codex-ide-v3.exe" : "codex";
  const config = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration("chatgpt");
  const configured = (): string => config().get<string>("cliExecutable")?.trim() ?? "";
  function managed(file: string): boolean {
    return process.platform === "win32"
      ? /^codex(?:-ide-v[23])?\.exe$/i.test(path.basename(file))
      : path.basename(file) === binary;
  }
  function current(): string | undefined {
    const file = configured();
    const home = path.dirname(file);
    return managed(file) &&
      path.relative(directory, path.dirname(home)) === "" &&
      /^[a-f0-9]{64}$/.test(path.basename(home))
      ? path.join(directory, path.basename(home))
      : undefined;
  }
  async function select(home?: string): Promise<void> {
    const previous = current();
    const personalCli = path.join(personal, binary);
    if (vscode.env.remoteName || config().get<boolean>("runCodexInWindowsSubsystemForLinux")) {
      throw new Error("从端隔离需要本地 VS Code 窗口，暂不支持远程或 WSL 运行环境。");
    }
    if (
      !previous &&
      configured() &&
      configured() !== personalCli &&
      !(managed(configured()) && !path.relative(personal, path.dirname(configured())))
    ) {
      throw new Error("请先清除自定义 chatgpt.cliExecutable，避免覆盖现有配置。");
    }
    const follower = Boolean(home);
    home ??= personal;
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(home)).isDirectory()) throw new Error("无效的插件会话目录");
    const policy = await childPolicy(home);
    const target = path.join(home, binary);
    {
      const bundled = await resolveOpenAiCodexCliPath();
      const cli =
        follower && (await fs.lstat(bundled)).isSymbolicLink() ? bundled + ".codex-accounts-manager-original" : bundled;
      if (!(await fs.stat(cli)).isFile()) throw new Error("无法定位官方 Codex 可执行文件。");
      if (process.platform === "win32") {
        await writePrivateFile(path.join(home, "cli-path"), cli);
        await writePrivateFile(path.join(home, "child-policy"), policy);
        // A second window must never see a partially written executable.
        const source = context.asAbsolutePath("runtime/follower-amd64.exe");
        if (
          !(await fs.lstat(target).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== "ENOENT") throw e;
            return undefined;
          }))
        ) {
          const temp = target + "." + randomUUID();
          try {
            await fs.copyFile(source, temp, fs.constants.COPYFILE_EXCL);
            await fs.rename(temp, target).catch(async (error: unknown) => {
              if (!(await fs.stat(target)).isFile()) throw error;
            });
          } finally {
            await fs.rm(temp, { force: true });
          }
        }
        if (!(await fs.lstat(target)).isFile() || !(await fs.readFile(source)).equals(await fs.readFile(target)))
          throw new Error("Windows 启动程序不匹配，请关闭其他插件窗口并重新安装。");
      } else {
        await writePrivateFile(target, posixFollowerCli(home, cli, follower, policy), 0o700);
      }
    }
    if (configured() === target) return;
    await config().update("cliExecutable", target, vscode.ConfigurationTarget.Global);
    if (configured() !== target) throw new Error("工作区覆盖了 chatgpt.cliExecutable，请检查工作区设置。");
    if (previous && previous !== home) await fs.rm(path.join(previous, "auth.json"), { force: true });
    if (!vscode.extensions.getExtension("openai.chatgpt")?.isActive) return;
    const action = "重载当前窗口";
    void vscode.window
      .showInformationMessage("Codex 会话目录已切换。请保存工作并重载所有使用 Codex 的窗口，重载前仍是原会话。", action)
      .then((choice) => {
        if (choice === action) void vscode.commands.executeCommand("workbench.action.reloadWindow");
      });
  }
  registerFollowerRouter({ personal, current, select });
}
