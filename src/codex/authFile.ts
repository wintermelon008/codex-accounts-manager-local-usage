import { extractClaims } from "../utils/jwt";
import { activeIdeHome, activeFollowerHome, personalIdeHome } from "../codex/followerHome";
/**
 * Codex 认证文件操作模块
 *
 * 优化内容:
 * - OAuth 账号不再写入 auth_mode（对齐 cockpit-tools，避免 codex 新版拒绝 "chatgpt"）
 * - 原子写入 auth.json（临时文件 + rename），避免中断/磁盘满损坏
 * - macOS 下同步 Codex Keychain（service="Codex Auth"），避免 codex 扩展读旧凭证
 */

import * as crypto from "crypto";
import { execFile } from "child_process";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { promisify } from "node:util";
import { CodexAuthFile, CodexTokens } from "../core/types";

/** macOS 下 Codex 读取凭证的 Keychain service */
let reportedInvalidAuth = false;
const CODEX_KEYCHAIN_SERVICE = "Codex Auth";
const KEYCHAIN_ITEM_NOT_FOUND = 44;
const runSecurity = promisify(execFile);

/**
 * 获取 Codex 主目录
 *
 * @returns CODEX_HOME 路径
 */
export function getCodexHome(): string {
  const personal = personalIdeHome();
  if (personal) return personal;
  const envHome = process.env["CODEX_HOME"]?.trim();
  if (envHome) {
    return envHome.replace(/^['"]|['"]$/g, "");
  }
  return path.join(os.homedir(), ".codex");
}

/**
 * 获取 auth.json 文件路径
 */
export function getAuthJsonPath(): string {
  return path.join(activeIdeHome() ?? getCodexHome(), "auth.json");
}

/**
 * 读取 auth.json 文件
 *
 * @returns 认证文件内容，如果不存在则返回 undefined
 */
export async function readAuthFile(): Promise<CodexAuthFile | undefined> {
  try {
    const raw = await fs.readFile(getAuthJsonPath(), "utf8");
    const auth = JSON.parse(raw) as CodexAuthFile;
    if (personalIdeHome() && auth?.tokens) {
      const { id_token, access_token } = auth.tokens;
      if (!id_token || !access_token) throw new Error("Incomplete credentials");
      extractClaims(id_token, access_token);
    }
    reportedInvalidAuth = false;
    return auth;
  } catch (error) {
    // 文件不存在是正常情况（首次启动或未登录）
    if (isFileNotFound(error)) {
      return undefined;
    }
    // 文件损坏 / 权限错误 / JSON 解析错误 → 打日志方便排查
    if (personalIdeHome() && !reportedInvalidAuth) {
      reportedInvalidAuth = true;
      void import("vscode")
        .then((v) => v.window.showWarningMessage("当前插件凭据不可用。请重新选择账号或登录，原会话已保留。"))
        .catch(() => undefined);
    }
    console.warn("[codexAccounts] Ignoring unreadable Codex credentials. Sign in again or select another account.");
    return undefined;
  }
}

function isFileNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * 写入 auth.json 文件
 *
 * 令牌轮换或账号切换只替换令牌字段，并保留官方 ChatGPT external-auth 元数据，
 * 避免后台刷新或切号后官方扩展误判为未登录；没有已有 auth.json 时仍不主动写入 auth_mode。
 * 无 refresh token 时写空字符串，满足 Codex TokenData 的必填字段要求。
 * 写入采用原子替换，并在 macOS 下同步 Keychain。
 *
 * @param tokens - 认证令牌
 */
export async function writeAuthFile(tokens: CodexTokens): Promise<void> {
  if (activeFollowerHome()) throw new Error("Cannot write desktop credentials while a follower is selected");
  const authFile = await buildAuthFileForWrite(tokens);
  const content = JSON.stringify(authFile, null, 2);

  await writeAuthJsonAtomic(path.join(getCodexHome(), "auth.json"), content);
  await syncCodexKeychain(content);
}

/** Remove each persisted Codex login only if it belongs to the revoked account. */
export async function clearAuthFileIf(matches: (auth: CodexAuthFile) => boolean): Promise<void> {
  await clearStoredLogin(getCodexHome(), matches);
}

export async function clearStoredLogin(home: string, matches: (auth: CodexAuthFile) => boolean): Promise<boolean> {
  let removed = false;
  const filePath = path.join(home, "auth.json");
  for (const target of [home, filePath]) {
    const info = await fs.lstat(target).catch((error: unknown) => {
      if (!isFileNotFound(error)) throw error;
      return undefined;
    });
    if (info?.isSymbolicLink()) throw new Error("无法清理链接指向的登录文件");
  }
  const raw = await fs.readFile(filePath, "utf8").catch((error: unknown) => {
    if (!isFileNotFound(error)) {
      throw error;
    }
    return undefined;
  });
  const fileAuth = parseStoredAuth(raw);
  if (fileAuth && matches(fileAuth)) {
    if ((await fs.readFile(filePath, "utf8")) !== raw) throw new Error("登录信息正在更新");
    await fs.rm(filePath, { force: true });
    removed = true;
  }

  if (process.platform === "darwin") {
    const account = await buildCodexKeychainAccount(home);
    const item = ["-s", CODEX_KEYCHAIN_SERVICE, "-a", account];
    try {
      const { stdout } = await runSecurity("security", ["find-generic-password", ...item, "-w"], { timeout: 5_000 });
      const keychainAuth = parseStoredAuth(stdout);
      if (keychainAuth && matches(keychainAuth)) {
        await runSecurity("security", ["delete-generic-password", ...item], { timeout: 5_000 });
        removed = true;
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === KEYCHAIN_ITEM_NOT_FOUND)) {
        throw new Error("Unable to clear Codex credentials from Keychain");
      }
    }
  }
  return removed;
}

function parseStoredAuth(raw: string | undefined): CodexAuthFile | undefined {
  if (raw === undefined) {
    return undefined;
  }
  try {
    const auth = JSON.parse(raw) as CodexAuthFile;
    return isRecord(auth) ? auth : undefined;
  } catch {
    return undefined;
  }
}

async function buildAuthFileForWrite(tokens: CodexTokens): Promise<CodexAuthFile> {
  const next = buildAuthFile(tokens);
  const existing = await readAuthFile();
  if (!existing) {
    return next;
  }

  const existingRecord = existing as unknown as Record<string, unknown>;
  const nextRecord = next as unknown as Record<string, unknown>;
  for (const key of ["auth_mode", "api_base_url", "base_url"]) {
    if (existingRecord[key] !== undefined) {
      nextRecord[key] = existingRecord[key];
    }
  }

  const existingTokens = existingRecord["tokens"];
  const nextTokens = nextRecord["tokens"];
  if (isRecord(existingTokens) && isRecord(nextTokens)) {
    for (const key of ["oauth_provenance", "login_owner_id"]) {
      if (existingTokens[key] !== undefined) {
        nextTokens[key] = existingTokens[key];
      }
    }
  }
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Build the credential JSON used by the Dashboard's per-account copy action.
 * This is intentionally the import shape accepted by Manager/Codex tooling;
 * it does not write auth.json or change the on-disk auth_mode compatibility
 * behavior above.
 */
export function buildCodexImportFile(
  tokens: CodexTokens,
  accountId?: string,
  lastRefresh = new Date().toISOString()
): CodexAuthFile {
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: tokens.idToken,
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken ?? "",
      account_id: tokens.accountId ?? accountId
    },
    last_refresh: lastRefresh
  };
}

