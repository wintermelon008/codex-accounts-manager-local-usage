import { readFileSync } from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { AvailabilityObservation } from "../application/accounts/accountState";
import {
  accountConcurrencyTracker,
  type AccountConcurrencySnapshot,
  type AccountSessionActivity
} from "../application/accounts/accountConcurrency";

export type HotSwitchAvailabilityEvent = Omit<AvailabilityObservation, "kind"> & {
  kind: "usable" | "auth_rejected" | "quota_limited";
};

const CONNECT_TIMEOUT_MS = 2_000;
const REQUEST_TIMEOUT_MS = 30_000;
const SWITCH_COMPLETION_BUFFER_MS = 2 * 60 * 1000;

export type HotSwitchLongTurnPolicy = "defer" | "interrupt" | "interruptAndContinue";

export type HotSwitchStatus = {
  runtimeProtocolVersion: number;
  availabilityRuntimeId?: string;
  ready: boolean;
  initializeResponseReceived: boolean;
  initializedNotificationReceived: boolean;
  activeTurns: number;
  pendingSwitch: boolean;
  switching: boolean;
  /** Whether subsequent direct ChatGPT turns are forced onto the Fast tier. */
  forceFastMode: boolean;
  httpTransportForced: boolean;
  transportMode: "http" | "default";
  providerKind: "chatgpt" | "gateway" | "default";
  gatewayActive: boolean;
  gatewayConfigured: boolean;
  gatewayAutoFallbackEnabled: boolean;
  gatewayBaseUrl?: string;
  gatewayModel?: string;
  /** Whether the shim records low-quota signals for automatic switching/recovery. */
  usageLimitObservationEnabled: boolean;
  /** Number of conversations waiting for model-capacity recovery. */
  capacityRecoveryThreads: number;
  /** Subset of capacity recovery conversations whose 5–8 second timer is armed. */
  capacityRecoveryWaitingThreads: number;
  /** Number of usage-limited observations retained for bounded diagnostics. */
  recentUsageLimitedThreads: number;
  /** Number of usage-limited threads eligible for an automatic switch trigger. */
  recoverableRecentUsageLimitedThreads?: number;
  /** A bounded batch of active conversations has reached actual quota exhaustion. */
  usageLimitExhaustionReady: boolean;
  /** Monotonic scalar used to distinguish one exhaustion batch from the next. */
  usageLimitExhaustionBatchId: number;
  observedUsageLimitFailures: number;
  recoveredUsageLimitedThreads: number;
  resumedUsageLimitedGoals: number;
  /** Whether the shim currently attributes new turns to a managed account. */
  attributionActive: boolean;
  /** Why usage attribution is inactive, when it is not active. */
  attributionFailureReason: string | null;
  /** Whether this shim owns the shared runtime or is using legacy mode. */
  runtimeOwner?: "owner" | "legacy";
  shimPid: number;
  appServerPid: number | null;
};

/**
 * Public, provider-neutral view of the one local OpenAI-compatible Gateway
 * route supported by the seamless runtime. Provider integrations own their
 * endpoint configuration and credentials; the runtime only owns the local
 * route and its safe ChatGPT fallback transaction.
 */
export type GatewayRuntimeStatus = {
  active: boolean;
  ready: boolean;
  route?: "gateway" | "chatgpt";
  autoFallbackToChatGpt?: boolean;
  quotaExhaustionCount?: number;
  lastQuotaExhaustionAt?: number;
  instanceId?: string;
  startedAt?: number;
  requestCount: number;
  successfulRequestCount: number;
  failedRequestCount: number;
  lastRequestAt?: number;
  lastFailureAt?: number;
  lastFailureOrigin?: "adapter" | "upstream";
  lastFailureStatusCode?: number;
  lastFailureTransportCode?: string;
  lastFailureRequestMethod?: string;
  lastFailureRequestPath?: string;
  lastFailureContentLength?: number;
  lastFailureTransferEncoding?: "chunked";
  lastUpstreamStatusCode?: number;
  usageDay?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
};

