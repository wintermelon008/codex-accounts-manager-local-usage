import { SecretStore } from "../src/storage/secrets";
import { cleanFollowerDesktop, upgradeFollowers, legacyFollowerLogin } from "../src/codex/followerUpgrade";
import { clearStoredLogin } from "../src/codex/authFile";
import { followerHome, registerFollowerRouter } from "../src/codex/followerHome";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { AccountsRepository, getPrivateStatePaths } from "../src/storage";
import { NetworkError } from "../src/core/errors";
import type { CodexAuthFile, SharedCodexAccountJson, CodexTokens } from "../src/core/types";
import { buildCodexImportFile } from "../src/codex/authFile";
import { DeviceSharingService } from "../src/sharing/deviceSharingService";
import * as peerSharing from "../src/sharing/peerSharing";
import type { SharingServiceOptions } from "../src/sharing/accountSharingService";
import { ACCOUNT_TOKEN_USAGE_CACHE_FILE_NAME, type AccountTokenUsageSnapshot } from "../src/services/localUsageAnalytics";
import * as network from "../src/utils/network";
import * as quota from "../src/services/quota";
import { createGatewayServer, listen } from "../integrations/manager-gateway/src/server.mjs";
import { createSharingRelay } from "../integrations/manager-gateway/src/sharing-relay.mjs";

vi.mock(import("../src/auth/tokenRefreshCoordinator"), async (original) => ({
  ...await original(),
  ensureFreshAccountTokens: vi.fn(async (_repo, _account, options) => options?.fallbackTokens)
}));
vi.mock("../src/application/accounts/quota", () => ({
  refreshImportedAccountQuota: vi.fn(async () => ({}))
}));
vi.mock(import("../src/services/profile"), async (original) => ({
  ...await original(),
  fetchRemoteAccountProfile: vi.fn(async () => undefined)
}));
vi.mock(import("../src/storage/aideckCodexStorage"), async (original) => ({
  ...await original(),
  listAideckCodexSharedAccounts: vi.fn(async () => []),
  mirrorAideckCodexAccount: vi.fn(async () => undefined),
  readAideckCodexTokens: vi.fn(async () => undefined)
}));

const directories: string[] = [];
const devices: { service: DeviceSharingService; repo: AccountsRepository }[] = [];

afterEach(async () => {
  registerFollowerRouter(undefined);
  for (const { service, repo } of devices.splice(0)) {
    await service.dispose();
    repo.dispose();
  }
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 4 })));
});

async function createDevice(options: SharingServiceOptions = {}, scanSessions = false) {
  const directory = await mkdtemp(path.join(tmpdir(), "manager-device-sharing-"));
  directories.push(directory);
  let auth: CodexAuthFile | undefined;
  const authFile = {
    readAuthFile: vi.fn(async () => auth),
    writeAuthFile: vi.fn(async (tokens: CodexTokens) => {
      auth = buildCodexImportFile(tokens);
    }),
    clearAuthFileIf: vi.fn(async (matches: (value: CodexAuthFile) => boolean) => {
      if (auth && matches(auth)) {
        auth = undefined;
      }
    })
  };
  const context = {
    globalStorageUri: { fsPath: directory },
    globalState: { get: vi.fn(), update: vi.fn(async () => undefined) },
    secrets: { get: vi.fn(), store: vi.fn(), delete: vi.fn() },
    authFile
  } as unknown as vscode.ExtensionContext;
  const repo = new AccountsRepository(context);
  await repo.init();
  vi.spyOn(repo, "refreshSharedAccountQuota").mockImplementation(async (id) => repo.getAccount(id));
  let usage: AccountTokenUsageSnapshot = { status: "ready", isRefreshing: false, windowsByAccount: {}, calculatedAt: Date.now() };
  const service = new DeviceSharingService(context, repo, vi.fn(), {
    ...options,
    ...(scanSessions ? {} : { usageAnalytics: { refreshAccountTokenUsage: async () => usage } })
  });
  devices.push({ service, repo });
  await service.initialize();
  return {
    service, repo, context, authFile, id: service.getDashboardView().userId,
    async recordUsage(accountId: string, totalTokens: number) {
      usage = {
        ...usage, calculatedAt: Date.now(),
        lifetimeByAccount: {
          [accountId]: {
            totalTokens, inputTokens: totalTokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0,
            byModel: [], windowCount: 1
          }
        }
      };
      await writeFile(path.join(directory, ACCOUNT_TOKEN_USAGE_CACHE_FILE_NAME), JSON.stringify({ schemaVersion: 4, snapshot: usage }));
    }
  };
}

type Device = Awaited<ReturnType<typeof createDevice>>;

async function availableAddress(): Promise<string> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

async function copyInvitation(host: Device): Promise<string> {
  await host.service.copyDirectInvitation();
  return vi.mocked(vscode.env.clipboard.writeText).mock.lastCall![0] as string;
}

async function pair(host: Device, follower: Device): Promise<void> {
  const invitation = await copyInvitation(host);
  await follower.service.joinDirect(invitation);
  expect(vscode.window.showInformationMessage).toHaveBeenLastCalledWith("直连请求已送达，请在生成邀请的设备上接受");
  const request = host.service.getDashboardView().pendingRequests.find((entry) => entry.fromUserId === follower.id);
  expect(request).toBeDefined();
  expect(host.service.getDashboardView().peers.some((peer) => peer.userId === follower.id && peer.direct)).toBe(false);
  await host.service.acceptRequest(request!.id, true);
  await expect.poll(async () => {
    await follower.service.poll();
    return follower.service.getDashboardView().peers.find((peer) => peer.userId === host.id);
  }).toMatchObject({ direct: true, relationship: "trusted" });
}

function credentials(name: string, version = 1): CodexTokens {
  const auth = { chatgpt_account_id: `fixture-${name}` };
  const jwt = (payload: Record<string, unknown>) => `fixture.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.test`;
  return {
    idToken: jwt({ email: `${name}@example.invalid`, "https://api.openai.com/auth": auth }),
    accessToken: jwt({ version, "https://api.openai.com/auth": auth }),
    refreshToken: `fixture-refresh-${name}-${version}`,
    accountId: auth.chatgpt_account_id
  };
}

async function addAccount(owner: Device, name: string): Promise<string> {
  const tokens = credentials(name);
  const entry: SharedCodexAccountJson = {
    email: `${name}@example.invalid`,
    account_id: tokens.accountId,
    tokens: { access_token: tokens.accessToken, id_token: tokens.idToken, refresh_token: tokens.refreshToken }
  };
  return (await owner.repo.importSharedAccountsForLocalInbox(entry))[0]!.id;
}

async function openRelay() {
  const directory = await mkdtemp(path.join(tmpdir(), "manager-sharing-legacy-"));
  directories.push(directory);
  const bootstrapToken = "legacy-fixture-enrollment";
  const sharingRelay = createSharingRelay({ stateDir: directory, bootstrapToken });
  await sharingRelay.init();
  const server = createGatewayServer({ config: { server: { host: "127.0.0.1" } }, sharingRelay });
  const address = await listen(server, "127.0.0.1", 0);
  return { server, bootstrapToken, url: `http://127.0.0.1:${address.port}` };
}

it("copies a first invitation using an inline address and receives a request from the clipboard", async () => {
  const [host, guest] = await Promise.all([createDevice(), createDevice()]);
  const address = await availableAddress();
  await host.service.copyDirectInvitation(address);
  expect(host.service.getDashboardView().directAddress).toBe(address);

  const invitation = vi.mocked(vscode.env.clipboard.writeText).mock.lastCall![0];
  expect(invitation).toMatch(/^manager-peer:/u);
  vi.mocked(vscode.env.clipboard.readText).mockResolvedValueOnce(address);
  await expect(guest.service.joinDirect()).rejects.toThrow("完整邀请");
  expect(host.service.getDashboardView().pendingRequests).toEqual([]);

  vi.mocked(vscode.env.clipboard.readText).mockResolvedValueOnce(invitation);
  await guest.service.joinDirect();
  expect(host.service.getDashboardView().pendingRequests).toEqual([
    expect.objectContaining({ fromUserId: guest.id })
  ]);
  expect(vscode.window.showInformationMessage).toHaveBeenLastCalledWith("直连请求已送达，请在生成邀请的设备上接受");
});

