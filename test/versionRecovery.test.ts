import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptSharingPayload, deriveSharingUserId, encryptSharingPayload, generateSharingKeyMaterial } from "../src/sharing/crypto";
import type { SharingPeer, SharingTransfer } from "../src/sharing/types";
import {
  accountBinding, answerVersionProbe, confirmedUpgrade, createVersionProbe, isVersionRecovery,
  peerBinding, VERSION_PROBE, type VersionProbe, type VersionRecovery
} from "../src/sharing/versionRecovery";

const now = 1_800_000_000_000;

function device() {
  const keys = generateSharingKeyMaterial();
  const peer: SharingPeer = {
    userId: deriveSharingUserId(keys.identityPublicKey),
    identityPublicKey: keys.identityPublicKey,
    encryptionPublicKey: keys.encryptionPublicKey,
    relationship: "trusted", addedAt: now - 500, displayName: "Fixture"
  };
  return { keys, peer };
}

function exchange(version = "0.1.22-l8") {
  const owner = device();
  const follower = device();
  const probe = createVersionProbe(randomUUID(), now);
  const transfer: SharingTransfer = {
    id: randomUUID(), state: "pending", createdAt: now, updatedAt: now,
    fromUserId: owner.peer.userId, toUserId: follower.peer.userId, expiresAt: probe.expiresAt,
    envelope: encryptSharingPayload(
      probe, owner.keys, owner.peer.userId, follower.peer.userId, follower.peer.encryptionPublicKey, now
    )
  };
  const received = decryptSharingPayload(transfer.envelope, follower.keys, follower.peer.userId, owner.peer) as VersionProbe;
  const answer = (at: number) =>
    answerVersionProbe(received, transfer, owner.peer, follower.keys, follower.peer.userId, version, at);
  const reply = answer(now + 1);
  const returned: SharingTransfer = {
    ...transfer, state: "returned", returnEnvelopes: [{ accountIds: [], envelope: reply }]
  };
  const recovery: VersionRecovery = {
    syncId: probe.syncId, peerUserId: follower.peer.userId, peerKey: peerBinding(follower.peer),
    accounts: [{ id: "local-account", binding: "local-binding" }], reason: "outdated", priorVersion: "0.1.22-l7",
    probe: { transferId: transfer.id, nonce: probe.nonce, expiresAt: transfer.expiresAt }
  };
  const check = (pending = recovery, delivery = returned, from = follower.peer, at = now + 2, local = "0.1.22-l10") =>
    confirmedUpgrade(pending, delivery, from, owner.keys, owner.peer.userId, local, at);
  return { owner, follower, recovery, received, answer, reply, returned, check };
}

describe("automatic version recovery", () => {
  it("exchanges only version and challenge data while the owner keeps the account list", () => {
    const { owner, follower, recovery, received, reply, returned, check } = exchange();
    expect(isVersionRecovery(recovery)).toBe(true);
    expect(received).toStrictEqual({
      schema: VERSION_PROBE, syncId: recovery.syncId, nonce: recovery.probe!.nonce, expiresAt: returned.expiresAt
    });
    expect(decryptSharingPayload(reply, owner.keys, owner.peer.userId, follower.peer)).toStrictEqual({
      schema: "codex-manager-version-reply/v1", syncId: recovery.syncId, nonce: received.nonce,
      transferId: returned.id, version: "0.1.22-l8"
    });
    expect(check()).toBe(true);
    expect(check({ ...recovery, reason: "unknownExpired", priorVersion: undefined })).toBe(true);
  });

  it("requires a fresh challenge and a returned, signed answer for the exact sharing relationship", () => {
    const { recovery, received, answer, returned, check } = exchange();
    const next = createVersionProbe(recovery.syncId, now);
    expect(next.nonce).not.toBe(received.nonce);
    expect(check({ ...recovery, probe: { ...recovery.probe!, nonce: next.nonce } })).toBe(false);
    expect(check({ ...recovery, syncId: randomUUID() })).toBe(false);
    const id = randomUUID();
    expect(check({ ...recovery, probe: { ...recovery.probe!, transferId: id } }, { ...returned, id })).toBe(false);
    expect(check(recovery, { ...returned, state: "cancelled" })).toBe(false);
    expect(check(recovery, { ...returned, returnEnvelopes: [] })).toBe(false);
    expect(check(recovery, { ...returned, expiresAt: received.expiresAt + 1 })).toBe(false);
    expect(() => answer(received.expiresAt)).toThrow();
    expect(check(recovery, returned, undefined, received.expiresAt - 1)).toBe(true);
    expect(check(recovery, returned, undefined, received.expiresAt)).toBe(false);
  });

  it("rejects a different signing identity, a re-paired device and a peer that lost trust", () => {
    const { owner, follower, recovery, returned, reply, check } = exchange();
    const other = device();
    const payload = decryptSharingPayload(reply, owner.keys, owner.peer.userId, follower.peer);
    const wrongSigner = encryptSharingPayload(
      payload, other.keys, other.peer.userId, owner.peer.userId, owner.peer.encryptionPublicKey, now
    );
    const tampered = { ...reply, ciphertext: reply.ciphertext + "A" };
    expect(check(recovery, { ...returned, returnEnvelopes: [{ accountIds: [], envelope: tampered }] })).toBe(false);
    expect(check(recovery, { ...returned, returnEnvelopes: [{ accountIds: [], envelope: wrongSigner }] })).toBe(false);
    expect(check(recovery, returned, { ...follower.peer, addedAt: now })).toBe(false);
    expect(check(recovery, returned, { ...follower.peer, relationship: "pending_outgoing" })).toBe(false);
    expect(check(recovery, { ...returned, toUserId: other.peer.userId }, other.peer)).toBe(false);
  });

  it.each(["", "0.1.22-dev", "0.1.21-l9", "0.1.22-l6", "0.1.22-l7"])(
    "rejects a signed but ineligible version %j", (version) => {
      const { recovery, returned, check } = exchange(version);
      // Even if the owner later downgrades, the old follower must still have upgraded.
      expect(check(recovery, returned, undefined, now + 2, "0.1.22-l8")).toBe(false);
    }
  );

  it("keeps a genuine upgrade paused if the owner is still three releases ahead", () => {
    const { recovery, returned, check } = exchange();
    expect(check(recovery, returned, undefined, now + 2, "0.1.22-l11")).toBe(false);
  });

  it("excludes manual stops and account replacements from the recovery scope", () => {
    const { recovery } = exchange();
    expect(isVersionRecovery({ ...recovery, reason: "manual" })).toBe(false);
    expect(isVersionRecovery({ ...recovery, accounts: [] })).toBe(false);
    const account = {
      id: "local", userId: "person", accountId: "workspace", email: "test@example.invalid",
      isActive: false, createdAt: 1, updatedAt: 2, importedAt: 1
    };
    expect(accountBinding({ ...account, updatedAt: 3 })).toBe(accountBinding(account));
    expect(accountBinding({ ...account, importedAt: 4 })).not.toBe(accountBinding(account));
    expect(accountBinding({ ...account, accountId: "other" })).not.toBe(accountBinding(account));
  });
});