/**
 * Ephemeral provider details for a same-host Codex client. The adapter port
 * and bearer belong to the resident shim and are refreshed whenever the
 * app-server is restarted; callers must not persist them.
 */
export type CodexExecProviderConfig = {
  baseUrl: string;
  token: string;
  model: string;
  route: "gateway" | "chatgpt";
  ready: boolean;
  instanceId?: string;
};

export type HotSwitchIdentity = {
  accountType: string | null;
  email: string | null;
  planType: string | null;
  externalAuthActive: boolean;
  managedAccountId: string | null;
  managedLocalAccountId: string | null;
  httpTransportForced: boolean;
};

type HotSwitchManagedRollbackParams = {
  previousAccountId: string;
  previousLocalAccountId: string;
  previousExpectedEmail: string;
  previousAccessToken?: never;
  previousPlanType?: never;
  rollbackContextId?: never;
};

type HotSwitchSnapshotRollbackParams = {
  previousAccountId: string;
  previousLocalAccountId?: never;
  previousExpectedEmail: string;
  previousAccessToken: string;
  previousPlanType?: string | null;
  rollbackContextId: string;
};

export type HotSwitchAccountParams = {
  /** Coordinator-owned opaque ID used only to reconcile a disconnected transaction. */
  operationId?: string;
  accessToken: string;
  accountId: string;
  localAccountId: string;
  expectedEmail: string;
  planType?: string;
  gracePeriodMs: number;
  longTurnPolicy: HotSwitchLongTurnPolicy;
  recoverRecentUsageLimitedTurns?: boolean;
  recoverRecentAuthRevokedTurns?: boolean;
} & (HotSwitchManagedRollbackParams | HotSwitchSnapshotRollbackParams);

/**
 * Gateway fallback is also a transactional auth switch.  The adapter keeps
 * serving Gateway until the target identity and local active-account commit
 * both succeed; if either fails, the previous ChatGPT credentials are restored
 * before the relay is left on its original route.
 */
export type HotSwitchGatewayFallbackParams = {
  /** Coordinator-owned opaque ID used only to reconcile a disconnected transaction. */
  operationId?: string;
  accessToken: string;
  accountId: string;
  localAccountId: string;
  expectedEmail: string;
  planType?: string;
  gracePeriodMs: number;
  longTurnPolicy: HotSwitchLongTurnPolicy;
} & (HotSwitchManagedRollbackParams | HotSwitchSnapshotRollbackParams);

export type HotSwitchGatewayRouteParams = {
  /** Coordinator-owned opaque ID used to reconcile a disconnected transaction. */
  operationId?: string;
  route: "gateway" | "chatgpt";
  accountId?: string;
  /** Existing OAuth bearer used transiently by the non-fallback relay route. */
  chatgptAccessToken?: string;
  /** OAuth identity carried with a provider-only return route. */
  chatgptAccountId?: string;
  chatgptLocalAccountId?: string;
  chatgptExpectedEmail?: string;
  chatgptPlanType?: string | null;
  gracePeriodMs: number;
  longTurnPolicy: HotSwitchLongTurnPolicy;
};

export type HotSwitchAccountResult =
  | {
      status: "switched";
      accountId: string;
      email: string | null;
      activeTurns: number;
      interruptedTurns: number;
      continuedThreads: number;
    }
  | {
      status: "deferred";
      reason: "activeOrdinaryTurns" | "uninterruptibleTurns" | "interruptFailed";
      activeTurns: number;
    };

export type HotSwitchOperationStatus =
  | { operationId: string; state: "unknown" | "pending" | "switching" }
  | { operationId: string; state: "succeeded"; result: HotSwitchAccountResult }
  | { operationId: string; state: "failed"; message: string };

export type RuntimeAccountSwitchOutcome =
  | HotSwitchAccountResult
  | { status: "unavailable" }
  | { status: "failed"; message: string }
  /**
   * The request was intentionally not sent to the runtime. This is used for
   * stale automatic work while another host owns a switch, or while the
   * Gateway route deliberately owns the provider.
   */
  | { status: "suppressed"; reason: "gatewayActive" | "operationInProgress" };

