import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import type { CodexTokens } from "../src/core/types";

const {
  writeAuthFileMock,
  readAuthFileMock,
  fetchRemoteAccountProfileMock,
  fetchSubscriptionStatusMock
} = vi.hoisted(() => ({
  writeAuthFileMock: vi.fn(),
  readAuthFileMock: vi.fn(),
  fetchRemoteAccountProfileMock: vi.fn(),
  fetchSubscriptionStatusMock: vi.fn()
}));

vi.mock("../src/codex", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/codex")>();
  return {
    ...actual,
    readAuthFile: readAuthFileMock,
    writeAuthFile: writeAuthFileMock
  };
});

vi.mock("../src/services/profile", () => ({
  fetchRemoteAccountProfile: fetchRemoteAccountProfileMock
}));

vi.mock("../src/services/subscription", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/subscription")>();
  return {
    ...actual,
    fetchSubscriptionStatus: fetchSubscriptionStatusMock
  };
});

import { AccountsRepository } from "../src/storage";
import { mirrorAideckCodexAccount } from "../src/storage/aideckCodexStorage";
import { buildAccountStorageId } from "../src/utils/accountIdentity";
import * as accountState from "../src/application/accounts/accountState";
import { resolveAccountConcurrencySnapshot } from "../src/application/accounts/accountConcurrency";
import * as network from "../src/utils/network";
import { QUOTA_USAGE_URL } from "../src/infrastructure/config/apiEndpoints";
import { refreshQuota } from "../src/services/quota";

function createJwt(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `header.${encoded}.signature`;
}

function createTokens(
  accountId = "acct_123",
  email = "dev@example.com",
  options: {
    organizationId?: string;
    userId?: string;
  } = {}
): CodexTokens {
  const authPayload: Record<string, unknown> = {
    chatgpt_account_id: accountId
  };
  if (options.organizationId) {
    authPayload["organization_id"] = options.organizationId;
  }
  if (options.userId) {
    authPayload["chatgpt_user_id"] = options.userId;
  }

  return {
    idToken: createJwt({
      email,
      "https://api.openai.com/auth": authPayload
    }),
    accessToken: createJwt({
      "https://api.openai.com/auth": authPayload
    }),
    refreshToken: "refresh-token",
    accountId
  };
}

function createTokensWithEnvelopeAccountId(
  accountId = "acct_123",
  email = "dev@example.com",
  userId = "user_123"
): CodexTokens {
  const authPayload = { user_id: userId };
  return {
    idToken: createJwt({
      email,
      "https://api.openai.com/auth": authPayload
    }),
    accessToken: createJwt({
      "https://api.openai.com/auth": authPayload
    }),
    refreshToken: "refresh-token",
    accountId
  };
}

async function writeAideckAccountJson(accountId: string, value: Record<string, unknown>): Promise<void> {
  const root = path.join(process.env.AIDECK_DATA_DIR as string, "accounts", "codex");
  const accountFile = path.join(root, "accounts", `${accountId}.json`);
  await fs.mkdir(path.dirname(accountFile), { recursive: true });
  await fs.writeFile(accountFile, JSON.stringify(value), "utf8");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(
    path.join(root, "accounts-index.json"),
    JSON.stringify({
      schema_version: 1,
      accounts: [
        {
          id: accountId,
          email: value.email,
          updated_at: Date.now()
        }
      ]
    }),
    "utf8"
  );
}