it("uses the device's backup address after a real timeout during pairing and sync", async () => {
  let primaryRequests = 0;
  const stalled = createHttpServer((request) => {
    primaryRequests++;
    request.resume();
  });
  stalled.listen(0, "127.0.0.1");
  await once(stalled, "listening");
  const primary = `http://127.0.0.1:${(stalled.address() as { port: number }).port}`;
  const backup = await availableAddress();
  const getConfiguration = vi.mocked(vscode.workspace.getConfiguration);
  const original = getConfiguration.getMockImplementation()!;
  getConfiguration.mockImplementation((...args) => {
    const configuration = original(...args);
    return {
      ...configuration,
      get: (key: string, fallback?: unknown) => key === "sharingPeerBackupAddresses"
        ? { [primary]: backup }
        : configuration.get(key, fallback)
    } as typeof configuration;
  });
  try {
    const [host, guest] = await Promise.all([createDevice(), createDevice()]);
    await host.service.configureDirect(backup);
    const invite = await copyInvitation(host);
    const prefix = "manager-peer:";
    const invitation = JSON.parse(Buffer.from(invite.slice(prefix.length), "base64url").toString("utf8"));
    const primaryInvite = prefix + Buffer.from(JSON.stringify({ ...invitation, url: primary })).toString("base64url");
    await guest.service.joinDirect(primaryInvite);
    expect(primaryRequests).toBe(1);
    const pending = host.service.getDashboardView().pendingRequests;
    expect(pending).toHaveLength(1);
    await host.service.acceptRequest(pending[0]!.id, true);
    await guest.service.poll();

    const account = await addAccount(guest, "backup-sync");
    await guest.service.startCredentialSyncWithPeer([account], host.id);
    await host.service.poll();
    expect(await host.repo.getAccount(account)).toMatchObject({ credentialSync: { role: "follower", transport: "direct" } });
    expect(primaryRequests).toBe(1);
  } finally {
    getConfiguration.mockImplementation(original);
    await new Promise<void>((resolve) => { stalled.close(() => resolve()); stalled.closeAllConnections(); });
  }
}, 15_000);

it("reports a legacy Relay failure separately from a working direct link", async () => {
  const relay = await openRelay();
  const send = network.fetchWithTimeout;
  const request = vi.spyOn(network, "fetchWithTimeout").mockImplementation((url, ...args) => (
    String(url).startsWith(`${relay.url}/`)
      ? Promise.reject(new Error("legacy route is unavailable"))
      : send(url, ...args)
  ));
  try {
    const host = await createDevice();
    const guest = await createDevice({ relayUrl: () => relay.url, bootstrapToken: () => relay.bootstrapToken });
    await host.service.configureDirect(await availableAddress());
    await pair(host, guest);
    await guest.service.poll();

    const view = guest.service.getDashboardView();
    expect(view.lastSyncError).toBeUndefined();
    expect(view.legacySyncError).toBe("legacy route is unavailable");
    expect(view.peers).toContainEqual(expect.objectContaining({
      userId: host.id, direct: true, lastSyncAt: expect.any(Number)
    }));
  } finally {
    request.mockRestore();
    await new Promise<void>((resolve) => relay.server.close(() => resolve()));
  }
});

it("reconciles a Relay acceptance whose response is lost after the server applies it", async () => {
  const relay = await openRelay();
  const options = { relayUrl: () => relay.url, bootstrapToken: () => relay.bootstrapToken };
  const [sender, receiver] = await Promise.all([createDevice(options), createDevice(options)]);
  try {
    await Promise.all([sender.service.poll(), receiver.service.poll()]);
    await sender.service.addPeerById(receiver.id);
    await receiver.service.poll();
    const request = receiver.service.getDashboardView().pendingRequests[0];
    expect(request).toBeDefined();

    const send = network.fetchWithTimeout;
    let dropResponse = true;
    vi.spyOn(network, "fetchWithTimeout").mockImplementation(async (url, ...args) => {
      const response = await send(url, ...args);
      if (dropResponse && String(url).includes(`/v1/sharing/requests/${request!.id}/accept`)) {
        dropResponse = false;
        throw new NetworkError("accept response lost after delivery");
      }
      return response;
    });

    await receiver.service.acceptRequest(request!.id, true);
    expect(receiver.service.getDashboardView().peers).toContainEqual(expect.objectContaining({
      userId: sender.id,
      relationship: "trusted"
    }));
    expect(receiver.service.getDashboardView().pendingRequests).toEqual([]);

    await sender.service.poll();
    expect(sender.service.getDashboardView().peers).toContainEqual(expect.objectContaining({
      userId: receiver.id,
      relationship: "trusted"
    }));
  } finally {
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => relay.server.close(() => resolve()));
  }
});

it("keeps the last real exchange time and state file when the listening peer polls an empty inbox", async () => {
  let now = Date.now();
  const [host, guest] = await Promise.all([createDevice({ now: () => now }), createDevice()]);
  await host.service.configureDirect(await availableAddress());
  await pair(host, guest);
  await host.service.poll();
  const syncedAt = host.service.getDashboardView().lastSyncAt;
  expect(syncedAt).toEqual(expect.any(Number));
  const peerDirectory = path.join(getPrivateStatePaths(host.context).root, "sharing-peers", host.id, guest.id, "local");
  const { sharingState } = getPrivateStatePaths(undefined, { CODEX_ACCOUNTS_PRIVATE_DIR: peerDirectory });
  const before = await stat(sharingState);

  now += 10_000;
  await host.service.poll();

  expect((await stat(sharingState)).ino).toBe(before.ino);
  expect(host.service.getDashboardView().lastSyncAt).toBe(syncedAt);
});

it("refreshes direct usage from a second window while the first window owns the listener", async () => {
  const [primary, follower] = await Promise.all([createDevice(), createDevice()]);
  await primary.service.configureDirect(await availableAddress());
  await pair(primary, follower);
  const accountId = await addAccount(primary, "multi-window-usage");
  await primary.service.startCredentialSyncWithPeer([accountId], follower.id);
  await follower.service.poll();
  await follower.recordUsage(accountId, 42);

  const secondRepo = new AccountsRepository(primary.context);
  await secondRepo.init();
  vi.spyOn(secondRepo, "refreshSharedAccountQuota").mockImplementation(async (id) => secondRepo.getAccount(id));
  const secondWindow = new DeviceSharingService(primary.context, secondRepo, vi.fn());
  devices.push({ service: secondWindow, repo: secondRepo });
  await secondWindow.initialize();
  await secondWindow.poll();
  const source = secondWindow.getDashboardView().accountUsageSources?.find((entry) => entry.accountId === accountId);
  expect(source).toBeDefined();
  await secondWindow.refreshRemoteAccountUsage(accountId, source!.syncId);
  expect(secondWindow.getDashboardView().accountUsageSources).toMatchObject([{ refreshStatus: "pending" }]);

  await expect.poll(async () => {
    await primary.service.poll();
    await follower.service.poll();
    await primary.service.poll();
    await secondWindow.poll();
    return secondWindow.getDashboardView().accountUsageSources;
  }).toMatchObject([{ refreshStatus: "updated", lifetimeTokenUsage: { totalTokens: 42 } }]);
  expect(secondWindow.getDashboardView().accountUsageSources).toEqual(primary.service.getDashboardView().accountUsageSources);
});