export type HotSwitchRefreshResult = {
  accessToken: string;
  chatgptAccountId: string;
  chatgptPlanType: string | null;
};

export type HotSwitchRefreshRequest = {
  previousAccountId?: string;
  localAccountId?: string;
  expectedEmail?: string;
};

export type HotSwitchUsageAttributionParams = {
  localAccountId: string;
  accountId: string;
  expectedEmail: string;
};

export type HotSwitchUsageAttributionResult = {
  active: boolean;
  localAccountId: string;
};

/** A terminal OAuth token-revocation signal raised by the resident runtime. */
export type HotSwitchAuthTokenRevokedEvent = {
  threadId: string;
  turnId?: string;
  localAccountId?: string;
};

/** Result returned after Manager attempts automatic token-revocation recovery. */
export type HotSwitchAuthTokenRevokedResult = {
  handled: boolean;
  accountId?: string;
  continuedThreads?: number;
  reason?: string;
};

/** A model-capacity recovery is about to send an automatic Continue. */
export type HotSwitchCapacityRecoveryEvent = {
  threadId: string;
  workGeneration?: number;
  localAccountId?: string;
};

/** Result returned after Manager gets a chance to switch before recovery. */
export type HotSwitchCapacityRecoveryResult = {
  handled: boolean;
  switched?: boolean;
  accountId?: string;
  reason?: string;
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
  operationId?: string;
};

type RpcMessage = {
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message?: string };
};

/**
 * The manager no longer knows whether the shim committed after a control
 * socket timeout or disconnect. Callers with an operation ID can reconcile
 * through the shim before releasing their shared runtime lease.
 */
export class HotSwitchOperationUncertainError extends Error {
  constructor(
    readonly method: "runtime/switch" | "runtime/gateway/fallback" | "runtime/gateway/switch",
    reason: string,
    readonly operationId?: string
  ) {
    super(`${method} outcome is uncertain: ${reason}`);
    this.name = "HotSwitchOperationUncertainError";
  }
}

export function isHotSwitchOperationUncertainError(error: unknown): error is HotSwitchOperationUncertainError {
  return error instanceof HotSwitchOperationUncertainError;
}

export class CodexHotSwitchBridge {
  private socket: net.Socket | undefined;
  private connectPromise: Promise<net.Socket> | undefined;
  private inputBuffer = "";
  private requestSequence = 0;
  private disposed = false;
  private readonly pending = new Map<string, PendingRequest>();

  constructor(
    private readonly refreshAuth: (request: HotSwitchRefreshRequest) => Promise<HotSwitchRefreshResult>,
    private readonly activateLocalAccount: (localAccountId: string) => Promise<void> = () => Promise.resolve(),
    private readonly restoreUnmanagedAccount: (rollbackContextId: string) => Promise<void> = () =>
      Promise.reject(new Error("Unmanaged Codex account rollback is not configured")),
    private readonly extensionHostPid = process.pid,
    private readonly handleAuthTokenRevoked: (
      event: HotSwitchAuthTokenRevokedEvent
    ) => Promise<HotSwitchAuthTokenRevokedResult> = () => Promise.resolve({ handled: false }),
    private readonly onAccountConcurrencyChanged: (
      activity: AccountSessionActivity,
      snapshot?: AccountConcurrencySnapshot
    ) => void = () => undefined,
    private readonly handleAvailability: (event: HotSwitchAvailabilityEvent) => Promise<void> = () => Promise.resolve(),
    private readonly handleCapacityRecovery: (
      event: HotSwitchCapacityRecoveryEvent
    ) => Promise<HotSwitchCapacityRecoveryResult> = () => Promise.resolve({ handled: false })
  ) {}

  async getStatus(): Promise<HotSwitchStatus> {
    return this.request<HotSwitchStatus>("runtime/status", {}, REQUEST_TIMEOUT_MS);
  }

  async getIdentity(): Promise<HotSwitchIdentity> {
    return this.request<HotSwitchIdentity>("runtime/identity", {}, REQUEST_TIMEOUT_MS);
  }

