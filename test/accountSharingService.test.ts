import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

const { fetchWithTimeoutMock } = vi.hoisted(() => ({
  fetchWithTimeoutMock: vi.fn()
}));

vi.mock("../src/utils/network", async () => {
  const actual = await vi.importActual<typeof import("../src/utils/network")>("../src/utils/network");
  return {
    ...actual,
    fetchWithTimeout: (input: string | URL | Request, init?: RequestInit, ...options: unknown[]) => {
      if (String(input).endsWith("/v1/sharing/me") && !new Headers(init?.headers).has("authorization")) {
        return Promise.resolve(Response.json({ error: "sharing relay authentication is invalid" }, { status: 401 }));
      }
      return fetchWithTimeoutMock(input, init, ...options);
    }
  };
});

vi.mock("../src/auth/tokenRefreshCoordinator", () => ({
  ensureFreshAccountTokens: vi.fn(
    async (_repo: unknown, _accountId: string, options: { fallbackTokens?: unknown }) => options.fallbackTokens
  )
}));

import { AccountSharingService } from "../src/sharing/accountSharingService";
import { followerHome } from "../src/codex/followerHome";
import { LocalUsageAnalyticsService, scanLocalUsageAndAccountTokenUsage } from "../src/services/localUsageAnalytics";
import { encryptSharingPayload, type SharingKeyMaterial } from "../src/sharing/crypto";
import { ACCOUNT_USAGE_PACKAGE_SCHEMA } from "../src/sharing/types";
import type { CodexAccountRecord, SharedCodexAccountJson } from "../src/core/types";
import type { AccountUsageReadRequest, CredentialSyncRecord, SharingLease, SharingPeer, SharingTransfer } from "../src/sharing/types";
import { createSharingRelay } from "../integrations/manager-gateway/src/sharing-relay.mjs";
import { createGatewayServer, listen } from "../integrations/manager-gateway/src/server.mjs";

const directories: string[] = [];

