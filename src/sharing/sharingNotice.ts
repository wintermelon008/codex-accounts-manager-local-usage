import { createHash } from "node:crypto";
import { join } from "node:path";
import type * as vscode from "vscode";
import { readPeerFile, withPeerFileLease, writePeerFile } from "./peerFiles";

export type SharingNotice = {
  id: string;
  role: "primary" | "follower";
  reason: "missingVersion" | "outdated" | "cycleMismatch" | "unknownExpired" | "stopped";
  peer: string;
  account?: string;
  deadline?: number;
  localVersion: string;
  peerVersion?: string;
  partial?: boolean;
  autoRestore?: boolean;
};

type Prompt = { key: string; title: string; detail: string; deadline?: number };
type Queue = { pending: Prompt[]; seen: string[] };
const FILENAME = "sharing-notices-v1.json";

function noticeKey(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

function buildPrompt(notice: SharingNotice): Prompt {
  const key = noticeKey(notice.id);
  const primary = notice.role === "primary";
  const name = notice.peer.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  const peer = name && !name.includes("@") ? `「${name.slice(0, 48)}」` : primary ? "从设备" : "主设备";
  const update = primary
    ? "请联系对方安装最新版 Account Manager 并重载 VS Code。"
    : "请安装最新版 Account Manager 并重载 VS Code。";
  if (notice.reason === "stopped") {
    return {
      key,
      title: `${peer}已停止共享账号`,
      detail: "如因版本过旧，请更新 Account Manager 并重载 VS Code，再联系主设备重新共享。"
    };
  }
  if (notice.reason === "missingVersion") {
    const deadline = notice.deadline;
    const due = deadline ? new Date(deadline).toLocaleString("zh-CN", { hour12: false }) : "";
    const timing = due ? `24 小时宽限期将于 ${due}（本机时间）结束。` : "宽限期为 24 小时。";
    return {
      key, deadline,
      title: primary ? `${peer}未上报插件版本` : "请更新 Account Manager",
      detail: `${timing}到期仍未上报版本，主设备将停止共享。\nl1 至 l4 无法上报版本，需升级到 l5 或更高版本。${update}`
    };
  }
  if (notice.reason === "cycleMismatch") {
    const reason = notice.partial
      ? "主设备已停止为异常账号下发新凭据，其他账号不受影响。现有登录可能在到期前继续有效。"
      : "重新查询后配额周期仍不一致，主设备已停止共享该账号。";
    return {
      key,
      title: `与${peer}的配额周期不一致`,
      detail: `${reason}\n${update}请核对配额周期后重新共享。`
    };
  }
  const primaryVersion = primary ? notice.localVersion : notice.peerVersion;
  const followerVersion = primary ? notice.peerVersion : notice.localVersion;
  const version = /^\d+\.\d+\.\d+-l\d+$/u;
  const reason = notice.reason === "unknownExpired"
    ? "24 小时宽限期已结束，从设备仍未上报插件版本。"
    : primaryVersion && followerVersion && version.test(primaryVersion) && version.test(followerVersion)
      ? `从设备版本 ${followerVersion} 比主设备版本 ${primaryVersion} 落后至少 3 个 l 小版本。`
      : "从设备的插件版本比主设备落后至少 3 个 l 小版本。";
  const recovery = notice.autoRestore
    ? "原从设备安装支持自动恢复的 l5 更新包或后续版本并通过版本检查后，共享会自动恢复。"
    : primary ? "更新后请重新共享。" : `更新后请联系${peer}重新共享。`;
  return {
    key,
    title: primary ? `已停止向${peer}共享账号` : "共享已停止，请更新 Account Manager",
    detail: reason + "\n" + update + recovery
  };
}

async function changeQueue(root: string, edit: (queue: Queue) => boolean): Promise<void> {
  const file = join(root, FILENAME);
  const saved = await withPeerFileLease(file, 4_000, async () => {
    const queue = await readPeerFile<Queue>(file) ?? { pending: [], seen: [] };
    if (edit(queue)) {
      await writePeerFile(file, queue);
    }
    return true;
  });
  if (!saved) throw new Error("Timed out saving the sharing notice queue");
}

/** The daemon can enqueue while VS Code is closed. Only persist the user-facing text. */
export async function queueSharingNotice(root: string, notice: SharingNotice): Promise<void> {
  const prompt = buildPrompt(notice);
  await changeQueue(root, (queue) => {
    if (queue.seen.includes(prompt.key) || queue.pending.some((item) => item.key === prompt.key)) return false;
    queue.pending.push(prompt);
    return true;
  });
}

export async function clearSharingNotice(root: string, id: string): Promise<void> {
  await acknowledge(root, [noticeKey(id)]);
}

async function acknowledge(root: string, keys: string[]): Promise<void> {
  await changeQueue(root, (queue) => {
    const pending = queue.pending.filter((item) => !keys.includes(item.key));
    if (pending.length === queue.pending.length) return false;
    queue.pending = pending;
    queue.seen = [...queue.seen, ...keys].slice(-256);
    return true;
  });
}

/** A separate renewable lease keeps other windows quiet without blocking writers. */
export function watchSharingNotices(
  root: string, window: Pick<typeof vscode.window, "showWarningMessage" | "state">
): vscode.Disposable {
  const file = join(root, FILENAME);
  let disposed = false;
  let busy = false;
  const active = () => !disposed && window.state?.focused;
  const present = async () => {
    if (!(await readPeerFile<Queue>(file))?.pending.length) return;
    await withPeerFileLease(file + ".dialog", 0, async () => {
      while (active()) {
        const batch = (await readPeerFile<Queue>(file))?.pending.slice(0, 3);
        if (!batch?.length || !active()) return;
        const live = batch.filter((item) => item.deadline === undefined || item.deadline > Date.now());
        const first = live[0];
        if (first) {
          const messages = [...new Set(live.map((item) => item.title + "\n" + item.detail))];
          const title = messages.length > 1 ? "共享账号需要处理" : first.title;
          const detail = messages.length > 1 ? messages.join("\n\n") : first.detail;
          await window.showWarningMessage(
            title, { modal: true, detail }, { title: "知道了", isCloseAffordance: true }
          );
        }
        await acknowledge(root, batch.map((item) => item.key));
      }
    });
  };
  const check = () => {
    if (busy || !active()) return;
    busy = true;
    void present().catch(() => {
      console.warn("[codexAccounts] Could not display a sharing notice. Will retry.");
    }).finally(() => { busy = false; });
  };
  const timer = setInterval(check, 5_000);
  timer.unref?.();
  check();
  return { dispose: () => { disposed = true; clearInterval(timer); } };
}
