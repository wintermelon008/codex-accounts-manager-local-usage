import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { createKeyedMutex } from "../utils/concurrency";
import { fetchWithTimeout, isRetriableNetworkError } from "../utils/network";
import {
  decryptSharingPayload,
  deriveSharingUserId,
  encryptSharingPayload,
  type SharingEnvelope,
  type SharingKeyMaterial
} from "./crypto";
import { readPeerFile, writePeerFile } from "./peerFiles";
import { PEER_INBOX_ROUTES, PeerMailbox, type PeerOperation } from "./peerMailbox";
import { normalizePeerNote } from "./peerNote";
import { VERSION_PROBE } from "./versionRecovery";
import type { SharingPublicProfile } from "./types";

const EXCHANGE_PATH = "/v1/sharing/exchange";
const INVITATION_PREFIX = "manager-peer:";
const INVITATION_LIFETIME_MS = 30 * 60_000;
const MAX_EXCHANGE_BYTES = 24 * 1024 * 1024;
const DEFAULT_PORT = 43121;
const BACKUP_RETRY_INTERVAL_MS = 30_000;

export type PeerContact = {
  profile: SharingPublicProfile;
  /** Local pairing generation. A reconnect preserves it, a new invitation after removal does not. */
  pairingId?: string;
  note?: string;
  url?: string;
  invitation?: string;
  migration?: "requested" | "listening" | "connected";
  migrationRequestPending?: boolean;
  state: "pending" | "trusted" | "removed";
};

type PeerBook = { listenUrl?: string; contacts: PeerContact[] };
type Invitation = { profile: SharingPublicProfile; url: string; token: string };
type Exchange = {
  id: string;
  invitation?: string;
  operation?: PeerOperation;
  readQueues?: boolean;
  leave?: boolean;
  migration?: "dialing" | "also-listening";
};
type Reply = {
  id: string;
  state: PeerContact["state"];
  queues?: Partial<Record<(typeof PEER_INBOX_ROUTES)[number], unknown>>;
  result?: unknown;
  error?: { message: string; statusCode: number };
};
type PeerSharingOptions = {
  isOutgoingVersionProbe?: (peerId: string, transferId: string) => boolean;
  lookupBackupAddress?: (address: string) => string | undefined;
  acceptLegacyMigration?: (peer: SharingPublicProfile) => boolean;
};

export class PeerSharing {
  private readonly filename: string;
  private book: PeerBook = { contacts: [] };
  private server: Server | undefined;
  private starting?: Promise<void>;
  private readonly invitations = new Map<string, number>();
  private readonly mailboxes = new Map<string, Promise<PeerMailbox>>();
  private readonly queues = new Map<string, NonNullable<Reply["queues"]>>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly lastExchanges = new WeakMap<PeerContact, number>();
  private readonly backupPreference = new WeakMap<PeerContact, { address: string; retryPrimaryAt: number }>();
  private readonly peerOperations = createKeyedMutex();
  private readonly replies = new Map<string, Reply>();
  private readonly handling = new Set<Promise<void>>();
  private listenerGeneration = 0;
  private pendingWrite: Promise<void> = Promise.resolve();

  constructor(
    private readonly directory: string,
    private readonly local: () => SharingPublicProfile,
    private readonly keys: () => SharingKeyMaterial,
    private readonly onChanged: () => void,
    private readonly options: PeerSharingOptions = {}
  ) {
    this.filename = path.join(directory, "peers.json");
  }

  async initialize(): Promise<void> {
    this.book = await readPeerFile<PeerBook>(this.filename) ?? { contacts: [] };
  }

  get listenUrl(): string | undefined {
    return this.book.listenUrl;
  }

  get contacts(): readonly PeerContact[] {
    return this.book.contacts.filter((contact) => contact.state !== "removed");
  }

  get hasConfiguration(): boolean {
    return Boolean(this.book.listenUrl) || this.book.contacts.length > 0;
  }

  lastExchangeAt(peerId: string): number | undefined {
    const contact = this.find(peerId);
    return contact?.state === "trusted" ? this.lastExchanges.get(contact) : undefined;
  }

  async start(): Promise<void> {
    if (this.book.listenUrl && !this.server) {
      this.starting ??= this.listen(this.book.listenUrl).finally(() => { this.starting = undefined; });
      await this.starting;
    }
  }