  async configureUsageLimitObservation(enabled: boolean): Promise<{ enabled: boolean }> {
    return this.request<{ enabled: boolean }>("runtime/usage/configure", { enabled }, REQUEST_TIMEOUT_MS);
  }

  async configureFastMode(enabled: boolean): Promise<{ enabled: boolean }> {
    return this.request<{ enabled: boolean }>("runtime/fast-mode", { enabled }, REQUEST_TIMEOUT_MS);
  }

  async resetUsageLimitObservation(): Promise<{ reset: boolean }> {
    return this.request<{ reset: boolean }>("runtime/usage/reset", {}, REQUEST_TIMEOUT_MS);
  }

  async activateUsageAttribution(params: HotSwitchUsageAttributionParams): Promise<HotSwitchUsageAttributionResult> {
    return this.request<HotSwitchUsageAttributionResult>("runtime/usage/activate", params, REQUEST_TIMEOUT_MS);
  }

  async configureGatewayCredential(apiKey: string): Promise<GatewayRuntimeStatus> {
    return this.request<GatewayRuntimeStatus>("gateway/configure", { apiKey }, REQUEST_TIMEOUT_MS);
  }

  async activateGateway(): Promise<GatewayRuntimeStatus> {
    return this.request<GatewayRuntimeStatus>("gateway/activate", {}, REQUEST_TIMEOUT_MS);
  }

  async getGatewayStatus(): Promise<GatewayRuntimeStatus> {
    return this.request<GatewayRuntimeStatus>("gateway/status", {}, REQUEST_TIMEOUT_MS);
  }

  async getCodexExecProviderConfig(): Promise<CodexExecProviderConfig> {
    return this.request<CodexExecProviderConfig>("runtime/codex/provider-config", {}, REQUEST_TIMEOUT_MS);
  }

  async switchAccount(params: HotSwitchAccountParams): Promise<HotSwitchAccountResult> {
    const timeoutMs = Math.max(REQUEST_TIMEOUT_MS, params.gracePeriodMs + SWITCH_COMPLETION_BUFFER_MS);
    return this.request<HotSwitchAccountResult>("runtime/switch", params, timeoutMs);
  }

  async fallbackToChatGpt(params: HotSwitchGatewayFallbackParams): Promise<HotSwitchAccountResult> {
    const timeoutMs = Math.max(REQUEST_TIMEOUT_MS, params.gracePeriodMs + SWITCH_COMPLETION_BUFFER_MS);
    return this.request<HotSwitchAccountResult>("runtime/gateway/fallback", params, timeoutMs);
  }

  async switchGatewayRoute(params: HotSwitchGatewayRouteParams): Promise<HotSwitchAccountResult> {
    const timeoutMs = Math.max(REQUEST_TIMEOUT_MS, params.gracePeriodMs + SWITCH_COMPLETION_BUFFER_MS);
    return this.request<HotSwitchAccountResult>("runtime/gateway/switch", params, timeoutMs);
  }

  async getOperationStatus(operationId: string): Promise<HotSwitchOperationStatus> {
    return this.request<HotSwitchOperationStatus>("runtime/operation/status", { operationId }, REQUEST_TIMEOUT_MS);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.socket?.destroy();
    this.socket = undefined;
    this.connectPromise = undefined;
    this.rejectPending(new Error("Codex hot-switch bridge disposed"));
  }