afterEach(async () => {
  fetchWithTimeoutMock.mockReset();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("AccountSharingService local identity state", () => {
  it("keeps the existing registration when the VS Code setting switches to a migrated Relay", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "codex-sharing-migration-"));
    directories.push(directory);
    const stateName = "sharing-relay-v1.json";
    const oldState = path.join(directory, "gateway");
    const newState = path.join(directory, "standalone");
    const servers: Array<ReturnType<typeof createGatewayServer>> = [];
    const start = async (stateDir: string, bootstrapToken: string, sharingOnly: boolean) => {
      const sharingRelay = createSharingRelay({ stateDir, bootstrapToken });
      await sharingRelay.init();
      const server = createGatewayServer({
        config: { server: { host: "127.0.0.1" } },
        sharingRelay,
        sharingOnly
      });
      const address = await listen(server, "127.0.0.1", 0);
      servers.push(server);
      return `http://127.0.0.1:${address.port}`;
    };

    let now = 1000;
    let bootstrapToken = "old-test-enrollment";
    let relayUrl = await start(oldState, bootstrapToken, false);
    const getConfiguration = vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: (name: string, fallback: unknown) => name === "sharingRelayUrl" ? relayUrl : fallback
    } as vscode.WorkspaceConfiguration);
    const service = new AccountSharingService({
      globalStorageUri: { fsPath: path.join(directory, "device") },
      globalState: { get: vi.fn(), update: vi.fn() },
      secrets: { delete: vi.fn() }
    } as never, {
      listAccounts: vi.fn(async () => []),
      onDidChangeAccounts: vi.fn(() => ({ dispose: vi.fn() }))
    } as never, vi.fn(), { now: () => now, bootstrapToken: () => bootstrapToken });

    try {
      fetchWithTimeoutMock.mockImplementation((input: string | URL, init: RequestInit) => fetch(input, init));
      await service.initialize();
      await service.poll();
      const userId = service.getProfile().userId;
      expect(service.getDashboardView().lastSyncError).toBeUndefined();
      expect(fetchWithTimeoutMock.mock.calls.some(([url]) => String(url).endsWith("/register"))).toBe(true);

      const original = servers.shift()!;
      await new Promise<void>((resolve) => {
        original.close(() => resolve());
        original.closeAllConnections();
      });
      await mkdir(newState);
      await copyFile(path.join(oldState, stateName), path.join(newState, stateName));
      relayUrl = await start(newState, "new-test-enrollment", true);
      bootstrapToken = "";
      now += 6 * 60_000;
      fetchWithTimeoutMock.mockClear();
      await service.poll();

      expect(service.getDashboardView()).toMatchObject({ userId, lastSyncAt: now, lastSyncError: undefined });
      const destinations = fetchWithTimeoutMock.mock.calls.map(([url]) => String(url));
      expect(destinations).toContain(`${relayUrl}/v1/sharing/me`);
      expect(destinations).toContain(`${relayUrl}/v1/sharing/credential-syncs/inbox`);
      expect(destinations.every((url) => url.startsWith(relayUrl + "/") && !url.endsWith("/register"))).toBe(true);
    } finally {
      service.dispose();
      getConfiguration.mockRestore();
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })));
    }
  });

  it("isolates identities per extension host and recovers expired owner metadata", async () => {
    const firstDirectory = await mkdtemp(path.join(tmpdir(), "codex-sharing-host-a-"));
    const secondDirectory = await mkdtemp(path.join(tmpdir(), "codex-sharing-host-b-"));
    directories.push(firstDirectory, secondDirectory);

    const expiredAccount: CodexAccountRecord = {
      id: "account-expired",
      email: "expired@example.invalid",
      isActive: false,
      isHidden: true,
      balancePoolEnabled: false,
      createdAt: 1,
      updatedAt: 1,
      sharing: {
        leaseId: "lease-expired",
        transferId: "transfer-expired",
        direction: "outgoing",
        state: "shared",
        peerUserId: "rw_peer_1234567890",
        expiresAt: 100,
        sharedAt: 1
      }
    };
    const createRepository = () => ({
      listAccounts: vi.fn(async () => [expiredAccount]),
      onDidChangeAccounts: vi.fn(() => ({ dispose: vi.fn() })),
      setAccountSharingInfo: vi.fn(async () => expiredAccount),
      unhideAccounts: vi.fn(async () => [expiredAccount]),
      removeFromBalancePool: vi.fn(async () => [expiredAccount])
    });
    const createContext = (directory: string) => ({
      globalStorageUri: { fsPath: directory },
      globalState: { get: vi.fn(), update: vi.fn(async () => undefined) },
      secrets: { delete: vi.fn(async () => undefined) }
    });

    const firstRepository = createRepository();
    const secondRepository = createRepository();
    const first = new AccountSharingService(createContext(firstDirectory) as never, firstRepository as never, vi.fn(), {
      now: () => 200
    });
    const second = new AccountSharingService(
      createContext(secondDirectory) as never,
      secondRepository as never,
      vi.fn(),
      {
        now: () => 200
      }
    );

    await first.initialize();
    await second.initialize();

    expect(first.getProfile().userId).not.toBe(second.getProfile().userId);
    expect(firstRepository.setAccountSharingInfo).toHaveBeenCalledWith("account-expired", undefined);
    expect(firstRepository.unhideAccounts).toHaveBeenCalledWith(["account-expired"]);
    expect(firstRepository.removeFromBalancePool).toHaveBeenCalledWith(["account-expired"]);

    const localState = JSON.parse(await readFile(path.join(firstDirectory, "sharing-local-state-v1.json"), "utf8")) as {
      version: number;
      keys: Record<string, string>;
      state: { profile: { userId: string } };
    };
    expect(localState.version).toBe(1);
    expect(localState.state.profile.userId).toBe(first.getProfile().userId);
    if (process.platform !== "win32") {
      expect(
        (await stat(path.join(firstDirectory, "sharing-local-state-v1.json")).then((item) => item.mode)) & 0o777
      ).toBe(0o600);
    }
  });

  it("repairs owner metadata after a terminal return outlives the sent-transfer listing", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "codex-sharing-owner-repair-"));
    directories.push(directory);

    const accountId = "account-owner-repair";
    const leaseId = "lease-owner-repair";
    const account: CodexAccountRecord = {
      id: accountId,
      email: "owner-repair@example.invalid",
      isActive: false,
      isHidden: true,
      balancePoolEnabled: false,
      createdAt: 1,
      updatedAt: 1,
      sharing: {
        leaseId,
        transferId: "transfer-owner-repair",
        direction: "outgoing",
        state: "shared",
        peerUserId: "rw_peer_1234567890",
        expiresAt: 10_000,
        sharedAt: 1
      }
    };
    const repo = {
      listAccounts: vi.fn(async () => [account]),
      onDidChangeAccounts: vi.fn(() => ({ dispose: vi.fn() })),
      getAccount: vi.fn(async (id: string) => (id === accountId ? account : undefined)),
      setAccountSharingInfo: vi.fn(async (_id: string, sharing: CodexAccountRecord["sharing"]) => {
        account.sharing = sharing;
        return account;
      }),
      unhideAccounts: vi.fn(async () => {
        account.isHidden = false;
        return [account];
      }),
      setBalancePoolMembership: vi.fn(async (_id: string, enabled: boolean) => {
        account.balancePoolEnabled = enabled;
        return account;
      })
    };
    const context = {
      globalStorageUri: { fsPath: directory },
      globalState: { get: vi.fn(), update: vi.fn(async () => undefined) },
      secrets: { delete: vi.fn(async () => undefined) }
    };
    const service = new AccountSharingService(context as never, repo as never, vi.fn(), {
      now: () => 100,
      relayUrl: () => "https://relay.example.invalid"
    });
    await service.initialize();

    const internals = service as unknown as {
      relayToken: string;
      relayRegistrationValidatedAt: number;
      state: { leases: SharingLease[] };
    };
    internals.relayToken = "relay-token";
    internals.relayRegistrationValidatedAt = 100;
    internals.state.leases = [
      {
        leaseId,
        transferId: "transfer-owner-repair",
        direction: "outgoing",
        state: "returned",
        peerUserId: "rw_peer_1234567890",
        accountIds: [],
        expiresAt: 10_000,
        createdAt: 1,
        ownerAccountStates: [{ accountId, isHidden: false, balancePoolEnabled: true }]
      }
    ];

    fetchWithTimeoutMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      const body = url.endsWith("/transfers/inbox")
        ? { transfers: [] }
        : url.endsWith("/requests/inbox") || url.endsWith("/requests/mine")
          ? { requests: [] }
          : url.endsWith("/transfers/sent")
            ? { transfers: [] }
            : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });

    await service.poll();

    expect(account.sharing).toBeUndefined();
    expect(account.isHidden).toBe(false);
    expect(account.balancePoolEnabled).toBe(true);
    expect(repo.setAccountSharingInfo).toHaveBeenCalledWith(accountId, undefined);
    expect(repo.setBalancePoolMembership).toHaveBeenCalledWith(accountId, true);
    service.dispose();
    fetchWithTimeoutMock.mockReset();
  });
});

describe("AccountSharingService feature toggle compatibility", () => {
  it("keeps active leases enabled and preserves local state when toggled off", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "codex-sharing-toggle-"));
    directories.push(directory);
    const globalState = {
      get: vi.fn(() => undefined),
      update: vi.fn(async () => undefined)
    };
    const repo = {
      listAccounts: vi.fn(async () => []),
      onDidChangeAccounts: vi.fn(() => ({ dispose: vi.fn() }))
    };
    const service = new AccountSharingService(
      {
        globalStorageUri: { fsPath: directory },
        globalState,
        secrets: { delete: vi.fn(async () => undefined) }
      } as never,
      repo as never,
      vi.fn()
    );
    await service.initialize();

    const internals = service as unknown as { state: { leases: SharingLease[] } };
    internals.state.leases = [{ state: "shared" } as SharingLease];
    await expect(service.setEnabled(false)).rejects.toThrow("活动共享租约");
    expect(service.isEnabled()).toBe(true);

    internals.state.leases = [];
    await service.setEnabled(false);
    expect(service.isEnabled()).toBe(false);
    expect(globalState.update).toHaveBeenCalledWith("codexAccounts.accountSharing.enabled.v1", false);
    await service.setEnabled(true);
    expect(service.isEnabled()).toBe(true);
    service.dispose();
  });
});

