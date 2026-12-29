import { activeIdeHome, activeFollowerHome, followerHome, isFollower, selectFollowerHome, revokeFollowerHome, persistFollowerAuth } from "../codex/followerHome";
/**
 * 账号存储仓库
 *
 * 优化内容:
 * - 添加内存缓存层，减少重复文件 I/O 操作
 * - 实现缓存失效和持久化机制
 * - 使用防抖保存优化写入性能
 * - 使用统一的错误类型
 * - 添加类型安全的缓存接口
 */

import { randomUUID } from "node:crypto";
import * as fs from "fs/promises";

import * as path from "path";
import type * as vscode from "vscode";
import { SecretStore, type SecretStorageLike } from "./secrets";
import { createEmptyIndex, cloneIndex, markActive, parseAccountsIndex, syncActiveAccountState } from "./accountsIndex";
import {
  addAccountTags as addAccountTagsToIndex,
  dismissAccountHealthIssue,
  removeAccountFromIndex,
  removeAccountTags as removeAccountTagsFromIndex,
  setAccountTags as setAccountTagsOnIndex,
  setStatusBarVisibility as setStatusBarVisibilityOnIndex,
  switchActiveAccount
} from "./accountMutations";
import {
  applyQuotaUpdate,
  applyRemoteProfileFromTokens,
  shouldAttemptRemoteProfileRepair,
  syncLoginAtFromTokens
} from "./accountProfileMaintenance";
import { buildAccountRecordDraft, reconcileStatusBarSelections } from "./accountMetadata";
import { previewSharedEntry, restoreSharedTokens, toBatchSharedAccountJson } from "./sharedAccounts";
import {
  applySharedAccountEntry,
  createSharedImportIssue,
  previewSharedAccountsImportEntries,
  toSharedEntries
} from "./sharedAccountsImport";
import { countAvailableBackups, isFileNotFoundError, readIndexSnapshot, readPathRevision } from "./accountsPersistence";
import {
  isIndexHealthError,
  markUnrecoverableIndex,
  persistRecoveredIndex,
  readIndexForRecovery,
  restoreMissingIndex,
  tryRestoreFromBackups
} from "./accountsRecovery";
import { createAccountsRepositoryState } from "./accountsRepositoryState";
import {
  assertWriteAllowed,
  disposeWriteCoordinator,
  flushPendingSave,
  markPendingSave,
  markRecoveryPending,
  persistIndexSyncWithBackups,
  persistIndexWithBackups,
  readPendingOrCachedIndex,
  SharedFileLease,
  tryAcquireSharedFileLease
} from "./accountsWriteCoordinator";
import {
  ensureFreshAccountTokens,
  invalidateFreshAccountTokenRefresh
} from "../auth/tokenRefreshCoordinator";
import {
  forgetAccountState,
  resetAccountHealthEvidenceForCredentialChange
} from "../application/accounts/accountState";
import { createKeyedMutex } from "../utils/concurrency";
import {
  CodexAccountRecord,
  CodexAccountCredentialSyncInfo,
  CodexAuthFile,
  CodexAccountGroup,
  CodexAccountsIndex,
  CodexAccountsRestoreResult,
  CodexImportPreviewSummary,
  CodexImportResultIssue,
  CodexImportResultSummary,
  CodexIndexHealthSummary,
  CodexQuotaSummary,
  CodexTokens,
  TokenRefreshErrorKind,
  SharedCodexAccountJson,
  isSub2ApiAccount,
  CodexVirtualRouteDescriptor
} from "../core/types";
import type { CodexAccountSharingInfo } from "../core/types";
import { fetchRemoteAccountProfile } from "../services/profile";
import { cacheQuotaSummary, clearQuotaCacheForAccount, fetchWorkspaceQuota } from "../services/quota";
import {
  recordHourlyActivity,
  type AccountConcurrencySnapshot,
  type AccountSessionActivity
} from "../application/accounts/accountConcurrency";
import {
  clearSubscriptionRetryPending,
  fetchSubscriptionStatus,
  markSubscriptionRetryPending,
  shouldAttemptSubscriptionRefresh,
  subscriptionMissingOrExpired
} from "../services/subscription";
import { buildAccountStorageId } from "../utils/accountIdentity";
import { extractClaims, isTokenExpired } from "../utils/jwt";
import { getQuotaIssueKind } from "../utils/quotaIssue";
import { isFreePlanType, normalizePlanType } from "../utils/quotaLabels";
import { AccountError, StorageError, createError, ErrorCode } from "../core/errors";
import { ensurePrivateStateScaffold, getPrivateStatePaths, type PrivateStatePaths } from "./privateState";
import {
  AideckMirrorTokenSnapshot,
  clearAideckCodexAccountTombstone,
  getAideckCodexAccountRevision,
  getAideckCodexStorageRevision,
  listAideckCodexSharedAccounts,
  mirrorAideckCodexAccount,
  mirrorAideckCurrentAccount,
  removeAideckCodexAccount,
  readAideckCodexTokens
} from "./aideckCodexStorage";

/** 缓存失效时间 (毫秒) */
const CACHE_TTL_MS = 5000;
/** 防抖延迟 (毫秒) */
const DEBOUNCE_DELAY_MS = 100;
/** 切换提交使用与运行时事务相同的跨宿主租约。 */
const ACCOUNT_SWITCH_LEASE_MS = 60_000;
const ACCOUNT_SWITCH_LEASE_WAIT_MS = 5_000;
/** Token replacement and refresh writes must not cross each other. */
const ACCOUNT_TOKEN_WRITE_LEASE_MS = 60_000;
const ACCOUNT_TOKEN_WRITE_LEASE_WAIT_MS = 30_000;

const INDEX_FILE = "accounts-index.json";
const INDEX_TEMP_SUFFIX = ".tmp";
const INDEX_BACKUP_COUNT = 3;

/**
 * 账号存储仓库
 *
 * 提供账号数据的持久化和缓存管理
 */
/** getTokens 内存缓存 TTL（避免 Dashboard 刷新时重复读 Keychain） */
const TOKEN_CACHE_TTL_MS = 30_000;

type TokenCacheEntry = {
  tokens: CodexTokens | undefined;
  cachedAt: number;
  mirrorRevision?: string;
};

export type TokenChangeListener = (accountIds?: readonly string[]) => void;
export type AccountChangeListener = (accountIds?: readonly string[]) => void;
export type QuotaChangeListener = (event: {
  accountId: string;
  previousQuota?: CodexQuotaSummary;
  nextQuota?: CodexQuotaSummary;
  refreshed: boolean;
  failed: boolean;
}) => void;

export type TokenRefreshStatusUpdate = {
  tokenRefreshLastAttemptAt?: number;
  tokenRefreshLastSuccessAt?: number;
  tokenRefreshLastError?: string;
  tokenRefreshLastErrorAt?: number;
  tokenRefreshLastErrorKind?: TokenRefreshErrorKind;
  tokenRefreshNextRetryAt?: number;
};

/** Host-neutral subset needed by the account repository. */
export type AccountsRepositoryContext = {
  secrets: SecretStorageLike;
  globalStorageUri: { fsPath: string };
  extensionUri?: { fsPath?: string };
  authFile?: AccountsRepositoryAuthFile;
};

export type AccountsRepositoryAuthFile = {
  readAuthFile: () => ReturnType<typeof import("../codex/authFile").readAuthFile>;
  writeAuthFile: (tokens: CodexTokens) => ReturnType<typeof import("../codex/authFile").writeAuthFile>;
  clearAuthFileIf: typeof import("../codex/authFile").clearAuthFileIf;
};

export class AccountsRepository {
  private readonly secretStore: SecretStore;
  private readonly privateStatePaths: PrivateStatePaths;
  private readonly indexPath: string;
  private readonly state = createAccountsRepositoryState();
  /** 串行化本宿主内的切换提交，避免不同目标同时改写全局 auth.json */
  private readonly accountMutex = createKeyedMutex();
  /** getTokens 内存缓存，减少 SecretStore/Keychain 重复读取 */
  private readonly tokenCache = new Map<string, TokenCacheEntry>();
  /** 同账号订阅刷新复用，避免较晚完成的旧请求覆盖新结果。 */
  private readonly subscriptionRefreshes = new Map<string, Promise<void>>();
  private readonly sharedQuotaRefreshes = new Map<string, Promise<CodexAccountRecord | undefined>>();
  private readonly tokenChangeListeners = new Set<TokenChangeListener>();
  private readonly accountChangeListeners = new Set<AccountChangeListener>();
  private readonly quotaChangeListeners = new Set<QuotaChangeListener>();
  /**
   * Changes that affect the sanitized account directory exposed to optional
   * integrations.  Sharing/pool/visibility metadata deliberately stays on
   * onDidChangeAccounts and does not invalidate Mailbox's credential view.
   */
  private readonly accountDirectoryChangeListeners = new Set<AccountChangeListener>();
  private readonly readAuthFile: AccountsRepositoryAuthFile["readAuthFile"];
  private readonly writeAuthFile: AccountsRepositoryAuthFile["writeAuthFile"];
  private readonly clearAuthFileIf: AccountsRepositoryAuthFile["clearAuthFileIf"];

  /** 防止重复释放 */
  private disposed = false;

  /**
   * 清理凭据缓存。账号级写入只使对应账号失效；只有外部状态整体变化时
   * 才清空全部缓存，避免删除/刷新一个账号后重新读取整批 Keychain 凭据。
   */
  private invalidateTokenCache(accountId?: string): void {
    if (accountId !== undefined) {
      this.tokenCache.delete(accountId);
      return;
    }
    if (this.tokenCache.size > 0) {
      this.tokenCache.clear();
    }
  }

  private invalidateIndexCache(): void {
    if (!this.state.pendingSave) {
      this.state.cache = null;
    }
  }

  private async withAccountTokenWriteLease<T>(accountId: string, task: () => Promise<T>): Promise<T> {
    const lease = await this.tryAcquireSchedulerLease(
      `token-write-account-${accountId}`,
      ACCOUNT_TOKEN_WRITE_LEASE_MS,
      ACCOUNT_TOKEN_WRITE_LEASE_WAIT_MS
    );
    if (!lease) {
      throw new StorageError("Another account credential write is in progress; try again shortly.", {
        code: ErrorCode.STORAGE_WRITE_FAILED
      });
    }

    try {
      return await task();
    } finally {
      await lease.release();
    }
  }

  constructor(private readonly context: AccountsRepositoryContext) {
    this.privateStatePaths = getPrivateStatePaths(context);
    this.secretStore = new SecretStore(context.secrets, this.privateStatePaths.accountsSecrets);
    this.indexPath = this.privateStatePaths.accountsIndex;
    this.readAuthFile = context.authFile?.readAuthFile ?? (async () => {
      const codex = await import("../codex");
      return codex.readAuthFile();
    });
    this.writeAuthFile = context.authFile?.writeAuthFile ?? (async (tokens) => {
      const codex = await import("../codex");
      return codex.writeAuthFile(tokens);
    });
    this.clearAuthFileIf = context.authFile?.clearAuthFileIf ?? (async (matches) => {
      const codex = await import("../codex");
      await codex.clearAuthFileIf(matches);
    });
  }

  /**
   * 订阅凭据变化。监听器只收到账号 ID，不接触 token 内容；未传入 ID
   * 表示需要重新读取全部账号（例如索引恢复）。
   */
  onDidChangeTokens(listener: TokenChangeListener): vscode.Disposable {
    this.tokenChangeListeners.add(listener);
    return {
      dispose: (): void => {
        this.tokenChangeListeners.delete(listener);
      }
    };
  }