it("exchanges credentials and independent usage on three pairs while a third device is offline", async () => {
  const [a, b, c] = await Promise.all([createDevice(), createDevice(), createDevice()]);
  await a.service.configureDirect(await availableAddress());
  await b.service.configureDirect(await availableAddress());
  await pair(a, b);
  await pair(a, c);
  await pair(b, c);

  const accountA = await addAccount(a, "direct-a");
  const accountB = await addAccount(b, "direct-b");
  await a.service.startCredentialSyncWithPeer([accountA], b.id);
  await a.service.startCredentialSyncWithPeer([accountA], c.id);
  await b.service.startCredentialSyncWithPeer([accountB], a.id);
  await b.service.startCredentialSyncWithPeer([accountB], c.id);
  await Promise.all([a.service.poll(), b.service.poll(), c.service.poll()]);
  expect(await a.repo.getAccount(accountB)).toMatchObject({ credentialSync: { role: "follower", transport: "direct" } });
  expect(await b.repo.getAccount(accountA)).toMatchObject({ credentialSync: { role: "follower", transport: "direct" } });
  expect(await c.repo.getTokens(accountA)).toMatchObject({ refreshToken: undefined });
  expect(await c.repo.getTokens(accountB)).toMatchObject({ refreshToken: undefined });

  await Promise.all([b.recordUsage(accountA, 21), c.recordUsage(accountA, 34)]);
  await expect.poll(async () => {
    await Promise.all([b.service.poll(), c.service.poll()]);
    await a.service.poll();
    return (a.service.getDashboardView().accountUsageSources ?? [])
      .filter((source) => source.accountId === accountA)
      .map((source) => source.lifetimeTokenUsage?.totalTokens).sort((left, right) => (left ?? 0) - (right ?? 0));
  }).toEqual([21, 34]);
  await a.service.refreshRemoteAccountUsage(accountA);
  await expect.poll(async () => {
    await Promise.all([b.service.poll(), c.service.poll()]);
    await a.service.poll();
    return (a.service.getDashboardView().accountUsageSources ?? [])
      .filter((source) => source.accountId === accountA && source.refreshStatus === "updated")
      .map((source) => source.lifetimeTokenUsage?.totalTokens).sort((left, right) => (left ?? 0) - (right ?? 0));
  }).toEqual([21, 34]);

  const send = network.fetchWithTimeout;
  const failedRoute = `${a.service.getDashboardView().directAddress}/v1/sharing/exchange`;
  const failure = vi.spyOn(network, "fetchWithTimeout").mockImplementation((url, init, ...args) => {
    if (String(url) === failedRoute && JSON.parse(String(init?.body)).profile.userId === b.id) {
      return Promise.reject(new NetworkError("A–B route is unavailable"));
    }
    return send(url, init, ...args);
  });
  const lastABSync = b.service.getDashboardView().peers.find((peer) => peer.userId === a.id)?.lastSyncAt;
  try {
    await Promise.all([
      a.repo.updateTokens(accountA, credentials("direct-a", 2)),
      b.repo.updateTokens(accountB, credentials("direct-b", 2))
    ]);
    await Promise.all([a.service.poll(), b.service.poll()]);
    await c.service.poll();
    expect(await c.repo.getTokens(accountA)).toMatchObject({ accessToken: credentials("direct-a", 2).accessToken });
    expect(await c.repo.getTokens(accountB)).toMatchObject({ accessToken: credentials("direct-b", 2).accessToken });
    expect(b.service.getDashboardView().lastSyncError).toBeUndefined();
    expect(b.service.getDashboardView().peers).toContainEqual(expect.objectContaining({
      userId: a.id, lastSyncAt: lastABSync, lastSyncError: "A–B route is unavailable"
    }));
  } finally {
    failure.mockRestore();
  }

  await a.service.dispose();
  await b.repo.updateTokens(accountB, credentials("direct-b", 3));
  await b.service.poll();
  await c.service.poll();
  expect((await c.repo.getTokens(accountB))?.accessToken).toBe(credentials("direct-b", 3).accessToken);

  const loan = await addAccount(b, "direct-loan");
  await b.service.shareAccountsWithPeer([loan], c.id, Date.now() + 300_000);
  await c.service.poll();
  expect(await c.repo.getAccount(loan)).toMatchObject({ sharing: { state: "received", transport: "direct" } });
  await b.service.poll();
  await b.service.dispose();
  await expect(c.service.returnAccount(loan)).rejects.toThrow();
  expect((await c.repo.getAccount(loan))?.sharing?.state).toBe("return_pending");

  const restarted = new DeviceSharingService(b.context, b.repo, vi.fn());
  devices.push({ service: restarted, repo: b.repo });
  await restarted.initialize();
  await restarted.poll();
  expect(restarted.getDashboardView().userId).toBe(b.id);
  await c.service.poll();
  await restarted.poll();
  await c.service.poll();
  expect(await c.repo.getAccount(loan)).toBeUndefined();
  expect((await b.repo.getAccount(loan))?.sharing).toBeUndefined();
}, 25_000);

it("uses the current local friend note on every account in a direct usage sync", async () => {
  const [primary, follower] = await Promise.all([createDevice(), createDevice()]);
  await primary.service.configureDirect(await availableAddress());
  await pair(primary, follower);

  const firstAccount = await addAccount(primary, "direct-note-one");
  const secondAccount = await addAccount(primary, "direct-note-two");
  await primary.service.startCredentialSyncWithPeer([firstAccount, secondAccount], follower.id);
  await follower.recordUsage(secondAccount, 21);
  const sources = () => primary.service.getDashboardView().accountUsageSources ?? [];
  const secondSource = () => sources().find((source) => source.accountId === secondAccount);
  await expect.poll(async () => {
    await follower.service.poll();
    await primary.service.poll();
    return secondSource()?.lifetimeTokenUsage?.totalTokens;
  }).toBe(21);

  await primary.service.setPeerNote(follower.id, "  Desk device  ");
  expect(secondSource()?.sourceLabel).toBe("Desk device");
  expect(sources().find((source) => source.accountId === firstAccount)?.sourceLabel).toBe("Desk device");

  await primary.service.setPeerNote(follower.id, "Renamed device");
  expect(sources().map(({ sourceLabel }) => sourceLabel)).toEqual(["Renamed device", "Renamed device"]);

  await primary.service.setPeerNote(follower.id, " ");
  const { displayName } = follower.service.getDashboardView();
  expect(sources().map(({ sourceLabel }) => sourceLabel)).toEqual([displayName, displayName]);
  expect(secondSource()?.lifetimeTokenUsage?.totalTokens).toBe(21);
});

