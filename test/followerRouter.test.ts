import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { afterEach, expect, it, vi } from "vitest";
import {
  activeFollowerHome,
  followerHome,
  registerFollowerRouter,
  selectFollowerHome,
  writeFollowerAuth
} from "../src/codex/followerHome";
import { installFollowerRouter } from "../src/codex/followerRouter";
import { getAuthJsonPath, readAuthFile } from "../src/codex/authFile";

afterEach(() => registerFollowerRouter(undefined));

it.skipIf(process.platform === "win32")(
  "routes only the IDE child and preserves desktop auth through refresh and return",
  async () => {
    const desktop = getAuthJsonPath();
    await fs.writeFile(desktop, "desktop");
    const root = await fs.mkdtemp(path.join(path.dirname(desktop), "test ' profile"));
    const cli = path.join(
      root,
      "bin",
      (process.platform === "darwin" ? "macos-" : "linux-") + (process.arch === "arm64" ? "aarch64" : "x86_64"),
      "codex"
    );
    await fs.mkdir(path.dirname(cli), { recursive: true });
    await fs.writeFile(
      cli + ".codex-accounts-manager-original",
      '#!/bin/sh\nprintf "%s" "$CODEX_HOME|$1|$OPENAI_API_KEY"',
      { mode: 0o700 }
    );
    await fs.symlink(cli + ".codex-accounts-manager-original", cli);
    let configured: string | undefined = "/custom/binary";
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: (key: string) => (key === "cliExecutable" ? configured : false),
      update: async (_key: string, value: string) => {
        configured = value;
      }
    } as unknown as vscode.WorkspaceConfiguration);
    vi.mocked(vscode.extensions.getExtension).mockReturnValue({ extensionPath: root } as vscode.Extension<unknown>);
    vi.mocked(vscode.window.showInformationMessage).mockResolvedValue(undefined);
    installFollowerRouter({} as vscode.ExtensionContext, root);
    const first = followerHome(root, "a");
    const second = followerHome(root, "b");
    const tokens = { accessToken: "foo.e30.sig", idToken: "bar.e30.sig", refreshToken: "never-copy" };
    await writeFollowerAuth(first, tokens);
    await expect(selectFollowerHome(first)).rejects.toThrow("cliExecutable");
    expect(configured).toBe("/custom/binary");
    configured = undefined;
    await selectFollowerHome(first);
    expect(execFileSync(configured!, ["two words"], { env: { OPENAI_API_KEY: "not-inherited" } }).toString()).toBe(
      first + "|two words|"
    );
    expect(activeFollowerHome()).toBe(first);
    expect((await readAuthFile())?.tokens?.refresh_token).toBe("");
    await writeFollowerAuth(first, { ...tokens, accessToken: "renewed.e30.sig" });
    expect((await readAuthFile())?.tokens?.access_token).toBe("renewed.e30.sig");
    await writeFollowerAuth(second, tokens);
    await selectFollowerHome(second);
    await expect(fs.stat(path.join(first, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(activeFollowerHome()).toBe(second);
    await selectFollowerHome();
    const personal = path.join(root, "ide-home");
    expect(configured).toBe(path.join(personal, "codex"));
    expect(execFileSync(configured!, ["personal"], { env: {} }).toString()).toBe(personal + "|personal|");
    expect(getAuthJsonPath()).toBe(path.join(personal, "auth.json"));
    expect(await fs.readFile(desktop, "utf8")).toBe("desktop");
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  }
);

it.runIf(process.platform === "win32" && process.arch === "x64")(
  "executes the native Windows router and restores the personal profile",
  async () => {
    const root = await fs.mkdtemp(path.join(path.dirname(getAuthJsonPath()), "测试 & CLI "));
    const cli = path.join(root, "bin", "windows-x86_64", "codex.exe");
    await fs.mkdir(path.dirname(cli), { recursive: true });
    await fs.copyFile(process.execPath, cli);
    const script = path.join(root, "echo args.cjs");
    await fs.writeFile(
      script,
      "console.log(JSON.stringify({home:process.env.CODEX_HOME,key:process.env.OPENAI_API_KEY,args:process.argv.slice(2)}))"
    );
    let configured = path.join(root, "ide-home", "codex-ide-v2.exe").toUpperCase();
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: (key: string) => (key === "cliExecutable" ? configured : false),
      update: async (_key: string, value: string) => {
        configured = value;
      }
    } as unknown as vscode.WorkspaceConfiguration);
    vi.mocked(vscode.extensions.getExtension).mockReturnValue({ extensionPath: root } as vscode.Extension<unknown>);
    installFollowerRouter({ asAbsolutePath: (p: string) => path.resolve(p) } as vscode.ExtensionContext, root);
    const home = followerHome(root, "qa");
    await writeFollowerAuth(home, { accessToken: "a", idToken: "b", refreshToken: "never" });
    await selectFollowerHome(home);
    const wrapper = configured;
    const run = () =>
      JSON.parse(
        execFileSync(configured, [script, "app-server", "参数 一"], {
          env: { ...process.env, OPENAI_API_KEY: "qa" },
          encoding: "utf8"
        })
      );
    expect(run()).toEqual({
      home,
      key: undefined,
      args: ["app-server", "参数 一", "-c", expect.stringContaining("CODEX_HOME")]
    });
    await selectFollowerHome();
    expect(run().home).toBe(path.join(root, "ide-home"));
    expect(() => execFileSync(wrapper, [script])).toThrow();
  }
);
