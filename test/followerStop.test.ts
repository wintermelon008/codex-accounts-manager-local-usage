import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAuthJsonPath } from "../src/codex/authFile";
import type { CodexAccountsIndex } from "../src/core/types";
import { createNodeAccountsContext } from "../src/runtime/nodeHost";
import { AccountSharingService } from "../src/sharing/accountSharingService";
import type { CredentialSyncRecord } from "../src/sharing/types";
import { AccountsRepository } from "../src/storage/accounts";
import { getPrivateStatePaths } from "../src/storage/privateState";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const { promisify } = await import("node:util");
  const run = promisify(actual.execFile);
  return {
    ...actual,
    execFile: Object.assign(vi.fn(actual.execFile), {
      [promisify.custom]: (...args: Parameters<typeof run>) => {
        if (args[0] === "security") {
          return Promise.reject(Object.assign(new Error("Fixture Keychain item missing"), { code: 44 }));
        }
        return run(...args);
      }
    })
  };
});

const accountId = "fixture-follower-account";
const syncId = "fixture-follower-sync";
const peerUserId = "fixture-primary";
const sentPath = "/v1/sharing/credential-syncs/sent";
const ackPath = `/v1/sharing/credential-syncs/${syncId}/ack`;

async function createFollower() {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-follower-stop-"));
  const context = {
    ...createNodeAccountsContext(directory),
    globalState: { get: vi.fn(), update: vi.fn(async () => undefined) }
  };
  const indexPath = getPrivateStatePaths(context).accountsIndex;
  await writeFile(indexPath, JSON.stringify({
    accounts: [{
      id: accountId,
      email: "follower@example.invalid",
      isActive: false,
      createdAt: 1,
      updatedAt: 1,
      credentialSync: { syncId, role: "follower", peerUserId, since: 1 }
    }]
  }));
  const repo = new AccountsRepository(context);
  const service = new AccountSharingService(context, repo, vi.fn(), {
    now: () => 10,
    relayUrl: () => "https://relay.example.invalid"
  });
  await service.initialize();
  vi.spyOn(service, "poll").mockResolvedValue(undefined);
  const runtime = service as unknown as {
    state: { credentialSyncs: CredentialSyncRecord[] };
    relayToken: string;
    relayRegistrationValidatedAt: number;
    pollCredentialSyncs(): Promise<void>;
    request(route: string, init?: RequestInit): Promise<unknown>;
  };
  runtime.relayToken = "fixture-relay-token";
  runtime.relayRegistrationValidatedAt = 10;
  runtime.state.credentialSyncs = [{
    syncId, role: "follower", state: "active", peerUserId, accountIds: [accountId], version: 1, createdAt: 1
  }];
  const stopped = { syncId, state: "stopped", version: 2 };
  const request = vi.spyOn(runtime, "request").mockImplementation(async (route) => {
    if (route.endsWith("/inbox")) {
      return { credentialSyncs: [stopped] };
    }
    return route === sentPath ? { credentialSyncs: [] } : stopped;
  });
  const persistIndex = vi.spyOn(repo as unknown as {
    persistIndex(index: CodexAccountsIndex, baseIndex: CodexAccountsIndex): Promise<CodexAccountsIndex>;
  }, "persistIndex");
  return { directory, indexPath, repo, service, runtime, request, persistIndex };
}

let fixture: Awaited<ReturnType<typeof createFollower>>;

beforeEach(async () => {
  fixture = await createFollower();
});

afterEach(async () => {
  fixture.persistIndex.mockRestore();
  await fixture.service.dispose();
  fixture.repo.dispose();
  await rm(getAuthJsonPath(), { force: true });
  await rm(fixture.directory, { recursive: true, force: true });
});

it("completes a remote stop and continues polling with a malformed auth file", async () => {
  await writeFile(getAuthJsonPath(), "{");
  await fixture.runtime.pollCredentialSyncs();

  expect(await readFile(getAuthJsonPath(), "utf8")).toBe("{");
  expect(JSON.parse(await readFile(fixture.indexPath, "utf8")).accounts).toEqual([]);
  expect(fixture.service.getCredentialSyncs()).toEqual([]);
  expect(fixture.request).toHaveBeenCalledWith(ackPath, expect.objectContaining({ method: "POST" }));
  expect(fixture.request).toHaveBeenCalledWith(sentPath);
});

it("retains a failed stop and retries the index write before clearing the relationship", async () => {
  const { service, runtime, request, persistIndex, indexPath } = fixture;
  persistIndex.mockRejectedValue(new Error("fixture disk write failure"));

  await expect(service.stopCredentialSyncForAccount(accountId, syncId)).rejects.toThrow("fixture disk write failure");
  expect(service.getCredentialSyncs()).toMatchObject([{ syncId, pendingStop: true }]);
  expect(JSON.parse(await readFile(indexPath, "utf8")).accounts).toMatchObject([{ id: accountId }]);

  await expect(runtime.pollCredentialSyncs()).rejects.toThrow("fixture disk write failure");
  expect(request).toHaveBeenCalledWith(sentPath);
  expect(request.mock.calls.some(([route]) => route === ackPath)).toBe(false);
  expect(service.getCredentialSyncs()).toMatchObject([{ syncId, pendingStop: true }]);

  persistIndex.mockRestore();
  await runtime.pollCredentialSyncs();
  expect(request).toHaveBeenCalledWith(ackPath, expect.objectContaining({ method: "POST" }));
  expect(service.getCredentialSyncs()).toEqual([]);
  expect(JSON.parse(await readFile(indexPath, "utf8")).accounts).toEqual([]);
});