it.each(["primary", "follower"] as const)("clears the follower Codex login when the %s stops Relay sync", async (role) => {
  const relay = await openRelay();
  const options = { relayUrl: () => relay.url, bootstrapToken: () => relay.bootstrapToken };
  try {
    const [primary, follower] = await Promise.all([createDevice(options), createDevice(options)]);
    await Promise.all([primary.service.poll(), follower.service.poll()]);
    await primary.service.addPeerById(follower.id);
    await follower.service.poll();
    await follower.service.acceptRequest(follower.service.getDashboardView().pendingRequests[0]!.id, true);
    await primary.service.poll();

    const accountId = await addAccount(primary, "revoked");
    await primary.repo.switchAccount(accountId);
    await primary.service.startCredentialSyncWithPeer([accountId], follower.id);
    await follower.service.poll();
    let home: string | undefined;
    const select = vi.fn(async (value?: string) => { home = value; });
    registerFollowerRouter({ current: () => home, select });
    await follower.repo.switchAccount(accountId);
    const authPath = path.join(home!, "auth.json");
    expect(JSON.parse(await readFile(authPath, "utf8"))).toMatchObject({ tokens: { refresh_token: "" } });
    expect(follower.authFile.writeAuthFile).not.toHaveBeenCalled();

    const syncId = primary.service.getDashboardView().credentialSyncs![0]!.syncId;
    select.mockRejectedValueOnce(new Error("Injected credential cleanup failure"));
    if (role === "primary") {
      await primary.service.stopCredentialSyncForAccount(accountId, syncId);
      await follower.service.poll();
    } else {
      await expect(follower.service.stopCredentialSyncForAccount(accountId, syncId))
        .rejects.toThrow("Injected credential cleanup failure");
      await primary.service.poll();
    }

    expect(await follower.repo.getAccount(accountId)).toMatchObject({ credentialSync: { syncId } });
    expect(await stat(authPath)).toBeDefined();
    await follower.service.poll();
    expect(await follower.repo.getAccount(accountId)).toBeUndefined();
    await expect(stat(authPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await follower.authFile.readAuthFile()).toBeUndefined();
    expect(await primary.authFile.readAuthFile()).toBeDefined();
    expect(await primary.repo.getAccount(accountId)).toBeDefined();
  } finally {
    await new Promise<void>((resolve) => { relay.server.close(() => resolve()); relay.server.closeAllConnections(); });
  }
}, 15_000);

it("moves a confirmed existing relationship to direct sharing using the same identity and version", async () => {
  const relay = await openRelay();
  let relayUrl = relay.url;
  const options = { relayUrl: () => relayUrl, bootstrapToken: () => relay.bootstrapToken };
  try {
    const [a, b] = await Promise.all([createDevice(options), createDevice(options)]);
    await Promise.all([a.service.poll(), b.service.poll()]);
    await a.service.addPeerById(b.id);
    await b.service.poll();
    const legacyRequest = b.service.getDashboardView().pendingRequests[0]!;
    await b.service.acceptRequest(legacyRequest.id, true);
    await a.service.poll();
    await a.service.setPeerNote(b.id, "legacy nickname");
    const accountId = await addAccount(a, "migrated-primary");
    await a.service.startCredentialSyncWithPeer([accountId], b.id);
    await b.service.poll();
    expect(await b.repo.getTokens(accountId)).toBeDefined();
    const usageSourceLabel = () => a.service.getDashboardView().accountUsageSources
      ?.find((source) => source.accountId === accountId)?.sourceLabel;
    const originalName = b.service.getDashboardView().displayName;
    expect(usageSourceLabel()).toBe("legacy nickname");

    await a.service.configureDirect(await availableAddress());
    await pair(a, b);
    expect(a.service.getDashboardView().peers.find((peer) => peer.userId === b.id)?.note).toBe("legacy nickname");
    await a.service.setPeerNote(b.id, " ");
    expect(a.service.getDashboardView().peers.find((peer) => peer.userId === b.id)?.note).toBe("");
    expect(usageSourceLabel()).toBe(originalName);
    const sync = a.service.getDashboardView().credentialSyncs![0]!;
    await a.service.migrateSync(sync.syncId);
    await b.service.poll();
    expect(a.service.getDashboardView().credentialSyncs).toEqual([
      expect.objectContaining({ syncId: sync.syncId, version: 1, transport: "direct" })
    ]);
    expect(b.service.getDashboardView().credentialSyncs).toEqual([
      expect.objectContaining({ syncId: sync.syncId, version: 1, transport: "direct" })
    ]);
    expect((await b.repo.getAccount(accountId))?.credentialSync?.transport).toBe("direct");
    await a.service.setPeerNote(b.id, "direct nickname");
    expect(usageSourceLabel()).toBe("direct nickname");
    await a.service.setPeerNote(b.id, "");
    expect(usageSourceLabel()).toBe(originalName);

    relayUrl = "";
    await a.repo.updateTokens(accountId, credentials("migrated-primary", 2));
    await a.service.poll();
    await b.service.poll();
    expect((await b.repo.getTokens(accountId))?.accessToken).toBe(credentials("migrated-primary", 2).accessToken);
    const personalAccount = await addAccount(b, "personal");
    await b.repo.switchAccount(personalAccount);
    const personalAuth = await b.authFile.readAuthFile();
    expect(personalAuth).toBeDefined();
    await a.service.stopCredentialSyncForAccount(accountId, sync.syncId);
    await b.service.poll();
    expect(await b.repo.getAccount(accountId)).toBeUndefined();
    expect(await b.authFile.readAuthFile()).toEqual(personalAuth);
  } finally {
    await new Promise<void>((resolve) => { relay.server.close(() => resolve()); relay.server.closeAllConnections(); });
  }
}, 15_000);

it("migrates a legacy pair and both directions of renewal from one device without manual invitations", async () => {
  const relay = await openRelay();
  let relayUrl = relay.url;
  const options = { relayUrl: () => relayUrl, bootstrapToken: () => relay.bootstrapToken };
  const address = await availableAddress();
  const detectAddress = vi.spyOn(peerSharing, "defaultPeerListenUrl").mockReturnValue(address);
  const send = network.fetchWithTimeout;
  let directUnavailable = true;
  let relaySendUnavailable = true;
  const request = vi.spyOn(network, "fetchWithTimeout").mockImplementation((url, init, ...args) => {
    if (relaySendUnavailable && url === `${relay.url}/v1/sharing/transfers` && init?.method === "POST") {
      return Promise.reject(new NetworkError("The old relay cannot accept the migration request yet"));
    }
    if (directUnavailable && String(url).startsWith(`${address}/`)) {
      return Promise.reject(new NetworkError("Direct test route is temporarily unreachable"));
    }
    return send(url, init, ...args);
  });
  try {
    const [a, b] = await Promise.all([createDevice(options), createDevice(options)]);
    await Promise.all([a.service.poll(), b.service.poll()]);
    await a.service.addPeerById(b.id);
    await b.service.poll();
    await b.service.acceptRequest(b.service.getDashboardView().pendingRequests[0]!.id, true);
    await a.service.poll();

    const accountA = await addAccount(a, "automatic-a");
    const accountB = await addAccount(b, "automatic-b");
    await a.service.startCredentialSyncWithPeer([accountA], b.id);
    await b.service.startCredentialSyncWithPeer([accountB], a.id);
    await expect.poll(async () => {
      await Promise.all([a.service.poll(), b.service.poll()]);
      return [a, b].map((device) => device.service.getDashboardView().credentialSyncs!
        .filter((sync) => sync.state === "active").length);
    }, { timeout: 4_000 }).toEqual([2, 2]);
    const ids = a.service.getDashboardView().credentialSyncs!.map((sync) => sync.syncId).sort();
    expect(ids).toHaveLength(2);

    const clipboardWrites = vi.mocked(vscode.env.clipboard.writeText).mock.calls.length;
    await a.service.migrateLegacySharing();
    expect(a.service.getDashboardView().pendingLegacyMigrations).toBe(1);
    relaySendUnavailable = false;
    await a.service.poll();
    await b.service.poll();
    detectAddress.mockReturnValue(undefined);
    await a.service.poll();
    expect(a.service.getDashboardView().pendingLegacyMigrations).toBe(1);
    expect(a.service.getDashboardView().credentialSyncs!.every((sync) => !sync.transport)).toBe(true);

    directUnavailable = false;
    await expect.poll(async () => {
      await a.service.poll();
      await b.service.poll();
      return [a, b].map((device) => device.service.getDashboardView().credentialSyncs!
        .filter((sync) => sync.transport === "direct").map((sync) => sync.syncId).sort());
    }, { timeout: 4_000 }).toEqual([ids, ids]);
    for (const device of [a, b]) {
      expect(device.service.getDashboardView().pendingRequests).toEqual([]);
      expect(device.service.getDashboardView().peers.filter((peer) => peer.direct)).toHaveLength(1);
    }
    expect(vscode.env.clipboard.writeText).toHaveBeenCalledTimes(clipboardWrites);

    relayUrl = "";
    await a.repo.updateTokens(accountA, credentials("automatic-a", 2));
    await a.service.poll();
    await b.service.poll();
    expect((await b.repo.getTokens(accountA))?.accessToken).toBe(credentials("automatic-a", 2).accessToken);
  } finally {
    detectAddress.mockRestore();
    request.mockRestore();
    await new Promise<void>((resolve) => { relay.server.close(() => resolve()); relay.server.closeAllConnections(); });
  }
}, 20_000);

it("tries the opposite device as listener when the offered direct address is unreachable", async () => {
  const relay = await openRelay();
  const options = { relayUrl: () => relay.url, bootstrapToken: () => relay.bootstrapToken };
  const unreachable = await availableAddress();
  const send = network.fetchWithTimeout;
  const request = vi.spyOn(network, "fetchWithTimeout").mockImplementation((url, ...args) => (
    String(url).startsWith(`${unreachable}/`)
      ? Promise.reject(new NetworkError("Offered route is unreachable"))
      : send(url, ...args)
  ));
  try {
    const [a, b] = await Promise.all([createDevice(options), createDevice(options)]);
    await Promise.all([a.service.poll(), b.service.poll()]);
    await a.service.addPeerById(b.id);
    await b.service.poll();
    await b.service.acceptRequest(b.service.getDashboardView().pendingRequests[0]!.id, true);
    await a.service.poll();
    await a.service.configureDirect(await availableAddress());
    await b.service.configureDirect(unreachable);

    await a.service.migrateLegacySharing();
    await expect.poll(async () => {
      await b.service.poll();
      await a.service.poll();
      return [a, b].map((device) => device.service.getDashboardView().peers.some((peer) => peer.direct));
    }, { timeout: 4_000 }).toEqual([true, true]);
    expect(a.service.getDashboardView().pendingRequests).toEqual([]);
    expect(b.service.getDashboardView().pendingRequests).toEqual([]);
  } finally {
    request.mockRestore();
    await new Promise<void>((resolve) => { relay.server.close(() => resolve()); relay.server.closeAllConnections(); });
  }
}, 15_000);

async function withPolicyPair(
  mode: string,
  followerVersion: string,
  run: (primary: Device, follower: Device, clock: { now: number }, options: SharingServiceOptions) => Promise<void>
) {
  const relay = mode === "relay" ? await openRelay() : undefined;
  const clock = { now: Date.now() };
  const options: SharingServiceOptions = relay
    ? { relayUrl: () => relay.url, bootstrapToken: () => relay.bootstrapToken }
    : {};
  try {
    const primary = await createDevice({ ...options, managerVersion: "0.1.22-l8", now: () => clock.now });
    const follower = await createDevice({ ...options, managerVersion: followerVersion }, true);
    if (relay) {
      await Promise.all([primary.service.poll(), follower.service.poll()]);
      await primary.service.addPeerById(follower.id);
      await follower.service.poll();
      await follower.service.acceptRequest(follower.service.getDashboardView().pendingRequests[0]!.id, true);
      await primary.service.poll();
    } else {
      await primary.service.configureDirect(await availableAddress());
      await pair(primary, follower);
    }
    await run(primary, follower, clock, options);
  } finally {
    relay?.server.close();
  }
}

async function syncAndRead(primary: Device, follower: Device, id: string) {
  await follower.service.poll();
  await primary.service.poll();
  return primary.service.getDashboardView().accountUsageSources?.find((source) => source.accountId === id);
}

async function restartDevice(device: Device, options: SharingServiceOptions) {
  await device.service.dispose();
  const service = new DeviceSharingService(device.context, device.repo, vi.fn(), options);
  devices.find((entry) => entry.service === device.service)!.service = service;
  device.service = service;
  await service.initialize();
}

async function notices(device: Device) {
  const filename = path.join(getPrivateStatePaths(device.context).root, "sharing-notices-v1.json");
  return JSON.parse(await readFile(filename, "utf8")).pending as Array<{ title: string; detail: string; deadline?: number }>;
}

async function shareForPolicy(primary: Device, follower: Device, name: string) {
  const id = await addAccount(primary, name);
  const root = getPrivateStatePaths(follower.context).root;
  const dir = path.join(followerHome(root, id), "sessions");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "policy.jsonl"), JSON.stringify({
    type: "event_msg", timestamp: new Date(Date.now() - 1000).toISOString(),
    payload: { type: "token_count", info: { last_token_usage: { input_tokens: 35, total_tokens: 35 } } }
  }) + "\n");
  await primary.service.startCredentialSyncWithPeer([id], follower.id);
  return id;
}

