import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { parse } from "smol-toml";
import { afterEach, expect, it, vi } from "vitest";
import {
  activeFollowerHome,
  activeIdeHome,
  persistFollowerAuth,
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
    await fs.writeFile(cli, '#!/bin/sh\nprintf "%s" "$CODEX_HOME|$1|$OPENAI_API_KEY"', { mode: 0o700 });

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
    expect(execFileSync(cli, ["two words"], { env: { OPENAI_API_KEY: "not-inherited" } }).toString()).toBe(
      first + "|two words|"
    );
    expect(configured).toBeUndefined();
    installFollowerRouter({} as vscode.ExtensionContext, root);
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
    expect(configured).toBeUndefined();
    expect(execFileSync(cli, ["personal"], { env: {} }).toString()).toBe(personal + "|personal|");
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
    expect(configured).toBeUndefined();
    const run = () =>
      JSON.parse(
        execFileSync(cli, [script, "app-server", "参数 一"], {
          env: { ...process.env, OPENAI_API_KEY: "qa" },
          encoding: "utf8"
        })
      );
    expect(run()).toEqual({
      home,
      key: undefined,
      args: [
        "app-server",
        "参数 一",
        "-c",
        expect.stringContaining("CODEX_HOME"),
        "-c",
        'cli_auth_credentials_store="file"'
      ]
    });
    await selectFollowerHome();
    expect(run().home).toBe(path.join(root, "ide-home"));
    expect(configured).toBeUndefined();
    await expect(fs.stat(path.join(home, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
  }
);

async function localFixture() {
  const root = await fs.mkdtemp(path.join(path.dirname(getAuthJsonPath()), "test cli "));
  const context = {
    globalStorageUri: { fsPath: root },
    asAbsolutePath: (p: string) => path.resolve(p),
    globalState: { get: vi.fn() }
  } as unknown as vscode.ExtensionContext;
  const cli = path.join(
    root,
    "bin",
    (process.platform === "darwin" ? "macos-" : "linux-") + (process.arch === "arm64" ? "aarch64" : "x86_64"),
    "codex"
  );
  await fs.mkdir(path.dirname(cli), { recursive: true });
  await fs.writeFile(cli, '#!/bin/sh\nprintf "%s" "$CODEX_HOME"', { mode: 0o700 });
  const legacy = { value: undefined as string | undefined };
  const update = vi.fn(async (_: string, value: string | undefined) => {
    legacy.value = value;
  });
  vi.mocked(vscode.workspace.getConfiguration).mockImplementation(
    (section) =>
      ({
        get: (key: string) =>
          section === "chatgpt" && key === "cliExecutable" ? legacy.value : key === "hotSwitchEnabled",
        inspect: () => ({ globalValue: legacy.value }),
        update
      }) as unknown as vscode.WorkspaceConfiguration
  );
  vi.mocked(vscode.extensions.getExtension).mockReturnValue({ extensionPath: root } as vscode.Extension<unknown>);
  return { root, context, cli, legacy, update };
}

it.skipIf(process.platform === "win32")(
  "migrates a personal launcher over the existing hot switch without leaking it to Remote-SSH",
  async () => {
    const { root, context, cli, legacy, update } = await localFixture();
    const home = path.join(root, "ide-home");
    const shim = path.join(root, "hot-switch-runtime", "codex-app-server-shim");
    await fs.mkdir(path.dirname(shim));
    await fs.writeFile(shim, '#!/bin/sh\nprintf "hot:%s" "$CODEX_HOME"', { mode: 0o700 });
    const { installRemoteCliOverlay } = await import("../src/codex/remoteCliOverlay");
    const { realCliPath } = await installRemoteCliOverlay(cli, shim);
    await fs.writeFile(shim + ".json", JSON.stringify({ realCliPath, codexHome: home }));
    const oldLauncher = path.join(home, "codex");
    await fs.mkdir(home);
    await fs.writeFile(oldLauncher, "legacy");
    legacy.value = oldLauncher;
    installFollowerRouter(context, root);
    await Promise.all([selectFollowerHome(), selectFollowerHome()]);
    expect(await fs.readFile(oldLauncher, "utf8")).toBe("legacy");
    await fs.writeFile(oldLauncher, "rewritten by an old window");
    expect(update.mock.calls).toEqual([["cliExecutable", undefined, vscode.ConfigurationTarget.Global]]);
    expect(execFileSync(cli, { encoding: "utf8" })).toBe("hot:" + home);
    const other = followerHome(root, "peer");
    await writeFollowerAuth(other, { accessToken: "a", idToken: "b", refreshToken: "c" });
    await selectFollowerHome(other);
    expect(execFileSync(cli, { encoding: "utf8" })).toBe(other);
    await selectFollowerHome();
    expect(execFileSync(cli, { encoding: "utf8" })).toBe("hot:" + home);
    expect(update).toHaveBeenCalledTimes(1);
    const { CodexHotSwitchRuntime } = await import("../src/codex/hotSwitchRuntime");
    const runtime = new CodexHotSwitchRuntime(context, {} as ConstructorParameters<typeof CodexHotSwitchRuntime>[1]);
    try {
      const status = await runtime.initialize();
      expect(status.error).toBeUndefined();
      expect(await fs.readlink(cli)).toBe(path.join(root, "ide-cli"));
      expect(JSON.parse(await fs.readFile(shim + ".json", "utf8")).realCliPath).toBe(realCliPath);
    } finally {
      runtime.dispose();
    }
  }
);

it.skipIf(process.platform === "win32")(
  "keeps a migrated follower after replacing the official extension",
  async () => {
    const { cli, root, context, legacy, update } = await localFixture();
    const profile = followerHome(root, "a");
    await writeFollowerAuth(profile, { accessToken: "a", idToken: "b", refreshToken: "c" });
    legacy.value = path.join(profile, "codex");
    installFollowerRouter(context, root);
    await selectFollowerHome(activeFollowerHome());
    expect(legacy.value).toBeUndefined();
    expect(activeFollowerHome()).toBe(profile);
    const next = path.join(root, "updated");
    const updated = path.join(next, path.relative(root, cli));
    await fs.mkdir(path.dirname(updated), { recursive: true });
    await fs.writeFile(updated, '#!/bin/sh\nprintf "new:%s" "$CODEX_HOME"', { mode: 0o700 });
    vi.mocked(vscode.extensions.getExtension).mockReturnValue({ extensionPath: next } as vscode.Extension<unknown>);
    installFollowerRouter(context, root);
    await selectFollowerHome(activeFollowerHome());
    expect(execFileSync(updated, { encoding: "utf8" })).toBe("new:" + profile);
    expect(update).toHaveBeenCalledTimes(1);
  }
);

it.skipIf(process.platform === "win32")("leaves unrelated launchers intact on a failed migration", async () => {
  const { cli, root, context, legacy, update } = await localFixture();
  legacy.value = path.join(root, "ide-home", "codex");
  await fs.mkdir(path.dirname(legacy.value));
  await fs.writeFile(legacy.value, "old");
  await fs.rename(cli, cli + ".foreign");
  await fs.symlink(cli + ".foreign", cli);
  installFollowerRouter(context, root);
  await expect(selectFollowerHome()).rejects.toThrow("symbolic link");
  expect(await fs.readFile(legacy.value, "utf8")).toBe("old");
  expect(await fs.readlink(cli)).toBe(cli + ".foreign");
  expect(update).not.toHaveBeenCalled();
});

it("does not initialize a local selector on a remote host", () => {
  const env = vscode.env as { remoteName?: string };
  const before = env.remoteName;
  try {
    env.remoteName = "ssh-remote";
    const auth = getAuthJsonPath();
    installFollowerRouter({} as vscode.ExtensionContext, path.join(path.dirname(auth), "remote"));
    expect(getAuthJsonPath()).toBe(auth);
  } finally {
    env.remoteName = before;
  }
});

it.skipIf(process.platform === "win32")(
  "uses one IDE home by default and changes only the selected login on isolation toggles",
  async () => {
    const desktop = getAuthJsonPath();
    await fs.writeFile(desktop, "desktop-only");
    const { root, context, cli } = await localFixture();
    const common = path.join(root, "ide-home");
    const a = followerHome(root, "a");
    const b = followerHome(root, "b");
    const tokens = { accessToken: "a.e30.sig", idToken: "id.e30.sig", refreshToken: "never-copy" };
    const other = { ...tokens, accessToken: "b.e30.sig" };
    let isolated = false;
    const config = vi.mocked(vscode.workspace.getConfiguration).getMockImplementation()!;
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation((section) =>
      section === "codexAccounts"
        ? ({
            get: (key: string) => key === "accountIsolationEnabled" && isolated
          } as unknown as vscode.WorkspaceConfiguration)
        : config(section)
    );
    installFollowerRouter(context, root);
    await selectFollowerHome();
    await fs.writeFile(path.join(common, "auth.json"), "personal");
    await fs.mkdir(a, { recursive: true });
    await fs.writeFile(path.join(a, "old-chat"), "old");
    await persistFollowerAuth(a, tokens, true);
    expect(activeFollowerHome()).toBe(a);
    expect(activeIdeHome()).toBe(common);
    expect(execFileSync(cli, { encoding: "utf8" })).toBe(common);
    expect((await readAuthFile())?.tokens?.refresh_token).toBe("");
    await persistFollowerAuth(b, other, true);
    await persistFollowerAuth(a, tokens, false);
    expect((await readAuthFile())?.tokens?.access_token).toBe(other.accessToken);
    installFollowerRouter(context, root);
    await selectFollowerHome(activeFollowerHome());
    expect(activeIdeHome()).toBe(common);
    isolated = true;
    await persistFollowerAuth(b, other, true);
    expect(activeIdeHome()).toBe(b);
    expect(execFileSync(cli, { encoding: "utf8" })).toBe(b);
    await expect(fs.stat(path.join(common, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    isolated = false;
    await persistFollowerAuth(b, other, true);
    expect(getAuthJsonPath()).toBe(path.join(common, "auth.json"));
    await expect(fs.stat(path.join(b, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await selectFollowerHome();
    expect(activeFollowerHome()).toBeUndefined();
    await expect(fs.stat(path.join(common, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(a, "old-chat"), "utf8")).toBe("old");
    expect(await fs.readFile(desktop, "utf8")).toBe("desktop-only");
  }
);

it.skipIf(process.platform === "win32")(
  "keeps the personal HTTP provider on shared follower resume without running the personal shim",
  async () => {
    const { root, context, cli } = await localFixture();
    const common = path.join(root, "ide-home");
    const profile = followerHome(root, "shared");
    const shim = path.join(root, "hot-switch-runtime", "codex-app-server-shim");
    await fs.mkdir(path.dirname(shim));
    await fs.writeFile(shim, '#!/bin/sh\nprintf "%s" "personal shim"', { mode: 0o700 });
    await fs.writeFile(cli, '#!/bin/sh\nprintf "%s\\n" "$CODEX_HOME" "$@"', { mode: 0o700 });
    const configure = async (realCliPath: string, forceHttpTransport = true) => {
      await fs.writeFile(
        shim + ".json",
        JSON.stringify({
          realCliPath,
          codexHome: common,
          forceHttpTransport,
          gateway: { baseUrl: "https://example.invalid", model: "personal-only" }
        })
      );
    };
    await configure(cli + ".codex-accounts-manager-original");
    const run = (...args: string[]) => execFileSync(cli, args, { encoding: "utf8" }).trimEnd().split("\n");
    const readConfig = () => {
      const [home, command, option, ...args] = run("app-server", "--stdio");
      expect([home, command, option]).toEqual([common, "app-server", "--stdio"]);
      expect(args.filter((_, i) => i % 2 === 0).every((arg) => arg === "-c")).toBe(true);
      return parse(args.filter((_, i) => i % 2 === 1).join("\n"));
    };
    installFollowerRouter(context, root);
    await selectFollowerHome();
    expect(run("app-server")).toEqual(["personal shim"]);
    await persistFollowerAuth(profile, { idToken: "id", accessToken: "access" }, true);
    const provider = { name: "OpenAI", wire_api: "responses", requires_openai_auth: true, supports_websockets: false };
    const config = readConfig();
    expect(config["model_provider"]).toBe("codex-accounts-seamless-http");
    expect(config["model_providers"]).toEqual({
      "codex-accounts-seamless-http": provider,
      "codex-accounts-gateway": provider
    });
    expect(config["cli_auth_credentials_store"]).toBe("file");
    expect(config["model"]).toBeUndefined();
    expect(run("--version")).toEqual([common, "--version"]);
    // Re-activation may see a previous official extension path before the
    // personal account has had a chance to upgrade the runtime.
    await configure(path.join(root, "old-extension", "codex"));
    installFollowerRouter(context, root);
    await selectFollowerHome(activeFollowerHome());
    expect(readConfig()).toEqual(config);
    await configure(cli + ".codex-accounts-manager-original", false);
    await selectFollowerHome(profile);
    expect(readConfig()["model_provider"]).toBeUndefined();
    // Never restore the personal shim for a follower, even in the same home.
    await configure(cli + ".codex-accounts-manager-original");
    await selectFollowerHome(profile);
    expect(readConfig()).toEqual(config);
    await selectFollowerHome();
    expect(run("app-server")).toEqual(["personal shim"]);
    await expect(fs.stat(path.join(common, "config.toml"))).rejects.toMatchObject({ code: "ENOENT" });
  }
);

it.skipIf(process.platform === "win32")(
  "keeps native defaults and registers the historical provider without leaking the shared selection into isolation",
  async () => {
    const { root, context, cli } = await localFixture();
    const profile = followerHome(root, "isolated");
    const common = path.join(root, "ide-home");
    await fs.writeFile(cli, '#!/bin/sh\nprintf "%s\\n" "$@"', { mode: 0o700 });
    const args = () => execFileSync(cli, ["app-server"], { encoding: "utf8" }).trimEnd().split("\n");
    installFollowerRouter(context, root);
    await selectFollowerHome();
    expect(args().some((flag) => flag.startsWith("model_provider="))).toBe(false);
    const runtime = path.join(root, "hot-switch-runtime");
    await fs.mkdir(runtime);
    await fs.writeFile(
      path.join(runtime, "codex-app-server-shim.json"),
      JSON.stringify({ codexHome: common, forceHttpTransport: true })
    );
    await writeFollowerAuth(profile, { idToken: "id", accessToken: "access" });
    await selectFollowerHome(profile);
    expect(activeIdeHome()).toBe(profile);
    expect(args()).toContainEqual(expect.stringContaining("model_providers.codex-accounts-seamless-http="));
    expect(args().some((flag) => flag.startsWith("model_provider="))).toBe(false);
  }
);

it.skipIf(process.platform === "win32")(
  "restores the existing IDE login if installing a shared profile fails",
  async () => {
    const { root, context, cli } = await localFixture();
    installFollowerRouter(context, root);
    const common = path.join(root, "ide-home");
    await fs.mkdir(common);
    await fs.writeFile(path.join(common, "auth.json"), "personal");
    await fs.rename(cli, cli + ".foreign");
    await fs.symlink(cli + ".foreign", cli);
    await expect(
      persistFollowerAuth(followerHome(root, "a"), { idToken: "a", accessToken: "b" }, true)
    ).rejects.toThrow("symbolic link");
    expect(await fs.readFile(path.join(common, "auth.json"), "utf8")).toBe("personal");
  }
);

it.skipIf(process.platform === "win32")("restores an SSH follower and renews only the selected login", async () => {
  const env = vscode.env as { remoteName?: string };
  const before = env.remoteName;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    const { observeIdeLogin } = await import("../src/runtime/daemonFollower");
    const { revokeFollowerHome } = await import("../src/codex/followerHome");
    const desktop = getAuthJsonPath();
    Object.defineProperty(process, "platform", { value: "linux" });
    env.remoteName = "ssh-remote";
    const { root, context, cli, update } = await localFixture();
    const profile = followerHome(root, "ssh");
    const tokens = { idToken: "a.e30.b", accessToken: "first", refreshToken: "hidden" };
    installFollowerRouter(context, root);
    await selectFollowerHome();
    expect(getAuthJsonPath()).toBe(desktop);
    await persistFollowerAuth(profile, tokens, true);
    installFollowerRouter(context, root);
    await selectFollowerHome(activeFollowerHome());
    expect(execFileSync(cli).toString()).toBe(path.join(root, "ide-home"));
    expect(update).not.toHaveBeenCalled();
    observeIdeLogin(root);
    await persistFollowerAuth(profile, { ...tokens, accessToken: "second" }, false);
    await persistFollowerAuth(followerHome(root, "other"), tokens, false);
    const auth = getAuthJsonPath();
    expect(JSON.parse(await fs.readFile(auth, "utf8")).tokens).toMatchObject({ access_token: "second", refresh_token: "" });
    await revokeFollowerHome(profile);
    await expect(fs.stat(auth)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    Object.defineProperty(process, "platform", platform);
    env.remoteName = before;
  }
});
