import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { loadSharingConfig } from "../src/config.mjs";
import { createGatewayServer, listen } from "../src/server.mjs";
import { createSharingRelay } from "../src/sharing-relay.mjs";

it("continues one group's bidirectional sharing, usage and active loans on a standalone Relay", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "manager-sharing-standalone-"));
  const servers = new Set();
  t.after(async () => {
    await Promise.all([...servers].map(close));
    await rm(directory, { recursive: true, force: true });
  });

  async function start(stateDir, bootstrapToken, sharingOnly) {
    const config = loadSharingConfig({
      MANAGER_GATEWAY_SHARING_STATE_DIR: stateDir,
      MANAGER_GATEWAY_SHARING_BOOTSTRAP_TOKEN: bootstrapToken
    });
    const sharingRelay = createSharingRelay(config.sharing);
    await sharingRelay.init();
    const server = createGatewayServer({ config, sharingRelay, sharingOnly });
    const address = await listen(server, config.server.host, 0);
    servers.add(server);
    return { server, url: `http://${address.host}:${address.port}` };
  }

  async function close(server) {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    servers.delete(server);
  }

  const oldDirectory = path.join(directory, "embedded");
  const newDirectory = path.join(directory, "standalone");
  const original = await start(oldDirectory, "old-enrollment", false);
  let url = original.url;
  const sharing = (token, route, options) => json(url, `/v1/sharing${route}`, { token, ...options });

  async function register(displayName) {
    return sharing("old-enrollment", "/register", {
      method: "POST", status: 201,
      body: { displayName, userId: `rw_${randomUUID()}`, identityPublicKey: randomUUID(), encryptionPublicKey: randomUUID() }
    });
  }

  async function pair(owner, peer) {
    const request = await sharing(owner.mailboxToken, "/requests", {
      method: "POST", status: 201, body: { toUserId: peer.profile.userId }
    });
    await sharing(peer.mailboxToken, `/requests/${request.id}/accept`, { method: "POST" });
  }

  async function sync(owner, peer, ciphertext) {
    const initial = { version: 1, eventId: randomUUID(), envelope: { ciphertext } };
    return sharing(owner.mailboxToken, "/credential-syncs", {
      method: "POST", status: 201,
      body: { ...initial, syncId: randomUUID(), recipientUserId: peer.profile.userId }
    });
  }

  const [a, b, c] = await Promise.all(["A", "B", "C"].map(register));
  await pair(a, b);
  await pair(a, c);
  const [ab, ba, ac] = await Promise.all([sync(a, b, "A to B"), sync(b, a, "B to A"), sync(a, c, "A to C")]);
  const matchInbox = async (device, expected) => {
    const { credentialSyncs } = await sharing(device.mailboxToken, "/credential-syncs/inbox");
    assert.deepEqual(credentialSyncs.map(({ syncId }) => syncId), [expected.syncId]);
  };

  const abRoute = `/credential-syncs/${ab.syncId}`;
  await sharing(b.mailboxToken, `${abRoute}/ack`, { method: "POST", body: { version: 1 } });
  const { requests: [refresh] } = await sharing(a.mailboxToken, "/usage-requests", {
    method: "POST", status: 201, body: { syncIds: [ab.syncId], refresh: true }
  });
  const usage = { revision: 1, eventId: randomUUID(), envelope: { ciphertext: "B usage" } };
  await sharing(b.mailboxToken, "/usage-updates", {
    method: "POST", status: 201, body: { ...usage, syncId: ab.syncId }
  });
  const transfer = await sharing(a.mailboxToken, "/transfers", {
    method: "POST", status: 201,
    body: { recipientUserId: c.profile.userId, expiresAt: Date.now() + 60_000, envelope: { ciphertext: "loan" } }
  });
  const transferRoute = `/transfers/${transfer.id}`;
  await sharing(c.mailboxToken, `${transferRoute}/ack`, {
    method: "POST", body: { status: "completed", imported: 1, poolEnabled: 1 }
  });

  await close(original.server);
  await mkdir(newDirectory);
  const stateFile = "sharing-relay-v1.json";
  await copyFile(path.join(oldDirectory, stateFile), path.join(newDirectory, stateFile));
  const migrated = await start(newDirectory, "new-enrollment", true);
  url = migrated.url;

  assert.deepEqual(await json(url, "/healthz"), {
    ok: true, service: "codex-accounts-manager-sharing-relay", api: "v1", sharingRelayConfigured: true
  });
  for (const route of ["/v1/sessions", "/v1/attachments", "/v1/manager/accounts", "/v1/usage/today"]) {
    await json(url, route, { token: a.mailboxToken, status: 404 });
  }
  await json(url, "/v1/sharing/me", { status: 401 });
  await sharing("old-enrollment", "/me", { status: 401 });
  for (const [device, expected] of [[a, ba], [b, ab], [c, ac]]) {
    assert.equal((await sharing(device.mailboxToken, "/me")).userId, device.profile.userId);
    await matchInbox(device, expected);
  }
  await sharing(c.mailboxToken, abRoute, { status: 404 });
  assert.equal((await sharing(b.mailboxToken, abRoute)).acknowledgedVersion, 1);
  assert.equal((await sharing(c.mailboxToken, `/credential-syncs/${ac.syncId}`)).acknowledgedVersion, 0);

  const update = { version: 2, eventId: randomUUID(), envelope: { ciphertext: "A to B updated" } };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await sharing(a.mailboxToken, `${abRoute}/snapshot`, { method: "PUT", body: update })).version, 2);
  }
  await sharing(b.mailboxToken, `${abRoute}/ack`, { method: "POST", body: { version: 2 } });
  assert.equal((await sharing(a.mailboxToken, abRoute)).acknowledgedVersion, 2);

  const followerInbox = await sharing(b.mailboxToken, "/credential-syncs/inbox");
  assert.equal(followerInbox.usageRequests[0].id, refresh.id);
  assert.equal(followerInbox.usageRequests[0].refresh, true);
  await sharing(b.mailboxToken, `/usage-requests/${refresh.id}/response`, {
    method: "POST", body: { ...usage, revision: 2, eventId: randomUUID() }
  });
  const sent = await sharing(a.mailboxToken, "/credential-syncs/sent");
  assert.equal(sent.usageRequests[0].response.revision, 2);
  assert.deepEqual(sent.usageRequests[0].response.envelope, usage.envelope);
  await sharing(a.mailboxToken, `/usage-requests/${refresh.id}/ack`, { method: "POST" });
  assert.deepEqual((await sharing(a.mailboxToken, "/credential-syncs/sent")).usageRequests, []);
  const ownerInbox = await sharing(a.mailboxToken, "/credential-syncs/inbox");
  assert.deepEqual(ownerInbox.usageUpdates.map(({ syncId, envelope }) => ({ syncId, envelope })), [
    { syncId: ab.syncId, envelope: usage.envelope }
  ]);
  await sharing(a.mailboxToken, `/usage-updates/${ab.syncId}/ack`, { method: "POST", body: { revision: 1 } });
  assert.deepEqual((await sharing(a.mailboxToken, "/credential-syncs/inbox")).usageUpdates, []);

  assert.equal((await sharing(c.mailboxToken, transferRoute)).state, "delivered");
  assert.equal((await sharing(c.mailboxToken, `${transferRoute}/return`, { method: "POST" })).state, "returned");
});