it.each(["direct", "relay"])("applies the three-release cutoff to real %s follower reports", async (mode) => {
  for (const version of ["0.1.22-l5", "0.1.22-l6"]) {
    await withPolicyPair(mode, version, async (primary, follower) => {
      const id = await shareForPolicy(primary, follower, "cutoff");
      await follower.service.poll();
      expect(await follower.repo.getAccount(id)).toBeDefined();
      if (version === "0.1.22-l5") {
        await expect.poll(async () => {
          await syncAndRead(primary, follower, id);
          return follower.repo.getAccount(id);
        }, { timeout: 5000 }).toBeUndefined();
        expect(await primary.repo.getAccount(id)).toBeDefined();
        for (const device of [primary, follower]) {
          const alert = await notices(device);
          expect(alert).toHaveLength(1);
          expect(alert[0]!.detail).toContain("0.1.22-l5");
          expect(alert[0]!.detail).toContain("0.1.22-l8");
        }
      } else {
        await expect.poll(async () => (await syncAndRead(primary, follower, id))?.calculatedAt, { timeout: 5000 }).toBeDefined();
        const next = credentials("cutoff", 2);
        await primary.repo.updateTokens(id, next);
        await expect.poll(async () => {
          await syncAndRead(primary, follower, id);
          return (await follower.repo.getTokens(id))?.accessToken;
        }, { timeout: 5000 }).toBe(next.accessToken);
      }
    });
  }
}, 20_000);

it.each(["direct", "relay"])("starts the %s legacy grace period on receipt and expires it without another report", async (mode) => {
  await withPolicyPair(mode, "", async (primary, follower, clock, options) => {
    const id = await shareForPolicy(primary, follower, "grace");
    // The first report arrives well after the share was created and the usage was observed.
    clock.now += 3 * 3600_000;
    await expect.poll(async () => (await syncAndRead(primary, follower, id))?.receivedAt, { timeout: 5000 }).toBe(clock.now);
    expect(await notices(primary)).toMatchObject([{ deadline: clock.now + 24 * 3600_000 }]);
    await restartDevice(primary, { ...options, managerVersion: "0.1.22-l8", now: () => clock.now });
    clock.now += 24 * 3600_000 - 1;
    await primary.service.poll();
    expect(primary.service.getDashboardView().credentialSyncs?.some((s) => s.accountIds.includes(id))).toBe(true);
    clock.now += 1;
    await primary.service.poll();
    await expect.poll(async () => {
      await syncAndRead(primary, follower, id);
      return follower.repo.getAccount(id);
    }, { timeout: 5000 }).toBeUndefined();
    expect(await primary.repo.getAccount(id)).toBeDefined();
  });
}, 15_000);

it.each(["direct", "relay"])("keeps the original %s share when a legacy follower upgrades within the grace period", async (mode) => {
  await withPolicyPair(mode, "", async (primary, follower, clock, options) => {
    const id = await shareForPolicy(primary, follower, "upgrade");
    await expect.poll(async () => (await syncAndRead(primary, follower, id))?.calculatedAt, { timeout: 5000 }).toBeDefined();
    const initial = (await follower.repo.getAccount(id))?.credentialSync?.syncId;
    expect(initial).toBeDefined();
    const first = primary.service.getDashboardView().accountUsageSources![0]!.calculatedAt!;
    await restartDevice(follower, { ...options, managerVersion: "0.1.22-l8" });
    await primary.service.refreshRemoteAccountUsage(id);
    await expect.poll(async () => (await syncAndRead(primary, follower, id))?.calculatedAt, { timeout: 5000 })
      .toBeGreaterThan(first);
    clock.now += 25 * 3600_000;
    const next = credentials("upgrade", 2);
    await primary.repo.updateTokens(id, next);
    await expect.poll(async () => {
      await primary.service.poll();
      await follower.service.poll();
      return (await follower.repo.getTokens(id))?.accessToken;
    }, { timeout: 5000 }).toBe(next.accessToken);
    expect((await follower.repo.getAccount(id))?.credentialSync?.syncId).toBe(initial);
  });
}, 15_000);

