import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACCOUNT_USAGE_STATE_SCHEMA,
  createEmptyAccountUsageState,
  getAccountUsageStatePath,
  readAccountUsageState,
  recordReceivedAccountUsage,
  resolveReceivedAccountLifetimeUsage,
  type AccountUsageSource,
  writeAccountUsageState
} from "../src/sharing/accountUsage";
import type { CodexQuotaSummary } from "../src/core/types";
import type { DashboardAccountTokenUsageViewModel } from "../src/domain/dashboard/types";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("shared account usage state", () => {
  it("restores the latest legacy period and accumulates disjoint periods across a restart", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-shared-usage-history-"));
    directories.push(root);
    const resetAt = 1_800_000_000;
    const week = 7 * 24 * 60 * 60;
    const totals = (totalTokens: number) => ({
      inputTokens: totalTokens,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens
    });
    const entry = (
      totalTokens: number,
      periodEnd: number,
      observedAt: number,
      window: DashboardAccountTokenUsageViewModel["window"] = "weekly"
    ) => ({
      accountId: "shared",
      tokenUsage: {
        ...totals(totalTokens),
        status: "tracking" as const,
        resetAt: periodEnd,
        calculatedAt: observedAt * 1_000,
        window,
        byModel: [{ ...totals(totalTokens), model: "model-a" }]
      },
      lifetimeTokenUsage: { ...totals(9_488_380), byModel: [], windowCount: 3 }
    });
    const original = entry(28_016_936, resetAt, resetAt - 1_000);
    const quotaByAccount = new Map<string, CodexQuotaSummary>([["shared", {
      hourlyWindowPresent: true,
      hourlyWindowMinutes: 300,
      weeklyWindowPresent: true,
      weeklyWindowMinutes: week / 60
    } as CodexQuotaSummary]]);
    let source: AccountUsageSource = {
      syncId: "sync",
      sourceUserId: "peer",
      revision: 1,
      receivedAt: 1,
      accounts: [original]
    };
    const total = () => resolveReceivedAccountLifetimeUsage(source, original.accountId, source.accounts[0]);
    const update = (account: typeof original) => {
      const accounts = [account];
      source = {
        ...source,
        revision: source.revision + 1,
        accounts,
        usageHistory: recordReceivedAccountUsage(source, accounts, quotaByAccount)
      };
    };

    expect(total()).toMatchObject({ totalTokens: 28_016_936, windowCount: 1 });
    update(entry(29_000_000, resetAt + 12, resetAt - 100));
    update(entry(28_500_000, resetAt + 16, resetAt - 50));
    expect(total()).toMatchObject({ totalTokens: 29_000_000, windowCount: 1 });

    await writeAccountUsageState(root, { ...createEmptyAccountUsageState(), sources: [source] });
    source = (await readAccountUsageState(root)).sources[0]!;
    update(entry(4_000_000, resetAt + week, resetAt + 3_600));
    update(entry(3_000_000, resetAt + 5 * 3_600, resetAt + 3_700, "hourly"));
    expect(total()).toMatchObject({
      totalTokens: 33_000_000,
      windowCount: 2,
      byModel: [{ model: "model-a", totalTokens: 33_000_000 }]
    });

    const complete = {
      ...original,
      lifetimeTokenUsage: { ...totals(42_000_000), byModel: [], windowCount: 5 }
    };
    update(complete);
    expect(total()).toMatchObject({ totalTokens: 42_000_000, windowCount: 5 });
  });

  it("writes an isolated private cache without changing sharing state", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-shared-usage-"));
    directories.push(root);
    const sharingPath = path.join(root, "sharing-local-state-v1.json");
    const sharingState = '{"version":1,"state":{"credentialSyncs":[{"syncId":"sync-existing"}]}}\n';
    await writeFile(sharingPath, sharingState, { encoding: "utf8", mode: 0o600 });

    await writeAccountUsageState(root, {
      schema: ACCOUNT_USAGE_STATE_SCHEMA,
      pendingRequests: [
        {
          requestId: "usage-request",
          syncId: "sync-existing",
          createdAt: 100,
          expiresAt: 200
        }
      ],
      sources: [
        {
          syncId: "sync-existing",
          sourceUserId: "rw_follower_1234567890",
          sourceDisplayName: "U280",
          revision: 3,
          calculatedAt: 150,
          receivedAt: 160,
          accounts: [{ accountId: "account-existing" }]
        }
      ]
    });

    expect(await readFile(sharingPath, "utf8")).toBe(sharingState);
    await expect(readAccountUsageState(root)).resolves.toMatchObject({
      schema: ACCOUNT_USAGE_STATE_SCHEMA,
      pendingRequests: [{ requestId: "usage-request", syncId: "sync-existing" }],
      sources: [{ syncId: "sync-existing", sourceUserId: "rw_follower_1234567890" }]
    });
    const usageStateStat = await stat(getAccountUsageStatePath(root));
    expect(usageStateStat.isFile()).toBe(true);
    if (process.platform !== "win32") {
      expect(usageStateStat.mode & 0o777).toBe(0o600);
    }
  });

  it("ignores malformed persisted state instead of exposing it to the dashboard", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-shared-usage-invalid-"));
    directories.push(root);
    await writeFile(
      getAccountUsageStatePath(root),
      JSON.stringify({
        schema: "unexpected",
        pendingRequests: [{ requestId: 12 }],
        sources: [{ syncId: "sync", accounts: [null] }]
      })
    );

    await expect(readAccountUsageState(root)).resolves.toEqual(createEmptyAccountUsageState());
  });
});