describe("AccountSharingService manual remote usage reads", () => {
  it("stores request metadata separately and leaves credential sync state unchanged", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "codex-sharing-usage-request-"));
    directories.push(directory);
    const repo = {
      listAccounts: vi.fn(async () => []),
      onDidChangeAccounts: vi.fn(() => ({ dispose: vi.fn() }))
    };
    const context = {
      globalStorageUri: { fsPath: directory },
      globalState: { get: vi.fn(), update: vi.fn(async () => undefined) },
      secrets: { delete: vi.fn(async () => undefined) }
    };
    let now = 1_000;
    const service = new AccountSharingService(context as never, repo as never, vi.fn(), {
      now: () => now,
      relayUrl: () => "https://relay.example.invalid",
      bootstrapToken: () => "bootstrap-token"
    });
    await service.initialize();

    const sync: CredentialSyncRecord = {
      syncId: "sync-primary-1234567890",
      role: "primary",
      state: "active",
      peerUserId: "rw_peer_1234567890",
      peerDisplayName: "U280",
      accountIds: ["account-1"],
      version: 4,
      createdAt: 900
    };
    const internals = service as unknown as { state: { credentialSyncs: CredentialSyncRecord[] } };
    internals.state.credentialSyncs = [sync];
    await (service as unknown as { persistState: () => Promise<void> }).persistState();
    const sharingStatePath = path.join(directory, "sharing-local-state-v1.json");
    const before = JSON.parse(await readFile(sharingStatePath, "utf8")) as { state: unknown };
    const poll = vi.spyOn(service, "poll").mockResolvedValue(undefined);
    const calls: Array<{ url: string; body?: string }> = [];
    let rejectSubmission = true;
    let blockSubmission = false;
    let resolveSubmissionStarted: (() => void) | undefined;
    let resolveSubmission: (() => void) | undefined;
    const submissionStarted = new Promise<void>((resolve) => { resolveSubmissionStarted = resolve; });
    const submissionReleased = new Promise<void>((resolve) => { resolveSubmission = resolve; });
    fetchWithTimeoutMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
      if (url.endsWith("/v1/sharing/register")) {
        return new Response(JSON.stringify({ mailboxToken: "mailbox-token" }), { status: 200 });
      }
      if (url.endsWith("/v1/sharing/usage-requests")) {
        if (blockSubmission) {
          blockSubmission = false;
          resolveSubmissionStarted?.();
          await submissionReleased;
        }
        if (rejectSubmission) {
          rejectSubmission = false;
          throw new Error("fixture connection refused");
        }
        return new Response(
          JSON.stringify({
            requests: [
              {
                id: "usage-request-1",
                syncId: sync.syncId,
                fromUserId: service.getProfile().userId,
                toUserId: sync.peerUserId,
                state: "pending",
                refresh: true,
                createdAt: now + 2_000,
                expiresAt: now + 62_000
              }
            ]
          }),
          { status: 201 }
        );
      }
      throw new Error(`unexpected request: ${url}`);
    });

    const failed = service.refreshRemoteAccountUsage("account-1");
    const waiting = {
      usageReadPending: true,
      accountUsageSources: [{ syncId: sync.syncId, refreshStatus: "pending", refreshExpiresAt: 61_000 }]
    };
    expect(service.getDashboardView()).toMatchObject(waiting);
    await expect(failed).rejects.toThrow("fixture connection refused");
    expect(service.getDashboardView()).toMatchObject(waiting);
    now = 61_000;
    expect(service.getDashboardView()).toMatchObject({
      usageReadPending: false,
      accountUsageSources: [{ syncId: sync.syncId, refreshStatus: "timedOut" }]
    });
    expect(poll).not.toHaveBeenCalled();

    await service.refreshRemoteAccountUsage("account-1");
    blockSubmission = true;
    const concurrentFirst = service.refreshRemoteAccountUsage("account-1");
    await submissionStarted;
    const concurrentSecond = service.refreshRemoteAccountUsage("account-1");
    await Promise.resolve();
    expect(calls.filter((call) => call.url.endsWith("/v1/sharing/usage-requests"))).toHaveLength(3);
    resolveSubmission?.();
    await Promise.all([concurrentFirst, concurrentSecond]);
    await expect(service.refreshRemoteAccountUsage("another-account", sync.syncId)).rejects.toThrow("从设备用量");

    expect(poll).toHaveBeenCalledTimes(3);
    expect(calls.map((call) => call.url)).toEqual([
      "https://relay.example.invalid/v1/sharing/register",
      "https://relay.example.invalid/v1/sharing/usage-requests",
      "https://relay.example.invalid/v1/sharing/usage-requests",
      "https://relay.example.invalid/v1/sharing/usage-requests"
    ]);
    expect(JSON.parse(calls[3]?.body ?? "{}")).toEqual({ syncIds: [sync.syncId], refresh: true });

    const after = JSON.parse(await readFile(sharingStatePath, "utf8")) as { state: unknown };
    expect(after.state).toEqual(before.state);
    await expect(readFile(path.join(directory, "shared-account-usage-v1.json"), "utf8")).resolves.toContain(
      '"requestId":"usage-request-1"'
    );
    expect(service.getDashboardView()).toMatchObject({
      usageReadAvailable: true,
      usageReadPending: true,
      accountUsageSources: [{ syncId: sync.syncId, refreshStatus: "pending", refreshExpiresAt: 121_000 }]
    });
    now = 121_000;
    expect(service.getDashboardView()).toMatchObject({
      usageReadPending: false,
      accountUsageSources: [{ syncId: sync.syncId, refreshStatus: "timedOut" }]
    });
    service.dispose();
  });
});