it.each(["direct", "relay"])("restores only the original %s account after the same follower upgrades", async (mode) => {
  for (const version of ["0.1.22-l5", ""]) {
    await withPolicyPair(mode, version, async (primary, follower, clock, options) => {
      // For unversioned peers use the actual packaged release on both sides
      // after the upgrade, including a rebuild with the same l5 number.
      const upgraded = { ...options, ...(version && { managerVersion: "0.1.22-l8" }), now: () => clock.now };
      if (!version) await restartDevice(primary, upgraded);
      const id = await shareForPolicy(primary, follower, "recovery");
      const original = primary.service.getDashboardView().credentialSyncs![0]!.syncId;
      if (!version) {
        await expect.poll(async () => (await syncAndRead(primary, follower, id))?.receivedAt, { timeout: 5000 })
          .toBe(clock.now);
        clock.now += 24 * 3600_000;
      }
      const rows = () => primary.service.getDashboardView().credentialSyncs;
      await expect.poll(async () => {
        await syncAndRead(primary, follower, id);
        return rows();
      }, { timeout: 5000 }).toMatchObject([{ state: "awaitingUpgrade", syncId: original, accountIds: [id] }]);
      await expect.poll(async () => {
        await syncAndRead(primary, follower, id);
        return follower.repo.getAccount(id);
      }, { timeout: 5000 }).toBeUndefined();

      const other = await addAccount(primary, "never-shared");
      await restartDevice(primary, upgraded);
      for (let i = 0; i < 3; i++) await syncAndRead(primary, follower, id);
      expect(await follower.repo.getAccount(id)).toBeUndefined();
      expect(rows()).toMatchObject([{ state: "awaitingUpgrade", syncId: original }]);
      await restartDevice(follower, upgraded);
      clock.now += 6 * 60_000;
      await expect.poll(async () => {
        await syncAndRead(primary, follower, id);
        return (await follower.repo.getAccount(id))?.credentialSync;
      }, { timeout: 5000 }).toMatchObject({ role: "follower", peerUserId: primary.id });
      const restored = (await follower.repo.getAccount(id))!.credentialSync!.syncId;
      expect(restored).not.toBe(original);
      const next = credentials("recovery", 2);
      await primary.repo.updateTokens(id, next);
      await expect.poll(async () => {
        await syncAndRead(primary, follower, id);
        return (await follower.repo.getTokens(id))?.accessToken;
      }, { timeout: 5000 }).toBe(next.accessToken);
      expect(await follower.repo.getAccount(other)).toBeUndefined();
      expect(rows()).toMatchObject([{ state: "active", syncId: restored, accountIds: [id] }]);
    });
  }
}, 25_000);

async function expectStoppedAfterUpgrade(
  primary: Device, follower: Device, id: string, clock: { now: number }, options: SharingServiceOptions
) {
  const now = () => clock.now;
  await restartDevice(primary, { ...options, managerVersion: "0.1.22-l8", now });
  await restartDevice(follower, { ...options, managerVersion: "0.1.22-l9", now });
  clock.now += 6 * 60_000;
  for (let i = 0; i < 4; i++) await syncAndRead(primary, follower, id);
  expect(primary.service.getDashboardView().credentialSyncs).toEqual([]);
  expect(await follower.repo.getAccount(id)).toBeUndefined();
}

it.each(["direct", "relay"])("does not restore a cancelled or manually stopped %s share", async (mode) => {
  for (const cancelWaiting of [true, false]) {
    await withPolicyPair(mode, cancelWaiting ? "0.1.22-l5" : "0.1.22-l8", async (primary, follower, clock, options) => {
      const id = await shareForPolicy(primary, follower, "cancel");
      const original = primary.service.getDashboardView().credentialSyncs![0]!.syncId;
      await follower.service.poll();
      expect(await follower.repo.getAccount(id)).toBeDefined();
      if (cancelWaiting) {
        await expect.poll(async () => {
          await syncAndRead(primary, follower, id);
          return primary.service.getDashboardView().credentialSyncs?.[0]?.state;
        }, { timeout: 5000 }).toBe("awaitingUpgrade");
      }
      expect(await primary.service.stopCredentialSyncForAccount(id, original)).toBe(true);
      await follower.service.poll();
      await expectStoppedAfterUpgrade(primary, follower, id, clock, options);
    });
  }
}, 20_000);

async function waitForVersionSuspension(primary: Device, follower: Device) {
  const id = await shareForPolicy(primary, follower, "suspended");
  await expect.poll(async () => {
    await syncAndRead(primary, follower, id);
    return primary.service.getDashboardView().credentialSyncs;
  }, { timeout: 5000 }).toMatchObject([{ state: "awaitingUpgrade", accountIds: [id] }]);
  await follower.service.poll();
  expect(await follower.repo.getAccount(id)).toBeUndefined();
  return id;
}

it.each(["direct", "relay"])("cancellation wins over an unconsumed %s upgrade reply", async (mode) => {
  await withPolicyPair(mode, "0.1.22-l5", async (primary, follower, clock, options) => {
    const id = await waitForVersionSuspension(primary, follower);
    const old = primary.service.getDashboardView().credentialSyncs![0]!;
    clock.now += 6 * 60_000;
    await restartDevice(follower, { ...options, managerVersion: "0.1.22-l8", now: () => clock.now });
    await primary.service.poll();
    await follower.service.poll();
    expect(await primary.service.stopCredentialSyncForAccount(id, old.syncId)).toBe(true);
    await expectStoppedAfterUpgrade(primary, follower, id, clock, options);
  });
}, 15_000);

it("recovers without restarting the primary after a lost Relay stop response", async () => {
  await withPolicyPair("relay", "0.1.22-l5", async (primary, follower, clock, options) => {
    const send = network.fetchWithTimeout;
    let dropped = false;
    const intercepted = vi.spyOn(network, "fetchWithTimeout").mockImplementation(async (url, ...args) => {
      const response = await send(url, ...args);
      if (!dropped && String(url).endsWith("/stop")) {
        dropped = true;
        throw new NetworkError("test stop response lost");
      }
      return response;
    });
    try {
      const id = await waitForVersionSuspension(primary, follower);
      expect(dropped).toBe(true);
      await restartDevice(follower, { ...options, managerVersion: "0.1.22-l6", now: () => clock.now });
      clock.now += 6 * 60_000;
      await expect.poll(async () => {
        await syncAndRead(primary, follower, id);
        return (await follower.repo.getAccount(id))?.credentialSync?.peerUserId;
      }, { timeout: 5000 }).toBe(primary.id);
    } finally {
      intercepted.mockRestore();
    }
  });
}, 15_000);

it("does not restore an old grant after the follower unpairs and pairs again with the same identity", async () => {
  await withPolicyPair("direct", "0.1.22-l5", async (primary, follower, clock, options) => {
    const id = await waitForVersionSuspension(primary, follower);
    expect(await follower.service.removePeer(primary.id, true)).toBe(true);
    await pair(primary, follower);
    await expectStoppedAfterUpgrade(primary, follower, id, clock, options);
  });
}, 15_000);

it.each(["direct", "relay"])("drops a pending %s recovery when the owner removes and reimports the account", async (mode) => {
  await withPolicyPair(mode, "0.1.22-l5", async (primary, follower, clock, options) => {
    const id = await waitForVersionSuspension(primary, follower);
    await primary.repo.removeAccount(id);
    expect(await addAccount(primary, "suspended")).toBe(id);
    await expectStoppedAfterUpgrade(primary, follower, id, clock, options);
  });
}, 15_000);

it.each(["direct", "relay"])("does not schedule recovery for a %s cycle mismatch", async (mode) => {
  await withPolicyPair(mode, "0.1.22-l8", async (primary, follower, clock, options) => {
    const id = await addAccount(primary, "cycle-only");
    const reset = Math.floor(clock.now / 1000) + 3600;
    const weekly = {
      weeklyResetTime: reset, weeklyWindowMinutes: 10080, weeklyWindowPresent: true,
      weeklyPercentage: 65, hourlyPercentage: 100, codeReviewPercentage: 100
    };
    await primary.repo.updateQuota(id, weekly);
    vi.mocked(follower.repo.refreshSharedAccountQuota).mockImplementation(async (accountId) =>
      follower.repo.updateQuota(accountId, { ...weekly, weeklyResetTime: reset + 86400 }));
    await primary.service.startCredentialSyncWithPeer([id], follower.id);
    await follower.service.poll();
    expect(await follower.repo.getAccount(id)).toBeDefined();
    await expect.poll(async () => {
      await syncAndRead(primary, follower, id);
      return follower.repo.getAccount(id);
    }, { timeout: 5000 }).toBeUndefined();
    expect(primary.service.getDashboardView().credentialSyncs).toEqual([]);
    vi.mocked(follower.repo.refreshSharedAccountQuota).mockImplementation(async (accountId) =>
      follower.repo.updateQuota(accountId, weekly));
    await expectStoppedAfterUpgrade(primary, follower, id, clock, options);
  });
}, 15_000);