  async stop(): Promise<void> {
    this.listenerGeneration++;
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
    this.invitations.clear();
    await Promise.allSettled([this.starting, ...this.inFlight.values(), ...this.handling]);
    await this.pendingWrite.catch(() => undefined);
  }

  async configure(address: string): Promise<void> {
    const normalized = normalizePeerUrl(address);
    if (normalized === this.book.listenUrl && this.server) {
      return;
    }
    await this.listen(normalized);
    this.book.listenUrl = normalized;
    await this.save();
  }

  createInvitation(): string {
    if (!this.book.listenUrl || !this.server) {
      throw new Error("请先设置本机直连地址");
    }
    const now = Date.now();
    for (const [token, expiry] of this.invitations) {
      if (expiry <= now) {
        this.invitations.delete(token);
      }
    }
    const token = randomBytes(24).toString("base64url");
    this.invitations.set(token, now + INVITATION_LIFETIME_MS);
    const invite: Invitation = { profile: this.local(), url: this.book.listenUrl, token };
    return INVITATION_PREFIX + Buffer.from(JSON.stringify(invite)).toString("base64url");
  }

  async join(text: string, lookupKnown?: (id: string) => SharingPublicProfile | undefined): Promise<"pending" | "trusted"> {
    const invite = parseInvitation(text);
    if (invite.profile.userId === this.local().userId) {
      throw new Error("不能添加自己");
    }
    const known = lookupKnown?.(invite.profile.userId);
    if (known && !sameIdentity(known, invite.profile)) {
      throw new Error("邀请中的公钥与现有好友身份不一致");
    }
    const prior = this.find(invite.profile.userId);
    if (prior && prior.state !== "removed") {
      if (!sameIdentity(prior.profile, invite.profile)) {
        throw new Error("邀请中的公钥与现有好友身份不一致");
      }
      if (!prior.url) {
        throw new Error("该好友已通过本机建立直连");
      }
    }
    const previous = prior ? { ...prior } : undefined;
    const contact: PeerContact = {
      profile: invite.profile,
      url: invite.url,
      invitation: invite.token,
      note: prior?.note,
      pairingId: prior?.state === "trusted" ? prior.pairingId : randomUUID(),
      state: prior?.state === "trusted" ? "trusted" : "pending"
    };
    // Persist the outgoing contact before the first exchange. The peer may
    // create its pending request and accept it locally while this response is
    // still in flight. If the response is lost, the next polling cycle then
    // has the address and invitation needed to reconcile the relationship.
    this.book.contacts = this.book.contacts.filter((item) => item.profile.userId !== contact.profile.userId).concat(contact);
    await this.save();
    this.onChanged();

    let reply: Reply;
    try {
      reply = await this.exchange(contact, { readQueues: true });
    } catch (error) {
      if (isDefinitivePeerJoinFailure(error)) {
        await this.restoreContactAfterFailedJoin(contact.profile.userId, previous);
      }
      throw error;
    }
    if (reply.state === "removed") {
      await this.restoreContactAfterFailedJoin(contact.profile.userId, previous);
      throw new Error("好友已拒绝直连");
    }
    await this.saveJoinedContact(contact, reply);
    return reply.state;
  }

  async prepareLegacyMigration(peer: SharingPublicProfile, listening: boolean, sendRequest = false): Promise<void> {
    const prior = this.find(peer.userId);
    if (prior && !sameIdentity(prior.profile, peer)) {
      throw new Error("旧 Relay 好友的设备公钥与直连记录不一致");
    }
    if (prior?.state === "trusted") {
      prior.migration = "connected";
      if (sendRequest) {
        prior.migrationRequestPending = true;
      }
    } else {
      const contact: PeerContact = {
        note: prior?.note,
        ...(!listening && prior?.state === "pending" ? { url: prior.url, invitation: prior.invitation } : {}),
        profile: peer,
        state: "pending",
        migration: listening || prior?.migration === "listening" ? "listening" : "requested",
        migrationRequestPending: sendRequest || prior?.migrationRequestPending || undefined
      };
      this.book.contacts = this.book.contacts.filter((entry) => entry.profile.userId !== peer.userId).concat(contact);
    }
    await this.save();
    this.onChanged();
  }

  async markMigrationRequestSent(peerId: string): Promise<void> {
    const contact = this.find(peerId);
    if (contact?.migrationRequestPending) {
      delete contact.migrationRequestPending;
      await this.save();
    }
  }

