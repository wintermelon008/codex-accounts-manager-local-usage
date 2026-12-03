import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { getErrorMessage } from "../core/errors";
import type { ManagerControlClient } from "../integrations/managerControlClient";
import type { ManagerDaemonStatus } from "../integrations/managerControlServer";
import type { AccountsRepository } from "../storage";
import { DAEMON_SHARING_SETTINGS_FILE } from "../sharing/daemonSharingProtocol";
import { SHARING_ENABLED_KEY } from "../sharing/sharingHost";
import { NodeJsonKeyValueStore } from "./nodeHost";
import { withRenewingSchedulerLease } from "./schedulerLease";

const SERVICE = "manager-daemon.service";
const OLD_TIMER = "manager-local-usage-refresh.timer";
const COMMAND_TIMEOUT_MS = 12_000;
const LEGACY_ENV_KEYS = [
  "CODEX_ACCOUNTS_PRIVATE_DIR",
  "CODEX_HOME",
  "CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN",
  "MANAGER_CONTROL_TOKEN",
  "MANAGER_DAEMON_PORT",
  "CODEX_ACCOUNTS_MANAGER_CONTROL_PORT",
  "MANAGER_DAEMON_QUOTA_REFRESH_MINUTES",
  "MANAGER_DAEMON_TOKEN_REFRESH_INTERVAL_SECONDS",
  "MANAGER_DAEMON_MAILBOX_SCAN_INTERVAL_SECONDS",
  "MANAGER_DAEMON_AUTO_START_QUOTA_COUNTDOWN",
  "MANAGER_DAEMON_QUOTA_COUNTDOWN_CHECK_INTERVAL_SECONDS",
  "MANAGER_DAEMON_DEBUG_NETWORK",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NO_PROXY",
  "no_proxy"
];

const run = promisify(execFile);
type Systemctl = (...args: string[]) => Promise<string>;

export type ManagedDaemonInstallOptions = {
  extensionRoot: string;
  privateRoot: string;
  port: number;
  sharingEnabled: boolean;
  sharingPreferences: Record<string, unknown>;
  repo: Pick<AccountsRepository, "tryAcquireSchedulerLease">;
  control: Pick<ManagerControlClient, "readDaemonStatus">;
  home?: string;
  systemctl?: Systemctl;
};

type DaemonPackage = { build: string; platform: string; arch: string };

export async function ensureManagedDaemon(
  options: ManagedDaemonInstallOptions
): Promise<ManagerDaemonStatus | undefined> {
  if (process.platform !== "linux" || options.port === 0) {
    return options.control.readDaemonStatus();
  }
  const manifest = await readOptional(path.join(options.extensionRoot, "out", "runtime", "daemon-package.json"));
  if (!manifest) {
    return options.control.readDaemonStatus();
  }
  const distribution = JSON.parse(manifest) as DaemonPackage;
  if (
    !/^[\w.-]+$/u.test(distribution.build) ||
    distribution.platform !== process.platform ||
    distribution.arch !== process.arch
  ) {
    throw new Error("The bundled Manager daemon does not match this platform");
  }
  const unit = options.systemctl ?? systemctl;
  const result = await withRenewingSchedulerLease(options.repo, "manager-daemon-install", 60_000, 20_000, () =>
    reconcile(options, distribution, unit)
  );
  return result ?? options.control.readDaemonStatus();
}