  /** 订阅账号目录变化。监听器只收到账号 ID，不接触 token 内容。 */
  onDidChangeAccounts(listener: AccountChangeListener): vscode.Disposable {
    this.accountChangeListeners.add(listener);
    return {
      dispose: (): void => {
        this.accountChangeListeners.delete(listener);
      }
    };
  }

  /** Subscribe to persisted quota refresh results without exposing tokens. */
  onDidUpdateQuota(listener: QuotaChangeListener): vscode.Disposable {
    this.quotaChangeListeners.add(listener);
    return {
      dispose: (): void => {
        this.quotaChangeListeners.delete(listener);
      }
    };
  }

  /** Subscribe only to additions/removals or credential/health changes visible to integrations. */
  onDidChangeAccountDirectory(listener: AccountChangeListener): vscode.Disposable {
    this.accountDirectoryChangeListeners.add(listener);
    return {
      dispose: (): void => {
        this.accountDirectoryChangeListeners.delete(listener);
      }
    };
  }

  private notifyTokensChanged(accountIds?: readonly string[]): void {
    const normalizedIds =
      accountIds === undefined ? undefined : [...new Set(accountIds.filter((accountId) => accountId?.trim()))];
    if (normalizedIds?.length === 0) {
      return;
    }

    for (const listener of [...this.tokenChangeListeners]) {
      try {
        listener(normalizedIds);
      } catch (error) {
        console.warn("[codexAccounts] token change listener failed:", error);
      }
    }

  }

  private notifyAccountsChanged(accountIds?: readonly string[]): void {
    const normalizedIds =
      accountIds === undefined ? undefined : [...new Set(accountIds.filter((accountId) => accountId?.trim()))];
    if (normalizedIds?.length === 0) {
      return;
    }

    for (const listener of [...this.accountChangeListeners]) {
      try {
        listener(normalizedIds);
      } catch (error) {
        console.warn("[codexAccounts] account change listener failed:", error);
      }
    }
  }

  private notifyQuotaChanged(event: Parameters<QuotaChangeListener>[0]): void {
    for (const listener of [...this.quotaChangeListeners]) {
      try {
        listener(event);
      } catch (error) {
        console.warn("[codexAccounts] quota change listener failed:", error);
      }
    }
  }

  private notifyAccountDirectoryChanged(accountIds?: readonly string[]): void {
    const normalizedIds =
      accountIds === undefined ? undefined : [...new Set(accountIds.filter((accountId) => accountId?.trim()))];
    if (normalizedIds?.length === 0) {
      return;
    }

    for (const listener of [...this.accountDirectoryChangeListeners]) {
      try {
        listener(normalizedIds);
      } catch (error) {
        console.warn("[codexAccounts] account directory listener failed:", error);
      }
    }
  }

  /**
   * 初始化仓库
   * - 创建存储目录
   * - 同步激活账号状态
   */
  async init(): Promise<void> {
    try {
      await fs.mkdir(this.privateStatePaths.root, { recursive: true, mode: 0o700 });
      await fs.chmod(this.privateStatePaths.root, 0o700).catch(() => undefined);
      await ensurePrivateStateScaffold(this.privateStatePaths);
      await migrateLegacyIndex(this.context.globalStorageUri.fsPath, this.indexPath);
    } catch (cause) {
      throw createError.storageWriteFailed(this.privateStatePaths.root, cause);
    }

    try {
      await this.syncActiveAccountFromAuthFile();
      await this.syncFromAideckMirror();
    } catch (cause) {
      if (isIndexHealthError(cause)) {
        console.error("[codexAccounts] accounts index init failed:", cause);
        return;
      }
      throw cause;
    }
  }

  /** Return the private root shared by the extension host and headless runtime. */
  getPrivateStateRoot(): string {
    return this.privateStatePaths.root;
  }

  async syncFromAideckMirror(): Promise<CodexAccountRecord[]> {
    const sharedAccounts = await listAideckCodexSharedAccounts();
    if (sharedAccounts.length === 0) {
      return [];
    }

    let index: CodexAccountsIndex;
    try {
      index = await this.readIndex();
    } catch (error) {
      if (isIndexHealthError(error)) {
        return [];
      }
      throw error;
    }

    const existingIds = new Set(index.accounts.map((account) => account.id));
    const missing = sharedAccounts.filter((entry) => {
      try {
        const preview = previewSharedEntry(entry);
        return Boolean(preview.storageId && !existingIds.has(preview.storageId));
      } catch {
        return false;
      }
    });

    if (missing.length === 0) {
      return [];
    }

    const imported = await this.importSharedAccountsInternal(missing);
    if (imported.length > 0) {
      console.info(`[codexAccounts] imported ${imported.length} account(s) from Aideck mirror`);
    }
    return imported;
  }

  /**
   * 清理资源
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    disposeWriteCoordinator(
      this.state,
      (index, baseIndex) => {
        return this.persistIndexSync(index, baseIndex);
      },
      (index, baseIndex) => this.persistIndex(index, baseIndex)
    );
  }

  /**
   * 获取所有账号列表
   */
  async listAccounts(): Promise<CodexAccountRecord[]> {
    try {
      return (await this.readIndex()).accounts;
    } catch (error) {
      if (isIndexHealthError(error)) {
        return [];
      }
      throw error;
    }
  }