  async connectLegacyMigration(peer: SharingPublicProfile, address: string, alternate: boolean): Promise<void> {
    const prior = this.find(peer.userId);
    if (prior && !sameIdentity(prior.profile, peer)) {
      throw new Error("旧 Relay 好友的设备公钥与直连记录不一致");
    }
    const contact: PeerContact = {
      profile: peer,
      url: normalizePeerUrl(address),
      note: prior?.note,
      migration: "connected",
      state: "pending"
    };
    const reply = await this.exchange(contact, {
      migration: prior?.migration === "listening" && !alternate ? "also-listening" : "dialing",
      readQueues: true
    });
    const latest = this.find(peer.userId);
    if (latest?.state === "trusted" && !latest.url) {
      return;
    }
    if (reply.state !== "trusted") {
      throw new Error("正在等待旧 Relay 好友建立直连");
    }
    await this.saveJoinedContact(contact, reply);
  }

  async finishLegacyMigration(peerId: string): Promise<void> {
    const contact = this.find(peerId);
    if (contact?.migration === "connected" && !contact.migrationRequestPending) {
      delete contact.migration;
      await this.save();
      this.onChanged();
    }
  }

  private async saveJoinedContact(contact: PeerContact, reply: Reply): Promise<void> {
    this.book.contacts = this.book.contacts.filter((item) => item.profile.userId !== contact.profile.userId).concat(contact);
    await this.applyReply(contact, reply);
    await this.save();
    this.onChanged();
  }

  private async restoreContactAfterFailedJoin(peerId: string, previous?: PeerContact): Promise<void> {
    this.book.contacts = this.book.contacts.filter((item) => item.profile.userId !== peerId);
    if (previous && previous.state !== "removed") {
      this.book.contacts.push(previous);
    }
    await this.save();
    this.onChanged();
  }

  async respond(peerId: string, accept: boolean): Promise<void> {
    const contact = this.find(peerId);
    if (!contact || contact.url || contact.state !== "pending") {
      throw new Error("直连请求已处理");
    }
    if (accept) {
      await this.mailbox(contact);
      contact.pairingId = randomUUID();
    }
    contact.state = accept ? "trusted" : "removed";
    await this.save();
    this.onChanged();
  }

  async remove(peerId: string): Promise<void> {
    const contact = this.find(peerId);
    if (!contact) {
      return;
    }
    if (contact.url) {
      const reply = await this.runExchange(contact, { leave: true });
      if (reply.error) {
        throw new Error(reply.error.message);
      }
    } else {
      if (contact.state === "trusted" && await this.hasActiveSharing(contact)) {
        throw new Error("请先停止该好友的续期同步并归还借出的账号");
      }
      contact.state = "removed";
      await this.save();
      this.onChanged();
    }
  }

  async setNote(peerId: string, note: string): Promise<void> {
    const contact = this.find(peerId);
    if (!contact || contact.state === "removed") {
      throw new Error("找不到直连好友");
    }
    contact.note = normalizePeerNote(note);
    await this.save();
    this.onChanged();
  }

  async poll(peerId: string): Promise<void> {
    const contact = this.find(peerId);
    if (contact?.url && contact.state !== "removed") {
      await this.runExchange(contact, { readQueues: true });
    }
  }

  async request<T>(peerId: string, route: string, init: RequestInit = {}): Promise<T> {
    const contact = this.find(peerId);
    if (contact?.state !== "trusted") {
      throw new Error("好友尚未接受直连");
    }
    const method = (init.method ?? "GET").toUpperCase();
    if (method === "GET" && (route === "/v1/sharing/requests/inbox" || route === "/v1/sharing/requests/mine")) {
      return { requests: [] } as T;
    }
    const operation: PeerOperation = {
      path: route,
      method,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined
    };
    if (!contact.url) {
      const mailbox = await this.mailbox(contact);
      return await mailbox.request(operation, false) as T;
    }
    const view = this.queues.get(peerId)?.[route as (typeof PEER_INBOX_ROUTES)[number]];
    if (method === "GET" && view !== undefined) {
      return view as T;
    }
    const reply = await this.runExchange(contact, { operation, readQueues: method !== "GET" });
    if (reply.error) {
      throw Object.assign(new Error(reply.error.message), { statusCode: reply.error.statusCode });
    }
    if (reply.state !== "trusted") {
      throw new Error("好友直连已停止");
    }
    return reply.result as T;
  }