  private async request<T>(method: string, params: object, timeoutMs: number): Promise<T> {
    if (this.disposed) {
      throw new Error("Codex hot-switch bridge is disposed");
    }

    const socket = await this.connect();
    const id = `manager:${++this.requestSequence}`;
    const operationId = readOperationId(params);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (!socket.destroyed && isRuntimeMutationMethod(method)) {
          socket.write(
            `${JSON.stringify({
              id: `cancel:${id}`,
              method: "runtime/cancel",
              params: { requestId: id }
            })}\n`
          );
        }
        reject(
          isRuntimeMutationMethod(method)
            ? new HotSwitchOperationUncertainError(method, "the control request timed out", operationId)
            : new Error(`${method} timed out`)
        );
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        method,
        operationId
      });
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  private connect(): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed) {
      return Promise.resolve(this.socket);
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection(getHotSwitchSocketPath(this.extensionHostPid));
      const timeout = setTimeout(() => {
        socket.destroy();
        reject(new Error("Codex hot-switch runtime is not available"));
      }, CONNECT_TIMEOUT_MS);

      const failConnect = (error: Error): void => {
        clearTimeout(timeout);
        reject(new Error(`Codex hot-switch runtime is not available: ${error.message}`));
      };

      socket.once("error", failConnect);
      socket.once("connect", () => {
        clearTimeout(timeout);
        socket.off("error", failConnect);
        this.socket = socket;
        this.attachSocket(socket);
        resolve(socket);
      });
    }).finally(() => {
      this.connectPromise = undefined;
    });

    return this.connectPromise;
  }

  private attachSocket(socket: net.Socket): void {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.inputBuffer += chunk;
      let newlineIndex = this.inputBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = this.inputBuffer.slice(0, newlineIndex).replace(/\r$/u, "");
        this.inputBuffer = this.inputBuffer.slice(newlineIndex + 1);
        if (line.length > 0) {
          this.handleLine(socket, line);
        }
        newlineIndex = this.inputBuffer.indexOf("\n");
      }
    });
    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = undefined;
      }
      this.inputBuffer = "";
      this.rejectPending(new Error("Codex hot-switch runtime disconnected"));
    });
    socket.on("error", () => {
      // The close handler rejects all outstanding requests with a sanitized error.
    });
  }

  private handleLine(socket: net.Socket, line: string): void {
    const message = parseRpcMessage(line);
    if (!message || message.id === undefined || message.id === null) {
      return;
    }

    const id = String(message.id);
    const pending = this.pending.get(id);
    if (pending && !message.method) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new Error(message.error.message ?? "Codex hot-switch request failed"));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (message.method === "runtime/account-session-activity") {
      const activity = readAccountSessionActivity(message.params);
      if (!activity) {
        this.writeResponse(socket, message.id, {
          error: { code: -32602, message: "Missing or invalid account session activity" }
        });
        return;
      }
      const result = accountConcurrencyTracker.record(activity);
      if (result.changed) {
        this.onAccountConcurrencyChanged(
          result.accountId && result.accountId !== activity.accountId
            ? { ...activity, accountId: result.accountId }
            : activity,
          result.snapshot
        );
      }
      this.writeResponse(socket, message.id, {
        result: { ok: true, ...(result.snapshot ? { snapshot: result.snapshot } : {}) }
      });
      return;
    }

    if (message.method === "runtime/account-availability") {
      const p = message.params;
      if (
        !p ||
        !readBoundedString(p["localAccountId"], 256) ||
        !readBoundedString(p["accountId"], 256) ||
        !readBoundedString(p["runtimeId"], 128) ||
        typeof p["credentialFingerprint"] !== "string" ||
        !/^[a-f0-9]{64}$/u.test(p["credentialFingerprint"]) ||
        !Number.isSafeInteger(p["sequence"]) ||
        Number(p["sequence"]) <= 0 ||
        typeof p["observedAt"] !== "number" ||
        !Number.isFinite(p["observedAt"]) ||
        !["usable", "auth_rejected", "quota_limited"].includes(String(p["kind"]))
      ) {
        this.writeResponse(socket, message.id, { error: { code: -32602, message: "Invalid availability observation" } });
        return;
      }
      void this.handleAvailability(p as unknown as HotSwitchAvailabilityEvent).then(
        () => this.writeResponse(socket, message.id!, { result: { handled: true } }),
        () => this.writeResponse(socket, message.id!, { result: { handled: false } })
      );
      return;
    }

    if (message.method === "runtime/auth-revoked") {
      const event = readAuthTokenRevokedEvent(message.params);
      if (!event) {
        this.writeResponse(socket, message.id, {
          error: { code: -32602, message: "Missing or invalid token-revoked event details" }
        });
        return;
      }
      void Promise.resolve()
        .then(() => this.handleAuthTokenRevoked(event))
        .then(
          (result) => this.writeResponse(socket, message.id!, { result: result ?? { handled: false } }),
          (error: unknown) =>
            this.writeResponse(socket, message.id!, {
              error: {
                code: -32004,
                message: error instanceof Error ? error.message : "Unable to recover from the revoked OAuth token"
              }
            })
        );
      return;
    }

    if (message.method === "runtime/capacity-recovery") {
      const event = readCapacityRecoveryEvent(message.params);
      if (!event) {
        this.writeResponse(socket, message.id, {
          error: { code: -32602, message: "Missing or invalid model-capacity recovery details" }
        });
        return;
      }
      void Promise.resolve()
        .then(() => this.handleCapacityRecovery(event))
        .then(
          (result) => this.writeResponse(socket, message.id!, { result: result ?? { handled: false } }),
          (error: unknown) =>
            this.writeResponse(socket, message.id!, {
              error: {
                code: -32005,
                message: error instanceof Error ? error.message : "Unable to handle model-capacity recovery"
              }
            })
        );
      return;
    }

    if (message.method === "auth/refresh") {
      const request: HotSwitchRefreshRequest = {
        previousAccountId:
          typeof message.params?.["previousAccountId"] === "string" ? message.params["previousAccountId"] : undefined,
        localAccountId:
          typeof message.params?.["localAccountId"] === "string" ? message.params["localAccountId"] : undefined,
        expectedEmail:
          typeof message.params?.["expectedEmail"] === "string" ? message.params["expectedEmail"] : undefined
      };
      void this.refreshAuth(request).then(
        (result) => this.writeResponse(socket, message.id!, { result }),
        (error: unknown) =>
          this.writeResponse(socket, message.id!, {
            error: {
              code: -32001,
              message: error instanceof Error ? error.message : "Unable to refresh Codex credentials"
            }
          })
      );
      return;
    }

    if (message.method === "account/activate") {
      const localAccountId =
        typeof message.params?.["localAccountId"] === "string" ? message.params["localAccountId"] : undefined;
      if (!localAccountId) {
        this.writeResponse(socket, message.id, {
          error: { code: -32602, message: "Missing local account identifier" }
        });
        return;
      }
      void this.activateLocalAccount(localAccountId).then(
        () => this.writeResponse(socket, message.id!, { result: {} }),
        (error: unknown) =>
          this.writeResponse(socket, message.id!, {
            error: {
              code: -32002,
              message: error instanceof Error ? error.message : "Unable to activate the managed account"
            }
          })
      );
      return;
    }

    if (message.method === "account/restore-unmanaged") {
      const rollbackContextId =
        typeof message.params?.["rollbackContextId"] === "string" ? message.params["rollbackContextId"] : undefined;
      if (!rollbackContextId) {
        this.writeResponse(socket, message.id, {
          error: { code: -32602, message: "Missing rollback context identifier" }
        });
        return;
      }
      void this.restoreUnmanagedAccount(rollbackContextId).then(
        () => this.writeResponse(socket, message.id!, { result: {} }),
        (error: unknown) =>
          this.writeResponse(socket, message.id!, {
            error: {
              code: -32003,
              message: error instanceof Error ? error.message : "Unable to restore the unmanaged Codex account"
            }
          })
      );
    }
  }

  private writeResponse(
    socket: net.Socket,
    id: string | number,
    payload: { result?: unknown; error?: { code: number; message: string } }
  ): void {
    if (!socket.destroyed) {
      socket.write(`${JSON.stringify({ id, ...payload })}\n`);
    }
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        isRuntimeMutationMethod(pending.method)
          ? new HotSwitchOperationUncertainError(pending.method, error.message, pending.operationId)
          : error
      );
    }
    this.pending.clear();
  }
}