describe("AccountSharingService follower usage refresh", () => {
  it.each(["runtime journal", "account-scoped session"])("publishes fresh follower usage using %s", async (attributionSource) => {
    const directory = await mkdtemp(path.join(tmpdir(), "codex-sharing-fresh-usage-"));
    directories.push(directory);
    const staticTime = Date.parse("2026-07-14T12:00:00.000Z");
    let now = staticTime;
    const resetAt = Math.floor(now / 1_000) + 3600;
    const accountId = "shared-account";
    const account = {
      id: accountId,
      userId: "chatgpt-user",
      accountId: "chatgpt-workspace",
      quotaSummary: { hourlyWindowPresent: true, hourlyResetTime: resetAt, hourlyWindowMinutes: 300 }
    } as CodexAccountRecord;
    const onlineRoot = path.join(directory, "online");
    const sessionsPath = path.join(onlineRoot, "ide-home", "sessions");
    const attributionDirectory = path.join(directory, "attribution");
    const useSessionAttribution = attributionSource === "account-scoped session";
    await Promise.all([mkdir(sessionsPath, { recursive: true }), mkdir(attributionDirectory)]);
    const rollout = path.join(sessionsPath, "rollout.jsonl");
    const usageEvent = (totalTokens: number, observedResetAt = resetAt) => ({
      type: "event_msg",
      timestamp: new Date(now - 1_000).toISOString(),
      payload: {
        type: "token_count",
        rate_limits: { primary: { resets_at: observedResetAt, window_minutes: 300 } },
        info: { last_token_usage: { input_tokens: totalTokens - 12, output_tokens: 12, total_tokens: totalTokens } }
      }
    });
    await writeFile(rollout, [
      { type: "session_meta", payload: {
        id: "example-thread",
        model_provider: "openai",
        account_scoped: useSessionAttribution,
        creator_user_id: account.userId,
        creator_account_id: account.accountId
      } },
      { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      usageEvent(42)
    ].map((value) => JSON.stringify(value)).join("\n") + "\n");
    if (!useSessionAttribution) {
      // A follower using the common IDE home must own this login interval.
      await writeFile(path.join(onlineRoot, "ide-usage-windows.json"), JSON.stringify([
        { at: now - 60_000, profile: path.basename(followerHome(onlineRoot, accountId)) }
      ]));
      await writeFile(path.join(attributionDirectory, "activity.jsonl"), JSON.stringify({
        v: 1, t: now - 2_000, th: "example-thread", a: accountId
      }) + "\n");
    }

    const relay = createSharingRelay({ stateDir: path.join(directory, "relay"), bootstrapToken: "test-enroll", now: () => now });
    const server = createGatewayServer({
      config: { server: { host: "127.0.0.1", port: 0, corsOrigin: "*" } },
      sharingRelay: relay,
      sharingOnly: true
    });
    const address = await listen(server, "127.0.0.1", 0);
    const devices: AccountSharingService[] = [];
    try {
      await relay.init();
      let rejectNextUsageUpdate = false;
      fetchWithTimeoutMock.mockImplementation((input: string | URL, init: RequestInit) => {
        if (rejectNextUsageUpdate && String(input).endsWith("/v1/sharing/usage-updates")) {
          rejectNextUsageUpdate = false;
          return Promise.resolve(Response.json({ error: "Injected upload failure" }, { status: 500 }));
        }
        return fetch(input, init);
      });
      const createDevice = async (name: string, savedToken?: string) => {
        const storage = path.join(directory, name);
        const localAccount = { ...account };
        const usageAnalytics = new LocalUsageAnalyticsService({
          globalStoragePath: storage,
          sessionsPath,
          usageAttributionDirectory: attributionDirectory,
          now: () => now,
          timeZone: "UTC",
          listAccounts: async () => [localAccount],
          combinedScanner: useSessionAttribution && process.platform !== "win32"
            ? (input) => scanLocalUsageAndAccountTokenUsage({ ...input, sessionAccounts: [account] })
            : undefined
        });
        const scan = vi.spyOn(usageAnalytics, "refreshAccountTokenUsage");
        const probe = vi.fn(async () => localAccount as CodexAccountRecord | undefined);
        const service = new AccountSharingService({
          globalStorageUri: { fsPath: storage },
          globalState: { get: vi.fn(), update: vi.fn() },
          secrets: { delete: vi.fn() }
        } as never, {
          listAccounts: vi.fn(async () => []),
          getAccount: vi.fn(async () => localAccount),
          refreshSharedAccountQuota: probe,
          exportSharedAccounts: vi.fn(async () => []),
          onDidChangeAccounts: vi.fn(() => ({ dispose: vi.fn() }))
        } as never, vi.fn(), {
          now: () => now,
          relayUrl: () => `http://127.0.0.1:${address.port}`,
          usageAnalytics
        });
        devices.push(service);
        await service.initialize();
        const profile = service.getProfile();
        const mailboxToken = savedToken ?? (await relay.registerProfile(profile, "test-enroll")).mailboxToken;
        const runtime = service as unknown as {
          state: { credentialSyncs: CredentialSyncRecord[]; peers: SharingPeer[] };
          keys: SharingKeyMaterial;
          relayToken: string;
          relayRegistrationValidatedAt: number;
          pollCredentialSyncs: () => Promise<void>;
          publishCredentialSyncRecord: () => Promise<void>;
          persistState: () => Promise<void>;
          processIncomingAccountUsageRequests: (requests: AccountUsageReadRequest[]) => void;
          accountUsageResponseInFlight: Map<string, Promise<void>>;
          accountUsagePublishInFlight: Map<string, Promise<void>>;
          accountUsageAckInFlight: Map<string, Promise<void>>;
        };
        runtime.relayToken = mailboxToken;
        runtime.relayRegistrationValidatedAt = now;
        return { service, profile, runtime, mailboxToken, scan, probe, localAccount };
      };
      const primary = await createDevice("primary");
      const otherPrimaryWindow = await createDevice("primary", primary.mailboxToken);
      const online = await createDevice("online");
      const otherFollowerWindow = await createDevice("online", online.mailboxToken);
      const offline = await createDevice("offline");
      vi.spyOn(primary.service, "poll").mockResolvedValue(undefined);
      vi.spyOn(primary.runtime, "publishCredentialSyncRecord").mockResolvedValue(undefined);
      for (const device of [online, offline]) {
        const request = await relay.createRequest(primary.profile.userId, device.profile.userId, primary.mailboxToken);
        await relay.updateRequest(request.id, device.profile.userId, true, device.mailboxToken);
        primary.runtime.state.peers.push({ ...device.profile, relationship: "trusted", addedAt: now });
        device.runtime.state.peers.push({ ...primary.profile, relationship: "trusted", addedAt: now });
        const syncId = device === online ? "usage-sync-online" : "usage-sync-offline";
        primary.localAccount.credentialSync ??= {
          syncId, role: "primary", peerUserId: device.profile.userId, since: now - 60_000
        };
        device.localAccount.credentialSync = {
          syncId, role: "follower", peerUserId: primary.profile.userId, since: now - 60_000
        };
        await relay.createCredentialSync(primary.profile.userId, {
          syncId, recipientUserId: device.profile.userId, version: 1, eventId: "credential-event-1234",
          envelope: { ciphertext: "fixture-credential-envelope" }
        }, primary.mailboxToken);
        const sync = { syncId, state: "active" as const, accountIds: [accountId], version: 1, createdAt: now };
        primary.runtime.state.credentialSyncs.push({ ...sync, role: "primary", peerUserId: device.profile.userId });
        device.runtime.state.credentialSyncs.push({
          ...sync, role: "follower", peerUserId: primary.profile.userId, acknowledgedVersion: 1
        });
      }
      await Promise.all([primary.runtime.persistState(), online.runtime.persistState()]);
      await otherFollowerWindow.service.reloadUsageView();
      const rows = () => primary.service.getDashboardView().accountUsageSources;
      expect(rows()).toMatchObject([{ syncId: "usage-sync-online" }, { syncId: "usage-sync-offline" }]);

      await primary.service.refreshRemoteAccountUsage(accountId);
      expect(rows()).toMatchObject([{ refreshStatus: "pending" }, { refreshStatus: "pending" }]);
      const capturedRequests = await relay.listIncomingUsageReadRequests(online.profile.userId, online.mailboxToken);
      await online.runtime.pollCredentialSyncs();
      await Promise.all(online.runtime.accountUsageResponseInFlight.values());
      await Promise.all(online.runtime.accountUsagePublishInFlight.values());
      expect(online.scan).toHaveBeenCalledOnce();
      expect(online.probe).toHaveBeenCalledWith(accountId, "usage-sync-online");
      expect(online.probe.mock.invocationCallOrder[0]).toBeLessThan(online.scan.mock.invocationCallOrder[0]!);
      otherFollowerWindow.runtime.processIncomingAccountUsageRequests(capturedRequests);
      await Promise.all(otherFollowerWindow.runtime.accountUsageResponseInFlight.values());
      expect(otherFollowerWindow.scan).not.toHaveBeenCalled();

      const publishTime = now - 1_000;
      const legacyPeriod = {
        status: "tracking",
        window: "weekly",
        resetAt: resetAt + 7 * 24 * 60 * 60,
        calculatedAt: publishTime,
        inputTokens: 27_904_221,
        cachedInputTokens: 26_677_504,
        outputTokens: 112_715,
        reasoningOutputTokens: 28_857,
        totalTokens: 28_016_936,
        byModel: []
      } as const;
      const offlineSnapshot = {
        schema: ACCOUNT_USAGE_PACKAGE_SCHEMA,
        syncId: "usage-sync-offline",
        revision: publishTime,
        calculatedAt: publishTime,
        accounts: [{
          accountId,
          tokenUsage: legacyPeriod,
          lifetimeTokenUsage: { ...legacyPeriod, totalTokens: 9_488_380, windowCount: 3 }
        }]
      };
      const encryptOffline = (payload: unknown) => encryptSharingPayload(
        payload, offline.runtime.keys, offline.profile.userId, primary.profile.userId,
        primary.profile.encryptionPublicKey, now
      );
      await relay.publishUsageUpdate(offline.profile.userId, {
        syncId: offlineSnapshot.syncId,
        revision: publishTime,
        eventId: "automatic-usage-update",
        envelope: encryptOffline(offlineSnapshot)
      }, offline.mailboxToken);
      // The second window opened before these relationships existed. A stale
      // poll must leave the response and automatic update on the Relay.
      await otherPrimaryWindow.runtime.pollCredentialSyncs();
      await Promise.all(otherPrimaryWindow.runtime.accountUsageAckInFlight.values());
      expect(await relay.listSentUsageReadRequests(primary.profile.userId, primary.mailboxToken)).toContainEqual(
        expect.objectContaining({ syncId: "usage-sync-online", state: "responded" })
      );
      expect(await relay.listIncomingUsageUpdates(primary.profile.userId, primary.mailboxToken)).toContainEqual(
        expect.objectContaining({ syncId: "usage-sync-offline", revision: publishTime })
      );
      await otherPrimaryWindow.runtime.persistState();
      expect(otherPrimaryWindow.service.getCredentialSyncs().map((sync) => sync.syncId)).toEqual([
        "usage-sync-online", "usage-sync-offline"
      ]);
      await primary.runtime.pollCredentialSyncs();
      expect(rows()).toMatchObject([
        { refreshStatus: "updated", calculatedAt: staticTime, tokenUsage: { totalTokens: 42 } },
        { refreshStatus: "pending", calculatedAt: publishTime, lifetimeTokenUsage: { totalTokens: 28_016_936 } }
      ]);
      await otherPrimaryWindow.service.reloadUsageView();
      expect(otherPrimaryWindow.service.getDashboardView().accountUsageSources).toEqual(rows());
      expect(primary.scan).not.toHaveBeenCalled();
      expect(offline.scan).not.toHaveBeenCalled();

      now += 60_001;
      await primary.runtime.pollCredentialSyncs();
      expect(rows()).toMatchObject([{ refreshStatus: "updated" }, { refreshStatus: "timedOut", calculatedAt: publishTime }]);

      await primary.service.refreshRemoteAccountUsage(accountId, offlineSnapshot.syncId);
      const pending = await relay.listIncomingUsageReadRequests(offline.profile.userId, offline.mailboxToken);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ syncId: offlineSnapshot.syncId, refresh: true });
      // An older follower replies with its cache and no result of a new scan.
      await relay.respondToUsageReadRequest(pending[0].id, offline.profile.userId, {
        revision: publishTime,
        eventId: "legacy-usage-response",
        envelope: encryptOffline({ ...offlineSnapshot, requestId: pending[0].id })
      }, offline.mailboxToken);
      await primary.runtime.pollCredentialSyncs();
      expect(rows()).toMatchObject([{ refreshStatus: "updated" }, { refreshStatus: "cached", calculatedAt: publishTime }]);

      online.scan.mockRejectedValueOnce(new Error("Injected session scan failure"));
      await primary.service.refreshRemoteAccountUsage(accountId, "usage-sync-online");
      await online.runtime.pollCredentialSyncs();
      await Promise.all(online.runtime.accountUsageResponseInFlight.values());
      await Promise.all(online.runtime.accountUsagePublishInFlight.values());
      await primary.runtime.pollCredentialSyncs();
      expect(rows()).toMatchObject([
        { refreshStatus: "failed", calculatedAt: staticTime, tokenUsage: { totalTokens: 42 } },
        { refreshStatus: "cached", calculatedAt: publishTime }
      ]);

      const pollFollower = async () => {
        await online.runtime.pollCredentialSyncs();
        await Promise.all(online.runtime.accountUsagePublishInFlight.values());
      };
      now = staticTime + 5 * 60_000 - 1;
      await pollFollower();
      expect(online.scan).toHaveBeenCalledTimes(2);

      now += 1;
      const secondScanAt = now;
      await appendFile(rollout, JSON.stringify(usageEvent(51, resetAt + 18)) + "\n");
      rejectNextUsageUpdate = true;
      await pollFollower();
      expect(online.scan).toHaveBeenCalledTimes(3);
      expect(rejectNextUsageUpdate).toBe(false);
      expect(await relay.listIncomingUsageUpdates(primary.profile.userId, primary.mailboxToken)).toEqual([]);

      now += 10_000;
      await pollFollower();
      expect(online.scan).toHaveBeenCalledTimes(3);
      await primary.runtime.pollCredentialSyncs();
      expect(rows()).toMatchObject([
        { calculatedAt: secondScanAt, tokenUsage: { totalTokens: 93 }, lifetimeTokenUsage: { totalTokens: 93 } },
        { calculatedAt: publishTime }
      ]);
      await Promise.all(primary.runtime.accountUsageAckInFlight.values());

      const emptyCalculatedAt = staticTime + 11 * 60_000 + 1_000;
      now = emptyCalculatedAt;
      online.scan.mockResolvedValueOnce({
        status: "unavailable",
        isRefreshing: false,
        calculatedAt: emptyCalculatedAt,
        nextRefreshAt: emptyCalculatedAt + 900_000,
        windowsByAccount: {},
        exactByAccount: {
          [accountId]: {
            window: "hourly", startAt: resetAt - 300 * 60, resetAt, eventCount: 0, lastObservedAt: 0,
            inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0, byModel: []
          }
        },
        lifetimeWindowsByAccount: {},
        lifetimeByAccount: {}
      });
      await pollFollower();
      await online.service.dispose();
      await primary.runtime.pollCredentialSyncs();
      expect(rows()).toMatchObject([
        {
          syncId: "usage-sync-online",
          calculatedAt: emptyCalculatedAt,
          tokenUsage: { status: "tracking", totalTokens: 0 }
        },
        { syncId: "usage-sync-offline" }
      ]);
    } finally {
      await Promise.all(devices.map((device) => device.dispose()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("AccountSharingService multi-device credential sync", () => {
  it("allows one primary account to create independent syncs for different followers", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "codex-sharing-multi-follower-"));
    directories.push(directory);
    const account: CodexAccountRecord = {
      id: "account-shared-many",
      email: "shared-many@example.invalid",
      isActive: false,
      createdAt: 1,
      updatedAt: 1
    };
    const shared: SharedCodexAccountJson = {
      id: account.id,
      email: account.email,
      tokens: { id_token: "id-token", access_token: "access-token", refresh_token: "refresh-token" }
    };
    const repo = {
      listAccounts: vi.fn(async () => [account]),
      onDidChangeAccounts: vi.fn(() => ({ dispose: vi.fn() })),
      getAccount: vi.fn(async (accountId: string) => (accountId === account.id ? account : undefined)),
      getTokens: vi.fn(async () => ({
        idToken: "id-token",
        accessToken: "access-token",
        refreshToken: "refresh-token"
      })),
      exportSharedAccounts: vi.fn(async () => [shared]),
      setAccountCredentialSyncInfo: vi.fn(async (_accountId: string, value: CodexAccountRecord["credentialSync"]) => {
        account.credentialSync = value;
        return account;
      })
    };
    const context = {
      globalStorageUri: { fsPath: directory },
      globalState: { get: vi.fn(), update: vi.fn(async () => undefined) },
      secrets: { delete: vi.fn(async () => undefined) }
    };
    const service = new AccountSharingService(context as never, repo as never, vi.fn(), {
      now: () => 1_000,
      relayUrl: () => "https://relay.example.invalid",
      bootstrapToken: () => "bootstrap-token"
    });
    await service.initialize();
    const profile = service.getProfile();
    const internals = service as unknown as {
      state: { peers: Array<typeof profile & { relationship: "trusted"; addedAt: number }> };
      relayToken: string;
      relayRegistrationValidatedAt: number;
    };
    internals.relayToken = "relay-token";
    internals.relayRegistrationValidatedAt = 1_000;
    internals.state.peers = [
      { ...profile, userId: "rw_follower_a1234567890", displayName: "Follower A", relationship: "trusted", addedAt: 1 },
      { ...profile, userId: "rw_follower_b1234567890", displayName: "Follower B", relationship: "trusted", addedAt: 1 }
    ];
    vi.spyOn(
      service as unknown as { publishCredentialSyncRecord: (...args: unknown[]) => Promise<void> },
      "publishCredentialSyncRecord"
    ).mockImplementation(async (value) => {
      const sync = value as CredentialSyncRecord;
      sync.state = "active";
      sync.version = 1;
      sync.pendingUpdate = undefined;
    });
    fetchWithTimeoutMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/sharing/credential-syncs/inbox")) {
        return new Response(JSON.stringify({ credentialSyncs: [] }), { status: 200 });
      }
      if (url.includes("/v1/sharing/credential-syncs/") && url.endsWith("/stop")) {
        return new Response(JSON.stringify({ state: "stopped" }), { status: 200 });
      }
      throw new Error(`unexpected request: ${url}`);
    });

    await service.startCredentialSyncWithPeer([account.id], "rw_follower_a1234567890");
    await service.startCredentialSyncWithPeer([account.id], "rw_follower_b1234567890");

    const syncs = service.getCredentialSyncs();
    expect(syncs).toHaveLength(2);
    expect(syncs.map((sync) => sync.peerUserId)).toEqual(["rw_follower_a1234567890", "rw_follower_b1234567890"]);
    expect(account.credentialSync).toMatchObject({
      role: "primary",
      peerUserId: "rw_follower_a1234567890"
    });
    expect(service.getDashboardView().usageReadAvailable).toBe(true);

    await expect(service.stopCredentialSyncForAccount(account.id, syncs[0]?.syncId)).resolves.toBe(true);
    expect(service.getCredentialSyncs()).toHaveLength(1);
    expect(account.credentialSync).toMatchObject({
      role: "primary",
      peerUserId: "rw_follower_b1234567890"
    });
    service.dispose();
  });

  it("deletes follower accounts and credentials when the follower returns a sync", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "codex-sharing-follower-return-"));
    directories.push(directory);
    const account: CodexAccountRecord = {
      id: "account-follower-return",
      email: "follower-return@example.invalid",
      isActive: false,
      createdAt: 1,
      updatedAt: 1,
      credentialSync: {
        syncId: "sync-follower-return",
        role: "follower",
        peerUserId: "rw_primary_1234567890",
        since: 1
      }
    };
    let removed = false;
    const repo = {
      listAccounts: vi.fn(async () => (removed ? [] : [account])),
      onDidChangeAccounts: vi.fn(() => ({ dispose: vi.fn() })),
      getAccount: vi.fn(async (accountId: string) => (accountId === account.id && !removed ? account : undefined)),
      removeCredentialSyncFollowerAccount: vi.fn(async () => {
        removed = true;
      })
    };
    const context = {
      globalStorageUri: { fsPath: directory },
      globalState: { get: vi.fn(), update: vi.fn(async () => undefined) },
      secrets: { delete: vi.fn(async () => undefined) }
    };
    const service = new AccountSharingService(context as never, repo as never, vi.fn(), {
      now: () => 1_000,
      relayUrl: () => "https://relay.example.invalid",
      bootstrapToken: () => "bootstrap-token"
    });
    await service.initialize();
    const internals = service as unknown as {
      state: { credentialSyncs: CredentialSyncRecord[] };
      relayToken: string;
      relayRegistrationValidatedAt: number;
    };
    internals.relayToken = "relay-token";
    internals.relayRegistrationValidatedAt = 1_000;
    internals.state.credentialSyncs = [
      {
        syncId: "sync-follower-return",
        role: "follower",
        state: "active",
        peerUserId: "rw_primary_1234567890",
        accountIds: [account.id],
        version: 1,
        createdAt: 1
      }
    ];
    fetchWithTimeoutMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/sharing/credential-syncs/sync-follower-return/stop")) {
        return new Response(JSON.stringify({ state: "stopped" }), { status: 200 });
      }
      throw new Error(`unexpected request: ${url}`);
    });

    await expect(service.stopCredentialSyncForAccount(account.id, "sync-follower-return")).resolves.toBe(true);

    expect(repo.removeCredentialSyncFollowerAccount).toHaveBeenCalledWith(account.id, "sync-follower-return", undefined);
    expect(removed).toBe(true);
    expect(service.getCredentialSyncs()).toEqual([]);
    service.dispose();
  });

  it("does not wait for follower usage reports before completing the sharing poll", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "codex-sharing-usage-async-"));
    directories.push(directory);
    const repo = {
      refreshSharedAccountQuota: vi.fn(async () => undefined),
      listAccounts: vi.fn(async () => []),
      onDidChangeAccounts: vi.fn(() => ({ dispose: vi.fn() }))
    };
    const context = {
      globalStorageUri: { fsPath: directory },
      globalState: { get: vi.fn(), update: vi.fn(async () => undefined) },
      secrets: { delete: vi.fn(async () => undefined) }
    };
    let releaseScan!: () => void;
    const scanGate = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    const refreshAccountTokenUsage = vi.fn(async () => {
      await scanGate;
      return { status: "unavailable" as const, isRefreshing: false, calculatedAt: 1_000, windowsByAccount: {} };
    });
    const service = new AccountSharingService(context as never, repo as never, vi.fn(), {
      now: () => 1_000,
      relayUrl: () => "https://relay.example.invalid",
      bootstrapToken: () => "bootstrap-token",
      usageAnalytics: { refreshAccountTokenUsage }
    });
    await service.initialize();
    const internals = service as unknown as {
      state: { credentialSyncs: CredentialSyncRecord[] };
      relayToken: string;
      relayRegistrationValidatedAt: number;
      pollCredentialSyncs: () => Promise<void>;
    };
    internals.relayToken = "relay-token";
    internals.relayRegistrationValidatedAt = 1_000;
    internals.state.credentialSyncs = [
      {
        syncId: "sync-follower-a",
        role: "follower",
        state: "active",
        peerUserId: "rw_primary_a1234567890",
        accountIds: ["account-a"],
        version: 1,
        createdAt: 1
      },
      {
        syncId: "sync-follower-b",
        role: "follower",
        state: "active",
        peerUserId: "rw_primary_b1234567890",
        accountIds: ["account-b"],
        version: 1,
        createdAt: 1
      }
    ];
    fetchWithTimeoutMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/sharing/credential-syncs/inbox") || url.endsWith("/v1/sharing/credential-syncs/sent")) {
        return new Response(JSON.stringify({ credentialSyncs: [], usageRequests: [], usageUpdates: [] }), {
          status: 200
        });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const pollPromise = internals.pollCredentialSyncs();
    while (refreshAccountTokenUsage.mock.calls.length === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    let pollSettled = false;
    void pollPromise.then(() => {
      pollSettled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      expect(pollSettled).toBe(true);
      expect(refreshAccountTokenUsage).toHaveBeenCalledOnce();
    } finally {
      releaseScan();
      await pollPromise;
      await service.dispose();
    }
  });
});