  private runExchange(contact: PeerContact, data: Omit<Exchange, "id" | "invitation">): Promise<Reply> {
    const key = contact.profile.userId;
    const operation = (this.inFlight.get(key) ?? Promise.resolve()).then(async () => {
      const reply = await this.exchange(contact, data);
      await this.applyReply(contact, reply);
      return reply;
    });
    const settled = operation.then(() => undefined, () => undefined);
    this.inFlight.set(key, settled);
    void settled.then(() => {
      if (this.inFlight.get(key) === settled) {
        this.inFlight.delete(key);
      }
    });
    return operation;
  }

  private async applyReply(contact: PeerContact, reply: Reply): Promise<void> {
    if (reply.queues) {
      this.queues.set(contact.profile.userId, reply.queues);
    }
    if (contact.state !== reply.state || (contact.invitation && reply.state === "trusted")) {
      contact.state = reply.state;
      if (reply.state === "trusted") {
        delete contact.invitation;
        if (contact.migration) {
          contact.migration = "connected";
        }
      }
      if (reply.state === "removed") {
        this.queues.delete(contact.profile.userId);
      }
      await this.save();
      this.onChanged();
    }
  }

  private async exchange(contact: PeerContact, data: Omit<Exchange, "id" | "invitation">): Promise<Reply> {
    const primary = contact.url;
    if (!primary) {
      throw new Error("好友没有可连接的直连地址");
    }
    const backup = this.backupAddressFor(primary);
    const preference = this.backupPreference.get(contact);
    const first = backup && preference?.address === backup && preference.retryPrimaryAt > Date.now()
      ? backup
      : primary;
    const alternate = first === primary ? backup : primary;
    const id = randomUUID();
    const profile = this.local();
    const payload: Exchange = { ...data, id, invitation: contact.invitation };
    const envelope = encryptSharingPayload(
      payload, this.keys(), profile.userId, contact.profile.userId, contact.profile.encryptionPublicKey
    );
    const init: RequestInit = {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile, envelope })
    };
    const send = (address: string): Promise<Response> => fetchWithTimeout(
      `${address}${EXCHANGE_PATH}`, init, 5_000,
      address === primary ? "Manager peer request" : "Manager peer backup request",
      { proxy: "direct" }
    );
    let address = first;
    let response: Response;
    try {
      response = await send(first);
    } catch (error) {
      if (!alternate || !isRetriableNetworkError(error)) {
        throw error;
      }
      address = alternate;
      response = await send(alternate);
    }
    if (!response.ok) {
      const error = await response.json().catch(() => undefined) as { error?: string } | undefined;
      throw Object.assign(
        new Error(error?.error ?? `直连请求失败（HTTP ${response.status}）`),
        { statusCode: response.status }
      );
    }
    const reply = decryptSharingPayload(
      await response.json() as SharingEnvelope, this.keys(), profile.userId, contact.profile
    ) as Reply;
    if (reply.id !== id || !["pending", "trusted", "removed"].includes(reply.state)) {
      throw new Error("直连回应与请求不匹配");
    }
    if (reply.state === "trusted") {
      this.lastExchanges.set(contact, Date.now());
    }
    if (address === primary) {
      this.backupPreference.delete(contact);
    } else if (address !== first) {
      this.backupPreference.set(contact, { address, retryPrimaryAt: Date.now() + BACKUP_RETRY_INTERVAL_MS });
    }
    return reply;
  }

  private backupAddressFor(primary: string): string | undefined {
    const configured = this.options.lookupBackupAddress?.(primary)?.trim();
    if (configured) {
      try {
        const backup = normalizePeerUrl(configured);
        return backup === primary ? undefined : backup;
      } catch {
        // An invalid optional address must not interrupt a working direct connection.
      }
    }
    return undefined;
  }

  private async listen(url: string): Promise<void> {
    const address = new URL(url);
    const generation = this.listenerGeneration;
    const server = createServer((request, response) => {
      const operation = this.handle(request, response).catch((error: unknown) => {
        if (!response.headersSent && !response.destroyed) {
          this.reply(response, 400, { error: error instanceof Error ? error.message : "直连请求无效" });
        }
      });
      this.handling.add(operation);
      void operation.then(() => this.handling.delete(operation));
    });
    if (generation !== this.listenerGeneration) {
      server.close();
      server.closeAllConnections();
      throw new Error("本机直连已停止");
    }
    server.requestTimeout = 10_000;
    server.headersTimeout = 6_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(Number(address.port), address.hostname.replace(/^\[|\]$/gu, ""), () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = server;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST" || request.url !== EXCHANGE_PATH) {
      this.reply(response, 404, { error: "Not found" });
      return;
    }
    const wire = await parseRequest(request);
    const profile = parseProfile(wire.profile);
    if (profile.userId === this.local().userId) {
      throw new Error("不接受本机直连请求");
    }
    let contact = this.find(profile.userId);
    if (contact && (contact.url || !sameIdentity(contact.profile, profile))) {
      throw new Error("直连设备身份不匹配");
    }
    const requestData = decryptSharingPayload(wire.envelope, this.keys(), this.local().userId, profile) as Exchange;
    if (!requestData || typeof requestData.id !== "string" || requestData.id.length > 50) {
      throw new Error("直连请求缺少标识");
    }

    if (!contact || (contact.state === "removed" && requestData.invitation)) {
      const expiry = this.invitations.get(requestData.invitation ?? "");
      if (expiry === undefined || expiry <= Date.now()) {
        this.reply(response, 403, { error: "直连邀请无效或已过期" });
        return;
      }
      this.invitations.delete(requestData.invitation!);
      contact = { state: "pending", profile };
      this.book.contacts = this.book.contacts.filter((item) => item.profile.userId !== profile.userId).concat(contact);
      await this.save();
      this.onChanged();
    }
    if (contact.state === "pending" && contact.migration === "listening" &&
        this.options.acceptLegacyMigration?.(profile) &&
        (requestData.migration === "dialing" ||
          (requestData.migration === "also-listening" && this.local().userId < profile.userId))) {
      await this.mailbox(contact);
      contact.state = "trusted";
      contact.migration = "connected";
      contact.pairingId = randomUUID();
      await this.save();
      this.onChanged();
    }
    const cacheKey = `${profile.userId}/${requestData.id}`;
    const result: Reply = { id: requestData.id, state: contact.state };
    if (requestData.leave && contact.state !== "removed") {
      if (contact.state === "trusted" && await this.hasActiveSharing(contact)) {
        result.error = { statusCode: 409, message: "请先停止该好友的续期同步并归还借出的账号" };
      } else {
        contact.state = "removed";
        result.state = "removed";
        await this.save();
        this.onChanged();
      }
    } else if (contact.state === "trusted") {
      const mailbox = await this.mailbox(contact);
      const operation = requestData.operation;
      if (operation) {
        await this.peerOperations.runExclusive(profile.userId, async () => {
          // A retry via the backup address can arrive before the first request completes.
          const previous = this.replies.get(cacheKey);
          if (previous) {
            result.result = previous.result;
            result.error = previous.error;
            return;
          }
          try {
            result.result = await mailbox.request(operation, true);
          } catch (error) {
            const statusCode = (error as { statusCode?: unknown })?.statusCode;
            result.error = {
              message: error instanceof Error ? error.message : "直连操作失败",
              statusCode: typeof statusCode === "number" ? statusCode : 400
            };
          }
          this.replies.set(cacheKey, { id: result.id, state: result.state, result: result.result, error: result.error });
          if (this.replies.size > 64) {
            this.replies.delete(this.replies.keys().next().value!);
          }
        });
      }
      if (requestData.readQueues) {
        result.queues = {};
        for (const route of PEER_INBOX_ROUTES) {
          result.queues[route] = await mailbox.request({ path: route, method: "GET" }, true);
        }
      }
    }
    const envelope = encryptSharingPayload(
      result, this.keys(), this.local().userId, profile.userId, profile.encryptionPublicKey
    );
    if (result.state === "trusted") {
      this.lastExchanges.set(contact, Date.now());
    }
    this.reply(response, 200, envelope);
  }

  private reply(response: ServerResponse, status: number, data: unknown): void {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(data));
  }

  private async hasActiveSharing(contact: PeerContact): Promise<boolean> {
    // Version probes use the existing encrypted message queue, but contain no
    // loan. They must not keep either side from removing a friend.
    return (await this.mailbox(contact)).isActive((transfer) => {
      const self = this.local().userId;
      if (transfer.fromUserId === self) {
        return this.options.isOutgoingVersionProbe?.(contact.profile.userId, transfer.id) === true;
      }
      try {
        const body = decryptSharingPayload(transfer.envelope, this.keys(), self, contact.profile) as { schema?: string };
        return body?.schema === VERSION_PROBE;
      } catch {
        return false;
      }
    });
  }

  private mailbox(contact: PeerContact): Promise<PeerMailbox> {
    const id = contact.profile.userId;
    const existing = this.mailboxes.get(id);
    if (existing) {
      return existing;
    }
    const mailbox = PeerMailbox.open(path.join(this.directory, id, "mailbox"), this.local(), contact.profile);
    this.mailboxes.set(id, mailbox);
    void mailbox.catch(() => this.mailboxes.delete(id));
    return mailbox;
  }

  private find(id: string): PeerContact | undefined {
    return this.book.contacts.find((item) => item.profile.userId === id);
  }

  private save(): Promise<void> {
    const operation = this.pendingWrite.catch(() => undefined).then(() => writePeerFile(this.filename, this.book));
    this.pendingWrite = operation;
    return operation;
  }
}