function isRuntimeMutationMethod(
  method: string
): method is "runtime/switch" | "runtime/gateway/fallback" | "runtime/gateway/switch" {
  return method === "runtime/switch" || method === "runtime/gateway/fallback" || method === "runtime/gateway/switch";
}

function readOperationId(params: object): string | undefined {
  const operationId = (params as Record<string, unknown>)["operationId"];
  return typeof operationId === "string" && operationId.length > 0 ? operationId : undefined;
}

function readAuthTokenRevokedEvent(
  params: Record<string, unknown> | undefined
): HotSwitchAuthTokenRevokedEvent | undefined {
  const threadId = readBoundedString(params?.["threadId"], 256);
  if (!threadId) {
    return undefined;
  }
  return {
    threadId,
    turnId: readBoundedString(params?.["turnId"], 256),
    localAccountId: readBoundedString(params?.["localAccountId"], 256)
  };
}

function readCapacityRecoveryEvent(
  params: Record<string, unknown> | undefined
): HotSwitchCapacityRecoveryEvent | undefined {
  const threadId = readBoundedString(params?.["threadId"], 256);
  if (!threadId) {
    return undefined;
  }
  const workGeneration = params?.["workGeneration"];
  if (workGeneration !== undefined && (!Number.isSafeInteger(workGeneration) || Number(workGeneration) < 0)) {
    return undefined;
  }
  return {
    threadId,
    ...(workGeneration !== undefined ? { workGeneration: Number(workGeneration) } : {}),
    localAccountId: readBoundedString(params?.["localAccountId"], 256)
  };
}

