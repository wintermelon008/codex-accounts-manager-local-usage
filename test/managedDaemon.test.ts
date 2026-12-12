import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DailyUsageRefresh, mostRecentUsageRefreshTime } from "../src/runtime/dailyUsageRefresh";
import { ensureManagedDaemon } from "../src/runtime/managedDaemonInstall";
import type { LocalUsageSnapshots } from "../src/services/localUsageAnalytics";

const temporaryRoots: string[] = [];

afterEach(async () => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(temporaryRoots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function readModel(calculatedAt: number): LocalUsageSnapshots {
  return {
    localUsage: { status: "ready", calculatedAt },
    accountTokenUsage: { status: "ready", calculatedAt }
  } as LocalUsageSnapshots;
}

describe("daemon daily usage", () => {
  it("runs at midnight Beijing time once and uses the existing cache after restart", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const dueAt = Date.parse("2026-12-02T16:05:00.000Z");
    vi.setSystemTime(dueAt - 1_000);
    expect(mostRecentUsageRefreshTime(Date.now())).toBe(dueAt - 86_400_000);
    let calculatedAt = dueAt - 2_000;
    const usage = {
      getSnapshots: vi.fn(async () => readModel(calculatedAt)),
      refreshNow: vi.fn(async () => {
        calculatedAt = Date.now();
        return true;
      })
    };
    const first = new DailyUsageRefresh(usage);
    first.start();
    await vi.advanceTimersByTimeAsync(999);
    expect(usage.refreshNow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(usage.refreshNow).toHaveBeenCalledOnce();
    expect(first.status()).toMatchObject({ lastSuccessAt: dueAt, nextAt: dueAt + 86_400_000 });
    await first.stop();
    const restarted = new DailyUsageRefresh(usage);
    restarted.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(usage.refreshNow).toHaveBeenCalledOnce();
    await restarted.stop();
  });

  it("retries one missed scan instead of replaying all missed days", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(Date.parse("2026-12-03T08:00:00.000Z"));
    let calculatedAt = Date.parse("2026-11-29T16:05:00.000Z");
    const refreshNow = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async () => {
        calculatedAt = Date.now();
        return true;
      });
    const scheduler = new DailyUsageRefresh({
      getSnapshots: async () => readModel(calculatedAt),
      refreshNow
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.status().error).toBe("Local usage scan failed");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(refreshNow).toHaveBeenCalledTimes(2);
    expect(scheduler.status()).toMatchObject({ lastSuccessAt: calculatedAt, error: undefined });
    await scheduler.stop();
  });
});

describe.skipIf(process.platform !== "linux")("managed daemon service installation", () => {
  const build = "0.1.21-l12-test";
  const health = { ready: true, sharing: true, build, dailyUsage: { nextAt: 123 } };

  async function fixture() {
    const directory = await mkdtemp(path.join(os.tmpdir(), "manager-daemon-test-"));
    temporaryRoots.push(directory);
    vi.stubEnv("CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN", "local-test-control");
    const extensionRoot = path.join(directory, "extension");
    const privateRoot = path.join(directory, "private");
    const home = path.join(directory, "home");
    await mkdir(path.join(extensionRoot, "out", "runtime", "bin"), { recursive: true });
    await mkdir(path.join(extensionRoot, "node_modules"));
    const manifest = JSON.stringify({ build, platform: process.platform, arch: process.arch });
    await writeFile(path.join(extensionRoot, "out", "runtime", "daemon-package.json"), manifest);
    await writeFile(path.join(extensionRoot, "out", "runtime", "bin", "node"), "stub", { mode: 0o755 });
    const release = path.join(home, ".local", "lib", "codex-account-manager", "managed", build);
    const servicePath = path.join(home, ".config", "systemd", "user", "manager-daemon.service");
    const repo = {
      tryAcquireSchedulerLease: vi.fn(async () => ({
        renew: async () => true,
        release: async () => undefined
      }))
    };
    return {
      options: { extensionRoot, privateRoot, home, port: 43117, sharingEnabled: false, sharingPreferences: {}, repo },
      release,
      servicePath
    };
  }

  it("installs from the packaged runtime and retires the old timer after readiness", async () => {
    const { options, release, servicePath } = await fixture();
    const sharingPreferences = {
      sharingPeerBackupAddresses: new Proxy({ "http://127.0.0.1:43121": "http://127.0.0.1:53121" }, {}),
      sharingRelaySshFallback: new Proxy({ enabled: false, sshAlias: "fixture" }, {})
    };
    let running = false;
    const systemctl = vi.fn(async (...args: string[]) => {
      if (args[0] === "show") {
        return args[1]?.endsWith(".timer")
          ? "LoadState=loaded\nActiveState=active\nUnitFileState=enabled"
          : "LoadState=not-found\nActiveState=inactive";
      }
      if (args[0] === "start") {
        running = true;
      }
      return "";
    });
    await expect(
      ensureManagedDaemon({
        ...options,
        sharingPreferences,
        systemctl,
        control: { readDaemonStatus: async () => (running ? health : undefined) }
      })
    ).resolves.toEqual(health);
    const settings = await readFile(path.join(options.privateRoot, "manager-sharing-settings.json"), "utf8");
    expect(JSON.parse(settings).values.preferences).toEqual(sharingPreferences);
    expect(await readFile(servicePath, "utf8")).toContain("WantedBy=default.target");
    const override = await readFile(servicePath + ".d/90-manager-package.conf", "utf8");
    expect(override).toContain(path.join(release, "out/runtime/bin/node"));
    expect(override).not.toContain("local-test-control");
    expect(systemctl.mock.calls.filter((args) => args[0] !== "show")).toEqual([
      ["daemon-reload"],
      ["start", "manager-daemon.service"],
      ["enable", "manager-daemon.service"],
      ["disable", "--now", "manager-local-usage-refresh.timer"]
    ]);
  });

  it("restores the previously active service if replacement startup fails", async () => {
    const { options, servicePath } = await fixture();
    const service = "[Service]\nExecStart=/original/node /original/out/runtime/managerDaemon.js\n";
    await mkdir(path.dirname(servicePath), { recursive: true });
    await writeFile(servicePath, service);
    let restarts = 0;
    const systemctl = vi.fn(async (...args: string[]) => {
      if (args[0] === "show") {
        return (
          "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n" +
          "ExecStart=/original/node /original/out/runtime/managerDaemon.js"
        );
      }
      if (args[0] === "restart" && ++restarts === 1) {
        throw new Error("candidate won’t start");
      }
      return "";
    });
    await expect(
      ensureManagedDaemon({
        ...options,
        systemctl,
        control: { readDaemonStatus: async () => undefined }
      })
    ).rejects.toThrow("candidate won’t start");
    await expect(readFile(servicePath + ".d/90-manager-package.conf", "utf8")).rejects.toMatchObject({
      code: "ENOENT"
    });
    expect(await readFile(servicePath, "utf8")).toBe(service);
    expect(restarts).toBe(2);
    expect(systemctl.mock.calls.some((args) => args[0] === "disable")).toBe(false);
  });
});