function isDefinitivePeerJoinFailure(error: unknown): boolean {
  const statusCode = (error as { statusCode?: unknown })?.statusCode;
  return typeof statusCode === "number" && statusCode >= 400 && statusCode < 500;
}

export function defaultPeerListenUrl(): string | undefined {
  const address = Object.values(networkInterfaces()).flat().find((network) => {
    const second = Number(network?.address.split(".")[1]);
    return network?.family === "IPv4" && network.address.startsWith("100.") && second >= 64 && second <= 127;
  })?.address;
  return address ? `http://${address}:${DEFAULT_PORT}` : undefined;
}

function normalizePeerUrl(value: string): string {
  const url = new URL(value.trim());
  if (
    url.protocol !== "http:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    !isPrivateAddress(url.hostname.replace(/^\[|\]$/gu, ""))
  ) {
    throw new Error("请输入 Tailscale 或局域网 IP 地址，例如 http://100.x.x.x:43121");
  }
  if (!url.port) {
    url.port = String(DEFAULT_PORT);
  }
  return url.origin;
}

function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 6) {
    return address === "::1" || /^(fc|fd)/iu.test(address);
  }
  if (family !== 4) {
    return false;
  }
  const [first, second = 0] = address.split(".").map(Number);
  return first === 127 || first === 10 || (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31) || (first === 100 && second >= 64 && second <= 127);
}