async function reconcile(
  options: ManagedDaemonInstallOptions,
  distribution: DaemonPackage,
  unit: Systemctl
): Promise<ManagerDaemonStatus> {
  const home = options.home ?? homedir();
  const ini = path.join(options.privateRoot, "manager-daemon.env");
  const currentEnv = await readOptional(ini);
  const configuredToken =
    process.env["CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN"]?.trim() ||
    process.env["MANAGER_CONTROL_TOKEN"]?.trim() ||
    /^CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN="([^"\n]+)"$/mu.exec(currentEnv ?? "")?.[1];
  if (configuredToken) {
    process.env["CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN"] = configuredToken;
  }
  const running = await options.control.readDaemonStatus();
  if (
    running?.ready &&
    running.build &&
    running.build.localeCompare(distribution.build, "en", { numeric: true }) >= 0
  ) {
    await retireUsageTimer(unit);
    return running;
  }

  const state = parseProperties(
    await unit(
      "show",
      SERVICE,
      "-p",
      "LoadState",
      "-p",
      "ActiveState",
      "-p",
      "ExecStart",
      "-p",
      "MainPID",
      "-p",
      "UnitFileState"
    )
  );
  const exists = state["LoadState"] === "loaded";
  const active = state["ActiveState"] === "active" || state["ActiveState"] === "activating";
  if (exists && !state["ExecStart"]?.includes("managerDaemon.js")) {
    throw new Error("The existing manager-daemon.service is not a Manager runtime");
  }
  const legacyEnv = active ? await readLegacyEnvironment(Number(state["MainPID"])) : {};
  if (
    legacyEnv["CODEX_ACCOUNTS_PRIVATE_DIR"] &&
    path.resolve(legacyEnv["CODEX_ACCOUNTS_PRIVATE_DIR"]) !== options.privateRoot
  ) {
    throw new Error("The existing Manager daemon uses a different account store");
  }
  const existingPort = legacyEnv["MANAGER_DAEMON_PORT"] ?? legacyEnv["CODEX_ACCOUNTS_MANAGER_CONTROL_PORT"];
  if (existingPort && Number(existingPort) !== options.port) {
    throw new Error("Manager control port differs from the running service");
  }
  const token =
    legacyEnv["CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN"]?.trim() ||
    legacyEnv["MANAGER_CONTROL_TOKEN"]?.trim() ||
    configuredToken ||
    randomBytes(32).toString("base64url");
  process.env["CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN"] = token;

  const release = path.join(home, ".local", "lib", "codex-account-manager", "managed", distribution.build);
  const entry = path.join(release, "out", "runtime", "managerDaemon.js");
  const node = path.join(release, "out", "runtime", "bin", "node");
  await stageRelease(options.extensionRoot, release, node);

  const settings = new NodeJsonKeyValueStore(path.join(options.privateRoot, DAEMON_SHARING_SETTINGS_FILE));
  await settings.load();
  if (settings.get("preferences") === undefined) {
    // VS Code returns proxies for object-valued settings. Save their JSON form.
    const preferences: unknown = JSON.parse(JSON.stringify(options.sharingPreferences));
    await settings.update("preferences", preferences);
  }
  if (settings.get(SHARING_ENABLED_KEY) === undefined) {
    await settings.update(SHARING_ENABLED_KEY, options.sharingEnabled);
  }
  const env = {
    ...legacyEnv,
    CODEX_ACCOUNTS_PRIVATE_DIR: options.privateRoot,
    CODEX_HOME: legacyEnv["CODEX_HOME"] || process.env["CODEX_HOME"] || path.join(home, ".codex"),
    CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN: token,
    CODEX_ACCOUNTS_SHARING_RELAY_BOOTSTRAP_TOKEN: process.env["CODEX_ACCOUNTS_SHARING_RELAY_BOOTSTRAP_TOKEN"],
    MANAGER_DAEMON_PORT: String(options.port),
    MANAGER_DAEMON_MANAGED_SHARING: "1",
    MANAGER_DAEMON_BUILD: distribution.build
  };
  const newEnv =
    Object.entries(env)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => key + "=" + quoteEnvironment(value!))
      .join("\n") + "\n";

  const services = path.join(home, ".config", "systemd", "user");
  const base = path.join(services, SERVICE);
  const override = path.join(services, SERVICE + ".d", "90-manager-package.conf");
  const previousOverride = await readOptional(override);
  const leases: NonNullable<Awaited<ReturnType<AccountsRepository["tryAcquireSchedulerLease"]>>>[] = [];
  try {
    if (active) {
      for (const name of ["token-refresh", "quota-refresh", "mailbox-renewal"]) {
        const lease = await options.repo.tryAcquireSchedulerLease(name, 120_000, 4_000);
        if (!lease) {
          throw new Error("Existing Manager background work is still in progress");
        }
        leases.push(lease);
      }
    }
    let attemptedStart = false;
    try {
      await writeAtomic(ini, newEnv);
      if (!exists) {
        await writeAtomic(
          base,
          "[Unit]\nDescription=Codex Accounts Manager headless runtime\n" +
            "\n[Service]\nType=simple\nRestart=on-failure\nRestartSec=5\nPrivateTmp=true\nNoNewPrivileges=true\n" +
            "\n[Install]\nWantedBy=default.target\n"
        );
      }
      await writeAtomic(
        override,
        "[Service]\nWorkingDirectory=" +
          unitPath(release) +
          "\nEnvironmentFile=" +
          unitPath(ini) +
          "\nExecStart=\nExecStart=:" +
          JSON.stringify(unitPath(node)) +
          " " +
          JSON.stringify(unitPath(entry)) +
          "\n"
      );
      await unit("daemon-reload");
      attemptedStart = true;
      await unit(active ? "restart" : "start", SERVICE);
      const updated = await waitForDaemon(options.control, distribution.build);
      if (state["UnitFileState"] !== "enabled") {
        await unit("enable", SERVICE);
      }
      await retireUsageTimer(unit);
      return updated;
    } catch (error) {
      try {
        if (!exists) {
          if (attemptedStart) {
            await unit("disable", "--now", SERVICE).catch(() => undefined);
          }
          await rm(base, { force: true });
        }
        await restoreFile(override, previousOverride);
        await restoreFile(ini, currentEnv);
        await unit("daemon-reload");
        if (active && attemptedStart) {
          await unit("restart", SERVICE);
        } else if (exists && attemptedStart) {
          await unit("stop", SERVICE);
        }
      } catch (rollbackError) {
        throw new Error(
          "Manager daemon upgrade failed and rollback could not complete: " + getErrorMessage(rollbackError)
        );
      }
      throw error;
    }
  } finally {
    await Promise.allSettled(leases.map((lease) => lease.release()));
  }
}