function readAccountSessionActivity(params: Record<string, unknown> | undefined): AccountSessionActivity | undefined {
  const sessionId = readBoundedString(params?.["sessionId"], 256);
  const accountId = readBoundedString(params?.["accountId"], 256);
  if (!sessionId || !accountId || typeof params?.["active"] !== "boolean") {
    return undefined;
  }
  const tokens = readNonNegativeActivityNumber(params?.["tokens"]);
  const durationMs = readNonNegativeActivityNumber(params?.["durationMs"]);
  return {
    sessionId,
    accountId,
    active: params["active"],
    ...(tokens !== undefined ? { tokens } : {}),
    ...(durationMs !== undefined ? { durationMs } : {})
  };
}

function readNonNegativeActivityNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readBoundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= maxLength ? normalized : undefined;
}

export function getHotSwitchSocketPath(extensionHostPid: number): string {
  const ownerControlSocketPath = readRuntimeOwnerControlSocketPath();
  if (ownerControlSocketPath) {
    return ownerControlSocketPath;
  }
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\codex-accounts-manager-${extensionHostPid}`;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const directoryName = `codex-accounts-manager-${uid}`;
  const temporaryDirectory = path.join(os.tmpdir(), directoryName);
  // Keep this length check in sync with the bundled app-server shim.
  const directory = Buffer.byteLength(path.join(temporaryDirectory, "0123456789abcdef.sock")) <= 100
    ? temporaryDirectory
    : path.join("/tmp", directoryName);
  return path.join(directory, `${extensionHostPid}.sock`);
}

function readRuntimeOwnerControlSocketPath(): string | undefined {
  const configuredOwnerPath = process.env["CODEX_ACCOUNTS_RUNTIME_OWNER_PATH"]?.trim();
  // Only a runtime that explicitly opted into the resident owner may use the
  // owner control socket. Falling back to the default CODEX_HOME here would
  // make tests, tools, and an unrelated extension host accidentally connect
  // to another live Codex runtime on the same device.
  if (!configuredOwnerPath) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(readFileSync(path.join(configuredOwnerPath, "owner.json"), "utf8"));
    if (!value || typeof value !== "object") {
      return undefined;
    }
    const socketPath = (value as { controlSocketPath?: unknown }).controlSocketPath;
    return typeof socketPath === "string" && socketPath.length > 0 ? socketPath : undefined;
  } catch {
    return undefined;
  }
}

function parseRpcMessage(line: string): RpcMessage | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" ? (value as RpcMessage) : undefined;
  } catch {
    return undefined;
  }
}