it.each(["direct", "relay"])("withdraws only the repeatedly mismatching account from a %s batch", async (mode) => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const weekly = (weeklyResetTime: number) => ({
    weeklyResetTime, weeklyWindowMinutes: 10080, weeklyWindowPresent: true,
    weeklyPercentage: 65, hourlyPercentage: 100, codeReviewPercentage: 100
  });
  const lookup = vi.spyOn(quota, "fetchWorkspaceQuota").mockImplementation(async (_token, workspace) =>
    weekly(workspace === "fixture-wrong-cycle" ? reset + 86400 : reset));
  try {
    await withPolicyPair(mode, "0.1.22-l8", async (primary, follower) => {
      const bad = await addAccount(primary, "wrong-cycle");
      const good = await addAccount(primary, "same-cycle");
      for (const id of [bad, good]) await primary.repo.updateQuota(id, weekly(reset));
      vi.mocked(follower.repo.refreshSharedAccountQuota).mockRestore();
      await primary.service.startCredentialSyncWithPeer([bad, good], follower.id);
      const syncId = primary.service.getDashboardView().credentialSyncs![0]!.syncId;
      for (const id of [bad, good]) {
        expect((await primary.repo.getAccount(id))?.credentialSync).toMatchObject({
          role: "primary", peerUserId: follower.id, syncId
        });
      }
      await expect.poll(async () => (await syncAndRead(primary, follower, bad))?.calculatedAt, { timeout: 5000 }).toBeDefined();
      expect((await primary.repo.getAccount(bad))?.quotaSummary?.weeklyResetTime).toBe(reset);
      expect((await follower.repo.getAccount(bad))?.quotaSummary?.weeklyResetTime).toBe(reset + 86400);
      expect(primary.repo.refreshSharedAccountQuota).toHaveBeenCalledWith(bad, syncId, "primary");
      expect(await follower.repo.getAccount(bad)).toBeDefined();
      expect(await follower.repo.getAccount(good)).toBeDefined();
      // The primary must request confirmation without a manual card refresh.
      await expect.poll(async () => {
        await syncAndRead(primary, follower, good);
        return follower.repo.getAccount(bad);
      }, { timeout: 5000 }).toBeUndefined();
      expect(vi.mocked(primary.repo.refreshSharedAccountQuota).mock.calls.filter(([id]) => id === bad).length)
        .toBeGreaterThanOrEqual(2);
      expect(primary.service.getDashboardView().credentialSyncs).toMatchObject([{ accountIds: [good] }]);
      expect((await primary.repo.getAccount(bad))?.credentialSync).toBeUndefined();
      expect((await primary.repo.getAccount(good))?.credentialSync?.syncId).toBe(syncId);
      const next = credentials("same-cycle", 2);
      await primary.repo.updateTokens(good, next);
      await expect.poll(async () => {
        await syncAndRead(primary, follower, good);
        return (await follower.repo.getTokens(good))?.accessToken;
      }, { timeout: 5000 }).toBe(next.accessToken);
      expect(await follower.repo.getAccount(bad)).toBeUndefined();
    });
  } finally {
    lookup.mockRestore();
  }
}, 15_000);

async function pairWithUsageScanner(relay?: Awaited<ReturnType<typeof openRelay>>) {
  const options = relay ? { relayUrl: () => relay.url, bootstrapToken: () => relay.bootstrapToken } : {};
  const [primary, follower] = await Promise.all([createDevice(options), createDevice(options, true)]);
  vi.mocked(primary.repo.refreshSharedAccountQuota).mockRestore();
  vi.mocked(follower.repo.refreshSharedAccountQuota).mockRestore();
  if (relay) {
    await Promise.all([primary.service.poll(), follower.service.poll()]);
    await primary.service.addPeerById(follower.id);
    await follower.service.poll();
    await follower.service.acceptRequest(follower.service.getDashboardView().pendingRequests[0]!.id, true);
    await primary.service.poll();
  } else {
    await primary.service.configureDirect(await availableAddress());
    await pair(primary, follower);
  }
  return { primary, follower };
}

it.each(["direct", "relay"])("includes a missed week in the first later %s report without double counting", async (mode) => {
  const relay = mode === "relay" ? await openRelay() : undefined;
  const start = Math.floor(Date.now() / 1000) - 3600;
  const reset = start + 7 * 86400;
  const lookup = vi.spyOn(quota, "fetchWorkspaceQuota").mockResolvedValue({
    weeklyResetTime: reset, weeklyWindowMinutes: 10080, weeklyWindowPresent: true,
    weeklyPercentage: 65, hourlyPercentage: 100, codeReviewPercentage: 100
  });
  try {
    const { primary, follower } = await pairWithUsageScanner(relay);
    const id = await addAccount(primary, "missed-week");
    const dir = path.join(followerHome(getPrivateStatePaths(follower.context).root, id), "sessions");
    await mkdir(dir, { recursive: true });
    const event = (at: number, total: number, resetsAt?: number) => JSON.stringify({
      type: "event_msg", timestamp: new Date(at * 1000).toISOString(), payload: {
        type: "token_count",
        rate_limits: resetsAt ? { primary: { resets_at: resetsAt, window_minutes: 10080 } } : undefined,
        info: { last_token_usage: { input_tokens: total, output_tokens: 0, total_tokens: total } }
      }
    });
    // Only the follower holds the previous week's events. Its first report is in the new week.
    await writeFile(path.join(dir, "rollout.jsonl"),
      [event(start - 86400, 60, start), event(start - 1, 40), event(start, 12, reset)].join("\n") + "\n");
    await primary.service.startCredentialSyncWithPeer([id], follower.id);
    const read = async () => {
      await follower.service.poll();
      await primary.service.poll();
      return primary.service.getDashboardView().accountUsageSources?.find((source) => source.accountId === id);
    };
    await expect.poll(read, { timeout: 5000 }).toMatchObject({ tokenUsage: { totalTokens: 12, resetAt: reset } });
    const first = await read();
    expect(first?.lifetimeTokenUsage?.totalTokens).toBe(112);
    await primary.service.refreshRemoteAccountUsage(id);
    await expect.poll(read, { timeout: 5000 }).toMatchObject({
      refreshStatus: "updated", tokenUsage: { totalTokens: 12 }, lifetimeTokenUsage: { totalTokens: 112 }
    });
    expect((await read())!.calculatedAt).toBeGreaterThan(first!.calculatedAt!);
  } finally {
    lookup.mockRestore();
    relay?.server.close();
  }
}, 20_000);