/**
 * 构建 auth.json 内容。OAuth 账号不写 auth_mode。
 */
function buildAuthFile(tokens: CodexTokens): CodexAuthFile {
  return {
    OPENAI_API_KEY: null,
    tokens: {
      id_token: tokens.idToken,
      access_token: tokens.accessToken,
      // Codex requires this field even for access-only follower credentials.
      // Omitting it makes the entire auth.json unreadable on the next reload.
      refresh_token: tokens.refreshToken ?? "",
      account_id: tokens.accountId
    },
    last_refresh: new Date().toISOString()
  };
}

/**
 * 原子写入文件：先写临时文件，再 rename 替换，避免半写入。
 */
async function writeAuthJsonAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
  );
  await fs.writeFile(tmpPath, content, "utf8");
  try {
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

/**
 * macOS 下同步 Codex Keychain。
 *
 * codex 在 macOS 优先从 Keychain（service="Codex Auth"，account="cli|<sha256(codex_home)[:16]>"）
 * 读取凭证。仅写 auth.json 会导致 codex 扩展仍使用旧账号凭证，表现为登出/账号串台。
 * 失败仅记录，不阻断主流程。
 */
async function syncCodexKeychain(authJsonContent: string): Promise<void> {
  if (process.platform !== "darwin") {
    return;
  }

  try {
    const account = await buildCodexKeychainAccount();
    await new Promise<void>((resolve, reject) => {
      execFile(
        "security",
        ["add-generic-password", "-U", "-s", CODEX_KEYCHAIN_SERVICE, "-a", account, "-w", authJsonContent],
        (error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        }
      );
    });
  } catch {
    // Keychain 同步为 best-effort，失败不阻断 auth.json 写入。
  }
}

/**
 * 计算 Codex Keychain account 标识：cli|<sha256(canonicalize(codex_home))[:16]>。
 * 与 cockpit-tools / codex 官方读取逻辑保持一致。
 */
async function buildCodexKeychainAccount(home = getCodexHome()): Promise<string> {
  let resolved = home;
  try {
    resolved = await fs.realpath(home);
  } catch {
    resolved = home;
  }
  const digest = crypto.createHash("sha256").update(resolved).digest("hex");
  return `cli|${digest.slice(0, 16)}`;
}