describe("AccountSharingService return confirmation", () => {
  it("polls the owner acknowledgement after one return action", async () => {
    vi.useFakeTimers();
    const directory = await mkdtemp(path.join(tmpdir(), "codex-sharing-return-"));
    directories.push(directory);

    const accountId = "account-return";
    const leaseId = "lease-return";
    const transferId = "transfer-return";
    const account: CodexAccountRecord = {
      id: accountId,
      email: "borrowed@example.invalid",
      isActive: false,
      isHidden: false,
      balancePoolEnabled: true,
      createdAt: 1,
      updatedAt: 1,
      sharing: {
        leaseId,
        transferId,
        direction: "incoming",
        state: "received",
        peerUserId: "rw_owner_1234567890",
        peerDisplayName: "Owner",
        expiresAt: 10_000,
        sharedAt: 1
      }
    };
    let removed = false;
    const repo = {
      listAccounts: vi.fn(async () => (removed ? [] : [account])),
      onDidChangeAccounts: vi.fn(() => ({ dispose: vi.fn() })),
      getAccount: vi.fn(async (id: string) => (id === accountId && !removed ? account : undefined)),
      exportSharedAccountsForReturn: vi.fn(async () => [
        { id: accountId, email: account.email } satisfies SharedCodexAccountJson
      ]),
      setAccountSharingInfo: vi.fn(async () => account),
      removeFromBalancePool: vi.fn(async () => [account]),
      removeAccount: vi.fn(async (id: string) => {
        if (id === accountId) {
          removed = true;
        }
      })
    };
    const context = {
      globalStorageUri: { fsPath: directory },
      globalState: { get: vi.fn(), update: vi.fn(async () => undefined) },
      secrets: { delete: vi.fn(async () => undefined) }
    };
    const onChanged = vi.fn();
    const service = new AccountSharingService(context as never, repo as never, onChanged, {
      now: () => 100,
      relayUrl: () => "https://relay.example.invalid"
    });
    await service.initialize();

    const serviceState = service as unknown as {
      relayToken: string;
      relayRegistrationValidatedAt: number;
      state: {
        peers: Array<{
          userId: string;
          displayName: string;
          identityPublicKey: string;
          encryptionPublicKey: string;
          relationship: "trusted";
          addedAt: number;
        }>;
        leases: SharingLease[];
      };
    };
    const profile = service.getProfile();
    serviceState.relayToken = "relay-token";
    serviceState.relayRegistrationValidatedAt = 100;
    serviceState.state.peers = [
      {
        userId: "rw_owner_1234567890",
        displayName: "Owner",
        identityPublicKey: profile.identityPublicKey,
        encryptionPublicKey: profile.encryptionPublicKey,
        relationship: "trusted",
        addedAt: 1
      }
    ];
    serviceState.state.leases = [
      {
        leaseId,
        transferId,
        direction: "incoming",
        state: "received",
        peerUserId: "rw_owner_1234567890",
        peerDisplayName: "Owner",
        accountIds: [accountId],
        expiresAt: 10_000,
        createdAt: 1
      }
    ];

    const transfer = {
      id: transferId,
      fromUserId: "rw_owner_1234567890",
      toUserId: profile.userId,
      expiresAt: 10_000,
      envelope: {},
      state: "returned",
      createdAt: 1,
      updatedAt: 100
    } satisfies Omit<SharingTransfer, "ownerConfirmedAccountIds">;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const body: SharingTransfer = url.endsWith("/return")
        ? { ...transfer, ownerConfirmedAccountIds: [] }
        : { ...transfer, ownerConfirmedAccountIds: [accountId] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    fetchWithTimeoutMock.mockImplementation(fetchMock);

    await expect(service.returnLease(leaseId)).resolves.toBe(true);
    expect(repo.removeAccount).toHaveBeenCalledWith(accountId);
    expect(removed).toBe(true);
    expect(service.getLeases()[0]?.state).toBe("return_pending");

    await vi.advanceTimersByTimeAsync(500);

    expect(
      fetchMock.mock.calls.some(
        ([input]) => String(input) === "https://relay.example.invalid/v1/sharing/transfers/transfer-return"
      )
    ).toBe(true);
    expect(removed).toBe(true);
    expect(service.getLeases()[0]?.state).toBe("returned");
    expect(service.getLeases()[0]?.accountIds).toEqual([]);
    await service.dispose();
    vi.useRealTimers();
    fetchWithTimeoutMock.mockReset();
  });
});