it.each(["direct", "relay"])("rechecks the same workspace and counts only local events after a weekly reset over %s", async (mode) => {
  const relay = mode === "relay" ? await openRelay() : undefined;
  const week = 7 * 86400;
  const start = Math.floor(Date.now() / 1000) - 3600;
  const lookup = vi.spyOn(quota, "fetchWorkspaceQuota").mockImplementation(async () => ({
    weeklyResetTime: start + week, weeklyWindowMinutes: week / 60, weeklyWindowPresent: true,
    weeklyPercentage: 65, hourlyPercentage: 100, codeReviewPercentage: 100
  }));
  try {
    const { primary, follower } = await pairWithUsageScanner(relay);
    const id = await addAccount(primary, "cycle");
    const dir = path.join(followerHome(getPrivateStatePaths(follower.context).root, id), "sessions");
    await mkdir(dir, { recursive: true });
    const record = (at: number, total: number) => JSON.stringify({
      type: "event_msg", timestamp: new Date(at).toISOString(), payload: {
        type: "token_count",
        rate_limits: { primary: { resets_at: start + week, window_minutes: week / 60 } },
        info: { last_token_usage: { input_tokens: total, output_tokens: 0, total_tokens: total } }
      }
    });
    await writeFile(path.join(dir, "rollout.jsonl"),
      [record(start * 1000 - 1, 901), record(start * 1000, 12), record(start * 1000 + 1, 34)].join("\n") + "\n");
    await primary.service.startCredentialSyncWithPeer([id], follower.id);
    const read = async () => {
      await follower.service.poll();
      await primary.service.poll();
      return primary.service.getDashboardView().accountUsageSources?.find((s) => s.accountId === id);
    };
    const expected = { windowStartedAt: start * 1000, tokenUsage: {
      status: "tracking", startAt: start, resetAt: start + week, totalTokens: 46
    } };
    await expect.poll(read, { timeout: 5000 }).toMatchObject(expected);
    await expect.poll(async () => (await primary.repo.getAccount(id))?.quotaSummary).toMatchObject({
      weeklyResetTime: start + week, weeklyPercentage: 65
    });
    expect(lookup.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(lookup.mock.calls.every(([, workspace]) => workspace === "fixture-cycle")).toBe(true);
    const saved = await follower.repo.getTokens(id);
    await follower.repo.updateQuota(id, {
      weeklyResetTime: start - 19 * 86400, weeklyWindowMinutes: week / 60, weeklyWindowPresent: true,
      weeklyPercentage: 9, hourlyPercentage: 100, codeReviewPercentage: 100
    });
    await primary.service.refreshRemoteAccountUsage(id);
    await expect.poll(read, { timeout: 5000 }).toMatchObject({ ...expected, refreshStatus: "updated" });
    expect((await follower.repo.getAccount(id))?.quotaSummary).toMatchObject({
      weeklyResetTime: start + week, weeklyPercentage: 65
    });
    lookup.mockRejectedValueOnce(new Error("network unavailable"));
    await primary.service.refreshRemoteAccountUsage(id);
    await expect.poll(read, { timeout: 5000 }).toMatchObject({ quotaUnavailable: true });
    expect((await read())?.tokenUsage).toBeUndefined();
    await primary.service.refreshRemoteAccountUsage(id);
    await expect.poll(read, { timeout: 5000 }).toMatchObject(expected);
    expect(await follower.repo.getTokens(id)).toEqual(saved);
  } finally {
    lookup.mockRestore();
    relay?.server.close();
  }
}, 20_000);

it("sends both isolated profiles to the primary on direct sync and manual refresh", async () => {
  const primary = await createDevice();
  const follower = await createDevice({}, true);
  await primary.service.configureDirect(await availableAddress());
  await pair(primary, follower);
  const first = await addAccount(primary, "profile-one");
  const second = await addAccount(primary, "profile-two");
  const root = getPrivateStatePaths(follower.context).root;
  const reset = Math.floor(Date.now() / 1000) + 3600;
  async function writeUsage(id: string, total: number) {
    const dir = path.join(followerHome(root, id), "sessions");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "same.jsonl"),
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(Date.now() - 1000).toISOString(),
        payload: {
          type: "token_count",
          rate_limits: { primary: { resets_at: reset, window_minutes: 300 } },
          info: { last_token_usage: { input_tokens: total, output_tokens: 0, total_tokens: total } }
        }
      }) + "\n"
    );
  }
  await writeUsage(first, 100);
  await writeUsage(second, 50);
  await primary.service.startCredentialSyncWithPeer([first, second], follower.id);
  const read = async () => {
    await follower.service.poll();
    await primary.service.poll();
    return Object.fromEntries(
      (primary.service.getDashboardView().accountUsageSources ?? []).map((source) => [
        source.accountId,
        source.lifetimeTokenUsage?.totalTokens
      ])
    );
  };
  await expect.poll(read, { timeout: 5000 }).toEqual({ [first]: 100, [second]: 50 });
  await writeUsage(first, 125);
  await primary.service.refreshRemoteAccountUsage(first);
  await expect.poll(read, { timeout: 5000 }).toEqual({ [first]: 125, [second]: 50 });
}, 15000);

it.each(["direct", "relay"])(
  "upgrades an existing follower over %s without pairing again and accepts the next primary token",
  async (transport) => {
    const relay = transport === "relay" ? await openRelay() : undefined;
    const options = relay ? { relayUrl: () => relay.url, bootstrapToken: () => relay.bootstrapToken } : {};
    try {
      const [primary, follower] = await Promise.all([createDevice(options), createDevice(options)]);
      if (relay) {
        await Promise.all([primary.service.poll(), follower.service.poll()]);
        await primary.service.addPeerById(follower.id);
        await follower.service.poll();
        await follower.service.acceptRequest(follower.service.getDashboardView().pendingRequests[0]!.id, true);
        await primary.service.poll();
      } else {
        await primary.service.configureDirect(await availableAddress());
        await pair(primary, follower);
      }
      const id = await addAccount(primary, "old-share");
      await primary.service.startCredentialSyncWithPeer([id], follower.id);
      await follower.service.poll();
      const root = getPrivateStatePaths(follower.context).root;
      const desktop = path.join(root, "旧桌面 & test");
      await mkdir(desktop);
      const oldPath = path.join(desktop, "auth.json");
      const accounts = await follower.repo.listAccounts();
      const account = accounts.find((a) => a.id === id)!;
      expect(account.credentialSync?.role).toBe("follower");
      const syncId = account.credentialSync!.syncId;
      const initial = await follower.repo.getTokens(id);
      const auth = buildCodexImportFile(initial!);
      expect(legacyFollowerLogin(auth, account)).toBe(true);
      for (const other of [
        { ...auth, OPENAI_API_KEY: "personal" },
        { ...auth, tokens: { ...auth.tokens!, refresh_token: "personal" } },
        { ...auth, tokens: { ...auth.tokens!, refresh_token: undefined } },
        { ...auth, tokens: { ...auth.tokens!, account_id: "other" } },
        { ...auth, tokens: { ...auth.tokens!, id_token: "malformed" } }
      ])
        expect(legacyFollowerLogin(other, account)).toBe(false);
      await writeFile(oldPath, JSON.stringify(auth));
      let current: string | undefined;
      registerFollowerRouter({
        current: () => current,
        select: async (home) => {
          current = home;
        }
      });
      await follower.repo.switchAccount(id);
      const cliAuth = path.join(followerHome(root, id), "auth.json");
      const store = new SecretStore(follower.context.secrets, getPrivateStatePaths(follower.context).accountsSecrets);
      await store.deleteTokens(id);
      await rm(cliAuth);
      expect(await follower.repo.getTokens(id, { forceReload: true })).toBeUndefined();
      const clear = () =>
        cleanFollowerDesktop(desktop, accounts, async (dir, match) => {
          // Exercise native file cleanup on Windows. Never access the developer's Keychain.
          if (process.platform !== "darwin") return clearStoredLogin(dir, match);
          if (!match(JSON.parse(await readFile(oldPath, "utf8")))) return false;
          await rm(oldPath);
          return true;
        });
      expect(await clear()).toBe(true);
      await expect(stat(oldPath)).rejects.toMatchObject({ code: "ENOENT" });
      await writeFile(oldPath, JSON.stringify(auth));
      expect(await clear()).toBe(true);
      const run = () => upgradeFollowers(root, desktop, path.resolve("runtime/ide-history.cjs"), accounts);
      await run();
      expect(await run()).toBeUndefined();
      await expect
        .poll(
          async () => {
            await primary.service.poll();
            await follower.service.poll();
            return (await follower.repo.getTokens(id))?.accessToken;
          },
          { timeout: 4000 }
        )
        .toBe(initial!.accessToken);
      expect((await follower.repo.getAccount(id))?.credentialSync?.syncId).toBe(syncId);
      expect(JSON.parse(await readFile(cliAuth, "utf8")).tokens.access_token).toBe(initial!.accessToken);
      await primary.repo.updateTokens(id, credentials("old-share", 2));
      await expect
        .poll(
          async () => {
            await primary.service.poll();
            await follower.service.poll();
            return (await follower.repo.getTokens(id))?.accessToken;
          },
          { timeout: 5000 }
        )
        .toBe(credentials("old-share", 2).accessToken);
      expect((await follower.repo.getAccount(id))?.credentialSync?.syncId).toBe(syncId);
      expect(JSON.parse(await readFile(cliAuth, "utf8")).tokens).toMatchObject({
        access_token: credentials("old-share", 2).accessToken,
        refresh_token: ""
      });
      await expect(stat(oldPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (relay)
        await new Promise<void>((resolve) => {
          relay.server.close(() => resolve());
          relay.server.closeAllConnections();
        });
    }
  },
  15000
);
