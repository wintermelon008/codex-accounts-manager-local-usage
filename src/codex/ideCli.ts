import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { posixFollowerCli, writePrivateFile } from "./followerHome";
import { installRemoteCliOverlay, originalCliPath, replaceLink } from "./remoteCliOverlay";

// Old windows may still rewrite <home>/codex to exec the bundled CLI.
// A separate target keeps that legacy path out of the new dispatch chain.
export const IDE_LAUNCHER = "codex-ide";

// The selector lives in Manager's private directory, shared by windows on this
// host only. Read it on demand so another window's switch is immediately visible.
export function selectedIdeHome(root: string): string | undefined {
  const selector = path.join(root, "ide-cli");
  let home: string;
  try {
    if (process.platform === "win32") {
      home = readFileSync(selector, "utf8");
    } else {
      const target = readlinkSync(selector);
      if (path.basename(target) !== IDE_LAUNCHER) throw new Error("Invalid Manager launcher");
      home = path.dirname(target);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (home !== path.join(root, "ide-home") && !isFollowerDirectory(root, home)) {
    throw new Error("Invalid Manager profile selector");
  }
  return home;
}

export function isFollowerDirectory(root: string, home: string): boolean {
  return (
    path.relative(path.join(root, "follower-homes"), path.dirname(home)) === "" &&
    /^[a-f0-9]{64}$/.test(path.basename(home))
  );
}

export async function installIdeCli(
  root: string,
  home: string,
  bundled: string,
  policy: string,
  windowsLauncher?: string,
  effectiveHome = home
): Promise<boolean> {
  const selector = path.join(root, "ide-cli");
  const previous = selectedIdeHome(root);
  if (windowsLauncher) {
    await writePrivateFile(path.join(home, "child-policy"), policy);
    const installed = await installWindowsLauncher(bundled, windowsLauncher, root);
    if (previous !== home) await writePrivateFile(selector, home);
    return installed || previous !== home;
  }

  const target = path.join(home, IDE_LAUNCHER);
  const shim = path.join(root, "hot-switch-runtime", "codex-app-server-shim");
  const follower = isFollowerDirectory(root, home);
  const original = originalCliPath(bundled);
  const runtime = await readHomeRuntime(shim, effectiveHome);
  const useShim = !follower && runtime?.realCliPath === original && (await isLauncherFile(shim));
  // The login still determines which executable may run. The conversation
  // home determines which provider IDs must be available when resuming.
  const wrapper = posixFollowerCli(
    effectiveHome,
    useShim ? shim : original,
    follower,
    policy,
    useShim ? [] : directProviderOverrides(runtime?.http === true)
  );
  const prior = await fs.readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (prior !== wrapper) await writePrivateFile(target, wrapper, 0o700);
  try {
    if (previous !== home) await replaceLink(selector, target);
    const overlay = await installRemoteCliOverlay(bundled, selector, [shim]);
    return overlay.installed || previous !== home || prior !== wrapper;
  } catch (error) {
    if (previous !== home && selectedIdeHome(root) === home) {
      if (previous) await replaceLink(selector, path.join(previous, IDE_LAUNCHER));
      else await fs.unlink(selector);
    }
    if (prior !== wrapper && (await fs.readFile(target, "utf8")) === wrapper) {
      if (prior === undefined) await fs.unlink(target);
      else await writePrivateFile(target, prior, 0o700);
    }
    throw error;
  }
}

// The CLI path can change on upgrade. Keep the provider identity for the
// same IDE home, but never run a launcher pointing at the previous binary.
async function readHomeRuntime(shim: string, home: string) {
  try {
    const state = JSON.parse(await fs.readFile(shim + ".json", "utf8")) as {
      realCliPath?: string;
      codexHome?: string;
      forceHttpTransport?: boolean;
    };
    if (state.codexHome !== home) return undefined;
    return { realCliPath: state.realCliPath, http: state.forceHttpTransport !== false };
  } catch {
    return undefined;
  }
}

async function isLauncherFile(shim: string): Promise<boolean> {
  return fs.stat(shim).then(
    (info) => info.isFile(),
    () => false
  );
}

// Match the ChatGPT branch of buildRealCliArgs in codex-app-server-shim.cjs.
// Only use the active login. Never inherit the personal Gateway URL, adapter
// token, or runtime owner. Other profiles retain their normal default.
function directProviderOverrides(http: boolean): string[] {
  const openai = '{ name="OpenAI", wire_api="responses", requires_openai_auth=true, supports_websockets=false }';
  return [
    ...(http ? ['model_provider="codex-accounts-seamless-http"'] : []),
    "model_providers.codex-accounts-seamless-http=" + openai,
    "model_providers.codex-accounts-gateway=" + openai
  ];
}

// Windows users need no symlink privilege. Keep the real executable next
// to the launcher. Account changes only replace the private selector file.
async function installWindowsLauncher(cli: string, source: string, root: string): Promise<boolean> {
  const original = cli + ".codex-accounts-manager-original.exe";
  const marker = cli + ".manager-root";
  if (!(await fs.lstat(cli)).isFile()) throw new Error("Unexpected Codex executable");
  const launcher = await fs.readFile(source);
  const prior = await fs.readFile(marker, "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return undefined;
  });
  if (prior !== undefined) {
    if (path.relative(prior, root) || !(await fs.lstat(original)).isFile()) {
      throw new Error("Windows 启动程序不匹配，请检查官方 Codex 插件安装目录。");
    }
    const installed = await fs.readFile(cli);
    if (installed.equals(launcher)) return false;
    // Only upgrade the known 0.1.22 launcher. Keep the original CLI in place.
    if (
      createHash("sha256").update(installed).digest("hex") !==
      "dbaf3031e0be52b4144eb952f0706f1f0aca301abe2bb077e21764c75b4962c4"
    ) {
      throw new Error("Windows 启动程序不匹配，请检查官方 Codex 插件安装目录。");
    }
    const replacement = cli + "." + randomUUID();
    try {
      await fs.writeFile(replacement, launcher, { flag: "wx" });
      await fs.rename(replacement, cli);
    } finally {
      await fs.rm(replacement, { force: true });
    }
    return true;
  }
  const temp = cli + "." + randomUUID();
  await fs.writeFile(temp, launcher, { flag: "wx" });
  try {
    await fs.link(cli, original);
    try {
      await writePrivateFile(marker, root);
      await fs.rename(temp, cli);
    } catch (error) {
      await fs.rm(marker, { force: true });
      await fs.unlink(original);
      throw error;
    }
  } finally {
    await fs.rm(temp, { force: true });
  }
  return true;
}