async function stageRelease(extensionRoot: string, release: string, node: string): Promise<void> {
  const bundledNode = path.join(extensionRoot, "out", "runtime", "bin", "node");
  await access(bundledNode, constants.X_OK);
  if (await readOptional(path.join(release, "out", "runtime", "daemon-package.json"))) {
    await access(node, constants.X_OK);
    return;
  }
  const stage = release + "." + randomUUID() + ".tmp";
  try {
    await mkdir(stage, { recursive: true, mode: 0o700 });
    for (const directory of ["out", "node_modules"]) {
      await cp(path.join(extensionRoot, directory), path.join(stage, directory), {
        recursive: true,
        dereference: true
      });
    }
    await rename(stage, release);
    await access(node, constants.X_OK);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function retireUsageTimer(unit: Systemctl): Promise<void> {
  try {
    const timer = parseProperties(
      await unit("show", OLD_TIMER, "-p", "LoadState", "-p", "UnitFileState", "-p", "ActiveState")
    );
    if (
      timer["LoadState"] === "loaded" &&
      (timer["UnitFileState"] === "enabled" || timer["ActiveState"] === "active")
    ) {
      await unit("disable", "--now", OLD_TIMER);
    }
  } catch (error) {
    console.warn("[codexAccounts] legacy usage timer could not be retired:", getErrorMessage(error));
  }
}

async function waitForDaemon(
  control: ManagedDaemonInstallOptions["control"],
  build: string
): Promise<ManagerDaemonStatus> {
  const deadline = Date.now() + 15_000;
  do {
    const status = await control.readDaemonStatus();
    if (status?.ready && status.sharing && status.build === build) {
      return status;
    }
    await delay(250);
  } while (Date.now() < deadline);
  throw new Error("The installed Manager daemon did not become ready");
}

async function readLegacyEnvironment(pid: number): Promise<Record<string, string>> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return {};
  }
  const raw = await readOptional(`/proc/${pid}/environ`);
  return Object.fromEntries(
    (raw ?? "").split("\0").flatMap((row) => {
      const separator = row.indexOf("=");
      const key = row.slice(0, separator);
      return LEGACY_ENV_KEYS.includes(key) ? [[key, row.slice(separator + 1)]] : [];
    })
  );
}

async function systemctl(...args: string[]): Promise<string> {
  const runtimeDirectory = process.env["XDG_RUNTIME_DIR"] || `/run/user/${process.getuid?.()}`;
  const { stdout } = await run("systemctl", ["--user", ...args], {
    timeout: COMMAND_TIMEOUT_MS,
    env: { ...process.env, XDG_RUNTIME_DIR: runtimeDirectory }
  });
  return stdout;
}

function parseProperties(value: string): Record<string, string> {
  return Object.fromEntries(
    value
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      })
  );
}

function quoteEnvironment(value: string): string {
  if (/[\r\n\0]/u.test(value)) {
    throw new Error("Invalid Manager service environment value");
  }
  return '"' + value.replace(/[\\"]/gu, "\\$&") + '"';
}

function unitPath(value: string): string {
  if (/[\r\n\0]/u.test(value)) {
    throw new Error("Invalid Manager service path");
  }
  return value.replaceAll("%", "%%");
}

async function readOptional(filename: string): Promise<string | undefined> {
  try {
    return await readFile(filename, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return undefined;
  }
}

async function writeAtomic(filename: string, text: string): Promise<void> {
  await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = filename + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    await rename(temporary, filename);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function restoreFile(filename: string, oldContents: string | undefined): Promise<void> {
  if (oldContents === undefined) {
    await rm(filename, { force: true });
  } else {
    await writeAtomic(filename, oldContents);
  }
}