it("delivers an opaque primary stop notice through restart and still accepts legacy stops", async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "manager-sharing-stop-"));
  const options = { stateDir, bootstrapToken: "fixture" };
  const relay = createSharingRelay(options);
  await relay.init();
  const server = createGatewayServer({ config: { server: {} }, sharingRelay: relay, sharingOnly: true });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(stateDir, { recursive: true, force: true });
  });
  const address = await listen(server, "127.0.0.1", 0);
  const url = `http://${address.host}:${address.port}/v1/sharing`;
  const register = (displayName) => relay.registerProfile({
    displayName, userId: `rw_${randomUUID()}`, identityPublicKey: randomUUID(), encryptionPublicKey: randomUUID()
  }, options.bootstrapToken);
  const primary = await register("primary");
  const follower = await register("follower");
  const from = primary.profile.userId;
  const to = follower.profile.userId;
  const friend = await relay.createRequest(from, to, primary.mailboxToken);
  await relay.updateRequest(friend.id, to, true, follower.mailboxToken);
  const start = () => relay.createCredentialSync(from, {
    syncId: randomUUID(), recipientUserId: to, version: 1, eventId: randomUUID(), envelope: { ciphertext: "credentials" }
  }, primary.mailboxToken);
  const stop = (sync, device, body, status = 200) => json(url, `/credential-syncs/${sync.syncId}/stop`, {
    method: "POST", token: device.mailboxToken, status, body
  });
  const legacy = await stop(await start(), follower);
  assert.equal(legacy.state, "stopped");
  assert.equal(legacy.noticeEnvelope, undefined);
  assert.equal(legacy.envelope, undefined);
  const sync = await start();
  const noticeEnvelope = {
    schema: "codex-account-sharing-envelope/v1", senderUserId: from, recipientUserId: to,
    senderIdentityPublicKey: primary.profile.identityPublicKey, ephemeralPublicKey: "ephemeral",
    salt: "salt", nonce: "nonce", authTag: "tag", ciphertext: "notice", createdAt: Date.now(), signature: "signature"
  };
  await stop(sync, follower, { noticeEnvelope }, 403);
  await stop(sync, primary, { noticeEnvelope: { ...noticeEnvelope, recipientUserId: from } }, 400);
  await stop(sync, primary, { noticeEnvelope: { ...noticeEnvelope, ciphertext: "x".repeat(33 * 1024) } }, 400);
  assert.equal((await relay.getCredentialSync(sync.syncId, to, follower.mailboxToken)).state, "active");
  const stopped = await stop(sync, primary, { noticeEnvelope: { ...noticeEnvelope, unexpected: "private" } });
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.envelope, undefined);
  assert.deepEqual(stopped.noticeEnvelope, noticeEnvelope);
  assert.deepEqual(await stop(sync, primary), stopped);
  const restarted = createSharingRelay(options);
  await restarted.init();
  assert.deepEqual(await restarted.listIncomingCredentialSyncs(to, follower.mailboxToken), [stopped]);
  await restarted.acknowledgeCredentialSync(sync.syncId, to, { version: sync.version }, follower.mailboxToken);
  assert.deepEqual(await restarted.listIncomingCredentialSyncs(to, follower.mailboxToken), []);
});

async function json(url, route, { token, method = "GET", status = 200, body } = {}) {
  const headers = {};
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const response = await fetch(url + route, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5_000)
  });
  const result = await response.json();
  assert.equal(response.status, status, `${method} ${route}`);
  return result;
}
