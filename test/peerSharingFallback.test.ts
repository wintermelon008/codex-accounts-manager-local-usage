import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { NetworkError } from "../src/core/errors";
import { configureCodexProxyEnvironment, disposeCodexProxyEnvironment } from "../src/infrastructure/config/proxyEnvironment";
import * as crypto from "../src/sharing/crypto";
import { PeerMailbox } from "../src/sharing/peerMailbox";
import { PeerSharing } from "../src/sharing/peerSharing";
import * as network from "../src/utils/network";

const devices: { peer: PeerSharing; directory: string }[] = [];
const primary = "http://127.0.0.2:43121";
const exchangePath = "/v1/sharing/exchange";

afterEach(async () => {
  disposeCodexProxyEnvironment();
  vi.restoreAllMocks();
  for (const { peer, directory } of devices.splice(0)) {
    await peer.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

async function makePeer(backup?: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "manager-peer-backup-"));
  const keys = crypto.generateSharingKeyMaterial();
  const profile = {
    userId: crypto.deriveSharingUserId(keys.identityPublicKey),
    displayName: "Backup fixture",
    identityPublicKey: keys.identityPublicKey,
    encryptionPublicKey: keys.encryptionPublicKey
  };
  const peer = new PeerSharing(directory, () => profile, () => keys, () => undefined, {
    lookupBackupAddress: (address) => address === primary ? backup : undefined
  });
  devices.push({ peer, directory });
  await peer.initialize();
  return { peer, profile };
}

async function makePair() {
  const portReservation = createServer();
  portReservation.listen(0, "127.0.0.1");
  await once(portReservation, "listening");
  const backup = `http://127.0.0.1:${(portReservation.address() as { port: number }).port}`;
  await new Promise<void>((resolve) => portReservation.close(() => resolve()));
  const [host, guest] = await Promise.all([makePeer(), makePeer(backup)]);
  await host.peer.configure(backup);
  const invite = host.peer.createInvitation();
  const prefix = "manager-peer:";
  const decoded = JSON.parse(Buffer.from(invite.slice(prefix.length), "base64url").toString("utf8"));
  const invitation = prefix + Buffer.from(JSON.stringify({ ...decoded, url: primary })).toString("base64url");
  return { host, guest, backup, invitation };
}

it("does not use the backup when the peer explicitly rejects an invitation", async () => {
  const { guest, invitation } = await makePair();
  const send = vi.spyOn(network, "fetchWithTimeout").mockResolvedValueOnce(new Response(
    JSON.stringify({ error: "Invitation rejected" }), { status: 403 }
  ));
  await expect(guest.peer.join(invitation)).rejects.toThrow("Invitation rejected");
  expect(send.mock.calls.map(([url]) => url)).toEqual([primary + exchangePath]);
});

it("reaches a private primary peer while a Manager HTTP proxy is configured", async () => {
  const { host, guest } = await makePair();
  configureCodexProxyEnvironment({ httpProxy: "http://127.0.0.1:1", noProxy: "localhost" });

  await expect(guest.peer.join(host.peer.createInvitation())).resolves.toBe("pending");
  expect(host.peer.contacts).toEqual([expect.objectContaining({ state: "pending" })]);
});

it("keeps an outgoing contact when the invitation response is lost after delivery", async () => {
  const { host, guest, backup, invitation } = await makePair();
  const send = network.fetchWithTimeout;
  let dropResponse = true;
  vi.spyOn(network, "fetchWithTimeout").mockImplementation(async (url, ...args) => {
    const response = await send(url, ...args);
    if (dropResponse && String(url) === backup + exchangePath) {
      dropResponse = false;
      throw new NetworkError("response lost after delivery");
    }
    return response;
  });

  await expect(guest.peer.join(invitation)).rejects.toThrow("response lost after delivery");
  expect(host.peer.contacts).toEqual([expect.objectContaining({ state: "pending" })]);
  expect(guest.peer.contacts).toEqual([expect.objectContaining({ state: "pending" })]);

  await host.peer.respond(guest.profile.userId, true);
  await guest.peer.poll(host.profile.userId);
  expect(guest.peer.contacts).toEqual([expect.objectContaining({ state: "trusted" })]);
});

it("reuses an in-flight operation across routes and returns to the primary after recovery", async () => {
  const { host, guest, backup, invitation } = await makePair();
  const send = network.fetchWithTimeout;
  let dropPrimaryResponse = false;
  let primaryResult: Promise<Response> | undefined;
  let primaryStarted!: () => void;
  const waitForPrimary = new Promise<void>((resolve) => { primaryStarted = resolve; });
  const operationUrl = "/v1/sharing/usage-requests";
  const exchangeRequests = vi.spyOn(network, "fetchWithTimeout").mockImplementation(async (url, ...args) => {
    if (url === primary + exchangePath && dropPrimaryResponse) {
      primaryResult = send(backup + exchangePath, ...args);
      await waitForPrimary;
      throw new NetworkError("Primary timed out after delivering the request");
    }
    return send(backup + exchangePath, ...args);
  });
  await guest.peer.join(invitation);
  await host.peer.respond(guest.profile.userId, true);
  await guest.peer.poll(host.profile.userId);

  const decrypt = crypto.decryptSharingPayload;
  const deliveredIds: string[] = [];
  vi.spyOn(crypto, "decryptSharingPayload").mockImplementation((...args) => {
    const value = decrypt(...args) as { id: string; operation?: { path: string } };
    if (value.operation?.path === operationUrl) {
      deliveredIds.push(value.id);
    }
    return value;
  });
  let finishOperation!: () => void;
  const waitForCompletion = new Promise<void>((resolve) => { finishOperation = resolve; });
  const originalRequest = PeerMailbox.prototype.request;
  let applied = 0;
  vi.spyOn(PeerMailbox.prototype, "request").mockImplementation(async function (this: PeerMailbox, operation, isRemote) {
    if (isRemote && operation.path === operationUrl) {
      applied++;
      primaryStarted();
      await waitForCompletion;
      return { requests: [{ id: "operation-result" }] };
    }
    return originalRequest.call(this, operation, isRemote);
  });

  dropPrimaryResponse = true;
  const operation = guest.peer.request(host.profile.userId, operationUrl, { method: "POST", body: "{}" });
  try {
    await expect.poll(() => deliveredIds.length).toBe(2);
    expect(deliveredIds[0]).toBe(deliveredIds[1]);
  } finally {
    finishOperation();
    await Promise.allSettled([operation, primaryResult]);
  }
  expect(await operation).toEqual({ requests: [{ id: "operation-result" }] });
  expect(applied).toBe(1);

  dropPrimaryResponse = false;
  exchangeRequests.mockClear();
  await guest.peer.poll(host.profile.userId);
  expect(exchangeRequests.mock.calls.map(([url]) => url)).toEqual([backup + exchangePath]);
  const recoveredAt = Date.now() + 31_000;
  vi.spyOn(Date, "now").mockReturnValue(recoveredAt);
  exchangeRequests.mockClear();
  await guest.peer.poll(host.profile.userId);
  expect(exchangeRequests.mock.calls.map(([url]) => url)).toEqual([primary + exchangePath]);
});