describe("AccountsRepository token persistence", () => {
  let tempDir: string;
  let originalAideckDataDir: string | undefined;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-accounts-test-"));
    originalAideckDataDir = process.env.AIDECK_DATA_DIR;
    process.env.AIDECK_DATA_DIR = path.join(tempDir, "aideck-data");
    writeAuthFileMock.mockReset();
    readAuthFileMock.mockReset().mockResolvedValue(undefined);
    fetchRemoteAccountProfileMock.mockReset().mockResolvedValue(undefined);
    fetchSubscriptionStatusMock.mockReset();
  });

  afterEach(async () => {
    if (originalAideckDataDir === undefined) {
      delete process.env.AIDECK_DATA_DIR;
    } else {
      process.env.AIDECK_DATA_DIR = originalAideckDataDir;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe("shared account quota probes", () => {
    const tokens = createTokens("shared-workspace");
    const sync = { role: "follower" as const, syncId: "sync", peerUserId: "owner", since: 1 };
    const resetAt = Math.floor(Date.now() / 1000) + 3600;
    const usage = (reset: number | undefined) => Response.json({
      rate_limit: { primary_window: { used_percent: 31, reset_at: reset, limit_window_seconds: 604800 } }
    });
    const store = vi.fn();
    const fetchQuota = vi.fn<typeof network.fetchWithTimeout>();
    let repo: AccountsRepository;
    let id: string;

    beforeEach(async () => {
      vi.spyOn(network, "fetchWithTimeout").mockImplementation(fetchQuota.mockReset());
      repo = new AccountsRepository({
        globalStorageUri: { fsPath: tempDir },
        secrets: { get: vi.fn(), store, delete: vi.fn() }
      });
      const [account] = await repo.importSharedAccountsForCredentialSync({
        account_id: tokens.accountId,
        tokens: { id_token: tokens.idToken, access_token: tokens.accessToken },
        quota: { weekly_window_present: true, weekly_percentage: 19, weekly_reset_time: 1, weekly_window_minutes: 10080 },
        quota_error: { message: "primary error" }
      }, sync);
      id = account!.id;
      store.mockClear();
    });

    afterEach(() => {
      repo.dispose();
      vi.restoreAllMocks();
    });

    it("discards the imported quota, coalesces concurrent probes and never writes login credentials", async () => {
      const imported = await repo.getAccount(id);
      expect(imported?.quotaSummary).toBeUndefined();
      expect(imported?.lastQuotaAt).toBeUndefined();
      expect(imported?.quotaError).toBeUndefined();
      const changed = vi.fn();
      repo.onDidUpdateQuota(changed);
      fetchQuota.mockResolvedValueOnce(usage(resetAt));
      const results = await Promise.all([repo.refreshSharedAccountQuota(id, "sync"), repo.refreshSharedAccountQuota(id, "sync")]);
      expect(fetchQuota).toHaveBeenCalledOnce();
      const [url, init] = fetchQuota.mock.calls[0]!;
      expect(url).toBe(QUOTA_USAGE_URL);
      expect(new Headers(init?.headers).get("ChatGPT-Account-Id")).toBe(tokens.accountId);
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${tokens.accessToken}`);
      for (const result of results) {
        expect(result?.quotaSummary).toMatchObject({ weeklyResetTime: resetAt, weeklyPercentage: 69 });
      }
      expect(changed).toHaveBeenCalledOnce();
      fetchQuota.mockResolvedValueOnce(usage(undefined));
      await repo.refreshSharedAccountQuota(id, "sync");
      expect(fetchQuota).toHaveBeenCalledTimes(2);
      expect((await repo.getAccount(id))?.quotaSummary?.weeklyResetTime).toBeUndefined();
      expect((await repo.getAccount(id))?.quotaSummary?.weeklyPercentage).toBe(69);
      const cached = await refreshQuota(results[0]!, tokens);
      expect(cached.quota?.weeklyResetTime).toBeUndefined();
      expect(cached.quota?.weeklyPercentage).toBe(69);
      expect(fetchQuota).toHaveBeenCalledTimes(2);
      expect(store).not.toHaveBeenCalled();
      expect(writeAuthFileMock).not.toHaveBeenCalled();
      expect(fetchSubscriptionStatusMock).not.toHaveBeenCalled();
    });

    it("checks the active role and sync, and never retries an unscoped workspace", async () => {
      await repo.setAccountCredentialSyncInfo(id, { ...sync, role: "primary" });
      expect(await repo.refreshSharedAccountQuota(id, "sync")).toBeUndefined();
      expect(await repo.refreshSharedAccountQuota(id, "other", "primary")).toBeUndefined();
      expect(fetchQuota).not.toHaveBeenCalled();
      fetchQuota.mockResolvedValueOnce(new Response("no active workspace", { status: 403 }));
      expect(await repo.refreshSharedAccountQuota(id, "sync", "primary")).toBeUndefined();
      expect((await repo.getAccount(id))?.credentialSync?.quotaCheckFailed).toBe(true);
      expect(fetchQuota).toHaveBeenCalledOnce();
      fetchQuota.mockResolvedValueOnce(new Response("no active workspace", { status: 403 }));
      const manual = await refreshQuota((await repo.getAccount(id))!, tokens, true);
      expect(manual.error).toBeDefined();
      expect(fetchQuota).toHaveBeenCalledTimes(2);
      fetchQuota.mockResolvedValueOnce(usage(resetAt));
      expect((await repo.refreshSharedAccountQuota(id, "sync", "primary"))?.quotaSummary?.weeklyResetTime).toBe(resetAt);
      expect((await repo.getAccount(id))?.credentialSync?.quotaCheckFailed).toBeUndefined();
    });

    it("preserves each independently queried account when multiple replies arrive together", async () => {
      const second = createTokens("another-workspace");
      const [other] = await repo.importSharedAccountsForCredentialSync({
        account_id: second.accountId,
        tokens: { id_token: second.idToken, access_token: second.accessToken }
      }, sync);
      fetchQuota.mockImplementation(async (_url, init) => {
        return usage(new Headers(init?.headers).get("ChatGPT-Account-Id") === second.accountId ? resetAt + 120 : resetAt);
      });
      await Promise.all([repo.refreshSharedAccountQuota(id, "sync"), repo.refreshSharedAccountQuota(other!.id, "sync")]);
      expect((await repo.getAccount(id))?.quotaSummary?.weeklyResetTime).toBe(resetAt);
      expect((await repo.getAccount(other!.id))?.quotaSummary?.weeklyResetTime).toBe(resetAt + 120);
    });

    it.each(["credential", "relationship", "disposed"])("drops late results after %s changes", async (change) => {
      let release!: (response: Response) => void;
      fetchQuota.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }));
      const probe = repo.refreshSharedAccountQuota(id, "sync");
      await vi.waitFor(() => expect(fetchQuota).toHaveBeenCalledOnce());
      if (change === "credential") {
        await repo.updateTokens(id, { ...tokens, accessToken: createJwt({ version: 2 }) });
      } else if (change === "relationship") {
        await repo.setAccountCredentialSyncInfo(id, undefined);
      } else {
        repo.dispose();
      }
      release(usage(resetAt));
      expect(await probe).toBeUndefined();
      expect((await repo.getAccount(id))?.quotaSummary).toBeUndefined();
    });
  });

  it("does not retain a missing-expiry subscription error for a Free account", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: { fsPath: tempDir },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const tokens = createTokens("acct_free", "free@example.com");
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        accounts: [
          {
            id: "account-free",
            email: "free@example.com",
            planType: "chatgptfreeplan",
            subscriptionQueryLastError: "订阅接口未返回有效订阅时间",
            subscriptionQueryNextRetryAt: Date.now() + 60_000,
            isActive: false,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );
    await context.secrets.store("codex.account.account-free", JSON.stringify(tokens));
    fetchSubscriptionStatusMock.mockResolvedValue({
      accountId: "acct_free",
      planType: "chatgptfreeplan"
    });

    const repo = new AccountsRepository(context);
    try {
      await repo.refreshSubscriptionState("account-free", false);

      expect(await repo.getAccount("account-free")).toMatchObject({
        planType: "chatgptfreeplan",
        subscriptionQueryLastError: undefined,
        subscriptionQueryNextRetryAt: undefined
      });
      expect(fetchSubscriptionStatusMock).not.toHaveBeenCalled();

      fetchSubscriptionStatusMock.mockResolvedValue({
        accountId: "acct_free",
        planType: "chatgptfreeplan"
      });
      await repo.refreshSubscriptionState("account-free", true);
      expect(fetchSubscriptionStatusMock).toHaveBeenCalledOnce();
    } finally {
      repo.dispose();
    }
  });

  it("persists token refresh diagnostics without writing credentials", async () => {
    const context = {
      globalStorageUri: { fsPath: tempDir },
      secrets: {
        get: vi.fn(),
        store: vi.fn(),
        delete: vi.fn()
      }
    } as unknown as vscode.ExtensionContext;
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        accounts: [
          {
            id: "account-1",
            email: "dev@example.com",
            isActive: false,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );

    const repo = new AccountsRepository(context);
    const attemptAt = Date.now();
    const accountChanges: (readonly string[] | undefined)[] = [];
    const directoryChanges: (readonly string[] | undefined)[] = [];
    repo.onDidChangeAccounts((accountIds) => accountChanges.push(accountIds));
    repo.onDidChangeAccountDirectory((accountIds) => directoryChanges.push(accountIds));
    try {
      await repo.updateTokenRefreshStatus("account-1", {
        tokenRefreshLastAttemptAt: attemptAt,
        tokenRefreshLastError: "Token refresh failed (503)",
        tokenRefreshLastErrorAt: attemptAt,
        tokenRefreshLastErrorKind: "network",
        tokenRefreshNextRetryAt: attemptAt + 300_000
      });

      expect(await repo.getAccount("account-1")).toMatchObject({
        tokenRefreshLastAttemptAt: attemptAt,
        tokenRefreshLastError: "Token refresh failed (503)",
        tokenRefreshLastErrorKind: "network",
        tokenRefreshNextRetryAt: attemptAt + 300_000
      });
      expect(context.secrets.store).not.toHaveBeenCalled();
      expect(accountChanges).toEqual([]);
      expect(directoryChanges).toEqual([["account-1"]]);
    } finally {
      repo.dispose();
    }

    expect(JSON.parse(await fs.readFile(path.join(tempDir, "accounts-index.json"), "utf8"))).toMatchObject({
      accounts: [
        expect.objectContaining({
          tokenRefreshLastError: "Token refresh failed (503)",
          tokenRefreshLastErrorKind: "network"
        })
      ]
    });
  });

  it("persists a virtual Gateway route without OAuth secrets or auth.json writes", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: { fsPath: tempDir },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        currentAccountId: "oauth-account",
        accounts: [
          {
            id: "oauth-account",
            email: "oauth@example.com",
            isActive: true,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );

    const repo = new AccountsRepository(context);
    const virtual = await repo.upsertVirtualAccount({
      integrationId: "sub2api-gateway",
      baseUrl: "https://gateway.example.invalid/v1",
      model: "gpt-5",
      credentialRef: "primary"
    });

    expect(virtual).toMatchObject({
      id: "virtual:sub2api-gateway",
      accountKind: "sub2api",
      manualOnly: true,
      quotaMode: "none",
      virtualRoute: {
        baseUrl: "https://gateway.example.invalid/v1",
        model: "gpt-5",
        credentialRef: "primary"
      }
    });
    expect(await repo.getTokens(virtual.id)).toBeUndefined();
    expect(context.secrets.get).not.toHaveBeenCalledWith("codex.account.virtual:sub2api-gateway");

    await repo.switchProviderRoute(virtual.id);
    expect((await repo.getAccount("oauth-account"))?.isActive).toBe(true);
    expect((await repo.getAccount("oauth-account"))?.providerActive).toBe(false);
    expect((await repo.getAccount(virtual.id))?.providerActive).toBe(true);
    expect((await repo.getAccount(virtual.id))?.quotaSummary).toBeUndefined();
    await expect(repo.switchAccount(virtual.id)).rejects.toThrow("Gateway runtime");
    expect(writeAuthFileMock).not.toHaveBeenCalled();

    await repo.switchProviderRoute();
    expect((await repo.getAccount("oauth-account"))?.providerActive).toBe(true);
    await repo.removeAccount(virtual.id);
    expect(context.secrets.delete).not.toHaveBeenCalledWith("codex.account.virtual:sub2api-gateway");
    repo.dispose();
  });

  it("serializes account switches across repository instances before committing auth.json", async () => {
    const accountDefinitions = [
      { id: "account-a", email: "a@example.com", accountId: "acct_a", isActive: true },
      { id: "account-b", email: "b@example.com", accountId: "acct_b", isActive: false },
      { id: "account-c", email: "c@example.com", accountId: "acct_c", isActive: false }
    ];
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        currentAccountId: "account-a",
        accounts: accountDefinitions.map((account) => ({ ...account, createdAt: 1, updatedAt: 1 }))
      }),
      "utf8"
    );

    const createContext = (): vscode.ExtensionContext => {
      const secrets = new Map<string, string>();
      for (const account of accountDefinitions) {
        secrets.set(
          `codex.account.${account.id}`,
          JSON.stringify(createTokens(account.accountId, account.email))
        );
      }
      return {
        globalStorageUri: { fsPath: tempDir },
        secrets: {
          get: vi.fn(async (key: string) => secrets.get(key)),
          store: vi.fn(async (key: string, value: string) => {
            secrets.set(key, value);
          }),
          delete: vi.fn(async (key: string) => {
            secrets.delete(key);
          })
        }
      } as unknown as vscode.ExtensionContext;
    };

    const firstRepo = new AccountsRepository(createContext());
    const secondRepo = new AccountsRepository(createContext());
    let releaseFirstWrite!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    writeAuthFileMock.mockImplementationOnce(async () => firstWrite).mockResolvedValue(undefined);

    const firstSwitch = firstRepo.switchAccount("account-b");
    await vi.waitFor(() => expect(writeAuthFileMock).toHaveBeenCalledTimes(1));

    const secondSwitch = secondRepo.switchAccount("account-c");
    await Promise.resolve();
    expect(writeAuthFileMock).toHaveBeenCalledTimes(1);

    releaseFirstWrite();
    await expect(Promise.all([firstSwitch, secondSwitch])).resolves.toHaveLength(2);
    expect(writeAuthFileMock.mock.calls.map(([tokens]) => (tokens as CodexTokens).accountId)).toEqual([
      "acct_b",
      "acct_c"
    ]);
    expect(JSON.parse(await fs.readFile(path.join(tempDir, "accounts-index.json"), "utf8"))).toMatchObject({
      currentAccountId: "account-c"
    });

    firstRepo.dispose();
    secondRepo.dispose();
  });

  it("syncs active auth.json when quota refresh produces updated tokens", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        currentAccountId: "account-1",
        accounts: [
          {
            id: "account-1",
            email: "dev@example.com",
            accountName: "Dev",
            accountId: "acct_123",
            isActive: true,
            createdAt: 1,
            updatedAt: 1,
            quotaError: {
              message: "Token expired",
              timestamp: 1
            }
          }
        ]
      }),
      "utf8"
    );

    const repo = new AccountsRepository(context);
    const updatedTokens = createTokens("acct_123");

    await repo.updateQuota("account-1", undefined, undefined, updatedTokens);

    expect(writeAuthFileMock).toHaveBeenCalledWith(updatedTokens);
    expect(JSON.parse(secrets.get("codex.account.account-1") ?? "{}")).toMatchObject({
      refreshToken: "refresh-token",
      accountId: "acct_123"
    });
    expect((await repo.getAccount("account-1"))?.quotaError).toBeUndefined();

    repo.dispose();
  });

  it("hydrates stored tokens from external auth.json changes without rewriting auth.json", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const storageId = buildAccountStorageId("dev@example.com", "acct_123", undefined);
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        currentAccountId: undefined,
        accounts: [
          {
            id: storageId,
            email: "dev@example.com",
            accountName: "Dev",
            accountId: "acct_123",
            isActive: false,
            createdAt: 1,
            updatedAt: 1,
            quotaError: {
              message: "Token expired",
              timestamp: 1
            }
          }
        ]
      }),
      "utf8"
    );
    await context.secrets.store(`codex.account.${storageId}`, JSON.stringify(createTokens("acct_123")));

    const externalTokens = createTokens("acct_123");
    externalTokens.accessToken = createJwt({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct_123"
      }
    });
    externalTokens.refreshToken = "refreshed-token";
    readAuthFileMock.mockResolvedValue({
      OPENAI_API_KEY: null,
      tokens: {
        id_token: externalTokens.idToken,
        access_token: externalTokens.accessToken,
        refresh_token: externalTokens.refreshToken,
        account_id: externalTokens.accountId
      },
      last_refresh: new Date().toISOString()
    });

    const repo = new AccountsRepository(context);
    await repo.syncActiveAccountFromAuthFile();

    expect(writeAuthFileMock).not.toHaveBeenCalled();
    expect(JSON.parse(secrets.get(`codex.account.${storageId}`) ?? "{}")).toMatchObject({
      refreshToken: "refreshed-token",
      accountId: "acct_123"
    });
    expect((await repo.getAccount(storageId))?.isActive).toBe(true);
    expect((await repo.getAccount(storageId))?.quotaError).toBeUndefined();

    repo.dispose();
  });

  it("reads fresher Codex tokens from Aideck account storage", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const storageId = buildAccountStorageId("dev@example.com", "acct_123", undefined);
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        currentAccountId: storageId,
        accounts: [
          {
            id: storageId,
            email: "dev@example.com",
            accountName: "Dev",
            accountId: "acct_123",
            isActive: true,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );
    await context.secrets.store(`codex.account.${storageId}`, JSON.stringify(createTokens("acct_123")));

    const externalTokens = createTokens("acct_123");
    externalTokens.refreshToken = "aideck-refreshed-token";
    const aideckAccountFile = path.join(
      process.env.AIDECK_DATA_DIR as string,
      "accounts",
      "codex",
      "accounts",
      `${storageId}.json`
    );
    await fs.mkdir(path.dirname(aideckAccountFile), { recursive: true });
    await fs.writeFile(
      aideckAccountFile,
      JSON.stringify({
        id: storageId,
        email: "dev@example.com",
        tokens: {
          id_token: externalTokens.idToken,
          access_token: externalTokens.accessToken,
          refresh_token: externalTokens.refreshToken,
          account_id: externalTokens.accountId
        }
      }),
      "utf8"
    );

    const repo = new AccountsRepository(context);
    const merged = await repo.getTokens(storageId);

    expect(merged?.refreshToken).toBe("aideck-refreshed-token");
    expect(JSON.parse(secrets.get(`codex.account.${storageId}`) ?? "{}")).toMatchObject({
      refreshToken: "aideck-refreshed-token",
      accountId: "acct_123"
    });

    repo.dispose();
  });

  it("resets health evidence when a fresher shared credential replaces local tokens", async () => {
    const secrets = new Map<string, string>();
    const evidence = new Map<string, unknown>();
    const context = {
      globalStorageUri: { fsPath: tempDir },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const storageId = buildAccountStorageId("dev@example.com", "acct_123", undefined);
    const localTokens = createTokens("acct_123");
    const sharedTokens = createTokens("acct_123");
    sharedTokens.refreshToken = "shared-refresh-token";
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        accounts: [{ id: storageId, email: "dev@example.com", accountId: "acct_123", createdAt: 1, updatedAt: 1 }]
      }),
      "utf8"
    );
    await context.secrets.store(`codex.account.${storageId}`, JSON.stringify(localTokens));
    await writeAideckAccountJson(storageId, {
      id: storageId,
      email: "dev@example.com",
      account_id: "acct_123",
      tokens: {
        id_token: sharedTokens.idToken,
        access_token: sharedTokens.accessToken,
        refresh_token: sharedTokens.refreshToken,
        account_id: sharedTokens.accountId
      }
    });

    accountState.initAccountStatePersistence({
      keys: () => [...evidence.keys()],
      get: <T>(key: string) => evidence.get(key) as T | undefined,
      update: async (key: string, value: unknown) => {
        evidence.set(key, structuredClone(value));
      }
    });
    accountState.recordRenewal(storageId, sharedTokens, "unavailable");

    const repo = new AccountsRepository(context);
    expect((await repo.getTokens(storageId))?.refreshToken).toBe("shared-refresh-token");
    expect(accountState.readRenewal(storageId, sharedTokens)).toBeUndefined();

    repo.dispose();
    accountState.clearAccountStates();
  });

  it("accepts Aideck credentials whose account ID is only in mirror metadata", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const storageId = buildAccountStorageId("dev@example.com", "acct_envelope", undefined);
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        accounts: [
          {
            id: storageId,
            email: "dev@example.com",
            userId: "user_envelope",
            accountId: "acct_envelope",
            isActive: false,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );

    const externalTokens = createTokensWithEnvelopeAccountId("acct_envelope", "dev@example.com", "user_envelope");
    await writeAideckAccountJson(storageId, {
      id: storageId,
      email: "dev@example.com",
      user_id: "user_envelope",
      account_id: "acct_envelope",
      tokens: {
        id_token: externalTokens.idToken,
        access_token: externalTokens.accessToken,
        refresh_token: "aideck-refresh-token",
        account_id: "acct_envelope"
      }
    });

    const repo = new AccountsRepository(context);
    const merged = await repo.getTokens(storageId);

    expect(merged?.idToken).toBe(externalTokens.idToken);
    expect(merged?.accessToken).toBe(externalTokens.accessToken);
    expect(merged?.refreshToken).toBe("aideck-refresh-token");
    expect(merged?.accountId).toBe("acct_envelope");
    expect(JSON.parse(secrets.get(`codex.account.${storageId}`) ?? "{}")).toMatchObject({
      refreshToken: "aideck-refresh-token",
      accountId: "acct_envelope"
    });

    repo.dispose();
  });

  it("does not let the token TTL hide a mirror update from another host", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const storageId = buildAccountStorageId("dev@example.com", "acct_123", undefined);
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        accounts: [
          {
            id: storageId,
            email: "dev@example.com",
            accountId: "acct_123",
            isActive: false,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );
    const originalTokens = createTokens("acct_123");
    originalTokens.refreshToken = "original-refresh-token";
    await context.secrets.store(`codex.account.${storageId}`, JSON.stringify(originalTokens));

    const repo = new AccountsRepository(context);
    expect((await repo.getTokens(storageId))?.refreshToken).toBe("original-refresh-token");

    const externalTokens = createTokens("acct_123");
    externalTokens.refreshToken = "external-refresh-token";
    await writeAideckAccountJson(storageId, {
      id: storageId,
      email: "dev@example.com",
      account_id: "acct_123",
      tokens: {
        id_token: externalTokens.idToken,
        access_token: externalTokens.accessToken,
        refresh_token: externalTokens.refreshToken,
        account_id: externalTokens.accountId
      }
    });

    expect((await repo.getTokens(storageId))?.refreshToken).toBe("external-refresh-token");
    expect(JSON.parse(secrets.get(`codex.account.${storageId}`) ?? "{}")).toMatchObject({
      refreshToken: "external-refresh-token"
    });

    repo.dispose();
  });

  it("keeps unrelated token cache entries warm after removing one account", async () => {
    const secrets = new Map<string, string>();
    const getSecret = vi.fn(async (key: string) => secrets.get(key));
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: getSecret,
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const first = createTokens("acct_first", "first@example.com");
    const second = createTokens("acct_second", "second@example.com");
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        accounts: [
          { id: "first", email: "first@example.com", accountId: "acct_first", isActive: false, createdAt: 1, updatedAt: 1 },
          {
            id: "second",
            email: "second@example.com",
            accountId: "acct_second",
            isActive: false,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );
    await context.secrets.store("codex.account.first", JSON.stringify(first));
    await context.secrets.store("codex.account.second", JSON.stringify(second));

    const repo = new AccountsRepository(context);
    await repo.getTokens("first");
    await repo.getTokens("second");
    expect(getSecret).toHaveBeenCalledTimes(2);

    await repo.removeAccount("first");

    expect((await repo.getTokens("second"))?.accountId).toBe("acct_second");
    expect(getSecret).toHaveBeenCalledTimes(2);
    repo.dispose();
  });

  it("imports missing accounts from Aideck mirror on init", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const aideckTokens = createTokens("acct_aideck", "aideck@example.com");
    const storageId = buildAccountStorageId("aideck@example.com", "acct_aideck", undefined);
    await writeAideckAccountJson(storageId, {
      id: storageId,
      email: "aideck@example.com",
      plan_type: "plus",
      account_name: "Aideck Team",
      account_id: "acct_aideck",
      added_via: "oauth",
      tokens: {
        id_token: aideckTokens.idToken,
        access_token: aideckTokens.accessToken,
        refresh_token: "aideck-refresh-token",
        account_id: "acct_aideck"
      },
      quota: {
        hourly_percentage: 88,
        hourly_window_present: true,
        hourly_window_minutes: 300,
        weekly_percentage: 96,
        weekly_window_present: true,
        weekly_window_minutes: 10080,
        code_review_percentage: 0
      },
      tags: ["from-aideck"]
    });

    const repo = new AccountsRepository(context);
    await repo.init();

    const imported = await repo.getAccount(storageId);
    expect(imported).toMatchObject({
      id: storageId,
      email: "aideck@example.com",
      planType: "plus",
      accountName: "Aideck Team",
      accountId: "acct_aideck",
      tags: ["from-aideck"]
    });
    expect(imported?.quotaSummary?.weeklyPercentage).toBe(96);
    expect(JSON.parse(secrets.get(`codex.account.${storageId}`) ?? "{}")).toMatchObject({
      refreshToken: "aideck-refresh-token",
      accountId: "acct_aideck"
    });

    repo.dispose();
  });

  it("does not absorb an Aideck token from a different organization when accountId is shared", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const storageId = buildAccountStorageId("dev@example.com", "acct_shared", "org_team");
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        currentAccountId: storageId,
        accounts: [
          {
            id: storageId,
            email: "dev@example.com",
            userId: "user_same",
            accountId: "acct_shared",
            organizationId: "org_team",
            isActive: true,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );
    await context.secrets.store(
      `codex.account.${storageId}`,
      JSON.stringify(
        createTokens("acct_shared", "dev@example.com", { organizationId: "org_team", userId: "user_same" })
      )
    );

    const externalTokens = createTokens("acct_shared", "dev@example.com", {
      organizationId: "org_plus",
      userId: "user_same"
    });
    externalTokens.refreshToken = "wrong-org-refresh-token";
    const aideckAccountFile = path.join(
      process.env.AIDECK_DATA_DIR as string,
      "accounts",
      "codex",
      "accounts",
      `${storageId}.json`
    );
    await fs.mkdir(path.dirname(aideckAccountFile), { recursive: true });
    await fs.writeFile(
      aideckAccountFile,
      JSON.stringify({
        id: storageId,
        email: "dev@example.com",
        organization_id: "org_plus",
        user_id: "user_same",
        tokens: {
          id_token: externalTokens.idToken,
          access_token: externalTokens.accessToken,
          refresh_token: externalTokens.refreshToken,
          account_id: externalTokens.accountId
        }
      }),
      "utf8"
    );

    const repo = new AccountsRepository(context);
    const merged = await repo.getTokens(storageId);

    expect(merged?.refreshToken).toBe("refresh-token");
    expect(merged?.accessToken).not.toBe(externalTokens.accessToken);
    expect(JSON.parse(secrets.get(`codex.account.${storageId}`) ?? "{}")).toMatchObject({
      refreshToken: "refresh-token",
      accountId: "acct_shared"
    });

    repo.dispose();
  });

  it("ignores Aideck mirror tokens when mirror identity and embedded tokens disagree", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const storageId = buildAccountStorageId("dev@example.com", "acct_shared", "org_team");
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        currentAccountId: storageId,
        accounts: [
          {
            id: storageId,
            email: "dev@example.com",
            userId: "user_same",
            accountId: "acct_shared",
            organizationId: "org_team",
            isActive: true,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );

    const wrongOrgTokens = createTokens("acct_shared", "dev@example.com", {
      organizationId: "org_plus",
      userId: "user_same"
    });
    await writeAideckAccountJson(storageId, {
      id: storageId,
      email: "dev@example.com",
      user_id: "user_same",
      account_id: "acct_shared",
      organization_id: "org_team",
      tokens: {
        id_token: wrongOrgTokens.idToken,
        access_token: wrongOrgTokens.accessToken,
        refresh_token: "wrong-org-refresh-token",
        account_id: wrongOrgTokens.accountId
      }
    });

    const repo = new AccountsRepository(context);
    const merged = await repo.getTokens(storageId);

    expect(merged).toBeUndefined();
    expect(secrets.get(`codex.account.${storageId}`)).toBeUndefined();

    repo.dispose();
  });

  it("does not overwrite existing VS Code accounts from Aideck mirror on init", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const storageId = buildAccountStorageId("dev@example.com", "acct_123", undefined);
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        accounts: [
          {
            id: storageId,
            email: "dev@example.com",
            accountName: "VS Code Source",
            accountId: "acct_123",
            planType: "team",
            isActive: false,
            createdAt: 1,
            updatedAt: 2
          }
        ]
      }),
      "utf8"
    );
    await context.secrets.store(`codex.account.${storageId}`, JSON.stringify(createTokens("acct_123")));
    const aideckTokens = createTokens("acct_123", "dev@example.com");
    await writeAideckAccountJson(storageId, {
      id: storageId,
      email: "dev@example.com",
      plan_type: "plus",
      account_name: "Stale Aideck Source",
      account_id: "acct_123",
      tokens: {
        id_token: aideckTokens.idToken,
        access_token: aideckTokens.accessToken,
        refresh_token: "stale-aideck-refresh",
        account_id: "acct_123"
      }
    });

    const repo = new AccountsRepository(context);
    await repo.init();

    const account = await repo.getAccount(storageId);
    expect(account?.accountName).toBe("VS Code Source");
    expect(account?.planType).toBe("business");

    repo.dispose();
  });

  it("removes Aideck mirror data so deleted accounts are not re-imported on next init", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const aideckTokens = createTokens("acct_aideck", "aideck@example.com");
    const storageId = buildAccountStorageId("aideck@example.com", "acct_aideck", undefined);
    await writeAideckAccountJson(storageId, {
      id: storageId,
      email: "aideck@example.com",
      account_id: "acct_aideck",
      tokens: {
        id_token: aideckTokens.idToken,
        access_token: aideckTokens.accessToken,
        refresh_token: "aideck-refresh-token",
        account_id: "acct_aideck"
      }
    });
    await fs.writeFile(
      path.join(process.env.AIDECK_DATA_DIR as string, "accounts", "codex", "current.json"),
      JSON.stringify({
        id: storageId,
        updated_at: Date.now()
      }),
      "utf8"
    );

    const repo = new AccountsRepository(context);
    await repo.init();
    await repo.removeAccount(storageId);
    repo.dispose();

    const accountFile = path.join(
      process.env.AIDECK_DATA_DIR as string,
      "accounts",
      "codex",
      "accounts",
      `${storageId}.json`
    );
    await expect(fs.readFile(accountFile, "utf8")).rejects.toThrow();
    await mirrorAideckCodexAccount(
      {
        id: storageId,
        email: "aideck@example.com",
        accountId: "acct_aideck",
        isActive: false,
        createdAt: 1,
        updatedAt: Date.now()
      },
      aideckTokens
    );
    await expect(fs.readFile(accountFile, "utf8")).rejects.toThrow();

    const aideckIndex = JSON.parse(
      await fs.readFile(
        path.join(process.env.AIDECK_DATA_DIR as string, "accounts", "codex", "accounts-index.json"),
        "utf8"
      )
    );
    expect(aideckIndex.accounts).not.toContainEqual(expect.objectContaining({ id: storageId }));

    await expect(
      fs.readFile(path.join(process.env.AIDECK_DATA_DIR as string, "accounts", "codex", "current.json"), "utf8")
    ).rejects.toThrow();

    const reloaded = new AccountsRepository(context);
    await reloaded.init();

    expect(await reloaded.getAccount(storageId)).toBeUndefined();

    await reloaded.upsertFromTokens(aideckTokens);
    await expect(fs.readFile(accountFile, "utf8")).resolves.toContain("aideck@example.com");

    reloaded.dispose();
  });

  it("does not replace a valid stored access token with an expired Aideck token", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const storageId = buildAccountStorageId("dev@example.com", "acct_123", undefined);
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        currentAccountId: storageId,
        accounts: [
          {
            id: storageId,
            email: "dev@example.com",
            accountName: "Dev",
            accountId: "acct_123",
            isActive: true,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );
    const storedTokens = createTokens("acct_123");
    await context.secrets.store(`codex.account.${storageId}`, JSON.stringify(storedTokens));

    const expiredAideckTokens = createTokens("acct_123");
    expiredAideckTokens.accessToken = createJwt({
      exp: 1,
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct_123"
      }
    });
    expiredAideckTokens.refreshToken = "expired-aideck-refresh";
    const aideckAccountFile = path.join(
      process.env.AIDECK_DATA_DIR as string,
      "accounts",
      "codex",
      "accounts",
      `${storageId}.json`
    );
    await fs.mkdir(path.dirname(aideckAccountFile), { recursive: true });
    await fs.writeFile(
      aideckAccountFile,
      JSON.stringify({
        id: storageId,
        email: "dev@example.com",
        tokens: {
          id_token: expiredAideckTokens.idToken,
          access_token: expiredAideckTokens.accessToken,
          refresh_token: expiredAideckTokens.refreshToken,
          account_id: expiredAideckTokens.accountId
        }
      }),
      "utf8"
    );

    const repo = new AccountsRepository(context);
    const merged = await repo.getTokens(storageId);

    expect(merged?.accessToken).toBe(storedTokens.accessToken);
    expect(merged?.refreshToken).toBe("refresh-token");

    repo.dispose();
  });

  it("mirrors refreshed tokens and quota to Aideck account storage", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const storageId = buildAccountStorageId("dev@example.com", "acct_123", undefined);
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        currentAccountId: storageId,
        accounts: [
          {
            id: storageId,
            email: "dev@example.com",
            accountName: "Dev",
            accountId: "acct_123",
            planType: "plus",
            isActive: true,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );

    const repo = new AccountsRepository(context);
    const updatedTokens = createTokens("acct_123");
    updatedTokens.refreshToken = "shared-refresh-token";

    await repo.updateQuota(
      storageId,
      {
        hourlyPercentage: 91,
        hourlyResetTime: 1_800_000_000,
        hourlyWindowMinutes: 300,
        hourlyWindowPresent: true,
        weeklyPercentage: 64,
        weeklyResetTime: 1_800_100_000,
        weeklyWindowMinutes: 10080,
        weeklyWindowPresent: true,
        codeReviewPercentage: 64,
        codeReviewWindowPresent: false
      },
      undefined,
      updatedTokens,
      undefined,
      "1800000000"
    );

    const aideckAccountFile = path.join(
      process.env.AIDECK_DATA_DIR as string,
      "accounts",
      "codex",
      "accounts",
      `${storageId}.json`
    );
    const aideckAccount = JSON.parse(await fs.readFile(aideckAccountFile, "utf8"));
    expect(aideckAccount.tokens.refresh_token).toBe("shared-refresh-token");
    expect(aideckAccount.quota.hourly_percentage).toBe(91);
    expect(aideckAccount.quota.weekly_percentage).toBe(64);
    expect(aideckAccount.plan_type).toBe("plus");
    expect(aideckAccount.subscription_active_until).toBe("1800000000");

    const aideckCurrent = JSON.parse(
      await fs.readFile(path.join(process.env.AIDECK_DATA_DIR as string, "accounts", "codex", "current.json"), "utf8")
    );
    expect(aideckCurrent.id).toBe(storageId);

    const aideckIndex = JSON.parse(
      await fs.readFile(
        path.join(process.env.AIDECK_DATA_DIR as string, "accounts", "codex", "accounts-index.json"),
        "utf8"
      )
    );
    expect(aideckIndex.accounts).toContainEqual(expect.objectContaining({ id: storageId, has_quota: true }));

    repo.dispose();
  });

  it("uses private permissions for Aideck mirror directories and files", async () => {
    const storageId = buildAccountStorageId("private@example.com", "acct_private", undefined);
    await mirrorAideckCodexAccount(
      {
        id: storageId,
        email: "private@example.com",
        accountId: "acct_private",
        isActive: false,
        createdAt: 1,
        updatedAt: 1
      },
      createTokens("acct_private", "private@example.com")
    );

    const root = path.join(process.env.AIDECK_DATA_DIR as string, "accounts", "codex");
    const accountFile = path.join(root, "accounts", `${storageId}.json`);
    const indexFile = path.join(root, "accounts-index.json");
    expect((await fs.stat(root)).isDirectory()).toBe(true);
    expect((await fs.stat(accountFile)).isFile()).toBe(true);
    expect((await fs.stat(indexFile)).isFile()).toBe(true);
    if (process.platform !== "win32") {
      expect((await fs.stat(root)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(accountFile)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(indexFile)).mode & 0o777).toBe(0o600);
    }
  });

  it("does not overwrite an unsupported encrypted Aideck mirror", async () => {
    const storageId = buildAccountStorageId("encrypted@example.com", "acct_encrypted", undefined);
    const accountFile = path.join(
      process.env.AIDECK_DATA_DIR as string,
      "accounts",
      "codex",
      "accounts",
      `${storageId}.json`
    );
    await fs.mkdir(path.dirname(accountFile), { recursive: true });
    const protectedContents = JSON.stringify({ algorithm: "aes-gcm", ciphertext: "opaque" });
    await fs.writeFile(accountFile, protectedContents, "utf8");

    await mirrorAideckCodexAccount(
      {
        id: storageId,
        email: "encrypted@example.com",
        accountId: "acct_encrypted",
        isActive: false,
        createdAt: 1,
        updatedAt: 1
      },
      createTokens("acct_encrypted", "encrypted@example.com")
    );

    await expect(fs.readFile(accountFile, "utf8")).resolves.toBe(protectedContents);
  });

  it("preserves Aideck workspace metadata while replacing an older quota snapshot", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const storageId = buildAccountStorageId("dev@example.com", "acct_123", "org_team");
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        currentAccountId: storageId,
        accounts: [
          {
            id: storageId,
            email: "dev@example.com",
            userId: "user_same",
            accountId: "acct_123",
            organizationId: "org_team",
            accountName: "VS Code Personal",
            accountStructure: "personal",
            planType: "plus",
            isActive: true,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );
    await writeAideckAccountJson(storageId, {
      id: storageId,
      email: "dev@example.com",
      user_id: "user_same",
      account_id: "acct_123",
      organization_id: "org_team",
      plan_type: "team",
      subscription_active_until: "1900000000",
      account_name: "Aideck Team Workspace",
      account_structure: "organization",
      quota: {
        hourly_percentage: 12,
        weekly_percentage: 34,
        code_review_percentage: 0,
        updated_at: 123
      },
      tokens: {
        id_token: createTokens("acct_123", "dev@example.com", { organizationId: "org_team", userId: "user_same" })
          .idToken,
        access_token: createTokens("acct_123", "dev@example.com", { organizationId: "org_team", userId: "user_same" })
          .accessToken,
        refresh_token: "old-aideck-refresh",
        account_id: "acct_123"
      }
    });

    const repo = new AccountsRepository(context);
    const updatedTokens = createTokens("acct_123", "dev@example.com", {
      organizationId: "org_team",
      userId: "user_same"
    });
    updatedTokens.refreshToken = "shared-refresh-token";

    await repo.updateQuota(
      storageId,
      {
        hourlyPercentage: 91,
        hourlyResetTime: 1_800_000_000,
        hourlyWindowMinutes: 300,
        hourlyWindowPresent: true,
        weeklyPercentage: 64,
        weeklyResetTime: 1_800_100_000,
        weeklyWindowMinutes: 10080,
        weeklyWindowPresent: true,
        codeReviewPercentage: 64,
        codeReviewWindowPresent: false
      },
      undefined,
      updatedTokens,
      undefined,
      "1800000000"
    );

    const aideckAccountFile = path.join(
      process.env.AIDECK_DATA_DIR as string,
      "accounts",
      "codex",
      "accounts",
      `${storageId}.json`
    );
    const aideckAccount = JSON.parse(await fs.readFile(aideckAccountFile, "utf8"));
    expect(aideckAccount.tokens.refresh_token).toBe("shared-refresh-token");
    expect(aideckAccount.plan_type).toBe("business");
    expect(aideckAccount.subscription_active_until).toBe("1900000000");
    expect(aideckAccount.account_name).toBe("Aideck Team Workspace");
    expect(aideckAccount.account_structure).toBe("organization");
    expect(aideckAccount.quota.hourly_percentage).toBe(91);
    expect(aideckAccount.quota.weekly_percentage).toBe(64);

    repo.dispose();
  });

  it("does not overwrite Aideck mirror tokens when supplied tokens do not match account identity", async () => {
    const storageId = buildAccountStorageId("dev@example.com", "acct_123", "org_team");
    const existingTokens = createTokens("acct_123", "dev@example.com", {
      organizationId: "org_team",
      userId: "user_same"
    });
    await writeAideckAccountJson(storageId, {
      id: storageId,
      email: "dev@example.com",
      user_id: "user_same",
      account_id: "acct_123",
      organization_id: "org_team",
      tokens: {
        id_token: existingTokens.idToken,
        access_token: existingTokens.accessToken,
        refresh_token: existingTokens.refreshToken,
        account_id: existingTokens.accountId
      }
    });

    await mirrorAideckCodexAccount(
      {
        id: storageId,
        email: "dev@example.com",
        userId: "user_same",
        accountId: "acct_123",
        organizationId: "org_team",
        isActive: false,
        createdAt: 1,
        updatedAt: 1
      },
      createTokens("acct_123", "dev@example.com", {
        organizationId: "org_plus",
        userId: "user_same"
      })
    );

    const aideckAccountFile = path.join(
      process.env.AIDECK_DATA_DIR as string,
      "accounts",
      "codex",
      "accounts",
      `${storageId}.json`
    );
    const aideckAccount = JSON.parse(await fs.readFile(aideckAccountFile, "utf8"));
    expect(aideckAccount.tokens.id_token).toBe(existingTokens.idToken);
    expect(aideckAccount.tokens.access_token).toBe(existingTokens.accessToken);
    expect(aideckAccount.tokens.refresh_token).toBe(existingTokens.refreshToken);
  });

  it("repairs status visibility when force-activating an OAuth account", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const activeId = buildAccountStorageId("oauth@example.com", "acct_oauth", undefined);
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        currentAccountId: activeId,
        accounts: [
          {
            id: activeId,
            email: "oauth@example.com",
            accountId: "acct_oauth",
            isActive: true,
            showInStatusBar: false,
            createdAt: 1,
            updatedAt: 1
          },
          {
            id: "extra-visible",
            email: "extra@example.com",
            isActive: false,
            showInStatusBar: true,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );

    const repo = new AccountsRepository(context);
    const imported = await repo.upsertFromTokens(createTokens("acct_new", "new@example.com"), true);
    const accounts = await repo.listAccounts();

    expect(imported.isActive).toBe(true);
    expect(accounts.find((account) => account.id === imported.id)?.showInStatusBar).toBe(false);
    expect(accounts.find((account) => account.id === activeId)?.showInStatusBar).toBe(true);

    repo.dispose();
  });

  it("keeps reset credits expiry when snapshot refresh still has available credits but no expiry", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        accounts: [
          {
            id: "account-1",
            email: "dev@example.com",
            isActive: false,
            createdAt: 1,
            updatedAt: 1,
            quotaSummary: {
              hourlyPercentage: 90,
              hourlyWindowPresent: true,
              weeklyPercentage: 95,
              weeklyWindowPresent: true,
              codeReviewPercentage: 0,
              resetCreditsAvailable: 1,
              resetCreditsNextExpiresAt: 1_785_109_796
            }
          }
        ]
      }),
      "utf8"
    );

    const repo = new AccountsRepository(context);
    await repo.updateResetCreditsSnapshot("account-1", 1, undefined);

    expect((await repo.getAccount("account-1"))?.quotaSummary?.resetCreditsNextExpiresAt).toBe(1_785_109_796);

    await repo.updateResetCreditsSnapshot("account-1", 0, undefined);

    expect((await repo.getAccount("account-1"))?.quotaSummary?.resetCreditsNextExpiresAt).toBeUndefined();

    repo.dispose();
  });

  it("quarantines a pool account before a local inbox credential replacement reaches the network", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    const repo = new AccountsRepository(context);
    const originalTokens = createTokens("acct_123", "dev@example.com");
    const original = await repo.upsertFromTokens(originalTokens);
    await repo.setBalancePoolMembership(original.id, true);

    let releaseProfileFetch: (() => void) | undefined;
    fetchRemoteAccountProfileMock.mockReset().mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          releaseProfileFetch = () => resolve(undefined);
        })
    );
    const replacementTokens = {
      ...originalTokens,
      refreshToken: "replacement-refresh-token"
    };
    const importing = repo.importSharedAccountsForLocalInbox({
      email: "dev@example.com",
      account_id: "acct_123",
      tokens: {
        id_token: replacementTokens.idToken,
        access_token: replacementTokens.accessToken,
        refresh_token: replacementTokens.refreshToken,
        account_id: "acct_123"
      }
    });

    await vi.waitFor(() => expect(fetchRemoteAccountProfileMock).toHaveBeenCalledOnce());
    expect((await repo.getAccount(original.id))?.balancePoolEnabled).toBe(false);
    const persisted = JSON.parse(await fs.readFile(path.join(tempDir, "accounts-index.json"), "utf8")) as {
      accounts: Array<{ id: string; balancePoolEnabled?: boolean }>;
    };
    expect(persisted.accounts.find((account) => account.id === original.id)?.balancePoolEnabled).toBe(false);

    releaseProfileFetch?.();
    await expect(importing).resolves.toMatchObject([{ id: original.id, balancePoolEnabled: false }]);
    repo.dispose();
  });

  it("retains measurements across two writers, a quota rollover and a restart", async () => {
    const context = {
      globalStorageUri: { fsPath: tempDir },
      secrets: { get: vi.fn(), store: vi.fn(), delete: vi.fn() }
    } as unknown as vscode.ExtensionContext;
    const quota = {
      hourlyWindowPresent: true, hourlyWindowMinutes: 300, hourlyResetTime: Math.floor(Date.now() / 1000) + 900,
      hourlyPercentage: 90, weeklyPercentage: 100, codeReviewPercentage: 100
    };
    await fs.writeFile(path.join(tempDir, "accounts-index.json"), JSON.stringify({
      accounts: [{ id: "test", email: "test@example.com", createdAt: 1, updatedAt: 1, isActive: false, quotaSummary: quota }]
    }));
    const first = new AccountsRepository(context);
    const second = new AccountsRepository(context);
    const snapshot = { current: 0, max: 7, totalTokens: 500, totalDurationMs: 5000 };
    const activity = { accountId: "test", active: false, durationMs: 5000 };
    try {
      await Promise.all([first.listAccounts(), second.listAccounts()]);
      await Promise.all([
        first.recordAccountActivity({ ...activity, sessionId: "s1", tokens: 500 }, snapshot),
        second.recordAccountActivity({ ...activity, sessionId: "s2", tokens: 300 }, snapshot)
      ]);
      await first.updateQuota("test", { ...quota, hourlyResetTime: quota.hourlyResetTime + 18_000 });
      await first.recordAccountActivity({ ...activity, sessionId: "s3", active: true }, { ...snapshot, current: 1 });
    } finally {
      first.dispose();
      second.dispose();
    }
    const reopened = new AccountsRepository(context);
    try {
      const account = await reopened.getAccount("test");
      expect(resolveAccountConcurrencySnapshot(account!)).toMatchObject({
        max: 2, totalTokens: 800, totalDurationMs: 10_000, averageTokenRate: 80,
        maxConcurrencySource: { period: "current", windowMinutes: 60 }
      });
    } finally {
      reopened.dispose();
    }
  });

  it("merges concurrent writes from two extension hosts instead of overwriting unrelated fields", async () => {
    const secrets = new Map<string, string>();
    const createContext = () =>
      ({
        globalStorageUri: {
          fsPath: tempDir
        },
        secrets: {
          get: vi.fn(async (key: string) => secrets.get(key)),
          store: vi.fn(async (key: string, value: string) => {
            secrets.set(key, value);
          }),
          delete: vi.fn(async (key: string) => {
            secrets.delete(key);
          })
        }
      }) as unknown as vscode.ExtensionContext;
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        accounts: [
          {
            id: "account-1",
            email: "dev@example.com",
            tags: ["base"],
            balancePoolEnabled: false,
            isActive: false,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );

    const firstHost = new AccountsRepository(createContext());
    const secondHost = new AccountsRepository(createContext());
    await Promise.all([firstHost.listAccounts(), secondHost.listAccounts()]);
    await Promise.all([
      firstHost.setBalancePoolMembership("account-1", true),
      secondHost.setAccountTags("account-1", ["ops"])
    ]);

    await vi.waitFor(
      async () => {
        const index = JSON.parse(await fs.readFile(path.join(tempDir, "accounts-index.json"), "utf8"));
        expect(index.accounts[0]).toMatchObject({
          id: "account-1",
          balancePoolEnabled: true,
          tags: ["ops"]
        });
      },
      { timeout: 3_000, interval: 25 }
    );

    firstHost.dispose();
    secondHost.dispose();
  });

  it("hides accounts by removing them from the seamless pool and preserves their group when unhidden", async () => {
    const secrets = new Map<string, string>();
    const context = {
      globalStorageUri: {
        fsPath: tempDir
      },
      secrets: {
        get: vi.fn(async (key: string) => secrets.get(key)),
        store: vi.fn(async (key: string, value: string) => {
          secrets.set(key, value);
        }),
        delete: vi.fn(async (key: string) => {
          secrets.delete(key);
        })
      }
    } as unknown as vscode.ExtensionContext;
    await fs.writeFile(
      path.join(tempDir, "accounts-index.json"),
      JSON.stringify({
        accounts: [
          {
            id: "account-1",
            email: "dev@example.com",
            isActive: false,
            balancePoolEnabled: true,
            createdAt: 1,
            updatedAt: 1
          },
          {
            id: "account-2",
            email: "other@example.com",
            isActive: true,
            balancePoolEnabled: true,
            createdAt: 1,
            updatedAt: 1
          }
        ]
      }),
      "utf8"
    );

    const repo = new AccountsRepository(context);
    await repo.setAccountGroup(["account-1"], "B");
    await repo.hideAccounts(["account-1"]);

    expect(await repo.getAccount("account-1")).toMatchObject({
      isHidden: true,
      balancePoolEnabled: false,
      accountGroup: "B"
    });
    await expect(repo.switchAccount("account-1")).rejects.toThrow("Hidden accounts cannot be activated");
    expect((await repo.setBalancePoolMembership("account-1", true)).balancePoolEnabled).toBe(false);

    await repo.unhideAccounts(["account-1"]);

    expect(await repo.getAccount("account-1")).toMatchObject({
      isHidden: false,
      balancePoolEnabled: true,
      accountGroup: "B"
    });

    await repo.hideAccounts(["account-1"]);
    await repo.unhideAccounts(["account-1"], { clearAccountGroup: true });

    expect(await repo.getAccount("account-1")).toMatchObject({
      isHidden: false,
      balancePoolEnabled: true
    });
    expect((await repo.getAccount("account-1"))?.accountGroup).toBeUndefined();
    repo.dispose();
  });
});
