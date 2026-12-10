import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withRenewingSchedulerLease } from "../runtime/schedulerLease";
import { tryAcquireSharedFileLease } from "../storage/accountsWriteCoordinator";

export function withPeerFileLease<T>(filename: string, waitMs: number, task: () => Promise<T>): Promise<T | undefined> {
  return withRenewingSchedulerLease({
    tryAcquireSchedulerLease: (_name, leaseMs, waitTimeoutMs) =>
      tryAcquireSharedFileLease(`${filename}.lease`, leaseMs, waitTimeoutMs)
  }, path.basename(filename), 60_000, waitMs, task);
}

/** Apply this window's changes to the latest file without dropping other windows' records. */
export function mergePeerRecords<T>(base: readonly T[], local: readonly T[], latest: readonly T[], key: (item: T) => string): T[] {
  const seen = new Map(base.map((item) => [key(item), item]));
  const edits = new Map(local.map((item) => [key(item), item]));
  const result = new Map(latest.map((item) => [key(item), item]));
  for (const id of seen.keys()) {
    if (!edits.has(id)) result.delete(id);
  }
  for (const [id, item] of edits) {
    if (!isDeepStrictEqual(item, seen.get(id))) {
      result.set(id, item);
    } else if (isDeepStrictEqual(item, result.get(id))) {
      result.set(id, item);
    }
  }
  return [...result.values()];
}

export async function readPeerFile<T>(filename: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(filename, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return undefined;
  }
}

export async function writePeerFile(filename: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(data), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, filename);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}
