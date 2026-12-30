import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { SharingPublicProfile, SharingTransfer } from "./types";
import { readPeerFile, writePeerFile } from "./peerFiles";
import { randomBytes } from "node:crypto";

export type PeerOperation = { path: string; method: string; body?: unknown };
type MailboxUser = { profile: SharingPublicProfile; token: string };
type Registration = { mailboxToken: string };
type SharingStateStore = {
  init(): Promise<void>;
  registerProfile(profile: SharingPublicProfile, bootstrap: string): Promise<Registration>;
  createRequest(fromUserId: string, toUserId: string, token: string): Promise<{ id: string }>;
  updateRequest(id: string, userId: string, accepted: boolean, token: string): Promise<unknown>;
} & Record<string, (...args: unknown[]) => Promise<unknown>>;

const bundledState = path.join(__dirname, "sharing-state.cjs");
const requireSharingState = createRequire(__filename);
const { createSharingRelay } = requireSharingState(
  existsSync(bundledState)
    ? bundledState
    : path.resolve(__dirname, "../../integrations/manager-gateway/src/sharing-state.cjs")
) as {
  createSharingRelay: (options: { stateDir: string; bootstrapToken: string; now?: () => number }) => SharingStateStore;
};

export const PEER_INBOX_ROUTES = [
  "/v1/sharing/credential-syncs/inbox",
  "/v1/sharing/credential-syncs/sent",
  "/v1/sharing/transfers/inbox",
  "/v1/sharing/transfers/sent"
] as const;

/** The state machine for a single relationship, hosted by one of its two participants. */
export class PeerMailbox {
  private constructor(
    private readonly store: SharingStateStore,
    private readonly members: readonly [MailboxUser, MailboxUser]
  ) {}

  static async open(
    directory: string, local: SharingPublicProfile, remote: SharingPublicProfile, now?: () => number
  ): Promise<PeerMailbox> {
    const bootstrapToken = randomBytes(32).toString("base64url");
    const store = createSharingRelay({ stateDir: directory, bootstrapToken, now });
    await store.init();
    const filename = path.join(directory, "pair-members.json");
    let tokens = await readPeerFile<[string, string]>(filename);
    if (!tokens) {
      const host = await store.registerProfile(local, bootstrapToken);
      const follower = await store.registerProfile(remote, bootstrapToken);
      const request = await store.createRequest(local.userId, remote.userId, host.mailboxToken);
      await store.updateRequest(request.id, remote.userId, true, follower.mailboxToken);
      tokens = [host.mailboxToken, follower.mailboxToken];
      await writePeerFile(filename, tokens);
    }
    return new PeerMailbox(store, [
      { profile: local, token: tokens[0] },
      { profile: remote, token: tokens[1] }
    ]);
  }

  async isActive(isVersionProbe?: (transfer: SharingTransfer) => boolean): Promise<boolean> {
    for (const member of this.members) {
      const syncs = await this.store["listSentCredentialSyncs"]!(member.profile.userId, member.token) as { state: string }[];
      const transfers = await this.store["listSentTransfers"]!(member.profile.userId, member.token) as SharingTransfer[];
      if (syncs.some((sync) => sync.state === "active") ||
          transfers.some((transfer) => transfer.state === "delivered" ||
            (transfer.state === "pending" && !isVersionProbe?.(transfer)))) {
        return true;
      }
    }
    return false;
  }

  async request(operation: PeerOperation, isRemote: boolean): Promise<unknown> {
    const { profile, token } = this.members[isRemote ? 1 : 0];
    const peer = this.members[isRemote ? 0 : 1].profile;
    const userId = profile.userId;
    const { path: route, method } = operation;
    const body = operation.body as Record<string, unknown> | undefined;
    const call = (name: string, ...args: unknown[]) => this.store[name]!(...args, token);

    if (method === "GET") {
      switch (route) {
        case "/v1/sharing/requests/inbox":
        case "/v1/sharing/requests/mine":
          return { requests: [] };
        case "/v1/sharing/credential-syncs/inbox":
          return {
            credentialSyncs: await call("listIncomingCredentialSyncs", userId),
            usageRequests: await call("listIncomingUsageReadRequests", userId),
            usageUpdates: await call("listIncomingUsageUpdates", userId)
          };
        case "/v1/sharing/credential-syncs/sent":
          return {
            credentialSyncs: await call("listSentCredentialSyncs", userId),
            usageRequests: await call("listSentUsageReadRequests", userId)
          };
        case "/v1/sharing/transfers/inbox":
          return { transfers: await call("listIncomingTransfers", userId) };
        case "/v1/sharing/transfers/sent":
          return { transfers: await call("listSentTransfers", userId) };
      }
    }
    if (method === "POST") {
      switch (route) {
        case "/v1/sharing/credential-syncs":
        case "/v1/sharing/transfers": {
          if (body?.["recipientUserId"] !== peer.userId) {
            throw Object.assign(new Error("Sharing recipient does not match this connection"), { statusCode: 403 });
          }
          if (route.endsWith("/transfers")) {
            const id = body["transferId"];
            if (typeof id !== "string" || !/^[a-f0-9-]{36}$/u.test(id)) {
              throw Object.assign(new Error("Direct loan requires a transfer ID"), { statusCode: 400 });
            }
            return this.store["createTransfer"]!(userId, body, token, id);
          }
          return call("createCredentialSync", userId, body);
        }
        case "/v1/sharing/usage-requests":
          return { requests: await call("createUsageReadRequests", userId, body) };
        case "/v1/sharing/usage-updates":
          return call("publishUsageUpdate", userId, body);
      }
    }
    const match = /^\/v1\/sharing\/(credential-syncs|transfers|usage-requests|usage-updates)\/([^/]+)(?:\/([^/]+))?$/u.exec(route);
    if (match?.[2]) {
      const id = decodeURIComponent(match[2]);
      switch (`${match[1]}/${match[3] ?? ""} ${method}`) {
        case "credential-syncs/ GET": return call("getCredentialSync", id, userId);
        case "credential-syncs/import POST":
          if (body?.["syncId"] === id && body["toUserId"] === peer.userId) {
            return call("importCredentialSync", userId, body);
          }
          throw Object.assign(new Error("Migration recipient does not match this connection"), { statusCode: 403 });
        case "credential-syncs/snapshot PUT": return call("updateCredentialSync", id, userId, body);
        case "credential-syncs/ack POST": return call("acknowledgeCredentialSync", id, userId, body);
        case "credential-syncs/stop POST": return this.store["stopCredentialSync"]!(id, userId, token, body);
        case "transfers/ GET": return call("getTransferForRecipient", id, userId);
        case "transfers/ack POST": return call("acknowledgeTransfer", id, userId, body);
        case "transfers/return POST": return call("returnTransfer", id, userId, body);
        case "transfers/confirm-return POST": return call("confirmReturn", id, userId, body?.["accountIds"]);
        case "transfers/cancel POST": return call("cancelTransfer", id, userId);
        case "usage-requests/response POST": return call("respondToUsageReadRequest", id, userId, body);
        case "usage-requests/ack POST": return call("acknowledgeUsageReadRequest", id, userId);
        case "usage-updates/ack POST": return call("acknowledgeUsageUpdate", id, body?.["revision"], userId);
      }
    }
    throw Object.assign(new Error("Unknown sharing operation"), { statusCode: 404 });
  }
}
