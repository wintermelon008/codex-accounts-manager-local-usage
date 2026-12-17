import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { CodexAccountRecord, CodexAuthFile } from "../core/types";
import { matchesFollowerAuth } from "../storage/accounts";
import { tryAcquireSharedFileLease } from "../storage/accountsWriteCoordinator";
import { extractClaims } from "../utils/jwt";
import { clearStoredLogin } from "./authFile";
import { followerHome, isFollower, writePrivateFile } from "./followerHome";

type Owner = { userId: string; accountId: string; since: number; until: number };
type HistoryResult = { count: number; skipped: number; unidentified?: boolean; backup?: string };
type Progress = { until: number; pending: string[] };
type Report = { moved: number; retry: boolean; unidentified: boolean; backup?: string };

function parseProgress(raw: string): Progress {
  const data = JSON.parse(raw) as Partial<Progress> | null;
  if (
    !data ||
    typeof data.until !== "number" ||
    !Number.isSafeInteger(data.until) ||
    data.until > Date.now() ||
    !Array.isArray(data.pending) ||
    !data.pending.every((k) => typeof k === "string" && /^[a-f0-9]{64}$/.test(k))
  ) {
    throw Error("迁移进度文件无效");
  }
  return { until: data.until, pending: data.pending };
}

function key(account: CodexAccountRecord) {
  return createHash("sha256")
    .update(JSON.stringify([account.id, account.credentialSync?.syncId]))
    .digest("hex");
}

export function legacyFollowerLogin(auth: CodexAuthFile, account: CodexAccountRecord): boolean {
  if (
    !isFollower(account) ||
    !account.accountId ||
    auth.tokens?.refresh_token !== "" ||
    !matchesFollowerAuth(auth, account)
  ) {
    return false;
  }
  const claims = extractClaims(auth.tokens.id_token, auth.tokens.access_token);
  return (
    claims.accountId === account.accountId && (!account.userId || !claims.userId || claims.userId === account.userId)
  );
}

// Run independently of history migration, router startup and Manager secret reads.
// A legacy desktop process may write back the same access-only login.
export async function cleanFollowerDesktop(desktop: string, accounts: CodexAccountRecord[], clear = clearStoredLogin) {
  const followers = accounts.filter(isFollower);
  if (!followers.length) {
    return false;
  }
  return clear(desktop, (auth) => followers.some((a) => legacyFollowerLogin(auth, a)));
}

async function ensureDirectory(dir: string) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(dir)).isDirectory()) {
    throw Error("从账号目录不能是链接");
  }
}

function moveHistory(script: string, desktop: string, personal: string, owner: Owner) {
  return new Promise<HistoryResult>((resolve, reject) => {
    const worker = new Worker(script, { workerData: { ideHistory: true, desktop, personal, owner, mode: "preview" } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(Error("历史迁移中断")));
  });
}

// Snapshot only existing sync relationships. Later pairings do not authorize
// touching a new desktop login or moving newly created desktop data.
export async function upgradeFollowers(root: string, desktop: string, script: string, accounts: CodexAccountRecord[]) {
  const file = join(root, "follower-upgrade-v1.json");
  const lease = await tryAcquireSharedFileLease(file + ".lock", 30 * 60_000);
  if (!lease) {
    return;
  }
  try {
    const followers = accounts.filter(isFollower);
    const raw = await fs.readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") {
        throw e;
      }
      return undefined;
    });
    const progress = raw === undefined ? { until: Date.now(), pending: followers.map(key) } : parseProgress(raw);
    const save = () => writePrivateFile(file, JSON.stringify(progress));
    if (raw === undefined) {
      await save();
    }
    const pending = followers.filter((a) => progress.pending.includes(key(a)));
    if (!pending.length) {
      return;
    }
    const report: Report = { moved: 0, retry: false, unidentified: false };
    for (const account of pending) {
      const { userId, accountId } = account;
      const since = account.credentialSync?.since;
      const unique = accounts.filter((a) => a.userId === userId && a.accountId === accountId).length === 1;
      try {
        if (userId && accountId && unique && since && since <= progress.until) {
          const target = followerHome(root, account.id);
          await ensureDirectory(join(root, "follower-homes"));
          await ensureDirectory(target);
          const result = await moveHistory(script, desktop, target, {
            userId,
            accountId,
            since,
            until: progress.until
          });
          report.moved += result.count;
          report.unidentified ||= Boolean(result.unidentified);
          if (result.backup) {
            report.backup = result.backup;
          }
          if (result.skipped) {
            report.retry = true;
            continue;
          }
        } else {
          report.unidentified = true;
        }
        progress.pending = progress.pending.filter((k) => k !== key(account));
        await save();
      } catch {
        report.retry = true;
      }
    }
    return report;
  } finally {
    await lease.release();
  }
}
