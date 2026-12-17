import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export function originalCliPath(cliPath: string): string {
  return cliPath + ".codex-accounts-manager-original";
}

export type RemoteCliOverlay = {
  cliPath: string;
  realCliPath: string;
  launcherPath: string;
  installed: boolean;
};

/**
 * Replaces the remote Codex extension's bundled CLI with a symlink to the
 * manager launcher. The original binary remains alongside it and is used by
 * the launcher as the real app-server executable.
 */
export async function installRemoteCliOverlay(
  cliPath: string,
  launcherPath: string,
  legacyLauncherPaths: readonly string[] = []
): Promise<RemoteCliOverlay> {
  const backupPath = originalCliPath(cliPath);
  const normalizedLauncherPath = path.resolve(launcherPath);
  const normalizedLegacyLauncherPaths = legacyLauncherPaths.map((value) => path.resolve(value));
  const entry = await fs.lstat(cliPath);

  if (entry.isSymbolicLink()) {
    const target = await fs.readlink(cliPath);
    const resolvedTarget = path.resolve(path.dirname(cliPath), target);
    if (resolvedTarget === normalizedLauncherPath) {
      await fs.access(backupPath);
      return { cliPath, realCliPath: backupPath, launcherPath: normalizedLauncherPath, installed: false };
    }
    if (!normalizedLegacyLauncherPaths.includes(resolvedTarget)) {
      throw new Error(
        "Refusing to replace the remote Codex CLI because it is already a symbolic link managed by something else"
      );
    }
    await fs.access(backupPath);
    await replaceLink(cliPath, normalizedLauncherPath);
    return { cliPath, realCliPath: backupPath, launcherPath: normalizedLauncherPath, installed: true };
  }

  if (!entry.isFile()) {
    throw new Error("The remote Codex CLI is not a regular executable file");
  }

  // link is exclusive. Two windows starting together must never overwrite
  // the original with the other window's launcher.
  await fs.link(cliPath, backupPath);
  try {
    await replaceLink(cliPath, normalizedLauncherPath);
  } catch (error) {
    await fs.unlink(backupPath);
    throw error;
  }
  return { cliPath, realCliPath: backupPath, launcherPath: normalizedLauncherPath, installed: true };
}

export async function replaceLink(file: string, target: string): Promise<void> {
  const temp = file + "." + randomUUID();
  await fs.symlink(target, temp);
  try {
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

/** Restores the bundled CLI only when the current overlay is ours. */
export async function restoreRemoteCliOverlay(cliPath: string, launcherPath: string): Promise<boolean> {
  const backupPath = originalCliPath(cliPath);
  const normalizedLauncherPath = path.resolve(launcherPath);
  let entry: import("node:fs").Stats;
  try {
    entry = await fs.lstat(cliPath);
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
  if (!entry.isSymbolicLink()) {
    return false;
  }

  const target = await fs.readlink(cliPath);
  if (path.resolve(path.dirname(cliPath), target) !== normalizedLauncherPath) {
    return false;
  }
  await fs.access(backupPath);
  await fs.unlink(cliPath);
  try {
    await fs.rename(backupPath, cliPath);
  } catch (error) {
    await fs.symlink(normalizedLauncherPath, cliPath).catch(() => undefined);
    throw error;
  }
  return true;
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
