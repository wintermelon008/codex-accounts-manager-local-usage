import { once } from "node:events";
import { access, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearStaleCodexSessionLocks } from "../src/sessions/sessionLocks";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("Codex session locks", () => {
  it("removes stale UUID locks without touching unrelated files", async () => {
    const codexHome = await createCodexHome();
    const lockDirectory = path.join(codexHome, "thread-writer-locks");
    const staleLock = path.join(lockDirectory, "01a06256-dab8-7dc3-aa3e-4a20a2ada949.lock");
    await writeFile(staleLock, "");
    await writeFile(path.join(lockDirectory, ".coordination.lock"), "");
    await writeFile(path.join(lockDirectory, "not-a-session.lock"), "");

    await expect(clearStaleCodexSessionLocks(codexHome)).resolves.toEqual({
      removedSessionIds: ["01a06256-dab8-7dc3-aa3e-4a20a2ada949"],
      terminatedSessionIds: [],
      activeSessionIds: []
    });
    await expect(access(staleLock)).rejects.toThrow();
    await expect(access(path.join(lockDirectory, ".coordination.lock"))).resolves.toBeUndefined();
    await expect(access(path.join(lockDirectory, "not-a-session.lock"))).resolves.toBeUndefined();
  });

  it("leaves an in-use lock in place", async () => {
    const codexHome = await createCodexHome();
    const lockDirectory = path.join(codexHome, "thread-writer-locks");
    const lockPath = path.join(lockDirectory, "01a061dd-2043-7f30-b991-2dccb4feb7cd.lock");
    const readyPath = path.join(codexHome, "writer-ready");
    await writeFile(lockPath, "");

    if (process.platform === "win32") {
      const handle = await open(lockPath, "r+");
      try {
        await expect(clearStaleCodexSessionLocks(codexHome)).resolves.toEqual({
          removedSessionIds: [],
          terminatedSessionIds: [],
          activeSessionIds: ["01a061dd-2043-7f30-b991-2dccb4feb7cd"]
        });
        await expect(access(lockPath)).resolves.toBeUndefined();
      } finally {
        await handle.close();
      }
      await expect(clearStaleCodexSessionLocks(codexHome)).resolves.toMatchObject({
        removedSessionIds: ["01a061dd-2043-7f30-b991-2dccb4feb7cd"]
      });
      return;
    }

    const writer = startPosixLockHolder(lockPath, readyPath, "manager-test-lock-holder");
    try {
      await waitForFile(readyPath);
      await expect(clearStaleCodexSessionLocks(codexHome)).resolves.toEqual({
        removedSessionIds: [],
        terminatedSessionIds: [],
        activeSessionIds: ["01a061dd-2043-7f30-b991-2dccb4feb7cd"]
      });
      await expect(access(lockPath)).resolves.toBeUndefined();
    } finally {
      if (writer.exitCode === null) {
        writer.kill("SIGTERM");
        await once(writer, "exit");
      }
    }
  });

  it.skipIf(process.platform === "win32")("terminates a POSIX Codex app-server from another window and removes its lock", async () => {
    const codexHome = await createCodexHome();
    const lockDirectory = path.join(codexHome, "thread-writer-locks");
    const lockPath = path.join(lockDirectory, "01a0641a-6b80-7de8-9f9a-1f5a69ea7c21.lock");
    const readyPath = path.join(codexHome, "writer-ready");
    await writeFile(lockPath, "");

    const writer = startPosixLockHolder(lockPath, readyPath, "codex app-server");
    try {
      await waitForFile(readyPath);
      await expect(
        clearStaleCodexSessionLocks(codexHome, { currentWindowProcessIds: new Set([process.pid]) })
      ).resolves.toEqual({
        removedSessionIds: [],
        terminatedSessionIds: ["01a0641a-6b80-7de8-9f9a-1f5a69ea7c21"],
        activeSessionIds: []
      });
      await expect(access(lockPath)).rejects.toThrow();
      await waitForExit(writer);
    } finally {
      if (writer.exitCode === null && writer.signalCode === null) {
        writer.kill("SIGKILL");
        await once(writer, "exit");
      }
    }
  });

  it.skipIf(process.platform === "win32")("preserves a POSIX Codex app-server descended from the current window", async () => {
    const codexHome = await createCodexHome();
    const lockDirectory = path.join(codexHome, "thread-writer-locks");
    const lockPath = path.join(lockDirectory, "01a0641b-6b80-7de8-9f9a-1f5a69ea7c21.lock");
    const readyPath = path.join(codexHome, "writer-ready");
    await writeFile(lockPath, "");

    const writer = startPosixLockHolder(lockPath, readyPath, "codex app-server");
    try {
      await waitForFile(readyPath);
      await expect(clearStaleCodexSessionLocks(codexHome)).resolves.toEqual({
        removedSessionIds: [],
        terminatedSessionIds: [],
        activeSessionIds: ["01a0641b-6b80-7de8-9f9a-1f5a69ea7c21"]
      });
      await expect(access(lockPath)).resolves.toBeUndefined();
    } finally {
      if (writer.exitCode === null) {
        writer.kill("SIGTERM");
        await once(writer, "exit");
      }
    }
  });
});

async function createCodexHome(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-session-locks-"));
  temporaryRoots.push(root);
  await mkdir(path.join(root, "thread-writer-locks"), { recursive: true });
  return root;
}

async function waitForFile(filePath: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await access(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForExit(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    const onExit = (): void => {
      child.off("exit", onExit);
      resolve();
    };
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      child.off("exit", onExit);
      resolve();
    }
  });
}

function startPosixLockHolder(lockPath: string, readyPath: string, title: string): ReturnType<typeof spawn> {
  const script = `
    use Fcntl qw(LOCK_EX);
    my ($path, $ready, $title) = @ARGV;
    open(my $lock, '+<', $path) or die $!;
    flock($lock, LOCK_EX) or die $!;
    $0 = $title;
    open(my $marker, '>', $ready) or die $!;
    close($marker);
    sleep 30;
  `;
  return spawn("/usr/bin/perl", ["-e", script, lockPath, readyPath, title], { stdio: "ignore" });
}