  /**
   * 获取单个账号
   */
  async getAccount(accountId: string): Promise<CodexAccountRecord | undefined> {
    try {
      return (await this.readIndex()).accounts.find((item) => item.id === accountId);
    } catch (error) {
      if (isIndexHealthError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async getIndexHealthSummary(): Promise<CodexIndexHealthSummary> {
    try {
      await this.readIndex();
    } catch (error) {
      if (!isIndexHealthError(error)) {
        throw error;
      }
    }

    return {
      ...this.state.indexHealth,
      availableBackups: await countAvailableBackups(this.indexPath, INDEX_BACKUP_COUNT)
    };
  }

  async getExternalStateRevision(extraPaths: readonly string[] = []): Promise<string> {
    const revisions = await Promise.all([
      readPathRevision(this.indexPath),
      getAideckCodexStorageRevision(),
      ...extraPaths.map((filePath) => readPathRevision(filePath))
    ]);
    return revisions.join("|");
  }

  invalidateExternalStateCaches(options: { invalidateTokens?: boolean } = {}): void {
    this.invalidateIndexCache();
    if (options.invalidateTokens !== false) {
      this.invalidateTokenCache();
    }
  }

  async tryAcquireSchedulerLease(
    name: string,
    leaseMs: number,
    waitTimeoutMs = 0
  ): Promise<SharedFileLease | undefined> {
    const safeName = name.trim().replace(/[^a-zA-Z0-9._-]/g, "_") || "scheduler";
    return tryAcquireSharedFileLease(
      path.join(this.privateStatePaths.root, `.codex-accounts-${safeName}.lease`),
      leaseMs,
      waitTimeoutMs
    );
  }

  async restoreIndexFromLatestBackup(): Promise<CodexAccountsRestoreResult> {
    const restored = await this.tryRestoreFromBackups("backup");
    if (!restored) {
      throw createError.storageIndexRecoveryFailed(this.indexPath, this.state.indexHealth.lastErrorMessage);
    }

    this.notifyTokensChanged();
    this.notifyAccountsChanged();
    this.notifyAccountDirectoryChanged();

    return {
      source: "backup",
      restoredCount: restored.accounts.length,
      restoredEmails: restored.accounts.map((account) => account.email)
    };
  }

  async restoreAccountsFromAuthFile(): Promise<CodexAccountsRestoreResult> {
    const auth = await this.readAuthFile();
    if (!auth) {
      throw new AccountError("Current auth.json was not found", {
        code: ErrorCode.NOT_FOUND,
        i18nKey: "message.accountNotFound"
      });
    }

    if (!auth.tokens?.id_token || !auth.tokens.access_token) {
      throw new AccountError("Current auth.json does not include valid tokens", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }

    const restored = await this.upsertFromTokensInternal(
      {
        idToken: auth.tokens.id_token,
        accessToken: auth.tokens.access_token,
        refreshToken: auth.tokens.refresh_token,
        accountId: auth.tokens.account_id
      },
      true,
      {
        allowRecoveryWrite: true,
        persistImmediately: true,
        restoreSource: "auth_json"
      }
    );

    return {
      source: "auth_json",
      restoredCount: 1,
      restoredEmails: [restored.email]
    };
  }

  async restoreAccountsFromSharedJson(
    input: SharedCodexAccountJson | SharedCodexAccountJson[]
  ): Promise<CodexAccountsRestoreResult> {
    let restored: CodexAccountRecord[];
    try {
      restored = await this.importSharedAccountsInternal(input, {
        allowRecoveryWrite: true,
        persistImmediately: true,
        restoreSource: "shared_json"
      });
    } catch (error) {
      this.state.pendingSave = null;
      this.state.isDirty = false;
      this.state.cache = this.state.indexHealth.status === "corrupted_unrecoverable" ? null : this.state.cache;
      throw error;
    }

    return {
      source: "shared_json",
      restoredCount: restored.length,
      restoredEmails: restored.map((account) => account.email)
    };
  }

  // Only repair an existing follower, never recreate a stopped sync or
  // replace a newer local token with an older copy of the same revision.
  async restoreMissingFollowerLogin(
    accountId: string,
    syncId: string,
    peerUserId: string,
    tokens: CodexTokens
  ): Promise<boolean> {
    return this.withAccountTokenWriteLease(accountId, async () => {
      this.invalidateIndexCache();
      const account = await this.getAccount(accountId);
      if (
        !account ||
        account.credentialSync?.role !== "follower" ||
        account.credentialSync.syncId !== syncId ||
        account.credentialSync.peerUserId !== peerUserId
      )
        return false;
      const saved = await this.secretStore.getTokens(accountId);
      if (saved?.idToken && saved.accessToken) return false;
      const recovered = { ...tokens, refreshToken: undefined, accountId: account.accountId ?? tokens.accountId };
      if (
        !matchesFollowerAuth(
          {
            OPENAI_API_KEY: null,
            tokens: { id_token: tokens.idToken, access_token: tokens.accessToken, account_id: tokens.accountId }
          },
          account
        )
      )
        return false;
      await this.secretStore.setTokens(accountId, recovered);
      this.invalidateTokenCache(accountId);
      if (activeFollowerHome() === followerHome(this.privateStatePaths.root, accountId)) {
        await this.persistActiveTokens(account, recovered);
      }
      this.notifyTokensChanged([accountId]);
      return true;
    });
  }

  /**
   * 获取账号的令牌
   */
  async getTokens(
    accountId: string,
    options: { syncExternal?: boolean; forceReload?: boolean } = {}
  ): Promise<CodexTokens | undefined> {
    try {
      const index = await this.readIndex();
      const account = index.accounts.find((item) => item.id === accountId);
      if (account && isSub2ApiAccount(account)) {
        // Virtual providers own their credentials. Never probe Manager's
        // SecretStorage or the Aideck mirror for a synthetic OAuth token.
        return undefined;
      }
      const syncExternal = !isFollower(account) && options.syncExternal !== false;
      const mirrorRevision = syncExternal ? await getAideckCodexAccountRevision(accountId) : undefined;
      // 内存缓存命中时仍核对共享镜像 revision，避免另一宿主的新 token 被 30s TTL 遮蔽。
      const cached = this.tokenCache.get(accountId);
      if (
        cached &&
        !options.forceReload &&
        Date.now() - cached.cachedAt < TOKEN_CACHE_TTL_MS &&
        (!syncExternal || cached.mirrorRevision === mirrorRevision)
      ) {
        return cached.tokens;
      }

      const storedTokens = await this.secretStore.getTokens(accountId);
      let localTokens = storedTokens;
      if (isFollower(account) && storedTokens) {
        localTokens = { ...storedTokens, refreshToken: undefined };
        if (storedTokens.refreshToken) await this.secretStore.setTokens(accountId, localTokens);
      }
      this.tokenCache.set(accountId, { tokens: localTokens, cachedAt: Date.now(), mirrorRevision });

      if (!syncExternal) {
        return localTokens;
      }

      if (!account) {
        return localTokens;
      }

      const aideckTokens = await readAideckCodexTokens(accountId);
      const mergedRawTokens = mergeExternalTokens(localTokens, aideckTokens, account);
      const mergedTokens =
        account.credentialSync?.role === "follower" && mergedRawTokens
          ? { ...mergedRawTokens, refreshToken: undefined }
          : mergedRawTokens;

      if (!mergedTokens) {
        return localTokens;
      }

      const credentialsChanged = !localTokens || shouldSyncTokensFromAuthFile(localTokens, mergedTokens);
      if (credentialsChanged) {
        resetAccountHealthEvidenceForCredentialChange(accountId);
        await this.secretStore.setTokens(accountId, mergedTokens);
        clearQuotaCacheForAccount(accountId);
        this.notifyTokensChanged([accountId]);
      }

      this.tokenCache.set(accountId, {
        tokens: mergedTokens,
        cachedAt: Date.now(),
        mirrorRevision: await getAideckCodexAccountRevision(accountId)
      });
      if (credentialsChanged) {
        this.notifyAccountsChanged([accountId]);
        this.notifyAccountDirectoryChanged([accountId]);
      }

      return mergedTokens;
    } catch (cause) {
      throw new StorageError(`Failed to get tokens for ${accountId}`, {
        code: ErrorCode.STORAGE_SECRET_ACCESS_FAILED,
        cause
      });
    }
  }

  async updateTokens(
    accountId: string,
    tokens: CodexTokens,
    options: { notifyTokenChange?: boolean; expectedTokens?: CodexTokens } = {}
  ): Promise<CodexAccountRecord> {
    return this.withAccountTokenWriteLease(accountId, async () => {
      this.invalidateIndexCache();
      const index = await this.readIndex();
      const account = index.accounts.find((item) => item.id === accountId);
      if (!account) {
        throw createError.accountNotFound(accountId);
      }
      if (isSub2ApiAccount(account)) {
        throw new AccountError("Virtual provider accounts do not have Manager OAuth tokens", {
          code: ErrorCode.ACCOUNT_INVALID_DATA
        });
      }
      const currentTokens = await this.secretStore.getTokens(accountId);
      if (
        options.expectedTokens &&
        (!currentTokens ||
          toComparableTokenSnapshot({
            ...currentTokens,
            accountId: currentTokens.accountId ?? account.accountId
          }) !==
            toComparableTokenSnapshot({
              ...options.expectedTokens,
              accountId: options.expectedTokens.accountId ?? account.accountId
            }))
      ) {
        // A newer OAuth/import write won the race while this refresh request
        // was waiting. Never overwrite that credential pair with an older
        // refresh response.
        return account;
      }

      const hadAuthQuotaError = getQuotaIssueKind(account.quotaError) === "auth";
      const effectiveTokens = {
        ...tokens,
        refreshToken: account.credentialSync?.role === "follower" ? undefined : tokens.refreshToken,
        accountId: tokens.accountId ?? account.accountId
      };

      await this.secretStore.setTokens(accountId, effectiveTokens);
      this.invalidateTokenCache(accountId);
      await mirrorAideckCodexAccount(account, effectiveTokens);
      if (options.notifyTokenChange !== false) {
        this.notifyTokensChanged([accountId]);
      }

      let shouldWriteIndex = false;
      if (effectiveTokens.accountId && effectiveTokens.accountId !== account.accountId) {
        account.accountId = effectiveTokens.accountId;
        account.updatedAt = Date.now();
        shouldWriteIndex = true;
      }

      if (getQuotaIssueKind(account.quotaError) === "auth") {
        account.quotaError = undefined;
        account.dismissedHealthIssueKey = undefined;
        account.updatedAt = Date.now();
        shouldWriteIndex = true;
      }

      if (account.isActive) {
        await this.persistActiveTokens(account, {
          ...effectiveTokens,
          accountId: account.accountId ?? effectiveTokens.accountId
        });
      }

      if (shouldWriteIndex) {
        this.writeIndex(index);
      }
      if (options.notifyTokenChange !== false || (hadAuthQuotaError && shouldWriteIndex)) {
        this.notifyAccountsChanged([accountId]);
        this.notifyAccountDirectoryChanged([accountId]);
      }

      return account;
    });
  }

  async refreshAccountProfileMetadata(accountId: string): Promise<CodexAccountRecord> {
    const index = await this.readIndex();
    const account = index.accounts.find((item) => item.id === accountId);
    if (!account) {
      throw createError.accountNotFound(accountId);
    }
    if (isSub2ApiAccount(account)) {
      throw new AccountError("Virtual provider accounts do not expose OAuth profile metadata", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }
    const tokens = await this.getTokens(accountId);
    if (!tokens) {
      throw new AccountError(`Tokens missing for account ${account.email}`, {
        code: ErrorCode.AUTH_TOKEN_MISSING
      });
    }

    const remoteProfile = await fetchRemoteAccountProfile(tokens, {
      forceRefresh: true,
      preferredAccountName: account.accountName,
      preferredAccountStructure: account.accountStructure
    });
    if (!remoteProfile) {
      throw new AccountError(`No remote profile returned for ${account.email}`, {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }

    if (
      applyRemoteProfileFromTokens({
        account,
        tokens,
        remoteProfile,
        planType: account.planType,
        allowAccountIdRepair: true,
        preservePlanType: true
      })
    ) {
      account.updatedAt = Date.now();
      account.dismissedHealthIssueKey = undefined;
      await mirrorAideckCodexAccount(account, tokens);
      this.writeIndex(index);
    }

    return account;
  }

  async dismissHealthIssue(accountId: string, issueKey?: string): Promise<CodexAccountRecord> {
    const index = await this.readIndex();
    const account = dismissAccountHealthIssue(index, accountId, issueKey, Date.now());
    if (!account) {
      throw createError.accountNotFound(accountId);
    }

    await mirrorAideckCodexAccount(account, await this.secretStore.getTokens(accountId));
    this.writeIndex(index);
    return account;
  }

  async setAccountTags(accountId: string, tags: string[]): Promise<CodexAccountRecord> {
    const index = await this.readIndex();
    const account = setAccountTagsOnIndex(index, accountId, tags, Date.now());
    if (!account) {
      throw createError.accountNotFound(accountId);
    }

    await mirrorAideckCodexAccount(account, await this.secretStore.getTokens(accountId));
    this.writeIndex(index);
    return account;
  }

  async addAccountTags(accountIds: string[], tags: string[]): Promise<CodexAccountRecord[]> {
    const index = await this.readIndex();
    const updated = addAccountTagsToIndex(index, accountIds, tags, Date.now());

    if (updated.length > 0) {
      await Promise.all(
        updated.map(async (account) => mirrorAideckCodexAccount(account, await this.secretStore.getTokens(account.id)))
      );
      this.writeIndex(index);
    }

    return updated;
  }

  async removeAccountTags(accountIds: string[], tags: string[]): Promise<CodexAccountRecord[]> {
    const index = await this.readIndex();
    const updated = removeAccountTagsFromIndex(index, accountIds, tags, Date.now());

    if (updated.length > 0) {
      await Promise.all(
        updated.map(async (account) => mirrorAideckCodexAccount(account, await this.secretStore.getTokens(account.id)))
      );
      this.writeIndex(index);
    }

    return updated;
  }

  async previewSharedAccountsImport(
    input: SharedCodexAccountJson | SharedCodexAccountJson[]
  ): Promise<CodexImportPreviewSummary> {
    const entries = toSharedEntries(input);
    const existing = await this.readIndex().catch(() => createEmptyIndex());
    return previewSharedAccountsImportEntries(entries, new Set(existing.accounts.map((account) => account.id)));
  }

  /**
   * 插入或更新账号 (从令牌)
   *
   * @param tokens - 认证令牌
   * @param forceActive - 是否强制设为激活状态
   * @returns 账号记录
   */
  async upsertFromTokens(
    tokens: CodexTokens,
    forceActive = false,
    options: { registrationAt?: number; addedVia?: CodexAccountRecord["addedVia"] } = {}
  ): Promise<CodexAccountRecord> {
    return this.upsertFromTokensInternal(tokens, forceActive, options);
  }

  /**
   * Registers only the opaque downstream route supplied by an integration.
   * No provider credential or OAuth token is accepted or written here.
   */
  async upsertVirtualAccount(
    descriptor: CodexVirtualRouteDescriptor,
    displayName = "Sub2API Gateway"
  ): Promise<CodexAccountRecord> {
    const integrationId = descriptor.integrationId.trim();
    const baseUrl = descriptor.baseUrl.trim().replace(/\/+$/u, "");
    const model = descriptor.model.trim();
    const credentialRef = descriptor.credentialRef.trim();
    if (!integrationId || !baseUrl || !model || !credentialRef) {
      throw new AccountError("The virtual Gateway route is incomplete", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }
    const id = `virtual:${integrationId}`;
    const index = await this.readIndex();
    const existing = index.accounts.find((item) => item.id === id);
    if (existing && !isSub2ApiAccount(existing)) {
      throw new AccountError("The virtual provider ID conflicts with a saved OAuth account", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }
    const now = Date.now();
    const account: CodexAccountRecord = {
      id,
      email: displayName.trim() || "Sub2API Gateway",
      accountKind: "sub2api",
      manualOnly: true,
      quotaMode: "none",
      virtualRoute: { integrationId, baseUrl, model, credentialRef },
      isActive: false,
      providerActive: index.currentProviderRoute === "sub2api" && index.currentProviderAccountId === id,
      showInStatusBar: existing?.showInStatusBar ?? false,
      isHidden: false,
      balancePoolEnabled: false,
      createdAt: existing?.createdAt ?? now,
      importedAt: existing?.importedAt ?? now,
      updatedAt: now
    };
    index.accounts = index.accounts.filter((item) => item.id !== id);
    index.accounts.push(account);
    this.writeIndex(index);
    return account;
  }

  /** Selects the provider route without changing the OAuth current account. */
  async switchProviderRoute(accountId?: string): Promise<CodexAccountRecord | undefined> {
    const index = await this.readIndex();
    if (accountId) {
      const account = index.accounts.find((item) => item.id === accountId);
      if (!account || !isSub2ApiAccount(account) || !account.virtualRoute) {
        throw new AccountError("The selected virtual provider is unavailable", {
          code: ErrorCode.ACCOUNT_INVALID_DATA
        });
      }
      index.currentProviderRoute = "sub2api";
      index.currentProviderAccountId = account.id;
      for (const item of index.accounts) {
        item.providerActive = item.id === account.id;
      }
      this.writeIndex(index);
      return account;
    }

    index.currentProviderRoute = "chatgpt";
    index.currentProviderAccountId = index.currentAccountId;
    for (const item of index.accounts) {
      item.providerActive = item.id === index.currentAccountId;
    }
    this.writeIndex(index);
    return index.accounts.find((item) => item.id === index.currentAccountId);
  }

  private async upsertFromTokensInternal(
    tokens: CodexTokens,
    forceActive = false,
    options: {
      allowRecoveryWrite?: boolean;
      persistImmediately?: boolean;
      restoreSource?: CodexAccountsRestoreResult["source"];
      addedVia?: CodexAccountRecord["addedVia"];
      registrationAt?: number;
      disableBalancePool?: boolean;
      flushImmediately?: boolean;
      credentialSync?: CodexAccountCredentialSyncInfo;
    } = {}
  ): Promise<CodexAccountRecord> {
    const claims = extractClaims(tokens.idToken, tokens.accessToken);
    if (!claims.email) {
      throw new AccountError("Unable to extract email from id_token", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }
    const claimsWithEmail = {
      ...claims,
      email: claims.email
    };
    const id = buildAccountStorageId(claimsWithEmail.email, claims.accountId, claims.organizationId);

    // A local command import can replace credentials for an account that is
    // already eligible for seamless switching. Persist the quarantine before
    // any remote profile request so another scheduler pass cannot select the
    // stale credentials during that request.
    if (options.disableBalancePool) {
      const quarantineIndex = options.allowRecoveryWrite ? await this.readIndexForRecovery() : await this.readIndex();
      const existing = quarantineIndex.accounts.find((item) => item.id === id);
      if (existing?.balancePoolEnabled) {
        existing.balancePoolEnabled = false;
        existing.updatedAt = Date.now();
        if (options.allowRecoveryWrite) {
          markRecoveryPending(this.state, quarantineIndex);
        } else {
          this.writeIndex(quarantineIndex);
        }
        if (options.flushImmediately) {
          await this.flushPendingSave();
        }
      }
    }

    // 异步获取远程配置，不阻塞主要流程
    let remoteProfile;
    try {
      remoteProfile = await fetchRemoteAccountProfile(tokens);
    } catch {
      remoteProfile = undefined;
    }

    const index = options.allowRecoveryWrite ? await this.readIndexForRecovery() : await this.readIndex();
    const previousActiveId = index.currentAccountId;
    const previousProviderRoute = index.currentProviderRoute;
    const previousProviderAccountId = index.currentProviderAccountId;
    const existing = index.accounts.find((item) => item.id === id);
    if (
      existing?.credentialSync?.role === "follower" &&
      options.credentialSync?.syncId !== existing.credentialSync.syncId
    ) {
      throw new AccountError("Follower credentials are controlled by the primary device; stop sync before reauthenticating", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }
    const now = Date.now();
    const account = buildAccountRecordDraft({
      storageId: id,
      claims: claimsWithEmail,
      tokens,
      existing,
      existingAccounts: index.accounts,
      remoteProfile,
      addedVia: options.addedVia ?? "oauth",
      registrationAt: options.registrationAt,
      forceActive,
      now
    });
    if (options.disableBalancePool) {
      account.balancePoolEnabled = false;
    }
    const effectiveCredentialSync = options.credentialSync ?? existing?.credentialSync;
    account.credentialSync = effectiveCredentialSync ? { ...effectiveCredentialSync } : undefined;

    // 替换或添加账号
    index.accounts = index.accounts.filter((item) => item.id !== id);
    index.accounts.push(account);

    if (forceActive) {
      markActive(index, id);
      if (previousProviderRoute === "sub2api") {
        // Importing or restoring a new OAuth identity must not implicitly
        // displace a manually selected Gateway route.
        index.currentProviderRoute = "sub2api";
        index.currentProviderAccountId = previousProviderAccountId;
        for (const item of index.accounts) {
          item.providerActive = item.id === previousProviderAccountId;
        }
      }
      reconcileStatusBarSelections(index, id, previousActiveId);
    }

    // 保存令牌
    const storedTokens = {
      ...tokens,
      accountId: account.accountId ?? tokens.accountId
    };
    await this.withAccountTokenWriteLease(id, async () => {
      // OAuth/import replacement supersedes any older refresh request for
      // this account. Drop its quota result as well so it cannot write the
      // old token pair back after the replacement has been saved.
      invalidateFreshAccountTokenRefresh(id);
      clearQuotaCacheForAccount(id);
      await this.secretStore.setTokens(id, storedTokens);
      this.invalidateTokenCache(id);
      await clearAideckCodexAccountTombstone(id);
      await mirrorAideckCodexAccount(account, storedTokens);
      if (account.isActive && !isFollower(account)) {
        await mirrorAideckCurrentAccount(id);
      }
    });

    if (options.persistImmediately) {
      await this.persistRecoveredIndex(index, options.restoreSource ?? "shared_json");
    } else if (options.allowRecoveryWrite) {
      markRecoveryPending(this.state, index);
    } else {
      this.writeIndex(index);
    }

    this.notifyTokensChanged([id]);
    this.notifyAccountsChanged([id]);
    this.notifyAccountDirectoryChanged([id]);

    return account;
  }

  /**
   * 导入当前 auth.json
   */
  async importCurrentAuth(): Promise<CodexAccountRecord> {
    const auth = await this.readAuthFile();
    if (!auth) {
      throw new AccountError("Current auth.json was not found", {
        code: ErrorCode.NOT_FOUND,
        i18nKey: "message.accountNotFound"
      });
    }

    if (!auth.tokens?.id_token || !auth.tokens.access_token) {
      throw new AccountError("Current auth.json does not include valid tokens", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }

    return this.upsertFromTokensInternal(
      {
        idToken: auth.tokens.id_token,
        accessToken: auth.tokens.access_token,
        refreshToken: auth.tokens.refresh_token,
        accountId: auth.tokens.account_id
      },
      true,
      {
        addedVia: "local"
      }
    );
  }

  async exportSharedAccounts(accountIds: string[]): Promise<SharedCodexAccountJson[]> {
    return this.exportSharedAccountsForLease(accountIds);
  }

  /** Export the current credentials of accounts held under one incoming lease. */
  async exportSharedAccountsForReturn(accountIds: string[], leaseId: string): Promise<SharedCodexAccountJson[]> {
    return this.exportSharedAccountsForLease(accountIds, leaseId);
  }

  private async exportSharedAccountsForLease(accountIds: string[], incomingLeaseId?: string): Promise<SharedCodexAccountJson[]> {
    const uniqueIds = Array.from(new Set(accountIds));
    if (uniqueIds.length === 0) {
      return [];
    }

    const index = await this.readIndex();
    const accounts = index.accounts.filter(
      (account) =>
        uniqueIds.includes(account.id) &&
        !isSub2ApiAccount(account) &&
        (incomingLeaseId === undefined
          ? account.sharing === undefined
          : account.sharing?.direction === "incoming" && account.sharing.leaseId === incomingLeaseId)
    );
    const sharedAccounts: SharedCodexAccountJson[] = [];

    for (const account of accounts) {
      const tokens = await this.getTokens(account.id);
      if (!tokens?.idToken || !tokens.accessToken) {
        continue;
      }

      sharedAccounts.push(toBatchSharedAccountJson(account, tokens));
    }

    return sharedAccounts;
  }

  async importSharedAccounts(input: SharedCodexAccountJson | SharedCodexAccountJson[]): Promise<CodexAccountRecord[]> {
    return this.importSharedAccountsInternal(input);
  }

  /**
   * Credentials arriving through the local command inbox must complete a live
   * quota validation before they can be selected. This also quarantines an
   * existing pool member while its credentials are being replaced.
   */
  async importSharedAccountsForLocalInbox(
    input: SharedCodexAccountJson | SharedCodexAccountJson[]
  ): Promise<CodexAccountRecord[]> {
    return this.importSharedAccountsInternal(input, {
      disableBalancePool: true,
      flushImmediately: true
    });
  }

  /** Import a synced account while marking it as a follower before observers can schedule renewal. */
  async importSharedAccountsForCredentialSync(
    input: SharedCodexAccountJson | SharedCodexAccountJson[],
    credentialSync: CodexAccountCredentialSyncInfo
  ): Promise<CodexAccountRecord[]> {
    const entries = toSharedEntries(input).map((entry) => ({
      ...entry,
      // Quota and its observation time belong to the local device's own probe.
      quota: undefined,
      quota_error: undefined,
      tokens: {
        ...entry.tokens,
        refresh_token: undefined
      }
    }));
    return this.importSharedAccountsInternal(entries, {
      disableBalancePool: true,
      flushImmediately: true,
      credentialSync
    });
  }

  async importSharedAccountsWithSummary(
    input: SharedCodexAccountJson | SharedCodexAccountJson[]
  ): Promise<CodexImportResultSummary> {
    const entries = toSharedEntries(input);
    const preview = await this.previewSharedAccountsImport(entries);
    const failures: CodexImportResultIssue[] = [];
    const importedEmails: string[] = [];
    let successCount = 0;

    for (const [index, entry] of entries.entries()) {
      try {
        const imported = await this.importSharedAccountsInternal(entry);
        const first = imported[0];
        if (!first) {
          failures.push(createSharedImportIssue(entry, index, "Import returned no account"));
          continue;
        }
        successCount += 1;
        importedEmails.push(first.email);
      } catch (error) {
        failures.push(createSharedImportIssue(entry, index, error));
      }
    }

    return {
      total: entries.length,
      successCount,
      overwriteCount: preview.overwriteCount,
      failedCount: failures.length,
      importedEmails,
      failures
    };
  }

  private async importSharedAccountsInternal(
    input: SharedCodexAccountJson | SharedCodexAccountJson[],
    options: {
      allowRecoveryWrite?: boolean;
      persistImmediately?: boolean;
      restoreSource?: CodexAccountsRestoreResult["source"];
      disableBalancePool?: boolean;
      flushImmediately?: boolean;
      credentialSync?: CodexAccountCredentialSyncInfo;
    } = {}
  ): Promise<CodexAccountRecord[]> {
    const entries = toSharedEntries(input);
    const imported: CodexAccountRecord[] = [];

    for (const entry of entries) {
      const restoredTokens = restoreSharedTokens(entry);
      const created = await this.upsertFromTokensInternal(restoredTokens, false, {
        allowRecoveryWrite: options.allowRecoveryWrite,
        persistImmediately: false,
        addedVia: "json",
        disableBalancePool: options.disableBalancePool,
        flushImmediately: options.flushImmediately,
        credentialSync: options.credentialSync
      });
      const index = options.allowRecoveryWrite ? await this.readIndexForRecovery() : await this.readIndex();
      const account = index.accounts.find((item) => item.id === created.id);
      if (!account) {
        continue;
      }

      applySharedAccountEntry(account, entry);
      if (options.disableBalancePool) {
        account.balancePoolEnabled = false;
        account.updatedAt = Math.max(account.updatedAt, Date.now());
      }

      const storedTokens = {
        ...restoredTokens,
        accountId: account.accountId ?? restoredTokens.accountId
      };
      await this.secretStore.setTokens(account.id, storedTokens);
      this.invalidateTokenCache(account.id);
      await mirrorAideckCodexAccount(account, storedTokens);

      if (options.persistImmediately) {
        await this.persistRecoveredIndex(index, options.restoreSource ?? "shared_json");
      } else {
        this.writeIndex(index);
        if (options.flushImmediately) {
          await this.flushPendingSave();
        }
      }
      this.notifyTokensChanged([account.id]);
      this.notifyAccountsChanged([account.id]);
      this.notifyAccountDirectoryChanged([account.id]);
      imported.push({ ...account });
    }

    return imported;
  }

  private async persistActiveTokens(account: CodexAccountRecord, tokens: CodexTokens, select = false): Promise<void> {
    if (isFollower(account)) {
      const home = followerHome(this.privateStatePaths.root, account.id);
      await persistFollowerAuth(home, tokens, select);
      return;
    }
    if (select) await selectFollowerHome();
    if (!activeFollowerHome()) {
      await this.writeAuthFile(tokens);
      await mirrorAideckCurrentAccount(account.id);
    }
  }

  /**
   * 切换账号
   *
   * @param accountId - 目标账号 ID
   * @param options - Runtime bridge 回调在 coordinator 已持有租约时传入此标记
   * @returns 切换后的账号记录
   */
  async switchAccount(
    accountId: string,
    options: { runtimeLeaseHeld?: boolean; tokens?: CodexTokens } = {}
  ): Promise<CodexAccountRecord> {
    // 切换会共同改写全局 auth.json、当前账号镜像和索引，不能按目标账号分片串行化。
    return this.accountMutex.runExclusive("switch", async () => {
      const lease = options.runtimeLeaseHeld
        ? undefined
        : await this.tryAcquireSchedulerLease("runtime-switch", ACCOUNT_SWITCH_LEASE_MS, ACCOUNT_SWITCH_LEASE_WAIT_MS);
      if (!options.runtimeLeaseHeld && !lease) {
        throw new StorageError("Another account switch is in progress; try again shortly.", {
          code: ErrorCode.STORAGE_WRITE_FAILED
        });
      }

      try {
        return await this.switchAccountLocked(accountId, options);
      } finally {
        await lease?.release();
      }
    });
  }

  private async switchAccountLocked(
    accountId: string,
    options: { runtimeLeaseHeld?: boolean; tokens?: CodexTokens } = {}
  ): Promise<CodexAccountRecord> {
    // The target account still validates its own mirror revision in getTokens.
    // Keep the other cached credentials so the post-switch Dashboard does not
    // synchronously reread every account from SecretStorage.
    this.invalidateIndexCache();
    const index = await this.readIndex();
    const account = index.accounts.find((item) => item.id === accountId);

    if (!account) {
      throw createError.accountNotFound(accountId);
    }
    if (isSub2ApiAccount(account)) {
      throw new AccountError("Virtual provider accounts must be switched through the Gateway runtime", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }
    if (account.sharing?.direction === "outgoing") {
      throw new AccountError("Shared accounts cannot be activated on the owner Manager.", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }
    if (account.isHidden && !account.isActive) {
      throw new AccountError("Hidden accounts cannot be activated. Unhide the account first.", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }

    const tokens = options.tokens ?? (await this.getTokens(accountId));
    if (!tokens) {
      throw new AccountError(`Tokens missing for account ${account.email}`, {
        code: ErrorCode.AUTH_TOKEN_MISSING
      });
    }

    // 切号前按需刷新 token，避免写入过期 token 导致 codex 登录失败（对齐 cockpit switch_account_managed）
    let effectiveTokens: CodexTokens = {
      ...tokens,
      refreshToken: account.credentialSync?.role === "follower" ? undefined : tokens.refreshToken,
      accountId: account.accountId ?? tokens.accountId
    };

    if (!options.tokens && tokens.refreshToken) {
      effectiveTokens =
        (await ensureFreshAccountTokens(this, accountId, {
          fallbackTokens: tokens,
          providerAccountId: account.accountId,
          allowValidAccessTokenFallback: true
        })) ?? effectiveTokens;
    }

    await this.persistActiveTokens(account, effectiveTokens, true);

    const nextAccount = switchActiveAccount(index, accountId);
    if (!nextAccount) {
      throw createError.accountNotFound(accountId);
    }

    await mirrorAideckCodexAccount(nextAccount, effectiveTokens);
    this.writeIndex(index);
    await this.flushPendingSave();

    return nextAccount;
  }

  /**
   * 移除账号
   */
  async removeAccount(accountId: string): Promise<void> {
    const index = await this.readIndex();
    const removed = index.accounts.find((item) => item.id === accountId);
    if (removed?.credentialSync) {
      throw new AccountError("Stop credential sync before removing this account", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }
    await this.removeStoredAccount(index, accountId);
  }

  async removeCredentialSyncFollowerAccount(
    accountId: string,
    syncId: string,
    transport: CodexAccountCredentialSyncInfo["transport"]
  ): Promise<void> {
    await this.accountMutex.runExclusive("switch", async () => {
      const lease = await this.tryAcquireSchedulerLease("runtime-switch", ACCOUNT_SWITCH_LEASE_MS, ACCOUNT_SWITCH_LEASE_WAIT_MS);
      if (!lease) {
        throw new StorageError("Another account switch is in progress; try again shortly.", {
          code: ErrorCode.STORAGE_WRITE_FAILED
        });
      }

      try {
        await this.withAccountTokenWriteLease(accountId, async () => {
          // A previous attempt may have removed the account from the pending index only.
          await this.flushPendingSave({ throwOnError: true });
          this.invalidateIndexCache();
          const index = await this.readIndex();
          const account = index.accounts.find((entry) => entry.id === accountId);
          const sync = account?.credentialSync;
          if (!account || sync?.syncId !== syncId || sync.role !== "follower" || sync.transport !== transport) {
            return;
          }
          const home = followerHome(this.privateStatePaths.root, accountId);
          // Only the legacy, access-only login may need cleanup outside the profile.
          if (!activeFollowerHome()) await this.clearAuthFileIf((auth) => matchesFollowerAuth(auth, account));
          await revokeFollowerHome(home);
          await fs.rm(path.join(home, "auth.json"), { force: true });
          await this.removeStoredAccount(index, accountId);
          await this.flushPendingSave({ throwOnError: true });
        });
      } finally {
        await lease.release();
      }
    });
  }

  private async removeStoredAccount(index: CodexAccountsIndex, accountId: string): Promise<void> {
    const removed = index.accounts.find((item) => item.id === accountId);
    if (!removeAccountFromIndex(index, accountId)) {
      return;
    }

    if (removed && !isSub2ApiAccount(removed)) {
      await this.secretStore.deleteTokens(accountId);
      this.invalidateTokenCache(accountId);
      clearQuotaCacheForAccount(accountId);
      await removeAideckCodexAccount(accountId);
    }
    this.writeIndex(index);
    this.notifyTokensChanged([accountId]);
    this.notifyAccountsChanged([accountId]);
    this.notifyAccountDirectoryChanged([accountId]);
    forgetAccountState(accountId);
  }

  /**
   * 设置状态栏可见性
   *
   * @param accountId - 账号 ID
   * @param visible - 是否可见
   * @returns 更新后的账号记录
   */
  async setStatusBarVisibility(accountId: string, visible: boolean): Promise<CodexAccountRecord> {
    const index = await this.readIndex();
    const account = setStatusBarVisibilityOnIndex(index, accountId, visible, Date.now());

    if (!account) {
      throw createError.accountNotFound(accountId);
    }
    this.writeIndex(index);

    return account;
  }

  async setBalancePool(accountIds: string[]): Promise<CodexAccountRecord[]> {
    const index = await this.readIndex();
    const selectedIds = new Set(accountIds);
    const selectedAccounts = index.accounts.filter((account) => selectedIds.has(account.id));
    if (selectedAccounts.length !== selectedIds.size) {
      throw createError.accountNotFound(
        accountIds.find((id) => !index.accounts.some((account) => account.id === id)) ?? ""
      );
    }
    const eligibleAccounts = selectedAccounts.filter((account) => !account.isHidden && !isSub2ApiAccount(account));
    const shareableAccounts = eligibleAccounts.filter((account) => account.sharing?.direction !== "outgoing");
    if (shareableAccounts.length < 2) {
      throw new AccountError("Select at least two non-hidden accounts for the seamless-switch pool.", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }

    let changed = false;
    for (const account of index.accounts) {
      const enabled =
        selectedIds.has(account.id) &&
        !account.isHidden &&
        !isSub2ApiAccount(account) &&
        account.sharing?.direction !== "outgoing";
      if (Boolean(account.balancePoolEnabled) !== enabled) {
        account.balancePoolEnabled = enabled;
        account.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) {
      this.writeIndex(index);
    }
    return selectedAccounts.map((account) => ({
      ...account,
      balancePoolEnabled:
        !account.isHidden && !isSub2ApiAccount(account) && account.sharing?.direction !== "outgoing"
    }));
  }

  async setBalancePoolMembership(accountId: string, enabled: boolean): Promise<CodexAccountRecord> {
    const index = await this.readIndex();
    const account = index.accounts.find((item) => item.id === accountId);
    if (!account) {
      throw createError.accountNotFound(accountId);
    }
    if (enabled && account.sharing?.direction === "outgoing") {
      throw new AccountError("Shared accounts cannot be added to the owner seamless-switch pool.", {
        code: ErrorCode.ACCOUNT_INVALID_DATA
      });
    }
    const nextEnabled = enabled && !account.isHidden && !isSub2ApiAccount(account);
    if (Boolean(account.balancePoolEnabled) !== nextEnabled) {
      account.balancePoolEnabled = nextEnabled;
      account.updatedAt = Date.now();
      this.writeIndex(index);
    }
    return { ...account, balancePoolEnabled: nextEnabled };
  }

  async removeFromBalancePool(accountIds: string[]): Promise<CodexAccountRecord[]> {
    const index = await this.readIndex();
    const selectedIds = new Set(accountIds);
    const selectedAccounts = index.accounts.filter((account) => selectedIds.has(account.id));
    if (selectedAccounts.length !== selectedIds.size) {
      throw createError.accountNotFound(
        accountIds.find((id) => !index.accounts.some((account) => account.id === id)) ?? ""
      );
    }

    let changed = false;
    for (const account of selectedAccounts) {
      if (account.balancePoolEnabled === true) {
        account.balancePoolEnabled = false;
        account.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) {
      this.writeIndex(index);
    }
    return selectedAccounts.map((account) => ({ ...account, balancePoolEnabled: false }));
  }

  /** Persist non-secret lease metadata for an explicitly shared account. */
  async setAccountSharingInfo(accountId: string, sharing: CodexAccountSharingInfo | undefined): Promise<CodexAccountRecord> {
    const index = await this.readIndex();
    const account = index.accounts.find((item) => item.id === accountId);
    if (!account) {
      throw createError.accountNotFound(accountId);
    }
    if (sharing && !sharing.leaseId.trim()) {
      throw new AccountError("Account sharing lease ID is required", { code: ErrorCode.ACCOUNT_INVALID_DATA });
    }
    account.sharing = sharing ? { ...sharing } : undefined;
    account.updatedAt = Date.now();
    this.writeIndex(index);
    this.notifyAccountsChanged([accountId]);
    return { ...account, sharing: account.sharing ? { ...account.sharing } : undefined };
  }

  async setAccountCredentialSyncInfo(
    accountId: string,
    credentialSync: CodexAccountCredentialSyncInfo | undefined
  ): Promise<CodexAccountRecord> {
    const index = await this.readIndex();
    const account = index.accounts.find((item) => item.id === accountId);
    if (!account) {
      throw createError.accountNotFound(accountId);
    }
    if (credentialSync && (!credentialSync.syncId.trim() || !credentialSync.peerUserId.trim())) {
      throw new AccountError("Credential sync metadata is invalid", { code: ErrorCode.ACCOUNT_INVALID_DATA });
    }
    account.credentialSync = credentialSync ? { ...credentialSync } : undefined;
    account.updatedAt = Date.now();
    this.invalidateTokenCache(accountId);
    this.writeIndex(index);
    this.notifyAccountsChanged([accountId]);
    this.notifyAccountDirectoryChanged([accountId]);

    if (credentialSync?.role === "follower") {
      invalidateFreshAccountTokenRefresh(accountId);
      const current = await this.secretStore.getTokens(accountId);
      if (current?.accessToken && current.idToken) {
        await this.updateTokens(accountId, { ...current, refreshToken: undefined });
      }
    }
    return { ...account, credentialSync: account.credentialSync ? { ...account.credentialSync } : undefined };
  }

  /**
   * 设置账号所属的无感切号显示分组。未分组账号始终保留在面板和无感候选范围内。
   */
  async setAccountGroup(
    accountIds: string[],
    accountGroup: CodexAccountGroup | undefined
  ): Promise<CodexAccountRecord[]> {
    const index = await this.readIndex();
    const selectedIds = new Set(accountIds);
    const selectedAccounts = index.accounts.filter((account) => selectedIds.has(account.id));
    if (selectedAccounts.length !== selectedIds.size) {
      throw createError.accountNotFound(
        accountIds.find((id) => !index.accounts.some((account) => account.id === id)) ?? ""
      );
    }

    const updatedAt = Date.now();
    let changed = false;
    for (const account of selectedAccounts) {
      if (account.accountGroup !== accountGroup) {
        account.accountGroup = accountGroup;
        account.updatedAt = updatedAt;
        changed = true;
      }
    }
    if (changed) {
      this.writeIndex(index);
    }
    return selectedAccounts.map((account) => ({ ...account, accountGroup }));
  }

  /**
   * 隐藏账号。隐藏账号不会参与任何自动或手动切换，并会立即移出无感切号池。
   */
  async hideAccounts(accountIds: string[]): Promise<CodexAccountRecord[]> {
    const index = await this.readIndex();
    const selectedIds = new Set(accountIds);
    const selectedAccounts = index.accounts.filter((account) => selectedIds.has(account.id));
    if (selectedAccounts.length !== selectedIds.size) {
      throw createError.accountNotFound(
        accountIds.find((id) => !index.accounts.some((account) => account.id === id)) ?? ""
      );
    }

    const updatedAt = Date.now();
    let changed = false;
    for (const account of selectedAccounts) {
      if (isSub2ApiAccount(account)) {
        continue;
      }
      if (!account.isHidden || account.balancePoolEnabled === true) {
        account.isHidden = true;
        account.balancePoolEnabled = false;
        account.updatedAt = updatedAt;
        changed = true;
      }
    }
    if (changed) {
      this.writeIndex(index);
    }
    return selectedAccounts.map((account) => ({ ...account, isHidden: true, balancePoolEnabled: false }));
  }

  /**
   * 解除账号隐藏，并重新加入无感切号池。
   * 特定的恢复操作可在同一次索引写入中清空账号分组。
   */
  async unhideAccounts(
    accountIds: string[],
    options: { clearAccountGroup?: boolean } = {}
  ): Promise<CodexAccountRecord[]> {
    const index = await this.readIndex();
    const selectedIds = new Set(accountIds);
    const selectedAccounts = index.accounts.filter((account) => selectedIds.has(account.id));
    if (selectedAccounts.length !== selectedIds.size) {
      throw createError.accountNotFound(
        accountIds.find((id) => !index.accounts.some((account) => account.id === id)) ?? ""
      );
    }

    const updatedAt = Date.now();
    let changed = false;
    for (const account of selectedAccounts) {
      if (isSub2ApiAccount(account)) {
        continue;
      }
      const shouldClearAccountGroup = options.clearAccountGroup === true && account.accountGroup !== undefined;
      if (account.isHidden || account.balancePoolEnabled !== true || shouldClearAccountGroup) {
        account.isHidden = false;
        account.balancePoolEnabled = account.sharing?.direction === "outgoing" ? false : true;
        if (options.clearAccountGroup === true) {
          account.accountGroup = undefined;
        }
        account.updatedAt = updatedAt;
        changed = true;
      }
    }
    if (changed) {
      this.writeIndex(index);
    }
    return selectedAccounts.map((account) => ({
      ...account,
      isHidden: false,
      balancePoolEnabled: isSub2ApiAccount(account) || account.sharing?.direction === "outgoing" ? false : true,
      accountGroup: options.clearAccountGroup === true ? undefined : account.accountGroup
    }));
  }

  /** Probe only the specified shared login without touching renewal or the active account. */
  async refreshSharedAccountQuota(
    accountId: string,
    syncId: string,
    role: CodexAccountCredentialSyncInfo["role"] = "follower"
  ): Promise<CodexAccountRecord | undefined> {
    if (this.disposed || !syncId.trim()) {
      return undefined;
    }
    const key = JSON.stringify([accountId, syncId, role]);
    const pending = this.sharedQuotaRefreshes.get(key);
    if (pending) {
      return pending;
    }
    const task = this.probeSharedAccountQuota(accountId, syncId, role);
    this.sharedQuotaRefreshes.set(key, task);
    try {
      return await task;
    } finally {
      this.sharedQuotaRefreshes.delete(key);
    }
  }

  private async probeSharedAccountQuota(
    accountId: string,
    syncId: string,
    role: CodexAccountCredentialSyncInfo["role"]
  ): Promise<CodexAccountRecord | undefined> {
    this.invalidateIndexCache();
    const original = await this.getAccount(accountId);
    const sync = original?.credentialSync;
    if (
      !original || sync?.role !== role || sync.syncId !== syncId ||
      isSub2ApiAccount(original) || original.quotaMode === "none" || original.sharing
    ) {
      return undefined;
    }
    const tokens = await this.secretStore.getTokens(accountId);
    const workspaceId = original.accountId ?? tokens?.accountId;
    if (this.disposed) return undefined;
    const quotaSummary = tokens?.accessToken && workspaceId && (!tokens.accountId || tokens.accountId === workspaceId)
      ? await fetchWorkspaceQuota(tokens.accessToken, workspaceId).catch(() => undefined)
      : undefined;
    if (this.disposed) return undefined;

    // Never hold the credential writer during a network call. A rotation,
    // transfer or stop in the meantime invalidates the response.
    return this.withAccountTokenWriteLease(accountId, async () => {
      const currentTokens = await this.secretStore.getTokens(accountId);
      if (this.disposed || toComparableTokenSnapshot(currentTokens) !== toComparableTokenSnapshot(tokens)) {
        return undefined;
      }
      await this.flushPendingSave({ throwOnError: true });
      this.invalidateIndexCache();
      const index = await this.readIndex();
      const account = index.accounts.find((item) => item.id === accountId);
      const current = account?.credentialSync;
      if (
        this.disposed || !account || current?.role !== role || current.syncId !== syncId ||
        current.peerUserId !== sync.peerUserId || current.transport !== sync.transport || current.since !== sync.since ||
        account.accountId !== original.accountId || account.organizationId !== original.organizationId ||
        isSub2ApiAccount(account) || account.quotaMode === "none" || account.sharing
      ) {
        return undefined;
      }
      if (account.lastQuotaAt !== original.lastQuotaAt) {
        return account;
      }
      if (!quotaSummary) {
        // Preserve history and auth state. A cached reply must not resurrect
        // this failed measurement while another window is reading the index.
        if (!current.quotaCheckFailed) {
          current.quotaCheckFailed = true;
          clearQuotaCacheForAccount(accountId);
          this.writeIndex(index);
          await this.flushPendingSave({ throwOnError: true });
        }
        return undefined;
      }
      const previousQuota = account.quotaSummary;
      applyQuotaUpdate({ account, quotaSummary, now: Date.now() });
      this.writeIndex(index);
      await this.flushPendingSave({ throwOnError: true });
      cacheQuotaSummary(account, quotaSummary);
      this.notifyQuotaChanged({ accountId, previousQuota, nextQuota: account.quotaSummary, refreshed: true, failed: false });
      return account;
    });
  }

  /**
   * 更新配额信息
   *
   * @param accountId - 账号 ID
   * @param quotaSummary - 配额摘要
   * @param quotaError - 配额错误信息
   * @param updatedTokens - 更新后的令牌
   * @param updatedPlanType - 更新后的计划类型
   * @returns 更新后的账号记录
   */
  async updateQuota(
    accountId: string,
    quotaSummary?: CodexQuotaSummary,
    quotaError?: CodexAccountRecord["quotaError"],
    updatedTokens?: CodexTokens,
    updatedPlanType?: string,
    updatedSubscriptionActiveUntil?: string
  ): Promise<CodexAccountRecord> {
    return this.withAccountTokenWriteLease(accountId, async () => {
      this.invalidateIndexCache();
      const index = await this.readIndex();
      const account = index.accounts.find((item) => item.id === accountId);

      if (!account) {
        throw createError.accountNotFound(accountId);
      }
      if (isSub2ApiAccount(account)) {
        throw new AccountError("Virtual provider accounts do not expose quota", {
          code: ErrorCode.ACCOUNT_INVALID_DATA
        });
      }

      const previousQuotaIssueKind = getQuotaIssueKind(account.quotaError);
      const previousQuota = account.quotaSummary ? { ...account.quotaSummary } : undefined;
      const now = Date.now();
      const effectivePlanType = applyQuotaUpdate({
        account,
        quotaSummary,
        quotaError,
        updatedPlanType,
        updatedSubscriptionActiveUntil,
        now
      });
      const storedTokens = updatedTokens ?? (await this.secretStore.getTokens(accountId));
      const previousStoredAccountId = storedTokens?.accountId;
      if (storedTokens) {
        syncLoginAtFromTokens(account, storedTokens);
      }

      if (storedTokens && shouldAttemptRemoteProfileRepair(account, effectivePlanType)) {
        // 后台异步拉取远程档案，不阻塞配额刷新
        void fetchRemoteAccountProfile(storedTokens)
          .then(async (remoteProfile) => {
            if (!remoteProfile) {
              return;
            }
            const freshIndex = await this.readIndex();
            const freshAccount = freshIndex.accounts.find((item) => item.id === account.id);
            if (freshAccount) {
              applyRemoteProfileFromTokens({
                account: freshAccount,
                tokens: storedTokens,
                remoteProfile,
                planType: freshAccount.planType ?? effectivePlanType,
                preservePlanType: true
              });
              this.writeIndex(freshIndex);
            }
          })
          .catch(() => undefined);
      }

      const nextStoredTokens =
        updatedTokens ?? (account.accountId !== previousStoredAccountId ? storedTokens : undefined);
      if (storedTokens && nextStoredTokens) {
        const effectiveNextTokens = {
          ...nextStoredTokens,
          accountId: account.accountId ?? storedTokens.accountId
        };
        await this.secretStore.setTokens(accountId, effectiveNextTokens);
        this.invalidateTokenCache(accountId);
        await mirrorAideckCodexAccount(account, effectiveNextTokens);
        this.notifyTokensChanged([accountId]);
        if (account.isActive) {
          await this.persistActiveTokens(account, effectiveNextTokens);
        }
      }
      if (storedTokens && !nextStoredTokens) {
        await mirrorAideckCodexAccount(account, {
          ...storedTokens,
          accountId: account.accountId ?? storedTokens.accountId
        });
      }

      this.writeIndex(index);
      if (quotaSummary !== undefined || quotaError !== undefined) {
        this.notifyQuotaChanged({
          accountId,
          previousQuota,
          nextQuota: account.quotaSummary ? { ...account.quotaSummary } : undefined,
          refreshed: quotaSummary !== undefined,
          failed: quotaError !== undefined
        });
      }
      if (previousQuotaIssueKind !== getQuotaIssueKind(account.quotaError) || (storedTokens && nextStoredTokens)) {
        this.notifyAccountsChanged([accountId]);
        this.notifyAccountDirectoryChanged([accountId]);
      }

      return account;
    });
  }

  async recordAccountActivity(activity: AccountSessionActivity, snapshot?: AccountConcurrencySnapshot): Promise<void> {
    const observedAt = activity.observedAt ?? Date.now();
    // Serialize the read/modify/write with quota refreshes and other windows.
    await this.withAccountTokenWriteLease(activity.accountId, async () => {
      await this.flushPendingSave({ throwOnError: true });
      this.invalidateIndexCache();
      const index = await this.readIndex();
      const account = index.accounts.find((item) => item.id === activity.accountId);
      if (!account || isSub2ApiAccount(account)) return;

      account.hourlyActivity = recordHourlyActivity(account.hourlyActivity, activity, observedAt, snapshot?.current);
      account.updatedAt = Date.now();
      this.writeIndex(index);
      await this.flushPendingSave({ throwOnError: true });
    });
  }

  /** Persist redacted background OAuth refresh diagnostics without touching secrets. */
  async updateTokenRefreshStatus(accountId: string, update: TokenRefreshStatusUpdate): Promise<void> {
    const index = await this.readIndex();
    const account = index.accounts.find((item) => item.id === accountId);
    if (!account || isSub2ApiAccount(account)) {
      return;
    }

    const previousError = account.tokenRefreshLastError;
    const previousErrorKind = account.tokenRefreshLastErrorKind;
    let changed = false;
    if ("tokenRefreshLastAttemptAt" in update && account.tokenRefreshLastAttemptAt !== update.tokenRefreshLastAttemptAt) {
      account.tokenRefreshLastAttemptAt = update.tokenRefreshLastAttemptAt;
      changed = true;
    }
    if ("tokenRefreshLastSuccessAt" in update && account.tokenRefreshLastSuccessAt !== update.tokenRefreshLastSuccessAt) {
      account.tokenRefreshLastSuccessAt = update.tokenRefreshLastSuccessAt;
      changed = true;
    }
    if ("tokenRefreshLastError" in update && account.tokenRefreshLastError !== update.tokenRefreshLastError) {
      account.tokenRefreshLastError = update.tokenRefreshLastError;
      changed = true;
    }
    if ("tokenRefreshLastErrorAt" in update && account.tokenRefreshLastErrorAt !== update.tokenRefreshLastErrorAt) {
      account.tokenRefreshLastErrorAt = update.tokenRefreshLastErrorAt;
      changed = true;
    }
    if (
      "tokenRefreshLastErrorKind" in update &&
      account.tokenRefreshLastErrorKind !== update.tokenRefreshLastErrorKind
    ) {
      account.tokenRefreshLastErrorKind = update.tokenRefreshLastErrorKind;
      changed = true;
    }
    if ("tokenRefreshNextRetryAt" in update && account.tokenRefreshNextRetryAt !== update.tokenRefreshNextRetryAt) {
      account.tokenRefreshNextRetryAt = update.tokenRefreshNextRetryAt;
      changed = true;
    }

    if (changed) {
      account.updatedAt = Date.now();
      this.writeIndex(index);
      if (previousError !== account.tokenRefreshLastError || previousErrorKind !== account.tokenRefreshLastErrorKind) {
        // Token-refresh diagnostics are not account-configuration changes.
        // Broadcasting them through onDidChangeAccounts makes the token
        // scheduler resync the same expired credential that just failed,
        // creating a tight retry loop. Keep the directory notification so
        // optional integrations can update the visible health state.
        this.notifyAccountDirectoryChanged([accountId]);
      }
    }
  }

  /**
   * 同步激活账号状态 (从 auth.json)
   */
  async syncActiveAccountFromAuthFile(): Promise<void> {
    const auth = await this.readAuthFile();
    const index = await this.readIndex();
    if (index.currentProviderRoute === "sub2api") {
      return;
    }
    const previousActiveId = index.currentAccountId;

    const claims = auth?.tokens ? extractClaims(auth.tokens.id_token, auth.tokens.access_token) : undefined;
    const derivedId = claims?.email
      ? buildAccountStorageId(claims.email, claims.accountId, claims.organizationId)
      : undefined;
    const matched = index.accounts.find(item => item.id === derivedId);
    // Never reimport legacy desktop authentication as a follower login.
    if (isFollower(matched) && matched && activeFollowerHome() !== followerHome(this.privateStatePaths.root, matched.id)) {
      return;
    }
    let changed = syncActiveAccountState(index, derivedId);
    let accountDirectoryChangedId: string | undefined;
    if (derivedId && previousActiveId !== derivedId) {
      reconcileStatusBarSelections(index, derivedId, previousActiveId);
      changed = true;
    }

    if (auth?.tokens?.id_token && auth.tokens.access_token && derivedId) {
      const account = index.accounts.find((item) => item.id === derivedId);
      if (account) {
        const nextTokens: CodexTokens = {
          idToken: auth.tokens.id_token,
          accessToken: auth.tokens.access_token,
          refreshToken: account.credentialSync?.role === "follower" ? undefined : auth.tokens.refresh_token,
          accountId: auth.tokens.account_id ?? claims?.accountId ?? account.accountId
        };
        if (account.credentialSync?.role === "follower" && auth.tokens.refresh_token) {
          await this.persistActiveTokens(account, nextTokens);
        }
        const storedTokens = await this.secretStore.getTokens(derivedId);

        if (shouldSyncTokensFromAuthFile(storedTokens, nextTokens)) {
          await this.secretStore.setTokens(derivedId, nextTokens);
          this.invalidateTokenCache(derivedId);
          await mirrorAideckCodexAccount(account, nextTokens);
          if (!isFollower(account)) await mirrorAideckCurrentAccount(derivedId);
          clearQuotaCacheForAccount(derivedId);
          this.notifyTokensChanged([derivedId]);
          accountDirectoryChangedId = derivedId;

          if (nextTokens.accountId && nextTokens.accountId !== account.accountId) {
            account.accountId = nextTokens.accountId;
          }

          if (getQuotaIssueKind(account.quotaError) === "auth") {
            account.quotaError = undefined;
            account.dismissedHealthIssueKey = undefined;
          }

          account.updatedAt = Date.now();
          changed = true;
        }
      }
    }

    if (changed) {
      this.writeIndex(index);
    }
    if (accountDirectoryChangedId) {
      this.notifyAccountsChanged([accountDirectoryChangedId]);
      this.notifyAccountDirectoryChanged([accountDirectoryChangedId]);
    }
  }

  /**
   * 刷新订阅状态（对齐 cockpit refresh_subscription_state）。
   * 先调 accounts/check，不够再降级到 subscriptions。失败后 30min 回退重试。
   */
  async refreshSubscriptionState(accountId: string, force = false): Promise<void> {
    const inflight = this.subscriptionRefreshes.get(accountId);
    if (inflight) {
      return inflight;
    }

    const refreshTask = this.refreshSubscriptionStateInternal(accountId, force);
    this.subscriptionRefreshes.set(accountId, refreshTask);
    try {
      await refreshTask;
    } finally {
      if (this.subscriptionRefreshes.get(accountId) === refreshTask) {
        this.subscriptionRefreshes.delete(accountId);
      }
    }
  }

  private async refreshSubscriptionStateInternal(accountId: string, force = false): Promise<void> {
    const index = await this.readIndex();
    const account = index.accounts.find((item) => item.id === accountId);
    if (!account) {
      return;
    }
    if (isSub2ApiAccount(account)) {
      return;
    }

    // 归一化：若当前已有有效 subscription，清除重试标记。
    // 这里不能直接返回；force=true 时仍需重新查询，才能纠正已缓存但属于其他 workspace 的有效时间。
    if (!subscriptionMissingOrExpired(account.subscriptionActiveUntil)) {
      clearSubscriptionRetryPending(account);
      this.writeIndex(index);
    }

    if (isFreePlanType(account.planType) && subscriptionMissingOrExpired(account.subscriptionActiveUntil) && !force) {
      const missingExpiryError = account.subscriptionQueryLastError === "订阅接口未返回有效订阅时间";
      if (missingExpiryError || (account.subscriptionQueryLastError === undefined && account.subscriptionQueryNextRetryAt !== undefined)) {
        clearSubscriptionRetryPending(account);
        this.writeIndex(index);
      }
      return;
    }

    if (!shouldAttemptSubscriptionRefresh(account, force)) {
      return;
    }

    const tokens = await this.getTokens(accountId);
    if (!tokens?.accessToken) {
      markSubscriptionRetryPending(account, "No access token available");
      this.writeIndex(index);
      return;
    }

    const effectiveAccountId = account.accountId ?? undefined;
    let snapshotResult: { planType?: string; subscriptionActiveUntil?: string; accountId?: string } | undefined;
    let fetchError: string | undefined;
    try {
      snapshotResult = await fetchSubscriptionStatus(
        tokens.accessToken,
        effectiveAccountId,
        account.organizationId,
        account.accountName,
        account.accountStructure
      );
    } catch (error) {
      fetchError = error instanceof Error ? error.message : String(error);
    }

    // 网络返回后重读 index，避免覆盖期间其他操作（updateQuota/switchAccount）的并发修改
    const freshIndex = await this.readIndex();
    const freshAccount = freshIndex.accounts.find((item) => item.id === accountId);
    if (!freshAccount) {
      return;
    }

    if (fetchError) {
      markSubscriptionRetryPending(freshAccount, fetchError);
    } else if (snapshotResult) {
      let changed = false;
      if (snapshotResult.accountId && snapshotResult.accountId !== freshAccount.accountId) {
        freshAccount.accountId = snapshotResult.accountId;
        changed = true;
      }
      const snapshotPlanType = normalizePlanType(snapshotResult.planType);
      if (snapshotPlanType && snapshotPlanType !== freshAccount.planType) {
        freshAccount.planType = snapshotPlanType;
        changed = true;
      }
      if (
        snapshotResult.subscriptionActiveUntil &&
        snapshotResult.subscriptionActiveUntil !== freshAccount.subscriptionActiveUntil
      ) {
        freshAccount.subscriptionActiveUntil = snapshotResult.subscriptionActiveUntil;
        changed = true;
      } else if (
        !snapshotResult.subscriptionActiveUntil &&
        freshAccount.subscriptionActiveUntil &&
        subscriptionMissingOrExpired(freshAccount.subscriptionActiveUntil)
      ) {
        freshAccount.subscriptionActiveUntil = undefined;
        changed = true;
      }

      freshAccount.subscriptionQueryLastAttemptAt = Date.now();

      if (subscriptionMissingOrExpired(freshAccount.subscriptionActiveUntil) && !isFreePlanType(freshAccount.planType)) {
        markSubscriptionRetryPending(freshAccount, "订阅接口未返回有效订阅时间");
      } else {
        clearSubscriptionRetryPending(freshAccount);
      }

      if (changed) {
        freshAccount.updatedAt = Date.now();
      }
    }

    this.writeIndex(freshIndex);
  }

  /**
   * 更新重置次数快照（由后台 fetchResetCredits 拉取后调用）。
   */
  async updateResetCreditsSnapshot(accountId: string, availableCount: number, nextExpiresAt?: number): Promise<void> {
    const index = await this.readIndex();
    const account = index.accounts.find((item) => item.id === accountId);
    if (!account || isSub2ApiAccount(account) || !account.quotaSummary) {
      return;
    }
    const previousNextExpiresAt = account.quotaSummary.resetCreditsNextExpiresAt;
    const effectiveNextExpiresAt =
      nextExpiresAt ?? (availableCount > 0 ? account.quotaSummary.resetCreditsNextExpiresAt : undefined);
    if (availableCount > 0 || previousNextExpiresAt != null || nextExpiresAt != null) {
      console.info("[codexAccounts] reset credits snapshot update", {
        accountId,
        previousAvailable: account.quotaSummary.resetCreditsAvailable ?? null,
        previousNextExpiresAt: previousNextExpiresAt ?? null,
        incomingAvailable: availableCount,
        incomingNextExpiresAt: nextExpiresAt ?? null,
        storedNextExpiresAt: effectiveNextExpiresAt ?? null,
        preservedResetCreditsExpiry: nextExpiresAt == null && effectiveNextExpiresAt != null
      });
    }
    account.quotaSummary.resetCreditsAvailable = availableCount;
    account.quotaSummary.resetCreditsNextExpiresAt = effectiveNextExpiresAt;
    account.updatedAt = Date.now();
    this.writeIndex(index);
  }

  /**
   * 兼容旧调用：仅更新最近到期时间。
   */
  async updateResetCreditsExpiry(accountId: string, nextExpiresAt: number): Promise<void> {
    const index = await this.readIndex();
    const account = index.accounts.find((item) => item.id === accountId);
    if (!account || isSub2ApiAccount(account) || !account.quotaSummary) {
      return;
    }
    await this.updateResetCreditsSnapshot(accountId, account.quotaSummary.resetCreditsAvailable ?? 0, nextExpiresAt);
  }

  /**
   * 打开 Codex Home 目录
   */
  async openCodexHome(): Promise<void> {
    const vscode = await import("vscode");
    const { getCodexHome } = await import("../codex/authFile");
    const codexHome = activeIdeHome() ?? getCodexHome();

    await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(path.join(codexHome, "auth.json")));
  }

  /**
   * 读取索引 (带缓存)
   */
  private async readIndex(): Promise<CodexAccountsIndex> {
    if (this.state.indexHealth.status === "corrupted_unrecoverable") {
      throw createError.storageWriteBlocked("Accounts index is corrupted and must be restored before continuing.");
    }

    const cached = readPendingOrCachedIndex(this.state, CACHE_TTL_MS);
    if (cached) {
      return cached;
    }

    try {
      const snapshot = await readIndexSnapshot(this.indexPath);
      this.state.cache = {
        data: snapshot,
        timestamp: Date.now()
      };
      this.state.indexHealth = {
        ...this.state.indexHealth,
        status: this.state.indexHealth.status === "restored_from_backup" ? "restored_from_backup" : "healthy",
        availableBackups: await countAvailableBackups(this.indexPath, INDEX_BACKUP_COUNT)
      };
      return cloneIndex(snapshot);
    } catch (cause) {
      if (isFileNotFoundError(cause)) {
        return restoreMissingIndex(this.state, this.indexPath, INDEX_BACKUP_COUNT);
      }

      console.error("[codexAccounts] failed to read accounts index, attempting recovery:", cause);
      const restored = await this.tryRestoreFromBackups("backup", cause);
      if (restored) {
        return cloneIndex(restored);
      }

      return markUnrecoverableIndex({
        state: this.state,
        indexPath: this.indexPath,
        backupCount: INDEX_BACKUP_COUNT,
        cause
      });
    }
  }

  private async readIndexForRecovery(): Promise<CodexAccountsIndex> {
    return readIndexForRecovery(this.state, async () => this.readIndex());
  }

  /**
   * 写入索引 (带防抖)
   */
  private writeIndex(index: CodexAccountsIndex): void {
    assertWriteAllowed(this.state);
    markPendingSave(this.state, index, DEBOUNCE_DELAY_MS, () => {
      void this.flushPendingSave();
    });
  }

  private async flushPendingSave(options?: { throwOnError?: boolean }): Promise<void> {
    await flushPendingSave(this.state, async (index, baseIndex) => this.persistIndex(index, baseIndex), options);
  }

  private async persistIndex(index: CodexAccountsIndex, baseIndex: CodexAccountsIndex): Promise<CodexAccountsIndex> {
    return persistIndexWithBackups({
      state: this.state,
      indexPath: this.indexPath,
      index,
      baseIndex,
      tempSuffix: INDEX_TEMP_SUFFIX,
      backupCount: INDEX_BACKUP_COUNT
    });
  }

  /**
   * 持久化索引到文件 (同步模式，用于 dispose 时)
   */
  private persistIndexSync(index: CodexAccountsIndex, baseIndex: CodexAccountsIndex): CodexAccountsIndex {
    return persistIndexSyncWithBackups({
      state: this.state,
      indexPath: this.indexPath,
      index,
      baseIndex,
      tempSuffix: INDEX_TEMP_SUFFIX,
      backupCount: INDEX_BACKUP_COUNT
    });
  }

  private async persistRecoveredIndex(
    index: CodexAccountsIndex,
    source: CodexAccountsRestoreResult["source"]
  ): Promise<void> {
    await persistRecoveredIndex({
      state: this.state,
      index,
      source,
      indexPath: this.indexPath,
      tempSuffix: INDEX_TEMP_SUFFIX,
      backupCount: INDEX_BACKUP_COUNT
    });
  }

  private async tryRestoreFromBackups(
    source: CodexAccountsRestoreResult["source"],
    originalError?: unknown
  ): Promise<CodexAccountsIndex | undefined> {
    return tryRestoreFromBackups({
      state: this.state,
      indexPath: this.indexPath,
      backupCount: INDEX_BACKUP_COUNT,
      tempSuffix: INDEX_TEMP_SUFFIX,
      source,
      originalError
    });
  }
}

export function matchesFollowerAuth(auth: CodexAuthFile, account: CodexAccountRecord): boolean {
  const tokens = auth?.tokens;
  if (!tokens?.id_token || !tokens.access_token || auth.OPENAI_API_KEY) {
    return false;
  }
  const refreshToken = tokens.refresh_token;
  if (refreshToken != null && (typeof refreshToken !== "string" || refreshToken.trim())) {
    return false;
  }
  if (tokens.account_id && account.accountId && tokens.account_id !== account.accountId) {
    return false;
  }
  try {
    const claims = extractClaims(tokens.id_token, tokens.access_token);
    return Boolean(claims.email && account.id === buildAccountStorageId(
      claims.email, claims.accountId, claims.organizationId
    ));
  } catch {
    return false;
  }
}

function shouldSyncTokensFromAuthFile(current: CodexTokens | undefined, next: CodexTokens): boolean {
  return toComparableTokenSnapshot(current) !== toComparableTokenSnapshot(next);
}

function toComparableTokenSnapshot(tokens: CodexTokens | undefined): string {
  if (!tokens) {
    return "";
  }

  return JSON.stringify({
    idToken: tokens.idToken ?? "",
    accessToken: tokens.accessToken ?? "",
    refreshToken: tokens.refreshToken ?? "",
    accountId: tokens.accountId ?? ""
  });
}

function mergeExternalTokens(
  current: CodexTokens | undefined,
  external: AideckMirrorTokenSnapshot | undefined,
  account?: CodexAccountRecord
): CodexTokens | undefined {
  if (!external) {
    return current;
  }

  if (!canAdoptExternalMirrorTokens(current, external, account)) {
    return current;
  }

  if (
    current?.accessToken &&
    external.accessToken &&
    current.accessToken !== external.accessToken &&
    !isTokenExpired(current.accessToken, 0) &&
    isTokenExpired(external.accessToken, 0)
  ) {
    return current;
  }

  const merged: CodexTokens = {
    idToken: external.idToken ?? current?.idToken ?? "",
    accessToken: external.accessToken ?? current?.accessToken ?? "",
    refreshToken: external.refreshToken ?? current?.refreshToken,
    accountId: external.accountId ?? current?.accountId
  };

  if (!merged.idToken || !merged.accessToken) {
    return current;
  }

  return merged;
}

function canAdoptExternalMirrorTokens(
  current: CodexTokens | undefined,
  external: AideckMirrorTokenSnapshot,
  account?: CodexAccountRecord
): boolean {
  const externalClaims = safeExtractTokenClaims(external);
  if (!isMirrorSnapshotInternallyConsistent(external, externalClaims)) {
    return false;
  }

  if (
    hasRequiredIdentityMismatch(
      account?.email ? normalizeEmailIdentity(account.email) : undefined,
      externalClaims?.email
    ) ||
    hasRequiredIdentityMismatch(account?.userId, externalClaims?.userId) ||
    hasRequiredIdentityMismatch(account?.accountId, external.accountId ?? externalClaims?.accountId) ||
    hasRequiredIdentityMismatch(account?.organizationId, externalClaims?.organizationId)
  ) {
    return false;
  }

  const expected = buildExpectedMirrorIdentity(account, current);
  const candidate = buildExternalMirrorIdentity(external, externalClaims);
  if (
    hasRequiredIdentityMismatch(expected.email, candidate.email) ||
    hasRequiredIdentityMismatch(expected.userId, candidate.userId) ||
    hasRequiredIdentityMismatch(expected.accountId, candidate.accountId) ||
    hasRequiredIdentityMismatch(expected.organizationId, candidate.organizationId)
  ) {
    return false;
  }

  return Boolean(candidate.accountId || candidate.organizationId || candidate.email || candidate.userId);
}

function buildExpectedMirrorIdentity(
  account: CodexAccountRecord | undefined,
  current: CodexTokens | undefined
): {
  email?: string;
  userId?: string;
  accountId?: string;
  organizationId?: string;
} {
  const claims = safeExtractTokenClaims(current);
  return {
    email: normalizeEmailIdentity(account?.email ?? claims?.email),
    userId: account?.userId ?? claims?.userId,
    accountId: account?.accountId ?? current?.accountId ?? claims?.accountId,
    organizationId: account?.organizationId ?? claims?.organizationId
  };
}

function buildExternalMirrorIdentity(
  external: AideckMirrorTokenSnapshot,
  claims:
    | {
        email?: string;
        userId?: string;
        accountId?: string;
        organizationId?: string;
      }
    | undefined = safeExtractTokenClaims(external)
): {
  email?: string;
  userId?: string;
  accountId?: string;
  organizationId?: string;
} {
  return {
    email: normalizeEmailIdentity(external.email ?? claims?.email),
    userId: external.userId ?? claims?.userId,
    accountId: external.accountId ?? claims?.accountId,
    organizationId: external.organizationId ?? claims?.organizationId
  };
}

function safeExtractTokenClaims(tokens: Partial<CodexTokens> | undefined):
  | {
      email?: string;
      userId?: string;
      accountId?: string;
      organizationId?: string;
    }
  | undefined {
  if (!tokens?.idToken) {
    return undefined;
  }

  try {
    const claims = extractClaims(tokens.idToken, tokens.accessToken);
    return {
      email: normalizeEmailIdentity(claims.email),
      userId: claims.userId,
      accountId: claims.accountId,
      organizationId: claims.organizationId
    };
  } catch {
    return undefined;
  }
}

function normalizeEmailIdentity(email: string | undefined): string | undefined {
  const trimmed = email?.trim().toLowerCase();
  return trimmed || undefined;
}

function isMirrorSnapshotInternallyConsistent(
  external: AideckMirrorTokenSnapshot,
  claims:
    | {
        email?: string;
        userId?: string;
        accountId?: string;
        organizationId?: string;
      }
    | undefined
): boolean {
  if (!external.idToken) {
    return true;
  }

  if (!claims) {
    return false;
  }

  return !(
    hasPresentIdentityMismatch(normalizeEmailIdentity(external.email), claims.email) ||
    hasPresentIdentityMismatch(external.userId, claims.userId) ||
    hasPresentIdentityMismatch(external.accountId, claims.accountId) ||
    hasPresentIdentityMismatch(external.organizationId, claims.organizationId)
  );
}

function hasRequiredIdentityMismatch(expected: string | undefined, candidate: string | undefined): boolean {
  return Boolean(expected && expected !== candidate);
}

function hasPresentIdentityMismatch(expected: string | undefined, candidate: string | undefined): boolean {
  return Boolean(expected && candidate && expected !== candidate);
}

async function migrateLegacyIndex(legacyRoot: string, privateIndexPath: string): Promise<void> {
  const legacyIndexPath = path.join(legacyRoot, INDEX_FILE);
  if (path.resolve(legacyIndexPath) === path.resolve(privateIndexPath)) {
    return;
  }

  try {
    await fs.access(privateIndexPath);
    return;
  } catch (error) {
    if (!isFileNotFoundError(error)) {
      throw error;
    }
  }

  let serialized: string;
  try {
    serialized = await fs.readFile(legacyIndexPath, "utf8");
    parseAccountsIndex(serialized, legacyIndexPath);
  } catch (error) {
    if (isFileNotFoundError(error)) {
      return;
    }
    throw error;
  }

  const temporaryPath = `${privateIndexPath}.migration.${process.pid}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(privateIndexPath), { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(temporaryPath, serialized, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(temporaryPath, 0o600).catch(() => undefined);
    await fs.rename(temporaryPath, privateIndexPath);
    await fs.chmod(privateIndexPath, 0o600).catch(() => undefined);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * 协调状态栏选择
 */