function parseInvitation(text: string): Invitation {
  const value = text.trim();
  if (!value.startsWith(INVITATION_PREFIX) || value.length > 8_192) {
    throw new Error("请粘贴对方通过「复制直连邀请」生成的完整邀请，开头是 manager-peer:");
  }
  const parsed = JSON.parse(Buffer.from(value.slice(INVITATION_PREFIX.length), "base64url").toString("utf8")) as Invitation;
  if (typeof parsed.url !== "string" || typeof parsed.token !== "string" || !/^[\w-]{32}$/u.test(parsed.token)) {
    throw new Error("Manager 直连邀请内容无效");
  }
  return { url: normalizePeerUrl(parsed.url), token: parsed.token, profile: parseProfile(parsed.profile) };
}

function parseProfile(profile: SharingPublicProfile): SharingPublicProfile {
  if (
    !profile || typeof profile.displayName !== "string" || !profile.displayName.trim() || profile.displayName.length > 80 ||
    typeof profile.identityPublicKey !== "string" || !/^[\w-]{59}$/u.test(profile.identityPublicKey) ||
    typeof profile.encryptionPublicKey !== "string" || !/^[\w-]{59}$/u.test(profile.encryptionPublicKey) ||
    deriveSharingUserId(profile.identityPublicKey) !== profile.userId
  ) {
    throw new Error("直连设备身份无效");
  }
  return profile;
}

function sameIdentity(a: SharingPublicProfile, b: SharingPublicProfile): boolean {
  return a.userId === b.userId && a.identityPublicKey === b.identityPublicKey && a.encryptionPublicKey === b.encryptionPublicKey;
}

async function parseRequest(request: IncomingMessage): Promise<{ profile: SharingPublicProfile; envelope: SharingEnvelope }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_EXCHANGE_BYTES) {
      throw new Error("直连消息过大");
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as { profile: SharingPublicProfile; envelope: SharingEnvelope };
}
