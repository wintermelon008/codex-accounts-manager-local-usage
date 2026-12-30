import { createHash, randomUUID } from "node:crypto";
import type { CodexAccountRecord } from "../core/types";
import { decryptSharingPayload, encryptSharingPayload, type SharingKeyMaterial } from "./crypto";
import { canResumeVersion, reportedVersion } from "./sharingPolicy";
import type { SharingPeer, SharingTransfer } from "./types";

export const VERSION_PROBE = "codex-manager-version-probe/v1";
const VERSION_REPLY = "codex-manager-version-reply/v1";
const PROBE_MS = 5 * 60_000;

/** Owner-local authorization to re-share exactly these accounts with this peer.
 * Never persist login material or accept an account list from a reply. */
export type VersionRecovery = {
  syncId: string;
  peerUserId: string;
  peerKey: string;
  pairingId?: string;
  accounts: Array<{ id: string; binding: string }>;
  reason: "outdated" | "unknownExpired";
  priorVersion?: string;
  probe?: { transferId: string; nonce: string; expiresAt: number };
};

export type VersionProbe = { schema: typeof VERSION_PROBE; syncId: string; nonce: string; expiresAt: number };

function fingerprint(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function peerBinding(peer: SharingPeer): string {
  return fingerprint([peer.userId, peer.identityPublicKey, peer.encryptionPublicKey, peer.addedAt]);
}

export function accountBinding(account: CodexAccountRecord): string {
  return fingerprint([account.id, account.accountId, account.userId, account.createdAt, account.importedAt]);
}

function shortId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256;
}

export function isVersionRecovery(value: unknown): value is VersionRecovery {
  if (!value || typeof value !== "object") return false;
  const item = value as VersionRecovery;
  return shortId(item.syncId) && shortId(item.peerUserId) && shortId(item.peerKey) &&
    (item.pairingId === undefined || shortId(item.pairingId)) &&
    (item.reason === "outdated" || item.reason === "unknownExpired") &&
    (item.reason !== "outdated" || !!reportedVersion(item.priorVersion)) &&
    Array.isArray(item.accounts) && item.accounts.length > 0 && item.accounts.length <= 50 &&
    item.accounts.every((a) => a && shortId(a.id) && shortId(a.binding)) &&
    (!item.probe || (shortId(item.probe.transferId) && shortId(item.probe.nonce) && Number.isFinite(item.probe.expiresAt)));
}

export function createVersionProbe(syncId: string, now: number): VersionProbe {
  return { schema: VERSION_PROBE, syncId, nonce: randomUUID(), expiresAt: now + PROBE_MS };
}

export function answerVersionProbe(
  probe: VersionProbe, transfer: SharingTransfer, peer: SharingPeer,
  keys: SharingKeyMaterial, self: string, version: string, now: number
) {
  if (!shortId(probe.nonce) || !shortId(probe.syncId) || probe.expiresAt !== transfer.expiresAt ||
      probe.expiresAt <= now || transfer.toUserId !== self || transfer.fromUserId !== peer.userId) {
    throw new Error("Invalid version request");
  }
  return encryptSharingPayload({
    schema: VERSION_REPLY, syncId: probe.syncId, nonce: probe.nonce, transferId: transfer.id, version
  }, keys, self, peer.userId, peer.encryptionPublicKey, now);
}

export function confirmedUpgrade(
  pending: VersionRecovery, transfer: SharingTransfer, peer: SharingPeer,
  keys: SharingKeyMaterial, self: string, localVersion: string, now: number
): boolean {
  const probe = pending.probe;
  if (!probe || probe.expiresAt <= now || transfer.id !== probe.transferId ||
      transfer.expiresAt !== probe.expiresAt || transfer.state !== "returned" ||
      peer.relationship !== "trusted" || pending.peerKey !== peerBinding(peer) ||
      transfer.fromUserId !== self || transfer.toUserId !== pending.peerUserId || peer.userId !== pending.peerUserId) {
    return false;
  }
  return (transfer.returnEnvelopes ?? []).some(({ envelope }) => {
    try {
      const response = decryptSharingPayload(envelope, keys, self, peer) as {
        schema: string; syncId: string; nonce: string; transferId: string; version: string;
      };
      return response?.schema === VERSION_REPLY && response.syncId === pending.syncId &&
        response.transferId === transfer.id && response.nonce === probe.nonce &&
        canResumeVersion(localVersion, response.version, pending.priorVersion);
    } catch {
      return false;
    }
  });
}
