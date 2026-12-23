#!/usr/bin/env node

"use strict";

const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const tls = require("node:tls");
const { randomBytes, randomUUID, timingSafeEqual, createHash } = require("node:crypto");
const { spawn } = require("node:child_process");
const { SessionQueueCoordinator } = require("./codex-session-queue.cjs");

const INTERNAL_ID_PREFIX = "__codex_accounts_manager__";
const CLIENT_ID_PREFIX = "__codex_accounts_client__";
const INTERNAL_REQUEST_TIMEOUT_MS = 30_000;
const REFRESH_REQUEST_TIMEOUT_MS = 30_000;
const ACCOUNT_IDENTITY_SETTLE_TIMEOUT_MS = 5_000;
const ACCOUNT_IDENTITY_POLL_INTERVAL_MS = 100;
const ACCOUNT_LOGIN_COMPLETION_TIMEOUT_MS = 30_000;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;
const SHUTDOWN_PROJECTION_SETTLE_MS = 250;
const SHUTDOWN_POLL_INTERVAL_MS = 25;
const RECOVERY_CONTEXT_KEY = "codex-account-manager/recovery";
const CONFIG_PATH = path.join(__dirname, "codex-app-server-shim.json");
const MAX_TERMINAL_TURN_IDS = 2_048;
const MAX_CAPACITY_RECOVERY_THREADS = 2_048;
const CAPACITY_RECOVERY_MIN_DELAY_MS = 5_000;
const CAPACITY_RECOVERY_MAX_DELAY_MS = 8_000;
const MAX_RECENT_USAGE_LIMITED_THREADS = 2_048;
const USAGE_LIMIT_EXHAUSTION_MAX_WAIT_MS = 6 * 60 * 60 * 1000;
// Keep the observation journal bounded independently from the automatic
// recovery snapshot. Historical observations must not be replayed by an
// unrelated account switch.
const RECENT_USAGE_LIMITED_THREAD_TTL_MS = USAGE_LIMIT_EXHAUSTION_MAX_WAIT_MS;
const RECENT_USAGE_LIMITED_RECOVERY_MAX_AGE_MS = readRuntimeDuration(
  "CODEX_ACCOUNTS_RECENT_USAGE_LIMITED_RECOVERY_MAX_AGE_MS",
  10 * 60 * 1000,
  0,
  USAGE_LIMIT_EXHAUSTION_MAX_WAIT_MS
);
const RUNTIME_OWNER_LEASE_MS = 30_000;
const RUNTIME_OWNER_RENEW_INTERVAL_MS = 10_000;
const RUNTIME_OWNER_ACQUIRE_WAIT_MS = readRuntimeDuration(
  "CODEX_ACCOUNTS_RUNTIME_OWNER_ACQUIRE_WAIT_MS",
  15_000,
  0,
  60_000
);
const RUNTIME_OWNER_RETRY_INTERVAL_MS = 250;
const MAX_RECENT_AUTH_TOKEN_REVOKED_THREADS = 2_048;
const AUTH_TOKEN_REVOKED_THREAD_TTL_MS = 10 * 60 * 1000;
const AUTH_TOKEN_REVOKED_RETRY_DELAY_MS = 5_000;
const MAX_USAGE_ATTRIBUTION_THREADS = 2_048;
const MAX_USAGE_ATTRIBUTION_BATCH_SIZE = 32;
const USAGE_ATTRIBUTION_FLUSH_DELAY_MS = 2_000;
const MAX_RUNTIME_THREAD_METADATA = 4_096;
const MAX_ATTACHED_CLIENTS = 32;
const MAX_ATTACHED_REQUESTS = 4_096;
const MAX_ATTACHED_CLIENT_THREADS = 4_096;
const RUNTIME_PROTOCOL_VERSION = 18;
const availabilityRuntimeId = randomUUID();
let availabilitySequence = 0;
let runtimeCredential;
const submittedAvailability = new Map();
const turnAvailability = new Map();
const FAST_MODE_SERVICE_TIER = "priority";
const FAST_MODE_METHODS = new Set([
  "thread/start",
  "thread/resume",
  "turn/start",
  "turn/steer",
  "review/start",
  "thread/compact/start"
]);
const MAX_RECENT_SWITCH_OPERATIONS = 64;
const SWITCH_OPERATION_TTL_MS = 10 * 60 * 1000;
const SEAMLESS_HTTP_PROVIDER_ID = "codex-accounts-seamless-http";
const SEAMLESS_HTTP_PROVIDER_CONFIG =
  `model_providers.${SEAMLESS_HTTP_PROVIDER_ID}={ name="OpenAI", wire_api="responses", ` +
  "requires_openai_auth=true, supports_websockets=false }";
// Local .37 Gateway threads were created under this provider ID. Keep it as
// an internal alias so those threads resume through the currently selected
// transport, without making it the provider for new threads.
const LEGACY_GATEWAY_PROVIDER_ID = "codex-accounts-gateway";
const LEGACY_GATEWAY_PROVIDER_CONFIG =
  `model_providers.${LEGACY_GATEWAY_PROVIDER_ID}={ name="OpenAI", wire_api="responses", ` +
  "requires_openai_auth=true, supports_websockets=false }";
const GATEWAY_ADAPTER_ENV_KEY = "CODEX_ACCOUNTS_GATEWAY_ADAPTER_TOKEN";
const MAX_GATEWAY_API_KEY_LENGTH = 4_096;
const MAX_REASONING_MODEL_ENTRIES = 256;
const MAX_REASONING_THREAD_MODELS = 4_096;
// The adapter starts before the VS Code extension host reconnects and passes
// the SecretStorage key over its local control socket. Hold a valid early
// request briefly instead of making the automatic thread resume fail first.
const GATEWAY_CREDENTIAL_WAIT_TIMEOUT_MS = 15_000;
const MAX_GATEWAY_USAGE_LINE_BYTES = 256 * 1024;
const MAX_GATEWAY_JSON_USAGE_BYTES = 1024 * 1024;
const MAX_GATEWAY_MODELS = 256;
const GATEWAY_DIAGNOSTIC_SCHEMA = "codex-accounts-gateway-diagnostic/v1";
const GATEWAY_DIAGNOSTIC_PATH = path.join(path.dirname(CONFIG_PATH), "gateway-last-failure.json");
const MAX_GATEWAY_DIAGNOSTIC_CONTENT_LENGTH = 512 * 1024 * 1024;
const MAX_GATEWAY_QUOTA_ERROR_BODY_BYTES = 64 * 1024;
const CHATGPT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

const runtimeConfig = process.env.CODEX_ACCOUNTS_REAL_CLI ? {} : readRuntimeConfig();
if (runtimeConfig.codexHome && path.isAbsolute(runtimeConfig.codexHome)) process.env.CODEX_HOME = runtimeConfig.codexHome;
const realCliPath = process.env.CODEX_ACCOUNTS_REAL_CLI || runtimeConfig.realCliPath;
const forceHttpTransport = runtimeConfig.forceHttpTransport !== false;
let forceFastMode = runtimeConfig.forceFastMode === true;
let forceReasoningEffort = normalizeForcedReasoningEffort(runtimeConfig.forceReasoningEffort);
const usageAttributionDirectory = resolveUsageAttributionDirectory(runtimeConfig);
// The fake CLI hook is used by isolated tests; it must not contend with a
// developer's live Codex runtime on the same machine.
const runtimeOwnerPath = process.env.CODEX_ACCOUNTS_REAL_CLI ? undefined : resolveRuntimeOwnerPath(runtimeConfig);
const gatewayConfig = resolveGatewayConfig(runtimeConfig);

if (!realCliPath || !path.isAbsolute(realCliPath)) {
  failStartup("The real Codex CLI path is missing from the hot-switch runtime configuration");
}
if (path.resolve(realCliPath) === path.resolve(process.argv[1])) {
  failStartup("The hot-switch shim cannot launch itself as the real Codex CLI");
}

let childReady = false;
let initializeResponseReceived = false;
let initializedNotificationReceived = false;
let childExited = false;
let shutdownRequested = false;
let shutdownSignal;
let shutdownPromise;
let anonymousActiveTurnCount = 0;
let switching = false;
let goalPreparationCount = 0;
let goalRecoveryCount = 0;
let observedUsageLimitFailures = 0;
let recoveredUsageLimitedThreads = 0;
let resumedUsageLimitedGoals = 0;
let usageLimitExhaustionBatch;
let readyUsageLimitExhaustionBatchId = 0;
let usageLimitExhaustionObservationSuppressed = false;
let usageLimitObservationEnabled = true;
let externalAuthActive = false;
let activeManagedAccount;
let runtimeOAuthIdentity;
let usageAttributionAccount;
let usageAttributionFailureReason = "not_activated";
let pendingSwitch;
let activeSwitchRequest;
let internalSequence = 0;
let controlSequence = 0;
let latestControlSocket;
let ownerControlSocket;
let controlServer;
let clientServer;
let socketPath;
let clientSocketPath;
let controlSocketIdentity;
let clientSocketIdentity;
const deferredOfficialLines = [];
const pendingInternalRequests = new Map();
const pendingChildModelListRequests = new Map();
const startupAccountReadRequests = new Map();
let pendingLoginCompletion;
const pendingControlRequests = new Map();
const recentSwitchOperations = new Map();
const submittedTurnStarts = new Map();
const activeTurns = new Map();
const terminalTurnIds = new Set();
const turnWorkGenerations = new Map();
const latestWorkGenerations = new Map();
const submittedTurnStartGenerations = new Map();
const capacityRecoveryThreads = new Map();
// A single user work generation may cross at most one account because of a
// model-capacity recovery. If the replacement account is also at capacity,
// keep the existing bounded Continue retry instead of rotating through the
// whole pool indefinitely.
const capacityRecoverySwitchGenerations = new Map();
const recentUsageLimitedThreads = new Map();
const recentAuthTokenRevokedThreads = new Map();
const initializeRequests = new Set();
let initializeForwarded = false;
let initializeHandshakeResponse;
let childInitializedNotificationSent = false;
const pendingPrimaryInitializeIds = [];
const pendingAttachedInitializeRequests = [];
const controlSockets = new Set();
const clientSockets = new Set();
const clientSocketThreads = new Map();
const clientThreadOwners = new Map();
const attachedRequestRoutes = new Map();
const attachedServerRequestRoutes = new Map();
let attachedRequestSequence = 0;
let externalInputStarted = false;
let attachedClientSocket;
let clientReconnectPromise;
let lastClientInitializeLine;
const clientInputQueue = [];
const clientPendingRequestIds = new Map();
const clientReplayableAuthReads = new Map();
const clientServerRequestIds = new Set();
const pendingThreadCreationRequests = new Map();
// The server may announce a thread before or after replying to its creator.
const earlyEmptyThreadStarts = new Map();
const unmaterializedThreadStarts = new Map();
const pendingThreadReadRequests = new Map();
const runtimeThreadMetadata = new Map();
const reasoningModelEfforts = new Map();
const reasoningThreadModels = new Map();
let configuredDefaultModel;
const lastUsageAttributionByThread = new Map();
const runtimeTurnActivities = new Map();
const runtimeThreadTokenTotals = new Map();
const runtimeThreadLastUsageSignatures = new Map();
let pendingUsageAttributionRecords = [];
let usageAttributionFlushTimer;
let usageAttributionWriteFailureReported = false;
const sessionQueue = new SessionQueueCoordinator({
  isThreadBusy: isRuntimeThreadBusy
});
let child;
let gatewayAdapter;
let startupModelRefreshNotificationSent = false;
let runtimeOwnerToken;
let runtimeOwnerRenewTimer;
let runtimeOwnerRenewalInFlight = false;
let runtimeOwnerMode = runtimeOwnerPath ? "starting" : "legacy";

void startRuntime();

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    requestShutdown(signal);
  });
}

process.on("exit", () => {
  clearAllAuthTokenRevokedThreads();
  flushUsageAttributionRecords();
  closeGatewayAdapter();
  closeClientServer();
  releaseRuntimeOwner();
});

async function startRuntime() {
  try {
    const appServerRequested = process.argv.includes("app-server");
    if (appServerRequested && runtimeOwnerPath) {
      const existingOwner = await readRuntimeOwnerMetadata();
      if (canAttachToRuntimeOwner(existingOwner) && (await attachToRuntimeOwner(existingOwner))) {
        runtimeOwnerMode = "client";
        startExternalInput();
        return;
      }
      if (!(await acquireRuntimeOwner())) {
        const currentOwner = await readRuntimeOwnerMetadata();
        if (canAttachToRuntimeOwner(currentOwner) && (await attachToRuntimeOwner(currentOwner))) {
          runtimeOwnerMode = "client";
          startExternalInput();
          return;
        }
        failStartup("another Manager runtime already owns this Codex home; unable to attach to its app-server");
        return;
      }
      runtimeOwnerMode = "owner";
      startRuntimeOwnerRenewal();
    } else {
      runtimeOwnerMode = runtimeOwnerPath && appServerRequested ? "owner" : "legacy";
    }
    await startOwnedRuntime();
  } catch (error) {
    releaseRuntimeOwner();
    closeGatewayAdapter();
    closeClientServer();
    failStartup(`Unable to start the Codex runtime: ${safeErrorMessage(error)}`);
  }
}

async function startOwnedRuntime() {
  const appServerRequested = process.argv.includes("app-server");
  if (gatewayConfig && process.argv.includes("app-server")) {
    gatewayAdapter = await startGatewayAdapter(gatewayConfig);
  }
  const childEnv = { ...process.env };
  if (gatewayAdapter) {
    if (!gatewayConfig.autoFallbackToChatGpt) {
      childEnv[GATEWAY_ADAPTER_ENV_KEY] = gatewayAdapter.token;
    }
    configureGatewayLoopbackProxyBypass(childEnv);
    safeLog("Gateway loopback proxy bypass configured");
  }
  // Pin the startup credential so a later auth-file change cannot make an
  // already-running child report evidence for a different credential.
  if (!process.env.CODEX_ACCOUNTS_REAL_CLI) runtimeCredential = readStartupCredential();
  const args = buildRealCliArgs(process.argv.slice(2));
  const isNodeEntrypoint = /\.(?:[cm]?js)$/iu.test(realCliPath);
  child = spawn(isNodeEntrypoint ? process.execPath : realCliPath, isNodeEntrypoint ? [realCliPath, ...args] : args, {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"]
  });

  child.on("error", (error) => {
    safeLog(`failed to start the real Codex CLI: ${safeErrorMessage(error)}`);
    handleChildExit(undefined, undefined, error);
  });

  child.stderr.pipe(process.stderr);

  startExternalInput();
  consumeLines(child.stdout, handleCodexLine, () => {
    process.stdout.end();
  });

  if (appServerRequested) {
    startControlServer();
    startClientServer();
  }

  child.on("exit", (code, signal) => {
    handleChildExit(code, signal);
  });

  beginShutdownIfRequested();
}

function buildRuntimeOwnerRecord(token) {
  return {
    version: 2,
    pid: process.pid,
    token,
    expiresAt: Date.now() + RUNTIME_OWNER_LEASE_MS,
    controlSocketPath: getControlSocketPath(process.ppid),
    clientSocketPath: getRuntimeClientSocketPath(token)
  };
}

function getRuntimeClientSocketPath(ownerToken = runtimeOwnerToken) {
  if (!runtimeOwnerPath) {
    return undefined;
  }
  if (process.platform === "win32") {
    return ownerToken ? `\\\\.\\pipe\\codex-accounts-runtime-${ownerToken}` : undefined;
  }
  const socket = path.join(runtimeOwnerPath, "app-server-client.sock");
  if (Buffer.byteLength(socket) <= 100) {
    return socket;
  }
  const ownerId = createHash("sha256").update(runtimeOwnerPath).digest("hex").slice(0, 16);
  return path.join(path.dirname(getControlSocketPath(process.ppid)), `${ownerId}.sock`);
}

async function readRuntimeOwnerMetadata() {
  if (!runtimeOwnerPath) {
    return undefined;
  }
  try {
    const owner = JSON.parse(await fs.promises.readFile(path.join(runtimeOwnerPath, "owner.json"), "utf8"));
    if (
      !Number.isSafeInteger(owner?.pid) ||
      owner.pid <= 0 ||
      typeof owner.token !== "string" ||
      owner.token.length === 0 ||
      typeof owner.expiresAt !== "number" ||
      !Number.isFinite(owner.expiresAt) ||
      typeof owner.clientSocketPath !== "string" ||
      owner.clientSocketPath.length === 0 ||
      typeof owner.controlSocketPath !== "string" ||
      owner.controlSocketPath.length === 0
    ) {
      return undefined;
    }
    return owner;
  } catch {
    return undefined;
  }
}

function canAttachToRuntimeOwner(owner) {
  return Boolean(
    owner &&
      owner.pid !== process.pid &&
      owner.expiresAt > Date.now() &&
      isProcessAlive(owner.pid) &&
      owner.clientSocketPath
  );
}

function startExternalInput() {
  if (externalInputStarted) {
    return;
  }
  externalInputStarted = true;
  consumeLines(process.stdin, handleExternalLine, () => {
    requestShutdown("SIGTERM");
  });
}

function handleExternalLine(line) {
  if (runtimeOwnerMode === "client") {
    handleAttachedClientInput(line);
    return;
  }
  if (runtimeOwnerMode === "client-reconnecting") {
    if (clientInputQueue.length < MAX_ATTACHED_REQUESTS) {
      clientInputQueue.push(line);
    } else {
      safeLog("attached client input queue is full while reconnecting");
    }
    return;
  }
  if (runtimeOwnerMode === "owner-recovering") {
    if (clientInputQueue.length < MAX_ATTACHED_REQUESTS) {
      clientInputQueue.push(line);
    } else {
      safeLog("attached client input queue is full while promoting to owner");
    }
    return;
  }
  handleOfficialLine(line);
}

function handleAttachedClientInput(line) {
  const socket = attachedClientSocket;
  if (!socket || socket.destroyed) {
    if (clientInputQueue.length < MAX_ATTACHED_REQUESTS) {
      clientInputQueue.push(line);
    }
    return;
  }

  const message = parseJson(line);
  if (message && !message.method && Object.prototype.hasOwnProperty.call(message, "id")) {
    const key = requestIdKey(message.id);
    if (clientServerRequestIds.delete(key)) {
      writeAttachedClientLine(line);
      return;
    }
  }
  if (message && message.method && Object.prototype.hasOwnProperty.call(message, "id")) {
    if (message.method === "initialize") {
      lastClientInitializeLine = line;
    }
    clientPendingRequestIds.set(requestIdKey(message.id), message.id);
    if (isReplayableAuthRead(message)) {
      clientReplayableAuthReads.set(requestIdKey(message.id), line);
    }
  }
  writeAttachedClientLine(line);
}

function writeAttachedClientLine(line) {
  if (attachedClientSocket && !attachedClientSocket.destroyed) {
    attachedClientSocket.write(`${line}\n`);
  } else if (clientInputQueue.length < MAX_ATTACHED_REQUESTS) {
    clientInputQueue.push(line);
  }
}

function flushClientInputQueue() {
  if (runtimeOwnerMode === "client") {
    while (clientInputQueue.length > 0 && attachedClientSocket && !attachedClientSocket.destroyed) {
      const line = clientInputQueue.shift();
      if (line !== undefined) {
        handleAttachedClientInput(line);
      }
    }
    return;
  }
  if (runtimeOwnerMode === "owner") {
    while (clientInputQueue.length > 0) {
      const line = clientInputQueue.shift();
      if (line !== undefined) {
        handleOfficialLine(line);
      }
    }
  }
}

async function attachToRuntimeOwner(owner) {
  if (!owner?.clientSocketPath) {
    return false;
  }
  return await new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection(owner.clientSocketPath);
    socket.setEncoding("utf8");
    const fail = () => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(false);
      }
    };
    socket.once("error", fail);
    socket.once("connect", () => {
      if (settled) {
        return;
      }
      settled = true;
      socket.off("error", fail);
      attachedClientSocket = socket;
      consumeLines(socket, handleAttachedOwnerLine, () => {
        handleAttachedOwnerDisconnect(socket);
      });
      socket.on("error", () => {
        handleAttachedOwnerDisconnect(socket);
      });
      resolve(true);
    });
  });
}

function handleAttachedOwnerLine(line) {
  const message = parseJson(line);
  if (message && Object.prototype.hasOwnProperty.call(message, "id")) {
    const key = requestIdKey(message.id);
    if (message.method) {
      clientServerRequestIds.add(key);
    } else {
      clientPendingRequestIds.delete(key);
      clientReplayableAuthReads.delete(key);
    }
  }
  process.stdout.write(`${line}\n`);
}

function handleAttachedOwnerDisconnect(socket) {
  if (attachedClientSocket !== socket) {
    return;
  }
  attachedClientSocket = undefined;
  for (const [key, id] of clientPendingRequestIds) {
    const authRead = clientReplayableAuthReads.get(key);
    if (authRead && !shutdownRequested && clientInputQueue.length < MAX_ATTACHED_REQUESTS) {
      // Account discovery is safe to repeat after promotion. Failing these
      // startup reads makes the official extension display a lost login.
      clientInputQueue.push(authRead);
    } else {
      process.stdout.write(
        `${JSON.stringify({
          id,
          error: { code: -32001, message: "Manager runtime owner disconnected; request outcome is uncertain" }
        })}\n`
      );
    }
    clientPendingRequestIds.delete(key);
    clientReplayableAuthReads.delete(key);
  }
  clientServerRequestIds.clear();
  if (!shutdownRequested) {
    void reconnectAsOwnerOrClient();
  }
}

function isReplayableAuthRead(message) {
  return (
    (message.method === "account/read" || message.method === "getAuthStatus") &&
    message.params?.refreshToken !== true
  );
}

async function reconnectAsOwnerOrClient() {
  if (clientReconnectPromise) {
    return clientReconnectPromise;
  }
  clientReconnectPromise = (async () => {
    runtimeOwnerMode = "client-reconnecting";
    for (;;) {
      if (shutdownRequested) {
        return;
      }
      const owner = await readRuntimeOwnerMetadata();
      if (canAttachToRuntimeOwner(owner) && (await attachToRuntimeOwner(owner))) {
        runtimeOwnerMode = "client";
        flushClientInputQueue();
        return;
      }
      if (await acquireRuntimeOwner(500)) {
        runtimeOwnerMode = "owner-recovering";
        startRuntimeOwnerRenewal();
        await startOwnedRuntime();
        await initializePromotedClient();
        runtimeOwnerMode = "owner";
        flushClientInputQueue();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, RUNTIME_OWNER_RETRY_INTERVAL_MS));
    }
  })().catch((error) => {
    failStartup(`Unable to reconnect to the Manager runtime: ${safeErrorMessage(error)}`);
  });
  try {
    await clientReconnectPromise;
  } finally {
    clientReconnectPromise = undefined;
  }
}

async function initializePromotedClient() {
  if (clientInputQueue.some((line) => parseJson(line)?.method === "initialize")) {
    return;
  }
  if (!lastClientInitializeLine) {
    return;
  }
  const initialize = parseJson(lastClientInitializeLine);
  if (!initialize || initialize.method !== "initialize") {
    return;
  }
  const result = await sendInternalRequest("initialize", initialize.params || {});
  initializeForwarded = true;
  initializeHandshakeResponse = { result };
  initializeResponseReceived = true;
  initializedNotificationReceived = true;
  childInitializedNotificationSent = true;
  writeChildMessage({ method: "initialized", params: {} });
  childReady = true;
  // The synthetic request is consumed internally, so it must not make the
  // attached client's next initialize response look duplicated.
  safeLog(`promoted attached client initialized (${result ? "ok" : "empty"})`);
}

function handleChildExit(code, signal, startupError) {
  if (childExited) {
    return;
  }
  childExited = true;
  clearAllCapacityRecoveryThreads();
  sessionQueue.clear();
  flushUsageAttributionRecords();
  releaseRuntimeOwner();
  rejectPendingRequests(
    startupError
      ? new Error(`Codex CLI failed to start: ${safeErrorMessage(startupError)}`)
      : new Error("Codex app-server exited")
  );
  closeControlServer();
  closeClientServer();
  closeGatewayAdapter();
  if (shutdownRequested || startupError) {
    process.stdin.pause();
    if (typeof process.stdin.unref === "function") {
      process.stdin.unref();
    }
  }
  process.exitCode = startupError ? 1 : typeof code === "number" ? code : signal ? 1 : 0;
  if (startupError) {
    // A spawn error may not be followed by an `exit` event. The shim must not
    // remain alive after releasing the owner lease and blocking the next
    // Codex app-server.
    setImmediate(() => process.exit(1));
  }
}

async function acquireRuntimeOwner(waitMs = RUNTIME_OWNER_ACQUIRE_WAIT_MS) {
  if (!runtimeOwnerPath) {
    return true;
  }

  await fs.promises.mkdir(path.dirname(runtimeOwnerPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    let createdDirectory = false;
    try {
      await fs.promises.mkdir(runtimeOwnerPath, { recursive: false, mode: 0o700 });
      createdDirectory = true;
      const token = randomUUID();
      await fs.promises.writeFile(
        path.join(runtimeOwnerPath, "owner.json"),
        JSON.stringify(buildRuntimeOwnerRecord(token)),
        { encoding: "utf8", flag: "wx", mode: 0o600 }
      );
      runtimeOwnerToken = token;
      safeLog(`runtime owner acquired pid=${process.pid}`);
      return true;
    } catch (error) {
      if (createdDirectory) {
        await fs.promises.rm(runtimeOwnerPath, { recursive: true, force: true }).catch(() => undefined);
      }
      if (error?.code !== "EEXIST") {
        throw error;
      }
      if (!(await reapStaleRuntimeOwner())) {
        if (Date.now() >= deadline) {
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, RUNTIME_OWNER_RETRY_INTERVAL_MS));
      }
    }
  }
}

async function reapStaleRuntimeOwner() {
  const ownerPath = path.join(runtimeOwnerPath, "owner.json");
  let owner;
  try {
    owner = JSON.parse(await fs.promises.readFile(ownerPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return true;
    }
    try {
      const stats = await fs.promises.stat(runtimeOwnerPath);
      if (stats.mtimeMs + RUNTIME_OWNER_LEASE_MS > Date.now()) {
        return false;
      }
    } catch (statError) {
      return statError?.code === "ENOENT";
    }
    return renameStaleRuntimeOwner();
  }

  const ownerIsAlive =
    Number.isSafeInteger(owner?.pid) && owner.pid > 0 && owner.pid !== process.pid && isProcessAlive(owner.pid);
  const leaseIsValid = typeof owner?.expiresAt === "number" && owner.expiresAt > Date.now();
  if (ownerIsAlive && leaseIsValid) {
    return false;
  }
  return renameStaleRuntimeOwner();
}

async function renameStaleRuntimeOwner() {
  const stalePath = `${runtimeOwnerPath}.stale.${process.pid}.${randomUUID()}`;
  try {
    await fs.promises.rename(runtimeOwnerPath, stalePath);
    await fs.promises.rm(stalePath, { recursive: true, force: true });
    return true;
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

function startRuntimeOwnerRenewal() {
  if (!runtimeOwnerPath || !runtimeOwnerToken || runtimeOwnerRenewTimer) {
    return;
  }
  runtimeOwnerRenewTimer = setInterval(() => {
    void renewRuntimeOwner();
  }, RUNTIME_OWNER_RENEW_INTERVAL_MS);
  runtimeOwnerRenewTimer.unref?.();
}

async function renewRuntimeOwner() {
  if (!runtimeOwnerPath || !runtimeOwnerToken || runtimeOwnerRenewalInFlight || childExited) {
    return;
  }
  runtimeOwnerRenewalInFlight = true;
  try {
    const ownerPath = path.join(runtimeOwnerPath, "owner.json");
    const handle = await fs.promises.open(ownerPath, "r+");
    try {
      const owner = JSON.parse(await handle.readFile("utf8"));
      if (owner?.pid !== process.pid || owner?.token !== runtimeOwnerToken || owner.expiresAt <= Date.now()) {
        throw new Error("runtime owner lease is no longer held");
      }
      await handle.truncate(0);
      await handle.write(
        JSON.stringify(buildRuntimeOwnerRecord(runtimeOwnerToken)),
        0,
        "utf8"
      );
    } finally {
      await handle.close();
    }
  } catch (error) {
    safeLog(`runtime owner lease lost: ${safeErrorMessage(error)}`);
    requestShutdown("SIGTERM");
  } finally {
    runtimeOwnerRenewalInFlight = false;
  }
}

function releaseRuntimeOwner() {
  if (runtimeOwnerRenewTimer) {
    clearInterval(runtimeOwnerRenewTimer);
    runtimeOwnerRenewTimer = undefined;
  }
  const token = runtimeOwnerToken;
  runtimeOwnerToken = undefined;
  if (!runtimeOwnerPath || !token) {
    return;
  }
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(runtimeOwnerPath, "owner.json"), "utf8"));
    if (owner?.pid === process.pid && owner?.token === token) {
      fs.rmSync(runtimeOwnerPath, { recursive: true, force: true });
    }
  } catch {
    // The lock may already have expired or been reclaimed by a newer owner.
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function requestShutdown(signal) {
  if (childExited) {
    return;
  }
  shutdownRequested = true;
  shutdownSignal ||= signal;
  if (!child) {
    closeClientServer();
    process.stdin.pause();
    if (typeof process.stdin.unref === "function") {
      process.stdin.unref();
    }
    process.exitCode = 0;
    setImmediate(() => process.exit(0));
    return;
  }
  beginShutdownIfRequested();
}

function beginShutdownIfRequested() {
  if (!shutdownRequested || !child || childExited || shutdownPromise) {
    return;
  }
  shutdownPromise = gracefullyStopChild(shutdownSignal || "SIGTERM").catch((error) => {
    safeLog(`graceful Codex shutdown failed: ${safeErrorMessage(error)}`);
    if (!childExited && child) {
      child.kill(shutdownSignal || "SIGTERM");
    }
  });
}

async function gracefullyStopChild(signal) {
  clearAllCapacityRecoveryThreads();
  deferredOfficialLines.length = 0;
  const hadActiveTurns = getActiveTurnCount() > 0;
  await drainActiveTurnsBeforeShutdown();
  finishAllRuntimeTurnActivities();
  if (hadActiveTurns && !childExited) {
    await new Promise((resolve) => setTimeout(resolve, SHUTDOWN_PROJECTION_SETTLE_MS));
  }
  if (!childExited && child) {
    child.kill(signal);
  }
}

async function drainActiveTurnsBeforeShutdown() {
  const deadline = Date.now() + SHUTDOWN_DRAIN_TIMEOUT_MS;
  const attemptedTurnIds = new Set();

  while (!childExited && getActiveTurnCount() > 0 && Date.now() < deadline) {
    const activeEntries = [...activeTurns.entries()].filter(
      ([turnId, threadId]) =>
        !attemptedTurnIds.has(turnId) && typeof threadId === "string" && threadId.length > 0
    );
    if (activeEntries.length > 0) {
      await Promise.all(
        activeEntries.map(async ([turnId, threadId]) => {
          attemptedTurnIds.add(turnId);
          await interruptTurnBeforeShutdown(turnId, threadId, Math.max(1, deadline - Date.now()));
        })
      );
      continue;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(SHUTDOWN_POLL_INTERVAL_MS, remaining)));
  }

  if (!childExited && getActiveTurnCount() > 0) {
    safeLog(`timed out draining ${getActiveTurnCount()} active Codex turn(s) before shutdown`);
  }
}

async function interruptTurnBeforeShutdown(turnId, threadId, timeoutMs) {
  try {
    await sendInternalRequest(
      "turn/interrupt",
      { threadId, turnId },
      { timeoutMs: Math.max(1, Math.min(INTERNAL_REQUEST_TIMEOUT_MS, timeoutMs)) }
    );
  } catch (error) {
    const replacementTurnId = readReplacementActiveTurnId(error);
    if (replacementTurnId && replacementTurnId !== turnId) {
      finishRuntimeTurnActivity(turnId, threadId);
      rememberTerminalTurnId(turnId);
      activeTurns.delete(turnId);
      rememberActiveTurn(replacementTurnId, threadId);
      return;
    }
    if (isAlreadyInactiveTurnError(error)) {
      if (activeTurns.get(turnId) === threadId) {
        finishRuntimeTurnActivity(turnId, threadId);
        activeTurns.delete(turnId);
      }
      rememberTerminalTurnId(turnId);
      return;
    }
    safeLog(`failed to interrupt turn before shutdown: ${safeErrorMessage(error)}`);
  }
}

function handlePrimaryInitializeRequest(message, line) {
  if (initializeHandshakeResponse) {
    writeOfficialLine(JSON.stringify({ id: message.id, ...initializeHandshakeResponse }));
    return true;
  }
  if (initializeForwarded) {
    if (pendingPrimaryInitializeIds.length < MAX_ATTACHED_REQUESTS) {
      pendingPrimaryInitializeIds.push(message.id);
    } else {
      writeOfficialLine(
        JSON.stringify({
          id: message.id,
          error: { code: -32000, message: "Too many initialize requests are waiting for the Codex runtime" }
        })
      );
    }
    return true;
  }

  initializeForwarded = true;
  initializeRequests.add(requestIdKey(message.id));
  writeChildLine(line);
  return true;
}

function handleOfficialLine(line) {
  let message = parseJson(line);
  if (!message) {
    writeChildLine(line);
    return;
  }

  if (shutdownRequested && isShutdownBlockedMethod(message.method)) {
    rejectShutdownRequest(message);
    return;
  }

  if (message.method === "initialize" && Object.prototype.hasOwnProperty.call(message, "id")) {
    handlePrimaryInitializeRequest(message, line);
    return;
  }

  if (isGatewayModelListRequest(message)) {
    handleGatewayModelListRequest(message, line);
    return;
  }

  if (message.method === "account/read" && Object.prototype.hasOwnProperty.call(message, "id")) {
    startupAccountReadRequests.set(requestIdKey(message.id), {
      line,
      retryable: isReplayableAuthRead(message),
      retried: false
    });
  }

  if (rewriteThreadListProviderFilter(message)) {
    line = JSON.stringify(message);
  }

  const reasoningEffortMessage = applyForcedReasoningEffortToRequest(message);
  if (reasoningEffortMessage !== message) {
    message = reasoningEffortMessage;
    line = JSON.stringify(message);
  }

  const fastModeMessage = applyFastModeToRequest(message);
  if (fastModeMessage !== message) {
    message = fastModeMessage;
    line = JSON.stringify(message);
  }

  if (isThreadCreationMethod(message.method) && Object.prototype.hasOwnProperty.call(message, "id")) {
    rememberPendingThreadCreation(message);
  }
  if (message.method === "thread/read" && Object.prototype.hasOwnProperty.call(message, "id")) {
    rememberPendingThreadRead(message);
  }

  if (message.method === "turn/start" && isPlainObject(message.params) && message.params.ephemeral === true) {
    rememberRuntimeThreadMetadata(
      { id: readThreadId(message.params), ephemeral: true },
      { ephemeral: true }
    );
  }

  if ((isWorkStartMethod(message.method) || isGoalMutationMethod(message.method)) && isSwitchBarrierActive()) {
    deferredOfficialLines.push(line);
    return;
  }

  const queueAction = sessionQueue.prepareOfficialRequest(message);
  if (queueAction.kind === "queued") {
    return;
  }
  if (queueAction.kind === "reject") {
    writeOfficialLine(JSON.stringify(queueAction.response));
    return;
  }

  if (isWorkStartMethod(message.method)) {
    const threadId = readThreadId(message.params);
    // New work demonstrates that the current runtime is still usable (or that
    // the user intentionally moved on), so it must not inherit an older
    // all-conversations-exhausted decision.
    resetUsageLimitExhaustionObservation();
    clearRecentUsageLimitedThread(threadId);
    clearAuthTokenRevokedThread(threadId);
    clearCapacityRecoveryThread(threadId, { force: true });
    capacityRecoverySwitchGenerations.delete(threadId);
    const workGeneration = advanceWorkGeneration(threadId);
    if (workGeneration !== undefined && Object.prototype.hasOwnProperty.call(message, "id")) {
      submittedTurnStartGenerations.set(requestIdKey(message.id), workGeneration);
    }
  }

  if (isWorkStartMethod(message.method) && Object.prototype.hasOwnProperty.call(message, "id")) {
    const requestKey = requestIdKey(message.id);
    submittedTurnStarts.set(requestKey, readThreadId(message.params));
    submittedAvailability.set(requestKey, captureAvailabilityIdentity());
  }

  if (message.method === "initialize" && Object.prototype.hasOwnProperty.call(message, "id")) {
    initializeRequests.add(requestIdKey(message.id));
  }

  if (message.method === "initialized") {
    if (childInitializedNotificationSent) {
      return;
    }
    childInitializedNotificationSent = true;
    initializedNotificationReceived = true;
    updateChildReady();
  }

  writeChildLine(line);
}

function isShutdownBlockedMethod(method) {
  return (
    isWorkStartMethod(method) ||
    method === "thread/resume" ||
    method === "turn/steer" ||
    isGoalMutationMethod(method)
  );
}

function rejectShutdownRequest(message) {
  if (Object.prototype.hasOwnProperty.call(message, "id")) {
    writeOfficialLine(
      JSON.stringify({
        id: message.id,
        error: {
          code: -32000,
          message: "Codex app-server is shutting down"
        }
      })
    );
  }
}

function applyForcedReasoningEffortToRequest(message) {
  if (
    !forceReasoningEffort ||
    !["thread/start", "thread/resume", "thread/fork", "thread/settings/update", "turn/start", "turn/settings/update"].includes(
      message.method
    ) ||
    !isPlainObject(message.params)
  ) {
    return message;
  }

  const params = message.params;
  const threadId = readThreadId(params);
  const requestedModel = readReasoningModel(params);
  if (threadId && requestedModel) {
    rememberReasoningThreadModel(threadId, requestedModel);
  }

  const model = requestedModel || (threadId && reasoningThreadModels.get(threadId)) || configuredDefaultModel;
  if (!model || !isLunaReasoningModel(model) || !reasoningModelEfforts.get(model)?.has(forceReasoningEffort)) {
    return message;
  }

  const nextParams = { ...params };
  if (message.method === "thread/start" || message.method === "thread/fork") {
    if (isPlainObject(params.config)) {
      nextParams.config = { ...params.config, model_reasoning_effort: forceReasoningEffort };
    }
  } else {
    nextParams.effort = forceReasoningEffort;
  }
  if (Object.prototype.hasOwnProperty.call(params, "reasoningEffort")) {
    nextParams.reasoningEffort = forceReasoningEffort;
  }
  if (Object.prototype.hasOwnProperty.call(params, "reasoning_effort")) {
    nextParams.reasoning_effort = forceReasoningEffort;
  }

  return { ...message, params: nextParams };
}

function isLunaReasoningModel(model) {
  return /^gpt-[^-]+(?:\.[^-]+)?-luna(?:-|$)/u.test(model.trim().toLowerCase());
}

function rememberReasoningConfiguration(message) {
  if (message.method === "model/list" && isPlainObject(message.params)) {
    rememberReasoningModelCatalog(message.result?.data);
  }

  if (!message.method && !message.error && isPlainObject(message.result)) {
    if (isPlainObject(message.result.config)) {
      const model = readReasoningModel(message.result.config);
      if (model) {
        configuredDefaultModel = model;
      }
    }
    rememberReasoningModelCatalog(message.result.data);
  }

  const threadId = readThreadId(message.params);
  const model = readReasoningModel(message.params);
  if (threadId && model) {
    rememberReasoningThreadModel(threadId, model);
  }
  if (message.method === "thread/started") {
    const thread = readThread(message.params);
    const startedThreadId = readBoundedRuntimeString(thread?.id) || threadId;
    const startedModel = readReasoningModel(thread);
    if (startedThreadId && startedModel) {
      rememberReasoningThreadModel(startedThreadId, startedModel);
    }
  }
}

function rememberReasoningModelCatalog(models) {
  if (!Array.isArray(models)) {
    return;
  }
  for (const modelInfo of models) {
    const model = readReasoningModel(modelInfo);
    if (!model || !isPlainObject(modelInfo)) {
      continue;
    }
    const efforts = readReasoningEfforts(modelInfo);
    if (efforts.size === 0) {
      continue;
    }
    reasoningModelEfforts.delete(model);
    reasoningModelEfforts.set(model, efforts);
    if (modelInfo.isDefault === true) {
      configuredDefaultModel = model;
    }
  }
  while (reasoningModelEfforts.size > MAX_REASONING_MODEL_ENTRIES) {
    const oldestModel = reasoningModelEfforts.keys().next().value;
    if (oldestModel === undefined) {
      break;
    }
    reasoningModelEfforts.delete(oldestModel);
  }
}

function rememberReasoningThreadModel(threadId, model) {
  if (!threadId || !model) {
    return;
  }
  reasoningThreadModels.delete(threadId);
  reasoningThreadModels.set(threadId, model);
  while (reasoningThreadModels.size > MAX_REASONING_THREAD_MODELS) {
    const oldestThreadId = reasoningThreadModels.keys().next().value;
    if (oldestThreadId === undefined) {
      break;
    }
    reasoningThreadModels.delete(oldestThreadId);
  }
}

function readReasoningModel(value) {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return readBoundedRuntimeString(value.model) || readBoundedRuntimeString(value.modelSlug);
}

function readReasoningEfforts(value) {
  const entries = value?.supportedReasoningEfforts || value?.supported_reasoning_efforts;
  if (!Array.isArray(entries)) {
    return new Set();
  }
  return new Set(
    entries
      .map((entry) =>
        typeof entry === "string"
          ? entry
          : isPlainObject(entry)
            ? entry.reasoningEffort || entry.reasoning_effort
            : undefined
      )
      .filter((effort) => typeof effort === "string" && effort.length > 0)
  );
}

function applyFastModeToRequest(message) {
  if (
    !forceFastMode ||
    (gatewayAdapter && gatewayAdapter.route === "gateway") ||
    !FAST_MODE_METHODS.has(message.method)
  ) {
    return message;
  }

  if (!message.params || typeof message.params !== "object" || Array.isArray(message.params)) {
    return message;
  }

  return {
    ...message,
    params: {
      ...message.params,
      serviceTier: FAST_MODE_SERVICE_TIER
    }
  };
}

function isGatewayModelListRequest(message) {
  return Boolean(
    gatewayConfig &&
      gatewayAdapter &&
      message.method === "model/list" &&
      Object.prototype.hasOwnProperty.call(message, "id")
  );
}

function handleGatewayModelListRequest(message, line) {
  const adapter = gatewayAdapter;
  if (!adapter) {
    writeChildLine(line);
    return;
  }
  const routeVersion = adapter.modelListRouteVersion;
  if (adapter.route !== "gateway") {
    forwardModelListRequestToChild(adapter, routeVersion, message, line);
    return;
  }
  void requestGatewayModelList(adapter).then(
    (models) => {
      if (!isCurrentGatewayModelListRoute(adapter, routeVersion)) {
        handleGatewayModelListRequest(message, line);
        return;
      }
      if (models.length === 0) {
        forwardModelListRequestToChild(adapter, routeVersion, message, line);
        return;
      }
      writeOfficialLine(
        JSON.stringify({
          id: message.id,
          result: paginateGatewayModels(models, message.params)
        })
      );
    },
    () => {
      if (!isCurrentGatewayModelListRoute(adapter, routeVersion)) {
        handleGatewayModelListRequest(message, line);
        return;
      }
      forwardModelListRequestToChild(adapter, routeVersion, message, line);
    }
  );
}

function isCurrentGatewayModelListRoute(adapter, routeVersion) {
  return gatewayAdapter === adapter && adapter.route === "gateway" && adapter.modelListRouteVersion === routeVersion;
}

function forwardModelListRequestToChild(adapter, routeVersion, message, line) {
  pendingChildModelListRequests.set(requestIdKey(message.id), { adapter, routeVersion, message, line });
  writeChildLine(line);
}

function retryStaleChildModelListResponse(message) {
  const key = requestIdKey(message.id);
  const pending = pendingChildModelListRequests.get(key);
  if (!pending) {
    return false;
  }
  pendingChildModelListRequests.delete(key);
  if (gatewayAdapter === pending.adapter && gatewayAdapter.modelListRouteVersion !== pending.routeVersion) {
    handleGatewayModelListRequest(pending.message, pending.line);
    return true;
  }
  return false;
}

function handleCodexLine(line) {
  const message = parseJson(line);
  if (!message) {
    writeOfficialLine(line);
    return;
  }

  const queueResult = sessionQueue.handleChildResponse(message);
  if (queueResult.suppress) {
    for (const childMessage of queueResult.childMessages) {
      handleOfficialLine(JSON.stringify(childMessage));
    }
    return;
  }
  const outputMessage = queueResult.message || message;
  let creationRequest;

  rememberReasoningConfiguration(message);

  if (message.method === "thread/started") {
    rememberRuntimeThreadMetadata(readRuntimeThreadMetadata(message.params));
  }
  if (Object.prototype.hasOwnProperty.call(message, "id") && !message.method) {
    if (!message.error) {
      rememberRuntimeThreadMetadata(readRuntimeThreadMetadata(message.result));
    }
    creationRequest = rememberThreadCreationResponse(message);
    rememberThreadReadResponse(message);
  }

  recordRuntimeTurnTokenUsage(message);

  if (message.method === "account/login/completed") {
    settleLoginCompletion(message.params);
  }

  if (message.method === "account/chatgptAuthTokens/refresh" && externalAuthActive) {
    void handleAuthRefreshRequest(message);
    return;
  }

  if (Object.prototype.hasOwnProperty.call(message, "id") && !message.method) {
    const key = requestIdKey(message.id);
    const startupAccountRead = startupAccountReadRequests.get(key);
    if (
      startupAccountRead?.retryable &&
      !startupAccountRead.retried &&
      !shutdownRequested &&
      !childExited &&
      message.error?.message === "workspace routing discovery timed out"
    ) {
      // Routing has a fixed 15-second discovery budget. A slow first
      // connection can time out while a later read succeeds; retry only this
      // read once and preserve all authentication and persistent errors.
      startupAccountRead.retried = true;
      if (writeChildLine(startupAccountRead.line)) {
        return;
      }
    }
    startupAccountReadRequests.delete(key);
    if (startupAccountRead && !startupModelRefreshNotificationSent) {
      startupModelRefreshNotificationSent = true;
      setImmediate(() => {
        if (gatewayAdapter && !childExited) {
          writeOfficialLine(JSON.stringify({ method: "account/updated", params: {} }));
        }
      });
    }
    if (retryStaleChildModelListResponse(message)) {
      return;
    }
    const pendingInternal = pendingInternalRequests.get(key);
    if (pendingInternal) {
      pendingInternalRequests.delete(key);
      clearTimeout(pendingInternal.timer);
      if (message.error) {
        if (pendingInternal.recoveryTurn) {
          if (isAuthTokenRevokedError(message.error)) {
            captureAuthTokenRevokedThread(pendingInternal.threadId, pendingInternal.turnId);
          }
          observeRecoveryTurnFailure(pendingInternal, message.error);
        }
        pendingInternal.reject(new Error(safeRpcError(message.error)));
      } else {
        pendingInternal.resolve(message.result);
      }
      return;
    }

    if (initializeRequests.delete(key)) {
      initializeHandshakeResponse = message.error ? { error: message.error } : { result: message.result };
      if (!message.error) {
        initializeResponseReceived = true;
        updateChildReady();
      }
      flushInitializeHandshakeWaiters();
    }

    if (submittedTurnStarts.has(key)) {
      const availabilityIdentity = submittedAvailability.get(key);
      submittedAvailability.delete(key);
      const submittedThreadId = submittedTurnStarts.get(key);
      const submittedWorkGeneration = submittedTurnStartGenerations.get(key);
      submittedTurnStarts.delete(key);
      submittedTurnStartGenerations.delete(key);
      if (!message.error) {
        const turnId = readTurnId(message.result);
        if (turnId) publishMaterializedThread(submittedThreadId);
        if (turnId && availabilityIdentity) turnAvailability.set(turnId, availabilityIdentity);
        if (turnId) {
          if (!terminalTurnIds.has(turnId)) {
            rememberActiveTurn(turnId, submittedThreadId, submittedWorkGeneration);
          }
        } else {
          anonymousActiveTurnCount += 1;
        }
      } else if (isAuthTokenRevokedError(message.error)) {
        void emitAvailability(availabilityIdentity, "auth_rejected")
          .then(() => captureAuthTokenRevokedThread(submittedThreadId));
      } else if (isUsageLimitExceededError(message.error)) {
        emitAvailability(availabilityIdentity, "quota_limited");
        // A rejected turn/start has no following turn/completed event. It is
        // therefore already terminal when it becomes part of an exhaustion
        // batch.
        clearCapacityRecoveryThread(submittedThreadId, { force: true });
        captureUsageLimitedThread(submittedThreadId, { terminal: true });
      } else if (isModelCapacityError(message.error)) {
        scheduleCapacityRecovery(submittedThreadId, {
          workGeneration: submittedWorkGeneration
        });
      } else {
        observeUsageLimitExhaustionTerminal(submittedThreadId, "rejected", false);
      }
      void drainPendingSwitch();
    }
  }

  if (message.method === "turn/started") {
    publishMaterializedThread(readThreadId(message.params));
    const turnId = readTurnId(message.params);
    if (turnId && !terminalTurnIds.has(turnId)) {
      if (!activeTurns.has(turnId) && anonymousActiveTurnCount > 0) {
        anonymousActiveTurnCount -= 1;
      }
      // Preserve the thread learned from the turn/start request/response pair
      // when a notification carries a delayed or incomplete thread field.
      rememberActiveTurn(turnId, activeTurns.get(turnId) ?? readThreadId(message.params));
    }
  }

  if (message.method === "error" && message.params?.willRetry === false) {
    const threadId = readThreadId(message.params);
    const turnId = readNotificationTurnId(message.params);
    const workGeneration = readWorkGeneration(threadId, turnId);
    if (isAuthTokenRevokedError(message.params.error)) {
      void emitAvailability(turnAvailability.get(turnId), "auth_rejected")
        .then(() => captureAuthTokenRevokedThread(threadId, turnId));
    } else if (isUsageLimitExceededError(message.params.error)) {
      clearCapacityRecoveryThread(threadId, { force: true });
      captureUsageLimitedThread(threadId);
    } else if (isModelCapacityError(message.params.error)) {
      scheduleCapacityRecovery(threadId, { sourceTurnId: turnId, workGeneration });
    } else {
      clearCapacityRecoveryThread(threadId, { turnId, workGeneration });
    }
  }

  if (message.method === "turn/completed") {
    const turnId = readTurnId(message.params);
    const threadId = (turnId ? activeTurns.get(turnId) : undefined) || readThreadId(message.params);
    const observation = turnAvailability.get(turnId);
    const authTokenRevoked = Boolean(threadId && isAuthTokenRevokedTurn(message.params));
    const usageLimitExceeded = Boolean(threadId && isUsageLimitExceededTurn(message.params));
    if (authTokenRevoked) {
      void emitAvailability(observation, "auth_rejected")
        .then(() => captureAuthTokenRevokedThread(threadId, turnId));
    } else if (usageLimitExceeded) {
      emitAvailability(observation, "quota_limited");
    } else if (readTurnStatus(message.params) === "completed") {
      emitAvailability(observation, "usable");
    }
    turnAvailability.delete(turnId);
    finishRuntimeTurnActivity(turnId, threadId, message.params);
    if (turnId) {
      rememberTerminalTurnId(turnId);
    }
    const request = pendingSwitch;
    const modelCapacity = Boolean(threadId && isModelCapacityTurn(message.params));
    const workGeneration = readWorkGeneration(threadId, turnId);
    if (authTokenRevoked) {
      // Availability reconciliation above runs before automatic account recovery.
    } else if (usageLimitExceeded) {
      // Remember the recovery candidate while the completed turn is still in
      // the active snapshot. Terminal classification happens after removing
      // it below, so a contradictory normal completion cancels only the batch.
      clearCapacityRecoveryThread(threadId, { force: true });
      captureUsageLimitedThread(threadId);
    } else if (modelCapacity) {
      scheduleCapacityRecovery(threadId, { sourceTurnId: turnId, workGeneration });
    }
    if (turnId && request && request.interruptedTurnIds.delete(turnId)) {
      request.interruptedTurnCount += 1;
      if (
        readTurnStatus(message.params) === "interrupted" &&
        request.params.longTurnPolicy === "interruptAndContinue" &&
        threadId &&
        !request.pausedGoalThreadIds.has(threadId)
      ) {
        request.recoveryThreadIds.add(threadId);
      }
    }
    if (turnId) {
      if (!activeTurns.delete(turnId) && anonymousActiveTurnCount > 0) {
        anonymousActiveTurnCount -= 1;
      }
    } else {
      anonymousActiveTurnCount = Math.max(0, anonymousActiveTurnCount - 1);
    }
    observeUsageLimitExhaustionTerminal(threadId, readTurnStatus(message.params), usageLimitExceeded);
    if (!usageLimitExceeded && !modelCapacity && !authTokenRevoked) {
      clearCapacityRecoveryThread(threadId, { turnId, workGeneration });
    }
    void drainPendingSwitch();
  }

  const queuedMessages = sessionQueue.handleNotification(message);
  writeOfficialLine(queueResult.message ? JSON.stringify(outputMessage) : line);
  if (creationRequest) resolveThreadStartAudience(creationRequest, message.result);
  for (const queuedMessage of [...queueResult.childMessages, ...queuedMessages]) {
    handleOfficialLine(JSON.stringify(queuedMessage));
  }
}

function rewriteThreadListProviderFilter(message) {
  const params = message.params;
  if (
    !forceHttpTransport ||
    message.method !== "thread/list" ||
    !params ||
    typeof params !== "object" ||
    Array.isArray(params) ||
    params.modelProviders !== null
  ) {
    return false;
  }
  params.modelProviders = [];
  return true;
}

function startControlServer() {
  socketPath = getControlSocketPath(process.ppid);
  if (process.platform !== "win32") {
    const runtimeDirectory = path.dirname(socketPath);
    fs.mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(runtimeDirectory, 0o700);
    } catch {
      // Best effort on filesystems that do not expose POSIX modes.
    }
    try {
      fs.unlinkSync(socketPath);
    } catch (error) {
      if (!error || error.code !== "ENOENT") {
        throw error;
      }
    }
  }

  controlServer = net.createServer((socket) => {
    controlSockets.add(socket);
    if (!ownerControlSocket || ownerControlSocket.destroyed) {
      ownerControlSocket = socket;
    }
    latestControlSocket = socket;
    socket.setEncoding("utf8");
    consumeLines(socket, (line) => handleControlLine(socket, line));
    socket.on("close", () => {
      controlSockets.delete(socket);
      if (pendingSwitch && pendingSwitch.socket === socket) {
        const request = pendingSwitch;
        pendingSwitch = undefined;
        request.canceled = true;
        clearSwitchGraceTimer(request);
        restoreClaimedCapacityRecoveryEntries(request);
        recordSwitchOperationFailure(request.operationId, "Manager disconnected before account switch login");
        void recoverPausedGoals(request).catch((error) => {
          safeLog(`failed to resume paused goals after manager disconnect: ${safeErrorMessage(error)}`);
        });
      }
      if (latestControlSocket === socket) {
        latestControlSocket = [...controlSockets].at(-1);
      }
      if (ownerControlSocket === socket) {
        ownerControlSocket = [...controlSockets][0];
      }
    });
    socket.on("error", () => {
      // Connection failures are reported to the caller through request timeouts.
    });
  });

  controlServer.on("error", (error) => {
    safeLog(`hot-switch control socket failed: ${safeErrorMessage(error)}`);
  });
  controlServer.listen(socketPath, () => {
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(socketPath, 0o600);
      } catch {
        // Best effort on filesystems that do not expose POSIX modes.
      }
      controlSocketIdentity = readSocketIdentity(socketPath);
    }
  });
}

function startClientServer() {
  clientSocketPath = getRuntimeClientSocketPath();
  if (!clientSocketPath) {
    return;
  }
  if (process.platform !== "win32") {
    try {
      fs.unlinkSync(clientSocketPath);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
  }

  clientServer = net.createServer((socket) => {
    if (clientSockets.size >= MAX_ATTACHED_CLIENTS) {
      socket.destroy();
      return;
    }
    clientSockets.add(socket);
    clientSocketThreads.set(socket, new Set());
    socket.setEncoding("utf8");
    consumeLines(socket, (line) => handleAttachedClientLine(socket, line), () => closeAttachedClient(socket));
    socket.on("close", () => closeAttachedClient(socket));
    socket.on("error", () => {
      // The close handler removes the client and its pending request routes.
    });
  });
  clientServer.on("error", (error) => {
    safeLog(`app-server client socket failed: ${safeErrorMessage(error)}`);
  });
  clientServer.listen(clientSocketPath, () => {
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(clientSocketPath, 0o600);
      } catch {
        // Best effort on filesystems that do not expose POSIX modes.
      }
      clientSocketIdentity = readSocketIdentity(clientSocketPath);
    }
  });
}

function handleAttachedInitializeRequest(socket, message) {
  if (initializeHandshakeResponse) {
    sendAttachedInitializeResponse(socket, message.id);
    return;
  }
  if (pendingAttachedInitializeRequests.length >= MAX_ATTACHED_REQUESTS) {
    sendAttachedClientError(socket, message.id, "Too many initialize requests are waiting for the Codex runtime");
    return;
  }
  if (initializeForwarded) {
    pendingAttachedInitializeRequests.push({ socket, originalId: message.id });
    return;
  }
  if (attachedRequestRoutes.size >= MAX_ATTACHED_REQUESTS) {
    sendAttachedClientError(socket, message.id, "Too many attached app-server requests are in flight");
    return;
  }

  initializeForwarded = true;
  const internalId = `${CLIENT_ID_PREFIX}:${process.pid}:${++attachedRequestSequence}`;
  initializeRequests.add(requestIdKey(internalId));
  attachedRequestRoutes.set(requestIdKey(internalId), {
    socket,
    originalId: message.id,
    method: message.method,
    params: message.params
  });
  if (!writeChildLine(JSON.stringify({ ...message, id: internalId }))) {
    attachedRequestRoutes.delete(requestIdKey(internalId));
    initializeRequests.delete(requestIdKey(internalId));
    sendAttachedClientError(socket, message.id, "Codex app-server stdin is closed");
  }
}

function sendAttachedInitializeResponse(socket, id) {
  if (!socket || socket.destroyed || !initializeHandshakeResponse) {
    return;
  }
  socket.write(`${JSON.stringify({ id, ...initializeHandshakeResponse })}\n`);
}

function flushInitializeHandshakeWaiters() {
  if (!initializeHandshakeResponse) {
    return;
  }
  while (pendingPrimaryInitializeIds.length > 0) {
    const id = pendingPrimaryInitializeIds.shift();
    if (id !== undefined) {
      process.stdout.write(`${JSON.stringify({ id, ...initializeHandshakeResponse })}\n`);
    }
  }
  while (pendingAttachedInitializeRequests.length > 0) {
    const request = pendingAttachedInitializeRequests.shift();
    if (request) {
      sendAttachedInitializeResponse(request.socket, request.originalId);
    }
  }
}

function handleAttachedClientLine(socket, line) {
  const message = parseJson(line);
  if (!message) {
    sendAttachedClientError(socket, null, "Malformed app-server client message");
    return;
  }

  if (!message.method && Object.prototype.hasOwnProperty.call(message, "id")) {
    const key = requestIdKey(message.id);
    const serverRequestSocket = attachedServerRequestRoutes.get(key);
    if (serverRequestSocket?.socket === socket) {
      if (serverRequestSocket.responded) {
        sendAttachedClientError(socket, message.id, "Duplicate app-server server-request response");
        return;
      }
      serverRequestSocket.responded = true;
      writeChildLine(line);
      return;
    }
    sendAttachedClientError(socket, message.id, "Unexpected app-server response");
    return;
  }

  if (!message.method) {
    sendAttachedClientError(socket, null, "Malformed app-server client message");
    return;
  }

  if (message.method === "initialize" && Object.prototype.hasOwnProperty.call(message, "id")) {
    handleAttachedInitializeRequest(socket, message);
    return;
  }

  if (!Object.prototype.hasOwnProperty.call(message, "id")) {
    handleOfficialLine(line);
    return;
  }

  if (attachedRequestRoutes.size >= MAX_ATTACHED_REQUESTS) {
    sendAttachedClientError(socket, message.id, "Too many attached app-server requests are in flight");
    return;
  }

  const internalId = `${CLIENT_ID_PREFIX}:${process.pid}:${++attachedRequestSequence}`;
  attachedRequestRoutes.set(requestIdKey(internalId), {
    socket,
    originalId: message.id,
    method: message.method,
    params: message.params
  });
  registerClientThreadForRequest(socket, message);
  handleOfficialLine(JSON.stringify({ ...message, id: internalId }));
}

function registerClientThreadForRequest(socket, message) {
  const threadId = readThreadId(message.params);
  if (threadId) {
    registerClientThread(socket, threadId);
  }
}

function registerClientThread(socket, threadId) {
  if (typeof threadId !== "string" || threadId.length === 0 || threadId.length > 256) {
    return;
  }
  const threads = clientSocketThreads.get(socket);
  if (!threads || threads.size >= MAX_ATTACHED_CLIENT_THREADS) {
    return;
  }
  threads.add(threadId);
  const currentOwner = clientThreadOwners.get(threadId);
  if (!currentOwner || currentOwner.destroyed) {
    clientThreadOwners.set(threadId, socket);
  }
}

function registerClientThreadFromResponse(route, message) {
  if (message.error || !route?.socket || route.socket.destroyed) {
    return;
  }
  const params = route.params && typeof route.params === "object" ? route.params : {};
  let threadId = readThreadId(params);
  if (!threadId && (route.method === "thread/start" || route.method === "thread/fork")) {
    threadId = readThreadId(message.result?.thread);
  }
  if (threadId) {
    registerClientThread(route.socket, threadId);
  }
}

function closeAttachedClient(socket) {
  if (!clientSockets.delete(socket)) {
    return;
  }
  const threads = clientSocketThreads.get(socket);
  clientSocketThreads.delete(socket);
  if (threads) {
    for (const threadId of threads) {
      if (clientThreadOwners.get(threadId) === socket) {
        clientThreadOwners.delete(threadId);
      }
    }
  }
  for (const [key, route] of attachedRequestRoutes) {
    if (route.socket === socket) {
      attachedRequestRoutes.delete(key);
    }
  }
  for (let index = pendingAttachedInitializeRequests.length - 1; index >= 0; index -= 1) {
    if (pendingAttachedInitializeRequests[index]?.socket === socket) {
      pendingAttachedInitializeRequests.splice(index, 1);
    }
  }
  for (const [key, route] of attachedServerRequestRoutes) {
    if (route.socket === socket) {
      attachedServerRequestRoutes.delete(key);
    }
  }
}

function sendAttachedClientError(socket, id, message) {
  if (!socket || socket.destroyed) {
    return;
  }
  socket.write(
    `${JSON.stringify({
      id,
      error: { code: -32000, message }
    })}\n`
  );
}

function updateChildReady() {
  // A successful initialize response is sufficient to use app-server RPC. Some
  // official extension builds do not emit an observable `initialized`
  // notification, while receiving that notification also means the client has
  // completed its side of the handshake.
  if (!childReady && (initializeResponseReceived || initializedNotificationReceived)) {
    childReady = true;
    void drainPendingSwitch();
  }
}

function handleControlLine(socket, line) {
  const message = parseJson(line);
  if (!message || !Object.prototype.hasOwnProperty.call(message, "id")) {
    sendControlError(socket, null, "Malformed control message");
    return;
  }

  const pendingControl = pendingControlRequests.get(requestIdKey(message.id));
  if (pendingControl && !message.method) {
    pendingControlRequests.delete(requestIdKey(message.id));
    clearTimeout(pendingControl.timer);
    if (message.error) {
      pendingControl.reject(new Error(safeRpcError(message.error)));
    } else {
      pendingControl.resolve(message.result);
    }
    return;
  }

  if (message.method === "runtime/status") {
    sendControlResult(socket, message.id, runtimeStatus());
    return;
  }

  if (message.method === "runtime/fast-mode") {
    try {
      sendControlResult(socket, message.id, configureFastMode(message.params));
    } catch (error) {
      sendControlError(socket, message.id, safeErrorMessage(error));
    }
    return;
  }

  if (message.method === "runtime/operation/status") {
    const operationId = message.params && message.params.operationId;
    if (!isValidSwitchOperationId(operationId)) {
      sendControlError(socket, message.id, "Invalid account switch operation identifier");
      return;
    }
    sendControlResult(socket, message.id, getSwitchOperationStatus(operationId));
    return;
  }

  if (message.method === "runtime/identity") {
    void readRuntimeIdentity().then(
      (identity) => sendControlResult(socket, message.id, identity),
      (error) => sendControlError(socket, message.id, safeErrorMessage(error))
    );
    return;
  }

  if (message.method === "runtime/usage/configure") {
    try {
      sendControlResult(socket, message.id, configureUsageLimitObservation(message.params));
    } catch (error) {
      sendControlError(socket, message.id, safeErrorMessage(error));
    }
    return;
  }

  if (message.method === "runtime/usage/reset") {
    sendControlResult(socket, message.id, resetUsageLimitObservation());
    return;
  }

  if (message.method === "runtime/usage/activate") {
    void activateUsageAttribution(message.params).then(
      (result) => sendControlResult(socket, message.id, result),
      (error) => sendControlError(socket, message.id, safeErrorMessage(error))
    );
    return;
  }

  if (message.method === "gateway/configure") {
    try {
      sendControlResult(socket, message.id, configureGatewayAdapter(message.params));
    } catch (error) {
      sendControlError(socket, message.id, safeErrorMessage(error));
    }
    return;
  }

  if (message.method === "gateway/activate") {
    try {
      sendControlResult(socket, message.id, activateGatewayAdapter());
    } catch (error) {
      sendControlError(socket, message.id, safeErrorMessage(error));
    }
    return;
  }

  if (message.method === "gateway/status") {
    sendControlResult(socket, message.id, getGatewayAdapterStatus());
    return;
  }

  if (message.method === "runtime/codex/provider-config") {
    try {
      sendControlResult(socket, message.id, getCodexExecProviderConfig());
    } catch (error) {
      sendControlError(socket, message.id, safeErrorMessage(error));
    }
    return;
  }

  if (message.method === "runtime/switch") {
    queueRuntimeSwitch(socket, message.id, message.params);
    return;
  }

  if (message.method === "runtime/gateway/fallback") {
    queueGatewayFallback(socket, message.id, message.params);
    return;
  }

  if (message.method === "runtime/gateway/switch") {
    queueGatewayRouteSwitch(socket, message.id, message.params);
    return;
  }

  if (message.method === "runtime/cancel") {
    const requestId = message.params && message.params.requestId;
    const canceled = Boolean(
      pendingSwitch && pendingSwitch.socket === socket && requestIdKey(pendingSwitch.id) === requestIdKey(requestId)
    );
    if (canceled) {
      const request = pendingSwitch;
      pendingSwitch = undefined;
      request.canceled = true;
      clearSwitchGraceTimer(request);
      restoreClaimedCapacityRecoveryEntries(request);
      recordSwitchOperationFailure(request.operationId, "Account switch canceled before login");
      void recoverPausedGoals(request).catch((error) => {
        safeLog(`failed to resume paused goals after switch cancellation: ${safeErrorMessage(error)}`);
      });
    }
    sendControlResult(socket, message.id, { canceled });
    return;
  }

  sendControlError(socket, message.id, "Unsupported control method");
}

function configureFastMode(params) {
  if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.enabled !== "boolean") {
    throw new Error("Invalid Fast mode configuration");
  }
  forceFastMode = params.enabled;
  return { enabled: forceFastMode };
}

function queueRuntimeSwitch(socket, id, params) {
  if (!isValidSwitchParams(params)) {
    sendControlError(socket, id, "Invalid account switch parameters");
    return;
  }
  queueRuntimeSwitchRequest(socket, id, params, false);
}

function queueGatewayFallback(socket, id, params) {
  if (!gatewayConfig?.autoFallbackToChatGpt || !gatewayAdapter || gatewayAdapter.route !== "gateway") {
    sendControlError(socket, id, "The Gateway fallback route is not active");
    return;
  }
  if (!isValidGatewayFallbackParams(params)) {
    sendControlError(socket, id, "Invalid Gateway fallback parameters");
    return;
  }
  queueRuntimeSwitchRequest(socket, id, params, true);
}

function queueGatewayRouteSwitch(socket, id, params) {
  if (!gatewayConfig || !gatewayAdapter) {
    sendControlError(socket, id, "The Gateway runtime is not configured");
    return;
  }
  if (!isValidGatewayRouteParams(params)) {
    sendControlError(socket, id, "Invalid Gateway route parameters");
    return;
  }
  if (params.route === "gateway" && !gatewayAdapter.apiKey) {
    sendControlError(socket, id, "The Gateway downstream credential is not configured");
    return;
  }
  queueRuntimeSwitchRequest(socket, id, params, false, true);
}

function queueRuntimeSwitchRequest(socket, id, params, gatewayFallback, routeSwitch = false) {
  const operationId = readSwitchOperationId(params) || `request:${requestIdKey(id)}`;
  const existingOperation = recentSwitchOperations.get(operationId);
  if (existingOperation) {
    if (existingOperation.state === "succeeded") {
      sendControlResult(socket, id, existingOperation.result);
    } else if (existingOperation.state === "failed") {
      sendControlError(socket, id, existingOperation.message);
    } else {
      sendControlError(socket, id, "This account switch operation is already in progress");
    }
    return;
  }
  if (pendingSwitch || switching || goalPreparationCount > 0 || goalRecoveryCount > 0) {
    sendControlError(socket, id, "Another account switch is already pending");
    return;
  }

  const recentUsageLimitedThreadIds =
    params.recoverRecentUsageLimitedTurns === true ? getRecoverableRecentUsageLimitedThreadIds() : new Set();
  if (params.recoverRecentUsageLimitedTurns === true) {
    const observedUsageLimitedThreads = getRecentUsageLimitedThreadIds().size;
    const recoveryScope = usageLimitExhaustionBatch?.ready
      ? "current-exhaustion-batch"
      : recentUsageLimitedThreadIds.size > 0
        ? "latest-within-10m"
        : "none";
    safeLog(
      `account switch ${operationId} usage recovery snapshot scope=${recoveryScope} ` +
        `eligibleThreads=${recentUsageLimitedThreadIds.size} observedThreads=${observedUsageLimitedThreads}`
    );
  }

  const request = {
    socket,
    id,
    operationId,
    params,
    gatewayFallback,
    routeSwitch,
    previousGatewayRoute: gatewayAdapter?.route,
    previousGatewayAccessToken: gatewayAdapter?.chatgptAccessToken,
    canceled: false,
    goalsPrepared: false,
    graceExpired: false,
    interrupting: false,
    graceTimer: undefined,
    pausedGoalThreadIds: new Set(),
    interruptedTurnIds: new Set(),
    interruptedTurnCount: 0,
    recentUsageLimitedThreadIds,
    recentUsageLimitedGoalThreadIds: new Set(),
    recentAuthTokenRevokedThreadIds:
      params.recoverRecentAuthRevokedTurns === true ? getRecentAuthTokenRevokedThreadIds() : new Set(),
    recentAuthTokenRevokedGoalThreadIds: new Set(),
    recoveryThreadIds: new Set(),
    capacityRecoveryEntries: new Map(),
    capacityRecoveryGoalThreadIds: new Set(),
    capacityAddedRecoveryThreadIds: new Set(),
    recoveryPromise: undefined
  };
  recordSwitchOperationPending(operationId);
  pendingSwitch = request;
  claimCapacityRecoveryThreads(request);
  goalPreparationCount += 1;
  void prepareGoalsForSwitch(request).finally(() => {
    goalPreparationCount = Math.max(0, goalPreparationCount - 1);
    void drainPendingSwitch();
    flushDeferredOfficialLines();
  });
}

async function drainPendingSwitch() {
  if (
    !pendingSwitch ||
    !pendingSwitch.goalsPrepared ||
    switching ||
    !childReady ||
    getActiveTurnCount() > 0 ||
    childExited
  ) {
    return;
  }

  const request = pendingSwitch;
  pendingSwitch = undefined;
  activeSwitchRequest = request;
  clearSwitchGraceTimer(request);
  recordSwitchOperationSwitching(request.operationId);
  switching = true;
  let loginApplied = false;
  let localAccountActivationAttempted = false;
  let gatewayRouteActivated = false;
  let routeChanged = false;
  try {
    let actualEmail = null;
    if (request.routeSwitch) {
      if (request.params.route === "gateway") {
        activateGatewayAdapter();
      } else {
        activateChatGptGatewayRoute(request.params.chatgptAccessToken);
        if (request.params.chatgptAccountId && request.params.chatgptExpectedEmail) {
          activeManagedAccount = request.params.chatgptLocalAccountId
            ? {
                accountId: request.params.chatgptAccountId,
                localAccountId: request.params.chatgptLocalAccountId,
                expectedEmail: request.params.chatgptExpectedEmail
              }
            : undefined;
          runtimeOAuthIdentity = {
            accountId: request.params.chatgptAccountId,
            localAccountId: request.params.chatgptLocalAccountId,
            expectedEmail: request.params.chatgptExpectedEmail,
            planType: request.params.chatgptPlanType || null
          };
        } else {
          activeManagedAccount = undefined;
          runtimeOAuthIdentity = undefined;
        }
      }
      routeChanged = request.previousGatewayRoute !== gatewayAdapter?.route;
    } else {
      await sendChatGptLogin({
        type: "chatgptAuthTokens",
        accessToken: request.params.accessToken,
        chatgptAccountId: request.params.accountId,
        chatgptPlanType: request.params.planType || null
      });
      loginApplied = true;
      externalAuthActive = true;

      actualEmail = await waitForChatGptAccountIdentity(
        request.params.expectedEmail,
        "The app-server reported a different account after hot switch"
      );

      if (
        !request.gatewayFallback &&
        request.previousGatewayRoute === "chatgpt" &&
        gatewayConfig &&
        gatewayConfig.autoFallbackToChatGpt !== true
      ) {
        // The non-fallback relay owns its upstream bearer because the child
        // provider deliberately disables OpenAI auth. Update it only after the
        // app-server has committed the same OAuth login.
        activateChatGptGatewayRoute(request.params.accessToken);
      }

      if (request.gatewayFallback) {
        activateChatGptGatewayRoute();
        gatewayRouteActivated = true;
      }

      localAccountActivationAttempted = true;
      await sendControlRequest("account/activate", { localAccountId: request.params.localAccountId });
      activeManagedAccount = {
        accountId: request.params.accountId,
        localAccountId: request.params.localAccountId,
        expectedEmail: request.params.expectedEmail
      };
      usageAttributionAccount = activeManagedAccount;
      usageAttributionFailureReason = undefined;
      runtimeOAuthIdentity = {
        accountId: request.params.accountId,
        localAccountId: request.params.localAccountId,
        expectedEmail: request.params.expectedEmail,
        planType: request.params.planType || null
      };
    }
    const resumedPausedGoalThreadIds = await resumePausedGoals(request);
    await resumeRecentUsageLimitedGoals(request, resumedPausedGoalThreadIds);
    await resumeRecentAuthTokenRevokedGoals(request, resumedPausedGoalThreadIds);
    const continuedThreads = await startRecoveryTurns(request);
    settleClaimedCapacityRecoveryEntries(request);
    // The recovery request above owns its captured recent threads. Once the
    // transactional switch commits, a previous exhaustion batch must not
    // prompt the scheduler to repeat the same switch.
    resetUsageLimitExhaustionObservation();
    if (request.routeSwitch && routeChanged) {
      // Codex clients refresh their model picker after account/updated. A
      // provider-only route switch does not make the real app-server emit
      // that notification, so publish the protocol notification at the same
      // commit point as the route change.
      writeOfficialLine(JSON.stringify({ method: "account/updated", params: {} }));
    }

    const result = {
      status: "switched",
      accountId: request.params.accountId,
      email: actualEmail,
      activeTurns: getActiveTurnCount(),
      interruptedTurns: request.interruptedTurnCount,
      continuedThreads
    };
    recordSwitchOperationSuccess(request.operationId, result);
    sendControlResult(request.socket, request.id, result);
  } catch (error) {
    let message = safeErrorMessage(error);
    if (request.routeSwitch && routeChanged) {
      try {
        if (request.previousGatewayRoute === "gateway") {
          activateGatewayAdapter();
        } else {
          activateChatGptGatewayRoute(request.previousGatewayAccessToken);
        }
      } catch (routeError) {
        message = `${message}; Gateway route restore failed: ${safeErrorMessage(routeError)}`;
      }
    } else if (request.gatewayFallback) {
      if (gatewayRouteActivated) {
        try {
          restoreGatewayRoute();
        } catch (routeError) {
          message = `${message}; Gateway route restore failed: ${safeErrorMessage(routeError)}`;
        }
      }
    }
    if (loginApplied) {
      try {
        await restorePreviousAccount(request);
      } catch (rollbackError) {
        message = `${message}; rollback failed: ${safeErrorMessage(rollbackError)}`;
      }
    }
    if (localAccountActivationAttempted) {
      try {
        if (request.params.previousLocalAccountId) {
          await sendControlRequest("account/activate", {
            localAccountId: request.params.previousLocalAccountId
          });
        } else {
          await sendControlRequest("account/restore-unmanaged", {
            rollbackContextId: request.params.rollbackContextId
          });
        }
      } catch (rollbackError) {
        message = `${message}; local account rollback failed: ${safeErrorMessage(rollbackError)}`;
      }
    }
    try {
      await resumePausedGoals(request);
    } catch (resumeError) {
      message = `${message}; goal resume failed: ${safeErrorMessage(resumeError)}`;
    }
    restoreClaimedCapacityRecoveryEntries(request);
    recordSwitchOperationFailure(request.operationId, message);
    sendControlError(request.socket, request.id, message);
  } finally {
    if (activeSwitchRequest === request) {
      activeSwitchRequest = undefined;
    }
    switching = false;
    flushDeferredOfficialLines();
  }
}

async function prepareGoalsForSwitch(request) {
  try {
    const threadIds = new Set([
      ...getActiveThreadIds(),
      ...request.recentUsageLimitedThreadIds,
      ...request.recentAuthTokenRevokedThreadIds,
      ...request.capacityRecoveryEntries.keys()
    ]);
    for (const threadId of threadIds) {
      if (request.canceled) {
        return;
      }
      let goalResult;
      try {
        goalResult = await sendInternalRequest("thread/goal/get", { threadId });
      } catch (error) {
        if (!isThreadNotFoundError(error)) {
          throw error;
        }
        reconcileMissingThreadForSwitch(request, threadId);
        continue;
      }
      if (request.canceled) {
        return;
      }
      const goal = readGoal(goalResult);
      if (!goal || goal.status !== "active") {
        if (request.capacityRecoveryEntries.has(threadId)) {
          if (goal?.status === "usageLimited") {
            request.capacityRecoveryGoalThreadIds.add(threadId);
            request.capacityAddedRecoveryThreadIds.delete(threadId);
            request.recoveryThreadIds.delete(threadId);
          } else {
            addCapacityRecoveryToRequest(request, threadId);
          }
        }
        if (request.recentUsageLimitedThreadIds.has(threadId)) {
          if (goal?.status === "usageLimited") {
            request.recentUsageLimitedGoalThreadIds.add(threadId);
            request.recoveryThreadIds.delete(threadId);
          } else {
            request.recoveryThreadIds.add(threadId);
          }
        }
        if (request.recentAuthTokenRevokedThreadIds.has(threadId)) {
          if (goal?.status === "active") {
            request.recentAuthTokenRevokedGoalThreadIds.add(threadId);
            request.recoveryThreadIds.delete(threadId);
          } else {
            request.recoveryThreadIds.add(threadId);
          }
        }
        continue;
      }
      let pauseResult;
      try {
        pauseResult = await sendInternalRequest("thread/goal/set", { threadId, status: "paused" });
      } catch (error) {
        if (!isThreadNotFoundError(error)) {
          throw error;
        }
        reconcileMissingThreadForSwitch(request, threadId);
        continue;
      }
      const pausedGoal = readGoal(pauseResult);
      if (!pausedGoal || pausedGoal.status !== "paused") {
        throw new Error("Codex did not pause an active goal before account switch");
      }
      request.pausedGoalThreadIds.add(threadId);
      if (request.capacityRecoveryEntries.has(threadId)) {
        request.capacityRecoveryGoalThreadIds.add(threadId);
        request.recoveryThreadIds.delete(threadId);
        request.capacityAddedRecoveryThreadIds.delete(threadId);
      }
      if (request.recentUsageLimitedThreadIds.has(threadId)) {
        request.recentUsageLimitedGoalThreadIds.add(threadId);
        request.recoveryThreadIds.delete(threadId);
      }
      if (request.recentAuthTokenRevokedThreadIds.has(threadId)) {
        request.recentAuthTokenRevokedGoalThreadIds.add(threadId);
        request.recoveryThreadIds.delete(threadId);
      }
      if (request.canceled) {
        await recoverPausedGoals(request);
        return;
      }
    }
    if (!request.canceled && pendingSwitch === request) {
      request.goalsPrepared = true;
      armSwitchGraceTimer(request);
    }
  } catch (error) {
    request.canceled = true;
    if (pendingSwitch === request) {
      pendingSwitch = undefined;
    }
    let message = `Unable to pause active Codex goals: ${safeErrorMessage(error)}`;
    try {
      await recoverPausedGoals(request);
    } catch (resumeError) {
      message = `${message}; goal resume failed: ${safeErrorMessage(resumeError)}`;
    }
    restoreClaimedCapacityRecoveryEntries(request);
    recordSwitchOperationFailure(request.operationId, message);
    sendControlError(request.socket, request.id, message);
  }
}

function reconcileMissingThreadForSwitch(request, threadId) {
  for (const [turnId, activeThreadId] of [...activeTurns]) {
    if (activeThreadId !== threadId) {
      continue;
    }
    finishRuntimeTurnActivity(turnId, threadId);
    activeTurns.delete(turnId);
    request.interruptedTurnIds.delete(turnId);
    rememberTerminalTurnId(turnId);
  }

  request.pausedGoalThreadIds.delete(threadId);
  request.recoveryThreadIds.delete(threadId);
  request.recentUsageLimitedThreadIds.delete(threadId);
  request.recentUsageLimitedGoalThreadIds.delete(threadId);
  request.recentAuthTokenRevokedThreadIds.delete(threadId);
  request.recentAuthTokenRevokedGoalThreadIds.delete(threadId);
  clearRecentUsageLimitedThread(threadId);
  clearAuthTokenRevokedThread(threadId);
  clearCapacityRecoveryThread(threadId, { force: true });
  runtimeThreadMetadata.delete(threadId);
}

function armSwitchGraceTimer(request) {
  if (request.graceTimer || getActiveTurnCount() === 0) {
    return;
  }
  request.graceTimer = setTimeout(() => {
    request.graceTimer = undefined;
    void handleSwitchGraceExpired(request);
  }, request.params.gracePeriodMs);
}

function clearSwitchGraceTimer(request) {
  if (request.graceTimer) {
    clearTimeout(request.graceTimer);
    request.graceTimer = undefined;
  }
}

async function handleSwitchGraceExpired(request) {
  if (pendingSwitch !== request || request.canceled || request.interrupting) {
    return;
  }
  request.graceExpired = true;
  if (getActiveTurnCount() === 0) {
    await drainPendingSwitch();
    return;
  }

  if (submittedTurnStarts.size > 0 || anonymousActiveTurnCount > 0) {
    await deferPendingSwitch(request, "uninterruptibleTurns");
    return;
  }

  const activeEntries = [...activeTurns.entries()];
  if (activeEntries.some(([, threadId]) => typeof threadId !== "string" || threadId.length === 0)) {
    await deferPendingSwitch(request, "uninterruptibleTurns");
    return;
  }
  const ordinaryEntries = activeEntries.filter(
    ([, threadId]) => !request.pausedGoalThreadIds.has(threadId) && !isRuntimeThreadExcluded(threadId)
  );
  if (ordinaryEntries.length > 0 && request.params.longTurnPolicy === "defer") {
    await deferPendingSwitch(request, "activeOrdinaryTurns");
    return;
  }

  request.interrupting = true;
  let interruptFailed = false;
  await Promise.all(
    activeEntries.map(async ([turnId, threadId]) => {
      if (await interruptActiveTurn(request, turnId, threadId)) {
        interruptFailed = true;
      }
    })
  );
  request.interrupting = false;

  if (interruptFailed) {
    await deferPendingSwitch(request, "interruptFailed");
    return;
  }
  await drainPendingSwitch();
}

async function interruptActiveTurn(request, initialTurnId, threadId) {
  let turnId = initialTurnId;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    request.interruptedTurnIds.add(turnId);
    try {
      await sendInternalRequest("turn/interrupt", { threadId, turnId });
      return false;
    } catch (error) {
      request.interruptedTurnIds.delete(turnId);
      const replacementTurnId = attempt === 0 ? readReplacementActiveTurnId(error) : undefined;
      if (replacementTurnId && replacementTurnId !== turnId) {
        finishRuntimeTurnActivity(turnId, threadId);
        rememberTerminalTurnId(turnId);
        activeTurns.delete(turnId);
        rememberActiveTurn(replacementTurnId, threadId);
        turnId = replacementTurnId;
        continue;
      }
      if (isAlreadyInactiveTurnError(error)) {
        finishRuntimeTurnActivity(turnId, threadId);
        activeTurns.delete(turnId);
        rememberTerminalTurnId(turnId);
        return false;
      }
      safeLog(`failed to interrupt turn before account switch: ${safeErrorMessage(error)}`);
      return true;
    }
  }
  return false;
}

async function deferPendingSwitch(request, reason) {
  if (pendingSwitch !== request) {
    return;
  }
  pendingSwitch = undefined;
  request.canceled = true;
  clearSwitchGraceTimer(request);
  try {
    await recoverPausedGoals(request);
    restoreClaimedCapacityRecoveryEntries(request);
    const result = {
      status: "deferred",
      reason,
      activeTurns: getActiveTurnCount()
    };
    recordSwitchOperationSuccess(request.operationId, result);
    sendControlResult(request.socket, request.id, result);
  } catch (error) {
    restoreClaimedCapacityRecoveryEntries(request);
    const message = `Account switch was deferred and a paused goal could not be resumed: ${safeErrorMessage(error)}`;
    recordSwitchOperationFailure(request.operationId, message);
    sendControlError(request.socket, request.id, message);
  }
}

async function startRecoveryTurns(request) {
  let continuedThreads = 0;
  for (const threadId of request.recoveryThreadIds) {
    const capacityEntry = request.capacityRecoveryEntries.get(threadId);
    try {
      if (isRuntimeThreadExcluded(threadId) || (await isSubagentThread(threadId))) {
        if (capacityEntry) {
          settleClaimedCapacityRecoveryEntry(request, threadId, capacityEntry);
        }
        if (request.recentAuthTokenRevokedThreadIds.has(threadId)) {
          clearAuthTokenRevokedThread(threadId);
        }
        continue;
      }
      const recoveryKind = request.recentUsageLimitedThreadIds.has(threadId)
        ? "usage-limit-switch"
        : request.recentAuthTokenRevokedThreadIds.has(threadId)
          ? "auth-revoked-switch"
          : "account-switch";
      const result = await startRecoveryTurn(threadId, {
        workGeneration: capacityEntry?.workGeneration,
        capacityEntry,
        recoveryKind,
        operationId: request.operationId
      });
      if (request.recentUsageLimitedThreadIds.has(threadId)) {
        recoveredUsageLimitedThreads += 1;
      }
      clearRecentUsageLimitedThread(threadId);
      if (request.recentAuthTokenRevokedThreadIds.has(threadId)) {
        clearAuthTokenRevokedThread(threadId);
      }
      if (capacityEntry) {
        settleClaimedCapacityRecoveryEntry(request, threadId, capacityEntry);
      }
      continuedThreads += 1;
    } catch (error) {
      if (capacityEntry && request.capacityRecoveryEntries.get(threadId) === capacityEntry) {
        // A capacity rejection is re-queued by observeRecoveryTurnFailure.
        // Other failures must not leave a claimed entry without a timer.
        clearCapacityRecoveryThread(threadId, { generation: capacityEntry.generation, force: true });
        removeCapacityRecoveryFromRequest(request, threadId);
      }
      safeLog(`failed to start a switched thread continuation: ${safeErrorMessage(error)}`);
    }
  }
  return continuedThreads;
}

async function startRecoveryTurn(threadId, options = {}) {
  safeLog(
    `starting recovery turn kind=${options.recoveryKind || "unknown"} threadId=${threadId}` +
      (options.operationId ? ` operationId=${options.operationId}` : "")
  );
  const result = await sendInternalRequest(
    "turn/start",
    {
      threadId,
      input: [{ type: "text", text: "Continue.", text_elements: [] }],
      responsesapiClientMetadata: {
        codex_account_manager_recovery: "true"
      },
      additionalContext: {
        [RECOVERY_CONTEXT_KEY]: {
          kind: "application",
          value:
            "This is a one-shot continuation after the previous turn was interrupted for an account switch or stopped by quota exhaustion immediately before an emergency switch. First inspect the thread history, current workspace state, and completed tool results. Continue only unfinished work and do not repeat non-idempotent actions that already succeeded."
        }
      }
    },
    {
      recoveryTurn: true,
      threadId,
      workGeneration: options.workGeneration
    }
  );
  const turnId = readTurnId(result);
  if (turnId) {
    rememberActiveTurn(turnId, threadId, options.workGeneration);
  }
  return result;
}

async function isSubagentThread(threadId) {
  try {
    const result = await sendInternalRequest("thread/read", { threadId, includeTurns: false });
    const thread = readThread(result);
    if (!thread) {
      return false;
    }
    return (
      (typeof thread.parentThreadId === "string" && thread.parentThreadId.length > 0) ||
      isSubagentThreadSource(thread.source)
    );
  } catch {
    return false;
  }
}

async function resumePausedGoals(request) {
  const resumedThreadIds = new Set();
  for (const threadId of [...request.pausedGoalThreadIds]) {
    const resumeResult = await sendInternalRequest("thread/goal/set", { threadId, status: "active" });
    const resumedGoal = readGoal(resumeResult);
    if (!resumedGoal || resumedGoal.status !== "active") {
      throw new Error("Codex did not resume a goal after account switch");
    }
    request.pausedGoalThreadIds.delete(threadId);
    if (request.capacityRecoveryGoalThreadIds.has(threadId)) {
      settleClaimedCapacityRecoveryEntry(request, threadId, request.capacityRecoveryEntries.get(threadId));
      request.capacityRecoveryGoalThreadIds.delete(threadId);
    }
    resumedThreadIds.add(threadId);
  }
  return resumedThreadIds;
}

async function resumeRecentUsageLimitedGoals(request, resumedPausedGoalThreadIds) {
  for (const threadId of request.recentUsageLimitedGoalThreadIds) {
    if (!resumedPausedGoalThreadIds.has(threadId)) {
      const resumeResult = await sendInternalRequest("thread/goal/set", { threadId, status: "active" });
      const resumedGoal = readGoal(resumeResult);
      if (!resumedGoal || resumedGoal.status !== "active") {
        throw new Error("Codex did not reactivate a usage-limited goal after account switch");
      }
    }
    resumedUsageLimitedGoals += 1;
    if (request.capacityRecoveryGoalThreadIds.has(threadId)) {
      settleClaimedCapacityRecoveryEntry(request, threadId, request.capacityRecoveryEntries.get(threadId));
      request.capacityRecoveryGoalThreadIds.delete(threadId);
    }
    clearRecentUsageLimitedThread(threadId);
  }
}

async function resumeRecentAuthTokenRevokedGoals(request, resumedPausedGoalThreadIds) {
  for (const threadId of request.recentAuthTokenRevokedGoalThreadIds) {
    if (!resumedPausedGoalThreadIds.has(threadId)) {
      const resumeResult = await sendInternalRequest("thread/goal/set", { threadId, status: "active" });
      const resumedGoal = readGoal(resumeResult);
      if (!resumedGoal || resumedGoal.status !== "active") {
        throw new Error("Codex did not reactivate a revoked-token goal after account switch");
      }
    }
    clearAuthTokenRevokedThread(threadId);
  }
}

function recoverPausedGoals(request) {
  goalRecoveryCount += 1;
  const previousRecovery = request.recoveryPromise || Promise.resolve();
  const recovery = previousRecovery
    .catch(() => undefined)
    .then(() => resumePausedGoals(request))
    .finally(() => {
      goalRecoveryCount = Math.max(0, goalRecoveryCount - 1);
      flushDeferredOfficialLines();
    });
  request.recoveryPromise = recovery;
  return recovery;
}

async function restorePreviousAccount(request) {
  const snapshotRollback = typeof request.params.previousAccessToken === "string";
  const credentials = snapshotRollback
    ? {
        accessToken: request.params.previousAccessToken,
        chatgptAccountId: request.params.previousAccountId,
        chatgptPlanType: request.params.previousPlanType || null
      }
    : await sendControlRequest("auth/refresh", {
        previousAccountId: request.params.previousAccountId,
        localAccountId: request.params.previousLocalAccountId,
        expectedEmail: request.params.previousExpectedEmail
      });
  if (!isValidRefreshResult(credentials) || credentials.chatgptAccountId !== request.params.previousAccountId) {
    throw new Error("The account manager returned invalid rollback credentials");
  }
  await sendChatGptLogin({
    type: "chatgptAuthTokens",
    accessToken: credentials.accessToken,
    chatgptAccountId: credentials.chatgptAccountId,
    chatgptPlanType: credentials.chatgptPlanType
  });
  await waitForChatGptAccountIdentity(
    request.params.previousExpectedEmail,
    "The app-server reported a different account after hot-switch rollback"
  );
  if (
    request.previousGatewayRoute === "chatgpt" &&
    gatewayConfig &&
    gatewayConfig.autoFallbackToChatGpt !== true
  ) {
    activateChatGptGatewayRoute(credentials.accessToken);
  }
  externalAuthActive = true;
  activeManagedAccount = snapshotRollback
    ? undefined
    : {
        accountId: request.params.previousAccountId,
        localAccountId: request.params.previousLocalAccountId,
        expectedEmail: request.params.previousExpectedEmail
      };
  usageAttributionAccount = activeManagedAccount;
  usageAttributionFailureReason = activeManagedAccount ? undefined : "not_activated";
  runtimeOAuthIdentity = {
    accountId: request.params.previousAccountId,
    localAccountId: request.params.previousLocalAccountId,
    expectedEmail: request.params.previousExpectedEmail,
    planType: request.params.previousPlanType || null
  };
}

async function waitForChatGptAccountIdentity(expectedEmail, mismatchMessage) {
  const normalizedExpectedEmail = normalizeEmail(expectedEmail);
  const deadline = Date.now() + ACCOUNT_IDENTITY_SETTLE_TIMEOUT_MS;
  let lastReadError;
  let lastActualEmail;

  while (Date.now() <= deadline) {
    try {
      const accountResult = await sendInternalRequest("account/read", { refreshToken: false });
      const account = accountResult && typeof accountResult.account === "object" ? accountResult.account : null;
      if (accountResult && accountResult.requiresOpenaiAuth === false) {
        // Manual Gateway mode intentionally disables OpenAI auth on the child
        // provider, so account/read has no account object. The login completion
        // event awaited by sendChatGptLogin is the authoritative commit signal.
        return expectedEmail;
      }
      const actualEmail = account && account.type === "chatgpt" && typeof account.email === "string" ? account.email : null;
      lastActualEmail = actualEmail;
      if (actualEmail && normalizeEmail(actualEmail) === normalizedExpectedEmail) {
        return actualEmail;
      }
    } catch (error) {
      lastReadError = safeErrorMessage(error);
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(ACCOUNT_IDENTITY_POLL_INTERVAL_MS, remaining)));
  }

  if (lastReadError && !lastActualEmail) {
    throw new Error(`${mismatchMessage}: ${lastReadError}`);
  }
  throw new Error(mismatchMessage);
}

async function handleAuthRefreshRequest(message) {
  try {
    const previousAccountId = message.params && message.params.previousAccountId;
    const activeIdentity =
      activeManagedAccount && (!previousAccountId || activeManagedAccount.accountId === previousAccountId)
        ? activeManagedAccount
        : undefined;
    const result = await sendControlRequest("auth/refresh", {
      previousAccountId,
      localAccountId: activeIdentity && activeIdentity.localAccountId,
      expectedEmail: activeIdentity && activeIdentity.expectedEmail
    });
    if (!isValidRefreshResult(result)) {
      throw new Error("The account manager returned invalid refreshed credentials");
    }
    if (previousAccountId && result.chatgptAccountId !== previousAccountId) {
      throw new Error("The account manager refreshed a different ChatGPT workspace");
    }
    rememberRuntimeCredential(result.chatgptAccountId, result.accessToken);
    writeChildMessage({ id: message.id, result });
  } catch (error) {
    writeChildMessage({
      id: message.id,
      error: {
        code: -32001,
        message: safeErrorMessage(error)
      }
    });
  }
}

function sendInternalRequest(method, params, options = {}) {
  const id = `${INTERNAL_ID_PREFIX}:${++internalSequence}`;
  const requestKey = requestIdKey(id);
  if (method === "thread/read") {
    rememberPendingThreadRead({ id, params });
  }
  return new Promise((resolve, reject) => {
    const timeoutMs =
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : INTERNAL_REQUEST_TIMEOUT_MS;
    const timer = setTimeout(() => {
      pendingInternalRequests.delete(requestKey);
      pendingThreadReadRequests.delete(requestKey);
      reject(new Error(`${method} timed out`));
    }, timeoutMs);
    pendingInternalRequests.set(requestKey, { resolve, reject, timer, ...options });
    try {
      if (!writeChildMessage(applyFastModeToRequest({ id, method, params }))) {
        pendingInternalRequests.delete(requestKey);
        pendingThreadReadRequests.delete(requestKey);
        clearTimeout(timer);
        reject(new Error("Codex app-server stdin is closed"));
      }
    } catch (error) {
      pendingInternalRequests.delete(requestKey);
      pendingThreadReadRequests.delete(requestKey);
      clearTimeout(timer);
      reject(error);
    }
  });
}

function sendChatGptLogin(params) {
  const completion = waitForLoginCompletion();
  const response = sendInternalRequest("account/login/start", params);
  return Promise.all([response, completion]).then(
    ([result]) => {
      rememberRuntimeCredential(params.chatgptAccountId, params.accessToken);
      return result;
    },
    (error) => {
      cancelLoginCompletion(error);
      throw error;
    }
  );
}

function waitForLoginCompletion() {
  if (pendingLoginCompletion) {
    return Promise.reject(new Error("Another ChatGPT login is already pending"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingLoginCompletion = undefined;
      reject(new Error("account/login/completed timed out"));
    }, ACCOUNT_LOGIN_COMPLETION_TIMEOUT_MS);
    pendingLoginCompletion = { resolve, reject, timer };
  });
}

function settleLoginCompletion(params) {
  const pending = pendingLoginCompletion;
  if (!pending) {
    return;
  }
  pendingLoginCompletion = undefined;
  clearTimeout(pending.timer);
  if (params && params.success === false) {
    const error = params.error;
    const message = error && typeof error.message === "string" ? error.message : "ChatGPT login failed";
    pending.reject(new Error(message));
    return;
  }
  pending.resolve();
}

function cancelLoginCompletion(cause) {
  const pending = pendingLoginCompletion;
  if (!pending) {
    return;
  }
  pendingLoginCompletion = undefined;
  clearTimeout(pending.timer);
  pending.reject(cause instanceof Error ? cause : new Error(String(cause || "ChatGPT login failed")));
}

function sendControlRequest(method, params) {
  const socket = getControlCallbackSocket();
  if (!socket || socket.destroyed) {
    return Promise.reject(new Error("The account manager is not connected"));
  }

  const id = `${INTERNAL_ID_PREFIX}:control:${++controlSequence}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingControlRequests.delete(requestIdKey(id));
      reject(new Error(`${method} timed out`));
    }, REFRESH_REQUEST_TIMEOUT_MS);
    pendingControlRequests.set(requestIdKey(id), { resolve, reject, timer });
    writeSocketMessage(socket, { id, method, params });
  });
}

function getControlCallbackSocket() {
  const transactionSocket = activeSwitchRequest?.socket || pendingSwitch?.socket;
  if (transactionSocket && !transactionSocket.destroyed) {
    return transactionSocket;
  }
  if (ownerControlSocket && !ownerControlSocket.destroyed) {
    return ownerControlSocket;
  }
  return latestControlSocket && !latestControlSocket.destroyed ? latestControlSocket : undefined;
}

function isSwitchBarrierActive() {
  return Boolean(pendingSwitch) || switching || goalPreparationCount > 0 || goalRecoveryCount > 0;
}

function flushDeferredOfficialLines() {
  if (isSwitchBarrierActive()) {
    return;
  }
  while (deferredOfficialLines.length > 0) {
    const line = deferredOfficialLines.shift();
    if (line !== undefined) {
      handleOfficialLine(line);
    }
  }
}

function runtimeStatus() {
  expireStaleUsageLimitExhaustionBatch();
  maybeFinalizeUsageLimitExhaustionBatch();
  const recoverableRecentUsageLimitedThreads = getRecoverableRecentUsageLimitedThreadIds();
  const gatewayRoute = gatewayAdapter?.route;
  return {
    runtimeProtocolVersion: RUNTIME_PROTOCOL_VERSION,
    liveTokenProgress: true,
    availabilityRuntimeId,
    ready: childReady && !childExited,
    initializeResponseReceived,
    initializedNotificationReceived,
    activeTurns: getActiveTurnCount(),
    pendingSwitch: Boolean(pendingSwitch),
    switching: switching || goalRecoveryCount > 0,
    forceFastMode,
    httpTransportForced: forceHttpTransport,
    transportMode: forceHttpTransport ? "http" : "default",
    providerKind:
      gatewayConfig && gatewayRoute === "gateway" ? "gateway" : forceHttpTransport ? "chatgpt" : "default",
    gatewayActive: gatewayRoute === "gateway",
    gatewayConfigured: Boolean(gatewayConfig),
    gatewayAutoFallbackEnabled: Boolean(gatewayConfig?.autoFallbackToChatGpt),
    gatewayBaseUrl: gatewayConfig?.baseUrl,
    gatewayModel: gatewayConfig?.model,
    usageLimitObservationEnabled,
    capacityRecoveryThreads: capacityRecoveryThreads.size,
    capacityRecoveryWaitingThreads: countCapacityRecoveryWaitingThreads(),
    recentUsageLimitedThreads: getRecentUsageLimitedThreadIds().size,
    recoverableRecentUsageLimitedThreads: recoverableRecentUsageLimitedThreads.size,
    usageLimitExhaustionReady: usageLimitExhaustionBatch?.ready === true,
    usageLimitExhaustionBatchId: usageLimitExhaustionBatch?.ready === true ? usageLimitExhaustionBatch.id : 0,
    observedUsageLimitFailures,
    recoveredUsageLimitedThreads,
    resumedUsageLimitedGoals,
    attributionActive: Boolean(usageAttributionAccount?.localAccountId),
    attributionFailureReason: usageAttributionFailureReason || null,
    runtimeOwner: runtimeOwnerMode,
    shimPid: process.pid,
    appServerPid: child?.pid || null
  };
}

function getSwitchOperationStatus(operationId) {
  pruneSwitchOperations();
  const operation = recentSwitchOperations.get(operationId);
  if (!operation) {
    return { operationId, state: "unknown" };
  }
  if (operation.state === "succeeded") {
    return { operationId, state: "succeeded", result: operation.result };
  }
  if (operation.state === "failed") {
    return { operationId, state: "failed", message: operation.message };
  }
  return { operationId, state: operation.state };
}

function recordSwitchOperationPending(operationId) {
  recordSwitchOperation(operationId, { state: "pending" });
}

function recordSwitchOperationSwitching(operationId) {
  recordSwitchOperation(operationId, { state: "switching" });
}

function recordSwitchOperationSuccess(operationId, result) {
  recordSwitchOperation(operationId, { state: "succeeded", result });
}

function recordSwitchOperationFailure(operationId, message) {
  recordSwitchOperation(operationId, { state: "failed", message });
}

function recordSwitchOperation(operationId, record) {
  if (!isValidSwitchOperationId(operationId)) {
    return;
  }
  pruneSwitchOperations();
  recentSwitchOperations.delete(operationId);
  recentSwitchOperations.set(operationId, { ...record, updatedAt: Date.now() });
  while (recentSwitchOperations.size > MAX_RECENT_SWITCH_OPERATIONS) {
    const oldestOperationId = recentSwitchOperations.keys().next().value;
    if (oldestOperationId === undefined) {
      return;
    }
    recentSwitchOperations.delete(oldestOperationId);
  }
}

function pruneSwitchOperations() {
  const cutoff = Date.now() - SWITCH_OPERATION_TTL_MS;
  for (const [operationId, operation] of recentSwitchOperations) {
    if (operation.updatedAt < cutoff) {
      recentSwitchOperations.delete(operationId);
    }
  }
}

async function readRuntimeIdentity() {
  const accountResult = await sendInternalRequest("account/read", { refreshToken: false });
  const account = accountResult && typeof accountResult.account === "object" ? accountResult.account : null;
  const hiddenAuthIdentity =
    !account &&
    accountResult &&
    accountResult.requiresOpenaiAuth === false &&
    gatewayAdapter?.route === "chatgpt" &&
    runtimeOAuthIdentity;
  return {
    accountType:
      account && typeof account.type === "string" ? account.type : hiddenAuthIdentity ? "chatgpt" : null,
    email:
      account && typeof account.email === "string"
        ? account.email
        : hiddenAuthIdentity
          ? hiddenAuthIdentity.expectedEmail
          : null,
    planType:
      account && typeof account.planType === "string"
        ? account.planType
        : hiddenAuthIdentity && typeof hiddenAuthIdentity.planType === "string"
          ? hiddenAuthIdentity.planType
          : null,
    externalAuthActive,
    managedAccountId: activeManagedAccount?.accountId || hiddenAuthIdentity?.accountId || null,
    managedLocalAccountId: activeManagedAccount?.localAccountId || hiddenAuthIdentity?.localAccountId || null,
    httpTransportForced: forceHttpTransport
  };
}

async function activateUsageAttribution(params) {
  try {
    if (!isValidUsageAttributionParams(params)) {
      throw new Error("Invalid usage attribution parameters");
    }

    if (activeManagedAccount && activeManagedAccount.accountId !== params.accountId) {
      throw new Error("The requested usage attribution account differs from the active managed account");
    }

    const accountResult = await sendInternalRequest("account/read", { refreshToken: false });
    const account = accountResult && typeof accountResult.account === "object" ? accountResult.account : null;
    const actualEmail =
      account && account.type === "chatgpt" && typeof account.email === "string" ? account.email : null;
    if (
      !actualEmail &&
      accountResult?.requiresOpenaiAuth === false &&
      activeManagedAccount &&
      activeManagedAccount.accountId === params.accountId &&
      normalizeEmail(activeManagedAccount.expectedEmail) === normalizeEmail(params.expectedEmail)
    ) {
      usageAttributionAccount = {
        accountId: params.accountId,
        localAccountId: params.localAccountId,
        expectedEmail: params.expectedEmail
      };
      usageAttributionFailureReason = undefined;
      recordActiveUsageAttribution();
      return { active: true, localAccountId: usageAttributionAccount.localAccountId };
    }
    if (!actualEmail || normalizeEmail(actualEmail) !== normalizeEmail(params.expectedEmail)) {
      throw new Error("The app-server reported a different account for usage attribution");
    }

    usageAttributionAccount = {
      accountId: params.accountId,
      localAccountId: params.localAccountId,
      expectedEmail: params.expectedEmail
    };
    usageAttributionFailureReason = undefined;
    recordActiveUsageAttribution();
    return { active: true, localAccountId: usageAttributionAccount.localAccountId };
  } catch (error) {
    usageAttributionAccount = undefined;
    usageAttributionFailureReason = safeErrorMessage(error).slice(0, 512) || "Usage attribution activation failed";
    throw error;
  }
}

function sendControlResult(socket, id, result) {
  writeSocketMessage(socket, { id, result });
}

function sendControlError(socket, id, message) {
  writeSocketMessage(socket, {
    id,
    error: {
      code: -32000,
      message
    }
  });
}

function writeSocketMessage(socket, message) {
  if (!socket.destroyed) {
    socket.write(`${JSON.stringify(message)}\n`);
  }
}

function writeChildMessage(message) {
  return writeChildLine(JSON.stringify(message));
}

function writeChildLine(line) {
  if (!child || child.stdin.destroyed || child.stdin.writableEnded) {
    return false;
  }
  child.stdin.write(`${line}\n`);
  return true;
}

function writeOfficialLine(line) {
  const message = parseJson(line);
  if (message && Object.prototype.hasOwnProperty.call(message, "id") && !message.method) {
    const routeKey = requestIdKey(message.id);
    const route = attachedRequestRoutes.get(routeKey);
    if (route) {
      attachedRequestRoutes.delete(routeKey);
      registerClientThreadFromResponse(route, message);
      if (!route.socket.destroyed) {
        route.socket.write(`${JSON.stringify({ ...message, id: route.originalId })}\n`);
      }
      return;
    }
    if (attachedServerRequestRoutes.has(routeKey)) {
      // The child is acknowledging a server request after the attached client
      // already supplied the JSON-RPC response. It must not leak that internal
      // acknowledgement to the primary official client.
      attachedServerRequestRoutes.delete(routeKey);
      return;
    }
  }

  if (message?.method && Object.prototype.hasOwnProperty.call(message, "id")) {
    const target = selectClientForServerRequest(message);
    if (target && attachedServerRequestRoutes.size < MAX_ATTACHED_REQUESTS) {
      attachedServerRequestRoutes.set(requestIdKey(message.id), { socket: target, responded: false });
      target.write(`${line}\n`);
      return;
    }
  }

  if (message?.method === "thread/started" && routeEmptyThreadStart(message)) return;
  if (message?.method === "thread/closed" || message?.method === "thread/archived") {
    const threadId = readThreadId(message.params);
    unmaterializedThreadStarts.delete(threadId);
    earlyEmptyThreadStarts.delete(threadId);
  }
  process.stdout.write(`${line}\n`);
  if (message?.method && !Object.prototype.hasOwnProperty.call(message, "id")) {
    broadcastAttachedNotification(message);
  }
}

function isEmptyUserThread(thread) {
  return (
    typeof thread?.id === "string" &&
    thread.preview === "" &&
    !thread.name &&
    !thread.turns?.length &&
    !thread.ephemeral &&
    !thread.parentThreadId &&
    !thread.forkedFromId &&
    (!thread.threadSource || thread.threadSource === "user") &&
    !isSubagentThreadSource(thread.source)
  );
}

function rememberThreadAnnouncement(map, id, value) {
  map.set(id, value);
  if (map.size > MAX_RUNTIME_THREAD_METADATA) map.delete(map.keys().next().value);
}

function sendThreadAnnouncement(client, message) {
  if (client === null) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } else {
    writeSocketMessage(client, message);
  }
}

// The requesting extension recognizes its own prewarm. Other windows do not
// know that ID until there is a real turn they can resume.
function routeEmptyThreadStart(message) {
  const thread = readThread(message.params);
  if (!isEmptyUserThread(thread)) return false;
  const start = unmaterializedThreadStarts.get(thread.id);
  if (start) {
    if (!start.notification) sendThreadAnnouncement(start.client, message);
    start.notification = message;
    return true;
  }
  if (!pendingThreadCreationRequests.size) return false;
  rememberThreadAnnouncement(earlyEmptyThreadStarts, thread.id, message);
  return true;
}

function resolveThreadStartAudience(request, result) {
  const thread = readThread(result);
  const early = earlyEmptyThreadStarts.get(thread?.id);
  earlyEmptyThreadStarts.delete(thread?.id);
  if (request.method === "thread/start" && !request.ephemeral && !request.subagent && isEmptyUserThread(thread)) {
    rememberThreadAnnouncement(unmaterializedThreadStarts, thread.id, { client: request.client, notification: early });
    if (early) sendThreadAnnouncement(request.client, early);
  } else if (early) {
    forwardThreadAnnouncement(early);
  }
  // Unsolicited starts can interleave with client requests. Once every reply
  // is accounted for, release unrelated events through their usual route.
  if (!pendingThreadCreationRequests.size) {
    for (const message of earlyEmptyThreadStarts.values()) forwardThreadAnnouncement(message);
    earlyEmptyThreadStarts.clear();
  }
}

function forwardThreadAnnouncement(message, except) {
  if (except !== null) sendThreadAnnouncement(null, message);
  for (const client of clientSockets) {
    if (client !== except) sendThreadAnnouncement(client, message);
  }
}

function publishMaterializedThread(threadId) {
  const start = unmaterializedThreadStarts.get(threadId);
  if (!start) return;
  unmaterializedThreadStarts.delete(threadId);
  if (start.notification) forwardThreadAnnouncement(start.notification, start.client);
}

function selectClientForServerRequest(message) {
  const threadId = readThreadId(message.params);
  if (threadId) {
    const owner = clientThreadOwners.get(threadId);
    if (owner && !owner.destroyed && clientSockets.has(owner)) {
      return owner;
    }
    for (const [socket, threads] of clientSocketThreads) {
      if (!socket.destroyed && threads.has(threadId)) {
        return socket;
      }
    }
  }
  return undefined;
}

function broadcastAttachedNotification(message) {
  const threadId = readThreadId(message.params);
  for (const [socket, threads] of clientSocketThreads) {
    if (socket.destroyed) {
      continue;
    }
    if (!threadId || threads.has(threadId) || message.method === "thread/started") {
      socket.write(`${JSON.stringify(message)}\n`);
    }
  }
}

function consumeLines(stream, onLine, onEnd) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/u, "");
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        onLine(line);
      }
      newlineIndex = buffer.indexOf("\n");
    }
  });
  stream.on("end", () => {
    const finalLine = buffer.replace(/\r$/u, "");
    if (finalLine.length > 0) {
      onLine(finalLine);
    }
    onEnd && onEnd();
  });
}

function closeControlServer() {
  for (const socket of controlSockets) {
    socket.destroy();
  }
  controlSockets.clear();
  if (controlServer) {
    controlServer.close();
  }
  if (socketPath && process.platform !== "win32") {
    const currentIdentity = readSocketIdentity(socketPath);
    if (sameSocketIdentity(controlSocketIdentity, currentIdentity)) {
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // The socket may already have been removed by the host.
      }
    }
  }
  controlSocketIdentity = undefined;
  ownerControlSocket = undefined;
  latestControlSocket = undefined;
}

function closeClientServer() {
  if (attachedClientSocket) {
    attachedClientSocket.destroy();
    attachedClientSocket = undefined;
  }
  for (const socket of clientSockets) {
    socket.destroy();
  }
  clientSockets.clear();
  clientSocketThreads.clear();
  clientThreadOwners.clear();
  attachedRequestRoutes.clear();
  attachedServerRequestRoutes.clear();
  if (clientServer) {
    clientServer.close();
    clientServer = undefined;
  }
  if (clientSocketPath && process.platform !== "win32") {
    const currentIdentity = readSocketIdentity(clientSocketPath);
    if (sameSocketIdentity(clientSocketIdentity, currentIdentity)) {
      try {
        fs.unlinkSync(clientSocketPath);
      } catch {
        // The socket may already have been removed by the host.
      }
    }
  }
  clientSocketIdentity = undefined;
}

function readSocketIdentity(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return undefined;
  }
}

function sameSocketIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
}

function rejectPendingRequests(error) {
  cancelLoginCompletion(error);
  for (const pending of pendingInternalRequests.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  pendingInternalRequests.clear();
  for (const pending of pendingControlRequests.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  pendingControlRequests.clear();
  if (pendingSwitch) {
    clearSwitchGraceTimer(pendingSwitch);
    const message = safeErrorMessage(error);
    recordSwitchOperationFailure(pendingSwitch.operationId, message);
    sendControlError(pendingSwitch.socket, pendingSwitch.id, message);
    pendingSwitch = undefined;
  }
}

function getControlSocketPath(extensionHostPid) {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\codex-accounts-manager-${extensionHostPid}`;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const directoryName = `codex-accounts-manager-${uid}`;
  const temporaryDirectory = path.join(os.tmpdir(), directoryName);
  // Reserve enough bytes for the longer attached-client socket filename.
  const directory = Buffer.byteLength(path.join(temporaryDirectory, "0123456789abcdef.sock")) <= 100
    ? temporaryDirectory
    : path.join("/tmp", directoryName);
  return path.join(directory, `${extensionHostPid}.sock`);
}

function isValidSwitchParams(params) {
  const managedRollback =
    typeof params?.previousLocalAccountId === "string" &&
    params.previousLocalAccountId.length > 0 &&
    params.previousAccessToken === undefined &&
    params.rollbackContextId === undefined;
  const snapshotRollback =
    (params?.previousLocalAccountId === undefined || params.previousLocalAccountId === null) &&
    typeof params?.previousAccessToken === "string" &&
    params.previousAccessToken.length > 0 &&
    typeof params.rollbackContextId === "string" &&
    params.rollbackContextId.length > 0;
  return Boolean(
    params &&
    typeof params.accessToken === "string" &&
    params.accessToken.length > 0 &&
    typeof params.accountId === "string" &&
    params.accountId.length > 0 &&
    typeof params.localAccountId === "string" &&
    params.localAccountId.length > 0 &&
    typeof params.previousAccountId === "string" &&
    params.previousAccountId.length > 0 &&
    (managedRollback || snapshotRollback) &&
    typeof params.previousExpectedEmail === "string" &&
    params.previousExpectedEmail.length > 0 &&
    (params.previousPlanType === undefined ||
      params.previousPlanType === null ||
      typeof params.previousPlanType === "string") &&
    typeof params.expectedEmail === "string" &&
    params.expectedEmail.length > 0 &&
    (params.planType === undefined || params.planType === null || typeof params.planType === "string") &&
    Number.isInteger(params.gracePeriodMs) &&
    params.gracePeriodMs >= 0 &&
    params.gracePeriodMs <= 300_000 &&
    (params.recoverRecentUsageLimitedTurns === undefined ||
      typeof params.recoverRecentUsageLimitedTurns === "boolean") &&
    (params.recoverRecentAuthRevokedTurns === undefined ||
      typeof params.recoverRecentAuthRevokedTurns === "boolean") &&
    (params.operationId === undefined || isValidSwitchOperationId(params.operationId)) &&
    (params.longTurnPolicy === "defer" ||
      params.longTurnPolicy === "interrupt" ||
      params.longTurnPolicy === "interruptAndContinue")
  );
}

function isValidGatewayFallbackParams(params) {
  const managedRollback =
    typeof params?.previousLocalAccountId === "string" &&
    params.previousLocalAccountId.length > 0 &&
    params.previousAccessToken === undefined &&
    params.rollbackContextId === undefined;
  const snapshotRollback =
    (params?.previousLocalAccountId === undefined || params.previousLocalAccountId === null) &&
    typeof params?.previousAccessToken === "string" &&
    params.previousAccessToken.length > 0 &&
    typeof params.rollbackContextId === "string" &&
    params.rollbackContextId.length > 0;
  return Boolean(
    params &&
    typeof params.accessToken === "string" &&
    params.accessToken.length > 0 &&
    typeof params.accountId === "string" &&
    params.accountId.length > 0 &&
    typeof params.localAccountId === "string" &&
    params.localAccountId.length > 0 &&
    typeof params.previousAccountId === "string" &&
    params.previousAccountId.length > 0 &&
    (managedRollback || snapshotRollback) &&
    typeof params.previousExpectedEmail === "string" &&
    params.previousExpectedEmail.length > 0 &&
    typeof params.expectedEmail === "string" &&
    params.expectedEmail.length > 0 &&
    (params.planType === undefined || params.planType === null || typeof params.planType === "string") &&
    Number.isInteger(params.gracePeriodMs) &&
    params.gracePeriodMs >= 0 &&
    params.gracePeriodMs <= 300_000 &&
    (params.operationId === undefined || isValidSwitchOperationId(params.operationId)) &&
    (params.longTurnPolicy === "defer" ||
      params.longTurnPolicy === "interrupt" ||
      params.longTurnPolicy === "interruptAndContinue")
  );
}

function isValidGatewayRouteParams(params) {
  return Boolean(
    params &&
    (params.route === "gateway" || params.route === "chatgpt") &&
    (params.accountId === undefined ||
      (typeof params.accountId === "string" && params.accountId.length > 0 && params.accountId.length <= 256)) &&
    (params.chatgptAccessToken === undefined ||
      (typeof params.chatgptAccessToken === "string" &&
        params.chatgptAccessToken.length > 0 &&
        params.chatgptAccessToken.length <= 16_384)) &&
    (params.chatgptAccountId === undefined ||
      (typeof params.chatgptAccountId === "string" &&
        params.chatgptAccountId.length > 0 &&
        params.chatgptAccountId.length <= 256)) &&
    (params.chatgptLocalAccountId === undefined ||
      (typeof params.chatgptLocalAccountId === "string" &&
        params.chatgptLocalAccountId.length > 0 &&
        params.chatgptLocalAccountId.length <= 256)) &&
    (params.chatgptExpectedEmail === undefined ||
      (typeof params.chatgptExpectedEmail === "string" &&
        params.chatgptExpectedEmail.length > 0 &&
        params.chatgptExpectedEmail.length <= 320)) &&
    (params.chatgptPlanType === undefined ||
      params.chatgptPlanType === null ||
      (typeof params.chatgptPlanType === "string" && params.chatgptPlanType.length <= 128)) &&
    Number.isInteger(params.gracePeriodMs) &&
    params.gracePeriodMs >= 0 &&
    params.gracePeriodMs <= 300_000 &&
    (params.operationId === undefined || isValidSwitchOperationId(params.operationId)) &&
    (params.longTurnPolicy === "defer" ||
      params.longTurnPolicy === "interrupt" ||
      params.longTurnPolicy === "interruptAndContinue")
  );
}

function readSwitchOperationId(params) {
  return isValidSwitchOperationId(params?.operationId) ? params.operationId : undefined;
}

function isValidSwitchOperationId(operationId) {
  return (
    typeof operationId === "string" &&
    operationId.length > 0 &&
    operationId.length <= 128 &&
    /^[A-Za-z0-9._:-]+$/u.test(operationId)
  );
}

function isValidRefreshResult(result) {
  return Boolean(
    result &&
    typeof result.accessToken === "string" &&
    result.accessToken.length > 0 &&
    typeof result.chatgptAccountId === "string" &&
    result.chatgptAccountId.length > 0 &&
    (result.chatgptPlanType === null || typeof result.chatgptPlanType === "string")
  );
}

function isValidUsageAttributionParams(params) {
  return Boolean(
    params &&
    typeof params === "object" &&
    typeof params.localAccountId === "string" &&
    params.localAccountId.length > 0 &&
    params.localAccountId.length <= 256 &&
    typeof params.accountId === "string" &&
    params.accountId.length > 0 &&
    params.accountId.length <= 256 &&
    typeof params.expectedEmail === "string" &&
    params.expectedEmail.length > 0 &&
    params.expectedEmail.length <= 320
  );
}

function requestIdKey(id) {
  return `${typeof id}:${String(id)}`;
}

function isWorkStartMethod(method) {
  return method === "turn/start" || method === "review/start" || method === "thread/compact/start";
}

function isGoalMutationMethod(method) {
  return method === "thread/goal/set" || method === "thread/goal/clear";
}

function getActiveTurnCount() {
  return submittedTurnStarts.size + activeTurns.size + anonymousActiveTurnCount;
}

function getActiveThreadIds() {
  const threadIds = new Set();
  for (const threadId of [...submittedTurnStarts.values(), ...activeTurns.values()]) {
    if (typeof threadId === "string" && threadId.length > 0) {
      threadIds.add(threadId);
    }
  }
  return threadIds;
}

function isRuntimeThreadBusy(threadId) {
  if (typeof threadId !== "string" || threadId.length === 0) {
    return false;
  }
  for (const submittedThreadId of submittedTurnStarts.values()) {
    if (submittedThreadId === threadId) {
      return true;
    }
  }
  for (const activeThreadId of activeTurns.values()) {
    if (activeThreadId === threadId) {
      return true;
    }
  }
  return false;
}

function getQuotaTrackedActiveThreadIds() {
  const threadIds = getActiveThreadIds();
  for (const threadId of threadIds) {
    if (isRuntimeThreadExcluded(threadId)) {
      threadIds.delete(threadId);
    }
  }
  return threadIds;
}

function getQuotaTrackedActiveTurnCount() {
  let count = anonymousActiveTurnCount;
  for (const threadId of submittedTurnStarts.values()) {
    if (!isRuntimeThreadExcluded(threadId)) {
      count += 1;
    }
  }
  for (const threadId of activeTurns.values()) {
    if (!isRuntimeThreadExcluded(threadId)) {
      count += 1;
    }
  }
  return count;
}

function isThreadCreationMethod(method) {
  return method === "thread/start" || method === "thread/fork";
}

function rememberPendingThreadCreation(message) {
  const key = requestIdKey(message.id);
  const params = isPlainObject(message.params) ? message.params : {};
  pendingThreadCreationRequests.delete(key);
  pendingThreadCreationRequests.set(key, {
    method: message.method,
    client: attachedRequestRoutes.get(key)?.socket ?? null,
    ephemeral: params.ephemeral === true,
    parentThreadId: readThreadId(params),
    subagent:
      isSubagentThreadSource(params.source) ||
      isSubagentThreadSource(params.threadSource) ||
      params.subagent === true
  });
  while (pendingThreadCreationRequests.size > MAX_RUNTIME_THREAD_METADATA) {
    const oldestKey = pendingThreadCreationRequests.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    pendingThreadCreationRequests.delete(oldestKey);
  }
}

function rememberPendingThreadRead(message) {
  const threadId = readThreadId(message.params);
  if (!threadId) {
    return;
  }
  const key = requestIdKey(message.id);
  pendingThreadReadRequests.delete(key);
  pendingThreadReadRequests.set(key, threadId);
  while (pendingThreadReadRequests.size > MAX_RUNTIME_THREAD_METADATA) {
    const oldestKey = pendingThreadReadRequests.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    pendingThreadReadRequests.delete(oldestKey);
  }
}

function rememberThreadCreationResponse(message) {
  const key = requestIdKey(message.id);
  const pending = pendingThreadCreationRequests.get(key);
  if (!pending) {
    return;
  }
  pendingThreadCreationRequests.delete(key);
  if (message.error) {
    return pending;
  }
  const thread = readThread(message.result);
  const threadId = readBoundedRuntimeString(thread?.id) || readThreadIdFromResult(message.result);
  if (!threadId) {
    return pending;
  }
  rememberRuntimeThreadMetadata(thread || { id: threadId }, {
    threadId,
    ephemeral: pending.ephemeral,
    parentThreadId: pending.parentThreadId,
    subagent: pending.subagent
  });
  return pending;
}

function rememberThreadReadResponse(message) {
  const key = requestIdKey(message.id);
  const threadId = pendingThreadReadRequests.get(key);
  if (!threadId) {
    return;
  }
  pendingThreadReadRequests.delete(key);
  if (message.error) {
    return;
  }
  rememberRuntimeThreadMetadata(readRuntimeThreadMetadata(message.result), { threadId });
}

function rememberRuntimeThreadMetadata(thread, fallback = {}) {
  if (!isPlainObject(thread) && !isPlainObject(fallback)) {
    return;
  }
  const threadId =
    readBoundedRuntimeString(thread?.id) ||
    readBoundedRuntimeString(fallback.threadId);
  if (!threadId) {
    return;
  }
  const parentThreadId =
    readBoundedRuntimeString(thread?.parentThreadId) ||
    readBoundedRuntimeString(thread?.parent_thread_id) ||
    readBoundedRuntimeString(fallback.parentThreadId);
  const subagent =
    isSubagentThreadSource(thread?.source) ||
    isSubagentThreadSource(thread?.threadSource) ||
    (parentThreadId !== undefined && thread?.source === undefined) ||
    fallback.subagent === true;
  const ephemeral = thread?.ephemeral === true || fallback.ephemeral === true;
  // Subagents are hidden from quota-exhaustion switching, but they are still
  // independent work for concurrency: a parent turn and its subagent can run
  // in parallel. Ephemeral aliases remain excluded from both views.
  const excluded = ephemeral || subagent;
  const concurrencyExcluded = ephemeral;
  const previous = runtimeThreadMetadata.get(threadId);
  runtimeThreadMetadata.delete(threadId);
  runtimeThreadMetadata.set(threadId, {
    excluded: Boolean(previous?.excluded || excluded),
    concurrencyExcluded: Boolean(previous?.concurrencyExcluded || concurrencyExcluded)
  });
  while (runtimeThreadMetadata.size > MAX_RUNTIME_THREAD_METADATA) {
    const oldestThreadId = runtimeThreadMetadata.keys().next().value;
    if (oldestThreadId === undefined) {
      break;
    }
    runtimeThreadMetadata.delete(oldestThreadId);
  }

  if (excluded) {
    // Hidden/ephemeral work is not an independent user conversation for
    // quota-exhaustion switching. If its metadata arrived after a batch was
    // captured, cancel that ambiguous batch instead of allowing the hidden
    // thread to block or trigger a switch based on stale classification.
    const wasInExhaustionBatch = usageLimitExhaustionBatch?.threadIds.has(threadId) === true;
    clearRecentUsageLimitedThread(threadId);
    clearCapacityRecoveryThread(threadId, { force: true });
    if (wasInExhaustionBatch) {
      suppressUsageLimitExhaustionObservation();
    }
    if (concurrencyExcluded) {
      for (const activity of runtimeTurnActivities.values()) {
        if (activity.threadId !== threadId || !activity.reported) {
          continue;
        }
        // Classification can arrive after turn/start for an ephemeral alias.
        // Close the provisional slot without attributing hidden work to the
        // account's visible concurrency totals.
        reportRuntimeAccountSessionActivity({
          sessionId: runtimeActivitySessionId(activity.threadId),
          accountId: activity.accountId,
          active: false
        });
        activity.reported = false;
      }
    }
  }
}

function isRuntimeThreadExcluded(threadId) {
  return runtimeThreadMetadata.get(threadId)?.excluded === true;
}

function isRuntimeThreadConcurrencyExcluded(threadId) {
  return runtimeThreadMetadata.get(threadId)?.concurrencyExcluded === true;
}

function readThreadIdFromResult(value) {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return (
    readBoundedRuntimeString(value.threadId) ||
    readBoundedRuntimeString(value.thread_id)
  );
}

function readRuntimeThreadMetadata(value) {
  const thread = readThread(value);
  if (thread) {
    return thread;
  }
  const threadId = readBoundedRuntimeString(value?.threadId) || readBoundedRuntimeString(value?.thread_id);
  return threadId ? { id: threadId, ...value } : undefined;
}

function recordActiveUsageAttribution() {
  for (const threadId of getActiveThreadIds()) {
    recordUsageAttribution(threadId);
  }
  for (const [turnId, threadId] of activeTurns) {
    beginRuntimeTurnActivity(turnId, threadId);
  }
}

function rememberActiveTurn(turnId, threadId, workGeneration) {
  if (!turnAvailability.has(turnId)) turnAvailability.set(turnId, captureAvailabilityIdentity());
  if (turnAvailability.size > MAX_TERMINAL_TURN_IDS) turnAvailability.delete(turnAvailability.keys().next().value);
  if (typeof threadId === "string" && threadId.length > 0) {
    for (const [knownTurnId, knownThreadId] of activeTurns) {
      if (knownTurnId !== turnId && knownThreadId === threadId) {
        finishRuntimeTurnActivity(knownTurnId, knownThreadId);
        activeTurns.delete(knownTurnId);
      }
    }
  }
  rememberTurnWorkGeneration(turnId, threadId, workGeneration);
  activeTurns.set(turnId, threadId);
  beginRuntimeTurnActivity(turnId, threadId);
  recordUsageAttribution(threadId);
}

function beginRuntimeTurnActivity(turnId, threadId) {
  if (
    typeof turnId !== "string" ||
    turnId.length === 0 ||
    turnId.length > 256 ||
    typeof threadId !== "string" ||
    threadId.length === 0 ||
    threadId.length > 256 ||
    runtimeTurnActivities.has(turnId)
  ) {
    return;
  }
  const account = usageAttributionAccount;
  if (
    !account ||
    typeof account.localAccountId !== "string" ||
    account.localAccountId.length === 0 ||
    account.localAccountId.length > 256
  ) {
    return;
  }
  const excluded = isRuntimeThreadConcurrencyExcluded(threadId);
  // Match the same turn during log recovery without persisting thread IDs.
  const sampleId = createHash("sha256").update(JSON.stringify([threadId, turnId])).digest("hex").slice(0, 32);
  runtimeTurnActivities.set(turnId, {
    turnId,
    threadId,
    accountId: account.localAccountId,
    sampleId,
    startedAt: performance.now(),
    tokens: 0,
    reported: !excluded
  });
  if (!excluded) {
    reportRuntimeAccountSessionActivity({
      sessionId: runtimeActivitySessionId(threadId),
      accountId: account.localAccountId,
      sampleId,
      active: true
    });
  }
}

function finishRuntimeTurnActivity(turnId, threadId, params) {
  const activity = findRuntimeTurnActivity(turnId, threadId);
  if (!activity) {
    return;
  }
  if (turnId && runtimeTurnActivities.has(turnId)) {
    runtimeTurnActivities.delete(turnId);
  } else {
    runtimeTurnActivities.delete(activity.turnId);
  }
  const directTokens = readDirectTurnTokenCount(params);
  const tokens = Math.max(activity.tokens, directTokens ?? 0);
  if (activity.reported) {
    reportRuntimeAccountSessionActivity({
      sessionId: runtimeActivitySessionId(activity.threadId),
      accountId: activity.accountId,
      sampleId: activity.sampleId,
      active: false,
      tokens,
      durationMs: performance.now() - activity.startedAt
    });
  }
}

function finishAllRuntimeTurnActivities() {
  for (const activity of [...runtimeTurnActivities.values()]) {
    finishRuntimeTurnActivity(activity.turnId, activity.threadId);
  }
}

function findRuntimeTurnActivity(turnId, threadId) {
  if (typeof turnId === "string" && turnId.length > 0) {
    return runtimeTurnActivities.get(turnId);
  }
  if (typeof threadId !== "string" || threadId.length === 0) {
    return undefined;
  }
  for (const activity of runtimeTurnActivities.values()) {
    if (activity.threadId === threadId) {
      return activity;
    }
  }
  return undefined;
}

function runtimeActivitySessionId(threadId) {
  return `codex-thread:${threadId}`;
}

function recordRuntimeTurnTokenUsage(message) {
  const observation = readRuntimeTokenUsageObservation(message);
  let activity = observation ? findRuntimeTurnActivity(observation.turnId, observation.threadId) : undefined;
  if (!activity && observation && !observation.threadId && !observation.turnId) {
    const activeActivities = [...runtimeTurnActivities.values()];
    if (activeActivities.length === 1) {
      activity = activeActivities[0];
    }
  }
  if (!observation) {
    return;
  }
  const threadId = activity?.threadId || observation.threadId;
  if (!threadId) {
    return;
  }

  let delta = 0;
  if (observation.cumulativeTokens !== undefined) {
    const previous = runtimeThreadTokenTotals.get(threadId);
    delta = previous === undefined
      ? (observation.lastTokens ?? 0)
      : observation.cumulativeTokens < previous
        ? (observation.lastTokens ?? 0)
        : observation.cumulativeTokens - previous;
    runtimeThreadTokenTotals.set(threadId, observation.cumulativeTokens);
    if (observation.lastTokens !== undefined) {
      runtimeThreadLastUsageSignatures.set(
        threadId,
        `${observation.lastTokens}:${observation.lastInputTokens ?? ""}:${observation.lastOutputTokens ?? ""}`
      );
    } else {
      runtimeThreadLastUsageSignatures.delete(threadId);
    }
  } else if (observation.lastTokens !== undefined) {
    const signature = `${observation.lastTokens}:${observation.lastInputTokens ?? ""}:${observation.lastOutputTokens ?? ""}`;
    if (runtimeThreadLastUsageSignatures.get(threadId) !== signature) {
      delta = observation.lastTokens;
      runtimeThreadLastUsageSignatures.set(threadId, signature);
    }
  }

  if (activity && delta > 0) {
    const tracked = runtimeTurnActivities.get(activity.turnId);
    if (tracked) {
      tracked.tokens += delta;
      // One cumulative sample per positive token event. The final report
      // replaces the partial duration even when it adds no more tokens.
      if (tracked.reported) {
        reportRuntimeAccountSessionActivity({
          sessionId: runtimeActivitySessionId(tracked.threadId),
          accountId: tracked.accountId,
          sampleId: tracked.sampleId,
          active: true,
          tokens: tracked.tokens,
          durationMs: performance.now() - tracked.startedAt
        });
      }
    }
  }
  rememberRuntimeThreadTokenTotals(threadId);
}

function readRuntimeTokenUsageObservation(message) {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const params = isPlainObject(message.params) ? message.params : undefined;
  const tokenUsage = isPlainObject(params?.tokenUsage)
    ? params.tokenUsage
    : isPlainObject(params?.token_usage)
      ? params.token_usage
      : undefined;
  const tokenUsageLast = readRuntimeTokenUsage(tokenUsage?.last);
  const tokenUsageTotal = readRuntimeTokenUsage(tokenUsage?.total);
  if (tokenUsageLast || tokenUsageTotal) {
    return {
      threadId:
        readBoundedRuntimeString(params?.threadId) ??
        readBoundedRuntimeString(params?.thread_id) ??
        readBoundedRuntimeString(params?.conversationId) ??
        readBoundedRuntimeString(params?.conversation_id) ??
        readBoundedRuntimeString(message.threadId) ??
        readBoundedRuntimeString(message.thread_id) ??
        readBoundedRuntimeString(message.conversationId) ??
        readBoundedRuntimeString(message.conversation_id),
      turnId: readBoundedRuntimeString(params?.turnId) ?? readBoundedRuntimeString(params?.turn_id),
      lastTokens: tokenUsageLast?.totalTokens,
      lastInputTokens: tokenUsageLast?.inputTokens,
      lastOutputTokens: tokenUsageLast?.outputTokens,
      cumulativeTokens: tokenUsageTotal?.totalTokens
    };
  }
  const candidates = [
    params?.msg,
    params?.event,
    params?.payload,
    params?.msg?.payload,
    params?.event?.payload,
    params
  ];
  const event = candidates.find((candidate) => {
    if (!isPlainObject(candidate)) {
      return false;
    }
    return candidate.type === "token_count" || candidate.type === "tokenCount" || isPlainObject(candidate.info);
  });
  if (!isPlainObject(event)) {
    return undefined;
  }
  const payload = isPlainObject(event.payload) ? event.payload : event;
  const info = isPlainObject(payload.info) ? payload.info : undefined;
  if (!info) {
    return undefined;
  }
  const last = readRuntimeTokenUsage(info.last_token_usage ?? info.lastTokenUsage);
  const cumulative = readRuntimeTokenUsage(info.total_token_usage ?? info.totalTokenUsage);
  if (!last && !cumulative) {
    return undefined;
  }
  return {
    threadId:
      readBoundedRuntimeString(params?.threadId) ??
      readBoundedRuntimeString(params?.thread_id) ??
      readBoundedRuntimeString(params?.conversationId) ??
      readBoundedRuntimeString(params?.conversation_id) ??
      readBoundedRuntimeString(message.threadId) ??
      readBoundedRuntimeString(message.thread_id) ??
      readBoundedRuntimeString(message.conversationId) ??
      readBoundedRuntimeString(message.conversation_id) ??
      readBoundedRuntimeString(event.threadId) ??
      readBoundedRuntimeString(event.thread_id) ??
      readBoundedRuntimeString(event.conversationId) ??
      readBoundedRuntimeString(event.conversation_id),
    turnId:
      readBoundedRuntimeString(params?.turnId) ??
      readBoundedRuntimeString(params?.turn_id) ??
      readBoundedRuntimeString(event.turnId) ??
      readBoundedRuntimeString(event.turn_id),
    lastTokens: last?.totalTokens,
    lastInputTokens: last?.inputTokens,
    lastOutputTokens: last?.outputTokens,
    cumulativeTokens: cumulative?.totalTokens
  };
}

function readRuntimeTokenUsage(value) {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const inputTokens = nonNegativeSafeInteger(value.input_tokens ?? value.inputTokens);
  const outputTokens = nonNegativeSafeInteger(value.output_tokens ?? value.outputTokens);
  const totalTokens = nonNegativeSafeInteger(value.total_tokens ?? value.totalTokens);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens: totalTokens ?? (inputTokens ?? 0) + (outputTokens ?? 0)
  };
}

function readDirectTurnTokenCount(params) {
  if (!isPlainObject(params)) {
    return undefined;
  }
  const candidates = [
    params.usage,
    params.tokenUsage,
    params.token_usage,
    params.turn?.usage,
    params.turn?.tokenUsage,
    params.turn?.token_usage,
    params.turn?.last_token_usage
  ];
  for (const candidate of candidates) {
    const usage = readRuntimeTokenUsage(candidate);
    if (usage) {
      return usage.totalTokens;
    }
    if (isPlainObject(candidate)) {
      const total = readRuntimeTokenUsage(candidate.total ?? candidate.last);
      if (total) {
        return total.totalTokens;
      }
    }
  }
  return undefined;
}

function readBoundedRuntimeString(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : undefined;
}

function rememberRuntimeThreadTokenTotals(threadId) {
  while (runtimeThreadTokenTotals.size > MAX_USAGE_ATTRIBUTION_THREADS) {
    const oldestThreadId = runtimeThreadTokenTotals.keys().next().value;
    if (oldestThreadId === undefined) {
      break;
    }
    runtimeThreadTokenTotals.delete(oldestThreadId);
    runtimeThreadLastUsageSignatures.delete(oldestThreadId);
  }
  while (runtimeThreadLastUsageSignatures.size > MAX_USAGE_ATTRIBUTION_THREADS) {
    const oldestThreadId = runtimeThreadLastUsageSignatures.keys().next().value;
    if (oldestThreadId === undefined) {
      break;
    }
    runtimeThreadLastUsageSignatures.delete(oldestThreadId);
  }
}

function reportRuntimeAccountSessionActivity(activity) {
  const socket = getControlCallbackSocket();
  if (!socket || socket.destroyed) {
    return;
  }
  const id = `${INTERNAL_ID_PREFIX}:account-session:${++controlSequence}`;
  writeSocketMessage(socket, {
    id,
    method: "runtime/account-session-activity",
    params: activity
  });
}

function rememberRuntimeCredential(accountId, accessToken) {
  runtimeCredential = typeof accountId === "string" && typeof accessToken === "string"
    ? {
        accountId,
        credentialFingerprint: createHash("sha256")
          .update(JSON.stringify([accountId, accessToken]))
          .digest("hex")
      }
    : undefined;
}

function readStartupCredential() {
  try {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const auth = JSON.parse(fs.readFileSync(path.join(codexHome, "auth.json"), "utf8"));
    const accountId = auth.tokens?.account_id;
    const token = auth.tokens?.access_token;
    if (!accountId || !token || auth.OPENAI_API_KEY) return undefined;
    return {
      accountId,
      fromAuthFile: true,
      credentialFingerprint: createHash("sha256")
        .update(JSON.stringify([accountId, token]))
        .digest("hex")
    };
  } catch {
    return undefined;
  }
}

function hasCurrentRuntimeCredential() {
  return runtimeCredential && (!runtimeCredential.fromAuthFile ||
    readStartupCredential()?.credentialFingerprint === runtimeCredential.credentialFingerprint);
}

function captureAvailabilityIdentity() {
  const identity = activeManagedAccount || usageAttributionAccount;
  if (
    gatewayAdapter?.route === "gateway" ||
    !identity?.localAccountId ||
    !hasCurrentRuntimeCredential() ||
    runtimeCredential.accountId !== identity.accountId
  ) return undefined;
  return {
    ...runtimeCredential,
    localAccountId: identity.localAccountId,
    runtimeId: availabilityRuntimeId,
    sequence: ++availabilitySequence
  };
}

async function emitAvailability(identity, kind) {
  // Never attribute an old turn to credentials loaded by a later switch/refresh.
  if (
    !identity ||
    !hasCurrentRuntimeCredential() ||
    gatewayAdapter?.route === "gateway" ||
    identity.credentialFingerprint !== runtimeCredential?.credentialFingerprint
  ) return;
  await sendControlRequest("runtime/account-availability", {
    ...identity,
    kind,
    observedAt: Date.now()
  }).catch(() => undefined); // Observation must never interrupt the user's turn.
}

function recordUsageAttribution(threadId) {
  if (!usageAttributionDirectory || typeof threadId !== "string" || threadId.length === 0 || threadId.length > 256) {
    return;
  }
  const localAccountId = usageAttributionAccount?.localAccountId;
  if (typeof localAccountId !== "string" || localAccountId.length === 0 || localAccountId.length > 256) {
    return;
  }
  if (lastUsageAttributionByThread.get(threadId) === localAccountId) {
    return;
  }

  lastUsageAttributionByThread.delete(threadId);
  lastUsageAttributionByThread.set(threadId, localAccountId);
  while (lastUsageAttributionByThread.size > MAX_USAGE_ATTRIBUTION_THREADS) {
    const oldestThreadId = lastUsageAttributionByThread.keys().next().value;
    if (oldestThreadId === undefined) {
      break;
    }
    lastUsageAttributionByThread.delete(oldestThreadId);
  }

  pendingUsageAttributionRecords.push({ v: 1, t: Date.now(), th: threadId, a: localAccountId });
  if (pendingUsageAttributionRecords.length >= MAX_USAGE_ATTRIBUTION_BATCH_SIZE) {
    flushUsageAttributionRecords();
    return;
  }
  if (!usageAttributionFlushTimer) {
    usageAttributionFlushTimer = setTimeout(() => {
      usageAttributionFlushTimer = undefined;
      flushUsageAttributionRecords();
    }, USAGE_ATTRIBUTION_FLUSH_DELAY_MS);
    usageAttributionFlushTimer.unref?.();
  }
}

function flushUsageAttributionRecords() {
  if (usageAttributionFlushTimer) {
    clearTimeout(usageAttributionFlushTimer);
    usageAttributionFlushTimer = undefined;
  }
  if (!usageAttributionDirectory || pendingUsageAttributionRecords.length === 0) {
    return;
  }

  const records = pendingUsageAttributionRecords;
  pendingUsageAttributionRecords = [];
  try {
    fs.mkdirSync(usageAttributionDirectory, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(usageAttributionDirectory, 0o700);
    } catch {
      // Best effort on filesystems that do not expose POSIX modes.
    }
    const journalPath = path.join(usageAttributionDirectory, `${process.pid}.jsonl`);
    fs.appendFileSync(journalPath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    try {
      fs.chmodSync(journalPath, 0o600);
    } catch {
      // Best effort on filesystems that do not expose POSIX modes.
    }
    usageAttributionWriteFailureReported = false;
  } catch (error) {
    if (!usageAttributionWriteFailureReported) {
      usageAttributionWriteFailureReported = true;
      safeLog(`unable to persist usage attribution: ${safeErrorMessage(error)}`);
    }
  }
}

function readCapacityRecoveryDelayMs() {
  const configured = Number(process.env.CODEX_ACCOUNTS_CAPACITY_RECOVERY_DELAY_MS);
  if (Number.isInteger(configured) && configured > 0 && configured <= 6 * 60 * 60 * 1000) {
    return configured;
  }
  return CAPACITY_RECOVERY_MIN_DELAY_MS + Math.floor(Math.random() * (CAPACITY_RECOVERY_MAX_DELAY_MS - CAPACITY_RECOVERY_MIN_DELAY_MS + 1));
}

function advanceWorkGeneration(threadId) {
  if (typeof threadId !== "string" || threadId.length === 0) {
    return undefined;
  }
  const generation = (latestWorkGenerations.get(threadId) || 0) + 1;
  latestWorkGenerations.delete(threadId);
  latestWorkGenerations.set(threadId, generation);
  while (latestWorkGenerations.size > MAX_CAPACITY_RECOVERY_THREADS) {
    const oldestThreadId = latestWorkGenerations.keys().next().value;
    if (oldestThreadId === undefined) {
      break;
    }
    latestWorkGenerations.delete(oldestThreadId);
  }
  return generation;
}

function ensureWorkGeneration(threadId) {
  if (typeof threadId !== "string" || threadId.length === 0) {
    return undefined;
  }
  return latestWorkGenerations.get(threadId) ?? advanceWorkGeneration(threadId);
}

function readWorkGeneration(threadId, turnId) {
  if (typeof turnId === "string" && turnWorkGenerations.has(turnId)) {
    return turnWorkGenerations.get(turnId);
  }
  if (typeof threadId !== "string" || threadId.length === 0) {
    return undefined;
  }
  return latestWorkGenerations.get(threadId);
}

function rememberTurnWorkGeneration(turnId, threadId, workGeneration) {
  const generation = workGeneration ?? latestWorkGenerations.get(threadId);
  if (typeof turnId !== "string" || typeof generation !== "number") {
    return;
  }
  turnWorkGenerations.delete(turnId);
  turnWorkGenerations.set(turnId, generation);
  while (turnWorkGenerations.size > MAX_TERMINAL_TURN_IDS) {
    const oldestTurnId = turnWorkGenerations.keys().next().value;
    if (oldestTurnId === undefined) {
      break;
    }
    turnWorkGenerations.delete(oldestTurnId);
  }
}

function readNotificationTurnId(value) {
  return value && typeof value === "object" && typeof value.turnId === "string" ? value.turnId : undefined;
}

function countCapacityRecoveryWaitingThreads() {
  let count = 0;
  for (const entry of capacityRecoveryThreads.values()) {
    if (entry.state === "waiting") {
      count += 1;
    }
  }
  return count;
}

function claimCapacityRecoveryThreads(request) {
  // Gateway route changes deliberately do not consume ChatGPT recovery work.
  if (request.routeSwitch || request.gatewayFallback) {
    return;
  }
  for (const [threadId, entry] of capacityRecoveryThreads) {
    if (entry.state !== "waiting") {
      continue;
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.state = "claimedBySwitch";
    request.capacityRecoveryEntries.set(threadId, entry);
    addCapacityRecoveryToRequest(request, threadId);
  }
}

function addCapacityRecoveryToRequest(request, threadId) {
  if (!request.capacityRecoveryEntries.has(threadId)) {
    return;
  }
  if (!request.recoveryThreadIds.has(threadId)) {
    request.capacityAddedRecoveryThreadIds.add(threadId);
  }
  request.recoveryThreadIds.add(threadId);
}

function removeCapacityRecoveryFromRequest(request, threadId, options = {}) {
  const entry = request.capacityRecoveryEntries.get(threadId);
  if (!options.keepEntry) {
    request.capacityRecoveryEntries.delete(threadId);
  }
  request.capacityRecoveryGoalThreadIds.delete(threadId);
  if (request.capacityAddedRecoveryThreadIds.delete(threadId)) {
    request.recoveryThreadIds.delete(threadId);
  }
  return entry;
}

function settleClaimedCapacityRecoveryEntry(request, threadId, entry) {
  if (!entry) {
    return;
  }
  if (capacityRecoveryThreads.get(threadId) === entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    capacityRecoveryThreads.delete(threadId);
  }
  removeCapacityRecoveryFromRequest(request, threadId);
}

function settleClaimedCapacityRecoveryEntries(request) {
  for (const [threadId, entry] of [...request.capacityRecoveryEntries]) {
    settleClaimedCapacityRecoveryEntry(request, threadId, entry);
  }
}

function restoreClaimedCapacityRecoveryEntries(request) {
  for (const [threadId, entry] of [...request.capacityRecoveryEntries]) {
    if (capacityRecoveryThreads.get(threadId) === entry && entry.state === "claimedBySwitch") {
      entry.state = "waiting";
      entry.retryAt = Math.max(entry.retryAt, Date.now());
      armCapacityRecoveryTimer(threadId, entry);
    }
    removeCapacityRecoveryFromRequest(request, threadId);
  }
}

function clearCapacityRecoveryThread(threadId, options = {}) {
  if (typeof threadId !== "string" || threadId.length === 0) {
    return;
  }
  const entry = capacityRecoveryThreads.get(threadId);
  if (!entry) {
    return;
  }
  if (!options.force) {
    if (options.workGeneration !== undefined && entry.workGeneration !== options.workGeneration) {
      return;
    }
    if (options.turnId) {
      if (!entry.sourceTurnId || entry.sourceTurnId !== options.turnId) {
        return;
      }
      // A terminal notification may follow the capacity error notification for
      // the same turn. Keep the original randomized deadline in that case.
      if (entry.state === "waiting") {
        return;
      }
    }
  }
  if (entry.timer) {
    clearTimeout(entry.timer);
  }
  capacityRecoveryThreads.delete(threadId);
  for (const request of [pendingSwitch, activeSwitchRequest]) {
    if (request?.capacityRecoveryEntries.get(threadId) === entry) {
      removeCapacityRecoveryFromRequest(request, threadId);
    }
  }
}

function scheduleCapacityRecovery(threadId, options = {}) {
  if (typeof threadId !== "string" || threadId.length === 0 || childExited) {
    return;
  }
  if (isRuntimeThreadExcluded(threadId)) {
    clearCapacityRecoveryThread(threadId, { force: true });
    return;
  }
  const workGeneration = options.workGeneration ?? ensureWorkGeneration(threadId);
  if (workGeneration === undefined || latestWorkGenerations.get(threadId) !== workGeneration) {
    return;
  }
  const sourceTurnId = typeof options.sourceTurnId === "string" ? options.sourceTurnId : undefined;
  const existing = capacityRecoveryThreads.get(threadId);
  const sameWaitingFailure =
    existing &&
    existing.state === "waiting" &&
    existing.workGeneration === workGeneration &&
    (existing.sourceTurnId === sourceTurnId || !existing.sourceTurnId || !sourceTurnId);
  if (sameWaitingFailure) {
    if (!existing.sourceTurnId && sourceTurnId) {
      existing.sourceTurnId = sourceTurnId;
    }
    return;
  }

  if (existing) {
    if (existing.timer) {
      clearTimeout(existing.timer);
    }
    capacityRecoveryThreads.delete(threadId);
    for (const request of [pendingSwitch, activeSwitchRequest]) {
      if (request?.capacityRecoveryEntries.get(threadId) === existing) {
        removeCapacityRecoveryFromRequest(request, threadId);
      }
    }
  }

  const entry = {
    timer: undefined,
    retryAt: Date.now() + readCapacityRecoveryDelayMs(),
    generation: `${process.pid}:${++internalSequence}`,
    workGeneration,
    sourceTurnId,
    state: "waiting"
  };
  capacityRecoveryThreads.set(threadId, entry);
  while (capacityRecoveryThreads.size > MAX_CAPACITY_RECOVERY_THREADS) {
    const oldestThreadId = capacityRecoveryThreads.keys().next().value;
    if (oldestThreadId === undefined) {
      break;
    }
    clearCapacityRecoveryThread(oldestThreadId, { force: true });
  }
  armCapacityRecoveryTimer(threadId, entry);
}

function armCapacityRecoveryTimer(threadId, entry) {
  if (entry.timer) {
    clearTimeout(entry.timer);
  }
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    if (capacityRecoveryThreads.get(threadId) !== entry || entry.state !== "waiting") {
      return;
    }
    void runCapacityRecoveryTurn(threadId, entry);
  }, Math.max(0, entry.retryAt - Date.now()));
}

async function runCapacityRecoveryTurn(threadId, entry) {
  if (capacityRecoveryThreads.get(threadId) !== entry || entry.state !== "waiting") {
    return;
  }
  try {
    if (await isSubagentThread(threadId)) {
      clearCapacityRecoveryThread(threadId, { force: true });
      return;
    }

    // Keep the entry in `waiting` until Manager has had a chance to claim it
    // as part of the same account-switch transaction. Claiming only accepts
    // waiting entries; marking it running before this request recreates the
    // old race where the recovery Continue won before the account switch.
    const previousSwitchGeneration = capacityRecoverySwitchGenerations.get(threadId);
    if (previousSwitchGeneration !== entry.workGeneration) {
      try {
        const result = await sendControlRequest("runtime/capacity-recovery", {
          threadId,
          ...(entry.workGeneration !== undefined ? { workGeneration: entry.workGeneration } : {}),
          ...(getActiveManagedLocalAccountId()
            ? { localAccountId: getActiveManagedLocalAccountId() }
            : {})
        });
        if (result && result.switched === true) {
          rememberCapacityRecoverySwitchGeneration(threadId, entry.workGeneration);
          if (capacityRecoveryThreads.get(threadId) === entry) {
            clearCapacityRecoveryThread(threadId, { force: true });
          }
          return;
        }
        if (capacityRecoveryThreads.get(threadId) !== entry || entry.state !== "waiting") {
          // A successful or in-flight switch claimed this entry. Its
          // transaction owns the continuation on the replacement account.
          return;
        }
      } catch (error) {
        safeLog(`failed to notify Manager before model-capacity recovery: ${safeErrorMessage(error)}`);
        if (capacityRecoveryThreads.get(threadId) !== entry || entry.state !== "waiting") {
          return;
        }
      }
    }

    if (capacityRecoveryThreads.get(threadId) !== entry || entry.state !== "waiting") {
      return;
    }
    entry.state = "running";
    await startRecoveryTurn(threadId, {
      workGeneration: entry.workGeneration,
      recoveryKind: "model-capacity"
    });
    if (capacityRecoveryThreads.get(threadId) === entry) {
      clearCapacityRecoveryThread(threadId, { force: true });
    }
  } catch (error) {
    if (capacityRecoveryThreads.get(threadId) === entry) {
      clearCapacityRecoveryThread(threadId, { force: true });
    }
    safeLog(`failed to continue a model-capacity thread: ${safeErrorMessage(error)}`);
  }
}

function rememberCapacityRecoverySwitchGeneration(threadId, workGeneration) {
  if (typeof threadId !== "string" || threadId.length === 0) {
    return;
  }
  capacityRecoverySwitchGenerations.delete(threadId);
  capacityRecoverySwitchGenerations.set(threadId, workGeneration);
  while (capacityRecoverySwitchGenerations.size > MAX_CAPACITY_RECOVERY_THREADS) {
    const oldestThreadId = capacityRecoverySwitchGenerations.keys().next().value;
    if (oldestThreadId === undefined) {
      break;
    }
    capacityRecoverySwitchGenerations.delete(oldestThreadId);
  }
}

function observeRecoveryTurnFailure(pending, error) {
  const threadId = pending.threadId;
  if (typeof threadId !== "string" || threadId.length === 0) {
    return;
  }
  if (isAuthTokenRevokedError(error)) {
    captureAuthTokenRevokedThread(threadId);
    return;
  }
  if (isUsageLimitExceededError(error)) {
    clearCapacityRecoveryThread(threadId, { force: true });
    captureUsageLimitedThread(threadId, { terminal: true });
    return;
  }
  if (isModelCapacityError(error)) {
    scheduleCapacityRecovery(threadId, {
      workGeneration: pending.workGeneration
    });
    return;
  }
  clearCapacityRecoveryThread(threadId, {
    workGeneration: pending.workGeneration,
    force: true
  });
}

function clearAllCapacityRecoveryThreads() {
  for (const entry of capacityRecoveryThreads.values()) {
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
  }
  capacityRecoveryThreads.clear();
  capacityRecoverySwitchGenerations.clear();
}

function rememberTerminalTurnId(turnId) {
  turnAvailability.delete(turnId);
  terminalTurnIds.delete(turnId);
  terminalTurnIds.add(turnId);
  while (terminalTurnIds.size > MAX_TERMINAL_TURN_IDS) {
    const oldestTurnId = terminalTurnIds.values().next().value;
    if (oldestTurnId === undefined) {
      break;
    }
    terminalTurnIds.delete(oldestTurnId);
  }
}

function rememberRecentUsageLimitedThread(threadId) {
  if (!recentUsageLimitedThreads.has(threadId)) {
    observedUsageLimitFailures += 1;
  }
  recentUsageLimitedThreads.delete(threadId);
  recentUsageLimitedThreads.set(threadId, Date.now());
  pruneRecentUsageLimitedThreads();
}

function captureUsageLimitedThread(threadId, options = {}) {
  if (!usageLimitObservationEnabled || typeof threadId !== "string" || threadId.length === 0) {
    return;
  }
  if (isRuntimeThreadExcluded(threadId)) {
    clearRecentUsageLimitedThread(threadId);
    return;
  }
  rememberRecentUsageLimitedThread(threadId);
  observeUsageLimitExhaustionUsageLimited(threadId, options.terminal === true);
  const request = pendingSwitch;
  if (request?.params.recoverRecentUsageLimitedTurns !== true) {
    return;
  }
  request.recentUsageLimitedThreadIds.add(threadId);
  if (request.pausedGoalThreadIds.has(threadId)) {
    request.recentUsageLimitedGoalThreadIds.add(threadId);
    request.recoveryThreadIds.delete(threadId);
  } else if (request.goalsPrepared) {
    request.recoveryThreadIds.add(threadId);
  }
}

function captureAuthTokenRevokedThread(threadId, turnId) {
  if (typeof threadId !== "string" || threadId.length === 0 || childExited) {
    return;
  }
  const activeLocalAccountId = getActiveManagedLocalAccountId();
  if (!activeLocalAccountId) {
    return;
  }
  const workGeneration = readWorkGeneration(threadId, turnId) ?? ensureWorkGeneration(threadId);
  const existing = recentAuthTokenRevokedThreads.get(threadId);
  const sameGeneration =
    existing &&
    existing.workGeneration === workGeneration &&
    existing.localAccountId === activeLocalAccountId;
  if (sameGeneration) {
    if (!existing.turnId && typeof turnId === "string") {
      existing.turnId = turnId;
    }
  } else {
    if (existing?.retryTimer) {
      clearTimeout(existing.retryTimer);
    }
    recentAuthTokenRevokedThreads.delete(threadId);
    recentAuthTokenRevokedThreads.set(threadId, {
      recordedAt: Date.now(),
      workGeneration,
      turnId: typeof turnId === "string" ? turnId : undefined,
      localAccountId: activeLocalAccountId,
      notificationInFlight: false,
      retryTimer: undefined
    });
    pruneRecentAuthTokenRevokedThreads();
  }

  const request = pendingSwitch;
  if (request?.params.recoverRecentAuthRevokedTurns === true) {
    request.recentAuthTokenRevokedThreadIds.add(threadId);
    if (request.pausedGoalThreadIds.has(threadId)) {
      request.recentAuthTokenRevokedGoalThreadIds.add(threadId);
      request.recoveryThreadIds.delete(threadId);
    } else if (request.goalsPrepared) {
      request.recoveryThreadIds.add(threadId);
    }
  }

  const entry = recentAuthTokenRevokedThreads.get(threadId);
  if (entry && !entry.notificationInFlight && !entry.retryTimer) {
    void notifyAuthTokenRevokedThread(threadId);
  }
}

async function notifyAuthTokenRevokedThread(threadId) {
  const entry = recentAuthTokenRevokedThreads.get(threadId);
  if (!entry || entry.notificationInFlight || childExited) {
    return;
  }
  if (entry.localAccountId !== getActiveManagedLocalAccountId()) {
    clearAuthTokenRevokedThread(threadId);
    return;
  }
  entry.notificationInFlight = true;
  let retry = true;
  try {
    const result = await sendControlRequest("runtime/auth-revoked", {
      threadId,
      ...(entry.turnId ? { turnId: entry.turnId } : {}),
      localAccountId: entry.localAccountId
    });
    retry = result?.handled !== true || recentAuthTokenRevokedThreads.get(threadId) === entry;
  } catch (error) {
    safeLog("failed to notify Manager about a revoked OAuth token: " + safeErrorMessage(error));
  } finally {
    if (recentAuthTokenRevokedThreads.get(threadId) !== entry) {
      return;
    }
    entry.notificationInFlight = false;
    if (retry) {
      scheduleAuthTokenRevokedRetry(threadId, entry);
    }
  }
}

function scheduleAuthTokenRevokedRetry(threadId, entry) {
  if (
    recentAuthTokenRevokedThreads.get(threadId) !== entry ||
    entry.retryTimer ||
    childExited
  ) {
    return;
  }
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = undefined;
    void notifyAuthTokenRevokedThread(threadId);
  }, AUTH_TOKEN_REVOKED_RETRY_DELAY_MS);
  entry.retryTimer.unref?.();
}

function getRecentAuthTokenRevokedThreadIds() {
  pruneRecentAuthTokenRevokedThreads();
  return new Set(recentAuthTokenRevokedThreads.keys());
}

function getActiveManagedLocalAccountId() {
  return (
    activeManagedAccount?.localAccountId ||
    usageAttributionAccount?.localAccountId ||
    runtimeOAuthIdentity?.localAccountId
  );
}

function clearAuthTokenRevokedThread(threadId) {
  if (typeof threadId !== "string" || threadId.length === 0) {
    return;
  }
  const entry = recentAuthTokenRevokedThreads.get(threadId);
  if (entry?.retryTimer) {
    clearTimeout(entry.retryTimer);
  }
  recentAuthTokenRevokedThreads.delete(threadId);
  for (const request of [pendingSwitch, activeSwitchRequest]) {
    request?.recentAuthTokenRevokedThreadIds.delete(threadId);
    request?.recentAuthTokenRevokedGoalThreadIds.delete(threadId);
    request?.recoveryThreadIds.delete(threadId);
  }
}

function pruneRecentAuthTokenRevokedThreads() {
  const cutoff = Date.now() - AUTH_TOKEN_REVOKED_THREAD_TTL_MS;
  for (const [threadId, entry] of recentAuthTokenRevokedThreads) {
    if (entry.recordedAt >= cutoff && recentAuthTokenRevokedThreads.size <= MAX_RECENT_AUTH_TOKEN_REVOKED_THREADS) {
      break;
    }
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
    }
    recentAuthTokenRevokedThreads.delete(threadId);
  }
}

function clearAllAuthTokenRevokedThreads() {
  for (const entry of recentAuthTokenRevokedThreads.values()) {
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
    }
  }
  recentAuthTokenRevokedThreads.clear();
}

function configureUsageLimitObservation(params) {
  if (!params || typeof params.enabled !== "boolean") {
    throw new Error("Invalid usage-limit observation configuration");
  }
  usageLimitObservationEnabled = params.enabled;
  // Existing transactions already own their recovery snapshot and are allowed
  // to finish. Clearing only global observation state prevents a later toggle
  // from replaying an old exhaustion batch or journal.
  recentUsageLimitedThreads.clear();
  observedUsageLimitFailures = 0;
  resetUsageLimitExhaustionObservation();
  return { enabled: usageLimitObservationEnabled };
}

function resetUsageLimitObservation() {
  recentUsageLimitedThreads.clear();
  observedUsageLimitFailures = 0;
  resetUsageLimitExhaustionObservation();
  return { reset: true };
}

/**
 * Start or advance the bounded "all active conversations exhausted" batch.
 *
 * This state is intentionally separate from recentUsageLimitedThreads. The
 * latter is the recovery journal used by every account switch; this batch only
 * answers whether the threshold=0 scheduler may request one. Keeping them
 * separate means a normal quota-band switch can still recover a turn whose
 * quota refresh arrived slightly after the turn stopped.
 */
function observeUsageLimitExhaustionUsageLimited(threadId, terminal) {
  if (typeof threadId !== "string" || threadId.length === 0) {
    return;
  }
  if (isRuntimeThreadExcluded(threadId)) {
    clearRecentUsageLimitedThread(threadId);
    if (usageLimitExhaustionBatch?.threadIds.has(threadId)) {
      suppressUsageLimitExhaustionObservation();
    }
    return;
  }

  let batch = usageLimitExhaustionBatch;
  if (!batch) {
    if (usageLimitExhaustionObservationSuppressed) {
      return;
    }
    // We deliberately fail closed if the runtime cannot identify every active
    // conversation. An anonymous turn must never be treated as exhausted by
    // inference, because it could still be productive work on the old account.
    if (!canTrackUsageLimitExhaustionBatch()) {
      suppressUsageLimitExhaustionObservation();
      return;
    }
    const threadIds = getQuotaTrackedActiveThreadIds();
    threadIds.add(threadId);
    const observedAt = Date.now();
    batch = {
      threadIds,
      usageLimitedThreadIds: new Set(),
      terminalThreadIds: new Set(),
      deadlineAt: observedAt + USAGE_LIMIT_EXHAUSTION_MAX_WAIT_MS,
      ready: false,
      id: 0
    };
    usageLimitExhaustionBatch = batch;
  }

  // A thread outside the original snapshot can only mean that newer work
  // raced with the observation. Do not merge it into an old decision.
  if (!batch.threadIds.has(threadId)) {
    suppressUsageLimitExhaustionObservation();
    return;
  }

  batch.usageLimitedThreadIds.add(threadId);
  if (terminal) {
    batch.terminalThreadIds.add(threadId);
  }
  maybeFinalizeUsageLimitExhaustionBatch();
}

function observeUsageLimitExhaustionTerminal(threadId, status, reportedUsageLimit) {
  const batch = usageLimitExhaustionBatch;
  if (!batch || typeof threadId !== "string" || threadId.length === 0 || !batch.threadIds.has(threadId)) {
    return;
  }

  if (isRuntimeThreadExcluded(threadId)) {
    suppressUsageLimitExhaustionObservation();
    return;
  }

  // A normally completed or manually interrupted peer proves that this was not
  // an all-conversations quota exhaustion. Keep the recovery journal intact,
  // but cancel only this scheduling decision.
  if (status === "completed" || status === "interrupted") {
    suppressUsageLimitExhaustionObservation();
    return;
  }

  const usageLimited = reportedUsageLimit || batch.usageLimitedThreadIds.has(threadId);
  if (!usageLimited) {
    suppressUsageLimitExhaustionObservation();
    return;
  }

  batch.usageLimitedThreadIds.add(threadId);
  batch.terminalThreadIds.add(threadId);
  maybeFinalizeUsageLimitExhaustionBatch();
}

function canTrackUsageLimitExhaustionBatch() {
  if (anonymousActiveTurnCount > 0) {
    return false;
  }
  return [...submittedTurnStarts.values(), ...activeTurns.values()].every(
    (threadId) => typeof threadId === "string" && threadId.length > 0
  );
}

function maybeFinalizeUsageLimitExhaustionBatch() {
  const batch = usageLimitExhaustionBatch;
  if (!batch || batch.ready) {
    return;
  }

  // This is intentionally checked before active-turn completion. At six hours
  // the quota exhaustion has waited long enough; the configured ordinary-turn
  // policy now decides whether to defer, interrupt, or continue remaining work.
  if (Date.now() >= batch.deadlineAt) {
    markUsageLimitExhaustionBatchReady(batch);
    return;
  }

  if (getQuotaTrackedActiveTurnCount() > 0) {
    return;
  }

  if (
    batch.terminalThreadIds.size === batch.threadIds.size &&
    batch.usageLimitedThreadIds.size === batch.threadIds.size
  ) {
    markUsageLimitExhaustionBatchReady(batch);
    return;
  }

  // Turn tracking reached an idle state without a terminal quota-exhaustion
  // result for every originally active conversation. Treat that ambiguity as a
  // safe cancellation instead of switching on an incomplete observation.
  suppressUsageLimitExhaustionObservation();
}

function markUsageLimitExhaustionBatchReady(batch) {
  if (usageLimitExhaustionBatch !== batch || batch.ready) {
    return;
  }
  batch.ready = true;
  batch.readyAt = Date.now();
  readyUsageLimitExhaustionBatchId += 1;
  batch.id = readyUsageLimitExhaustionBatchId;
}

function clearUsageLimitExhaustionBatch() {
  usageLimitExhaustionBatch = undefined;
}

function suppressUsageLimitExhaustionObservation() {
  clearUsageLimitExhaustionBatch();
  // Do not let a delayed terminal notification from the just-canceled batch
  // recreate a smaller one. The next user work start establishes a fresh
  // observation scope, while the independent recovery journal stays intact.
  usageLimitExhaustionObservationSuppressed = true;
}

function resetUsageLimitExhaustionObservation() {
  clearUsageLimitExhaustionBatch();
  usageLimitExhaustionObservationSuppressed = false;
}

function getRecentUsageLimitedThreadIds() {
  pruneRecentUsageLimitedThreads();
  return new Set(recentUsageLimitedThreads.keys());
}

function getRecoverableRecentUsageLimitedThreadIds() {
  expireStaleUsageLimitExhaustionBatch();
  pruneRecentUsageLimitedThreads();
  const exhaustionBatch = usageLimitExhaustionBatch;
  if (exhaustionBatch?.ready) {
    // A ready batch is the current exhaustion decision. Recover only the
    // threads captured by that batch; never merge unrelated journal entries.
    return new Set(exhaustionBatch.usageLimitedThreadIds);
  }

  const cutoff = Date.now() - RECENT_USAGE_LIMITED_RECOVERY_MAX_AGE_MS;
  let newest;
  for (const [threadId, recordedAt] of recentUsageLimitedThreads) {
    if (isRuntimeThreadExcluded(threadId)) {
      recentUsageLimitedThreads.delete(threadId);
      continue;
    }
    if (recordedAt < cutoff) {
      continue;
    }
    if (!newest || recordedAt > newest.recordedAt) {
      newest = { threadId, recordedAt };
    }
  }
  return newest ? new Set([newest.threadId]) : new Set();
}

function expireStaleUsageLimitExhaustionBatch() {
  const batch = usageLimitExhaustionBatch;
  if (!batch?.ready) {
    return;
  }
  if (typeof batch.readyAt !== "number" || Date.now() - batch.readyAt > RECENT_USAGE_LIMITED_RECOVERY_MAX_AGE_MS) {
    safeLog("discarding stale usage-limit exhaustion batch without replaying its threads");
    suppressUsageLimitExhaustionObservation();
  }
}

function clearRecentUsageLimitedThread(threadId) {
  if (typeof threadId !== "string" || threadId.length === 0) {
    return;
  }
  recentUsageLimitedThreads.delete(threadId);
  if (pendingSwitch) {
    pendingSwitch.recentUsageLimitedThreadIds.delete(threadId);
    pendingSwitch.recentUsageLimitedGoalThreadIds.delete(threadId);
    pendingSwitch.recoveryThreadIds.delete(threadId);
  }
}

function pruneRecentUsageLimitedThreads() {
  const cutoff = Date.now() - RECENT_USAGE_LIMITED_THREAD_TTL_MS;
  const protectedThreadIds = usageLimitExhaustionBatch?.usageLimitedThreadIds;
  for (const [threadId, recordedAt] of recentUsageLimitedThreads) {
    if (recordedAt >= cutoff && recentUsageLimitedThreads.size <= MAX_RECENT_USAGE_LIMITED_THREADS) {
      break;
    }
    // A ready six-hour batch may be selected just as the journal reaches its
    // normal TTL. Preserve its known exhausted threads until that one switch
    // either commits, is canceled by new work, or the runtime exits.
    if (protectedThreadIds?.has(threadId)) {
      continue;
    }
    recentUsageLimitedThreads.delete(threadId);
  }
}

function isAlreadyInactiveTurnError(error) {
  const message = safeErrorMessage(error).trim().toLowerCase();
  return message.includes("no active turn to interrupt") || message.includes("turn is not active");
}

function isThreadNotFoundError(error) {
  return safeErrorMessage(error).trim().toLowerCase().includes("thread not found");
}

function readReplacementActiveTurnId(error) {
  const message = safeErrorMessage(error).trim();
  const match = /expected active turn id\s+[^\s,]+\s+but found\s+([^\s,]+)/i.exec(message);
  return match?.[1];
}

function readTurnId(value) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  if (typeof value.turnId === "string" && value.turnId.length > 0) {
    return value.turnId;
  }
  const turn = value.turn;
  return turn && typeof turn === "object" && typeof turn.id === "string" ? turn.id : undefined;
}

function readThread(value) {
  return value && typeof value === "object" && value.thread && typeof value.thread === "object"
    ? value.thread
    : undefined;
}

function isSubagentThreadSource(value) {
  return (
    value === "subagent" ||
    (value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "subagent"))
  );
}

function readThreadId(value) {
  return value && typeof value === "object" && typeof value.threadId === "string" ? value.threadId : undefined;
}

function readTurnStatus(value) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const turn = value.turn;
  return turn && typeof turn === "object" && typeof turn.status === "string" ? turn.status : undefined;
}

function isUsageLimitExceededTurn(value) {
  if (!value || typeof value !== "object") {
    return false;
  }
  const turn = value.turn;
  if (!turn || typeof turn !== "object") {
    return false;
  }
  if (isUsageLimitExceededError(turn.error)) {
    return true;
  }
  return Array.isArray(turn.items) && turn.items.some((item) => isUsageLimitExceededError(item));
}

function isAuthTokenRevokedTurn(value) {
  if (!value || typeof value !== "object") {
    return false;
  }
  const turn = value.turn;
  if (!turn || typeof turn !== "object") {
    return false;
  }
  if (isAuthTokenRevokedError(turn.error)) {
    return true;
  }
  return Array.isArray(turn.items) && turn.items.some((item) => isAuthTokenRevokedError(item));
}

function isModelCapacityTurn(value) {
  if (!value || typeof value !== "object") {
    return false;
  }
  const turn = value.turn;
  if (!turn || typeof turn !== "object") {
    return false;
  }
  if (isModelCapacityError(turn.error)) {
    return true;
  }
  return Array.isArray(turn.items) && turn.items.some((item) => isModelCapacityError(item));
}

function isUsageLimitExceededError(value) {
  if (!value || typeof value !== "object") {
    return false;
  }
  const message = typeof value.message === "string" ? value.message.trim().toLowerCase().replace(/[’‘]/gu, "'") : "";
  return (
    value.codexErrorInfo === "usageLimitExceeded" ||
    value.codex_error_info === "usageLimitExceeded" ||
    value.errorInfo === "usageLimitExceeded" ||
    value.error_info === "usageLimitExceeded" ||
    message.includes("you've hit your usage limit") ||
    message.includes("you have hit your usage limit") ||
    message.includes("usage limit exceeded") ||
    message.includes("usage limit reached") ||
    isUsageLimitExceededError(value.data) ||
    isUsageLimitExceededError(value.error)
  );
}

function isAuthTokenRevokedError(value) {
  if (typeof value === "string") {
    return isExplicitAuthRevocationMessage(value);
  }
  if (!value || typeof value !== "object") {
    return false;
  }
  const codeCandidates = [
    value.code,
    value.errorCode,
    value.authErrorCode,
    value.auth_error_code,
    value.authError && value.authError.code,
    value.data && value.data.code,
    value.data && value.data.errorCode,
    value.data && value.data.authErrorCode,
    value.error && value.error.code,
    value.error && value.error.errorCode
  ];
  if (codeCandidates.some((code) => typeof code === "string" && code.trim().toLowerCase() === "token_revoked")) {
    return true;
  }
  const message = [
    value.message,
    value.detail,
    value.errorMessage,
    value.data && value.data.message,
    value.error && value.error.message
  ]
    .filter((part) => typeof part === "string")
    .join(" ");
  return isExplicitAuthRevocationMessage(message);
}

function isExplicitAuthRevocationMessage(message) {
  // Do not broaden terminal auth recovery to arbitrary 401 or quota errors.
  return /(?:token[_ -]?revoked|invalidated\s+oauth\s+token|your access token could not be refreshed because your refresh token was revoked)/iu.test(message);
}

function isModelCapacityError(value) {
  if (!value || typeof value !== "object") {
    return false;
  }
  if (isUsageLimitExceededError(value)) {
    return false;
  }
  const message = typeof value.message === "string" ? value.message.trim() : "";
  return (
    value.codexErrorInfo === "server_overloaded" ||
    value.codex_error_info === "server_overloaded" ||
    value.errorInfo === "server_overloaded" ||
    value.error_info === "server_overloaded" ||
    message === "Selected model is at capacity. Please try a different model." ||
    isModelCapacityError(value.data) ||
    isModelCapacityError(value.error)
  );
}

function readGoal(value) {
  return value && typeof value === "object" && value.goal && typeof value.goal === "object" ? value.goal : undefined;
}

function parseJson(line) {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function safeRpcError(error) {
  if (error && typeof error.message === "string") {
    return error.message;
  }
  return "Codex app-server request failed";
}

function safeErrorMessage(error) {
  return error instanceof Error ? error.message : String(error || "Unknown error");
}

function normalizeEmail(value) {
  return String(value).trim().toLowerCase();
}

function buildRealCliArgs(args) {
  if (!forceHttpTransport) {
    return args;
  }
  const appServerIndex = args.indexOf("app-server");
  if (appServerIndex < 0) {
    return args;
  }
  if (gatewayConfig) {
    if (!gatewayAdapter) {
      failStartup("The Gateway adapter was not initialized");
    }
    const providerConfig = buildGatewayProviderConfig(SEAMLESS_HTTP_PROVIDER_ID);
    const legacyProviderConfig = buildGatewayProviderConfig(LEGACY_GATEWAY_PROVIDER_ID);
    return [
      ...args.slice(0, appServerIndex + 1),
      "-c",
      // Keep the same local provider identity used by the ChatGPT HTTP
      // transport.  Threads are local app-server records keyed by provider;
      // changing only the transport endpoint must not split their history.
      `model_provider="${SEAMLESS_HTTP_PROVIDER_ID}"`,
      "-c",
      `model=${tomlString(gatewayConfig.model)}`,
      "-c",
      providerConfig,
      "-c",
      legacyProviderConfig,
      ...args.slice(appServerIndex + 1)
    ];
  }
  return [
    ...args.slice(0, appServerIndex + 1),
    "-c",
    `model_provider="${SEAMLESS_HTTP_PROVIDER_ID}"`,
    "-c",
    SEAMLESS_HTTP_PROVIDER_CONFIG,
    "-c",
    LEGACY_GATEWAY_PROVIDER_CONFIG,
    ...args.slice(appServerIndex + 1)
  ];
}

function buildGatewayProviderConfig(providerId) {
  if (gatewayConfig.autoFallbackToChatGpt) {
    return (
      `model_providers.${providerId}={ name="OpenAI", ` +
      `base_url=${tomlString(gatewayAdapter.baseUrl)}, wire_api="responses", ` +
      "requires_openai_auth=true, supports_websockets=false }"
    );
  }
  return (
    `model_providers.${providerId}={ name=${tomlString(gatewayConfig.displayName)}, ` +
    `base_url=${tomlString(gatewayAdapter.baseUrl)}, env_key="${GATEWAY_ADAPTER_ENV_KEY}", ` +
    'wire_api="responses", requires_openai_auth=false, supports_websockets=false }'
  );
}

/**
 * The child Codex app-server may inherit an outbound HTTP proxy. Its per-run
 * Gateway adapter is always a local `127.0.0.1` service, so sending that
 * random loopback port through the proxy makes the adapter unreachable before
 * it can record a diagnostic. Preserve all user proxy routing and add only
 * the standard loopback hosts to both spellings of NO_PROXY for this child.
 */
function configureGatewayLoopbackProxyBypass(environment) {
  const entries = [environment.NO_PROXY, environment.no_proxy]
    .filter((value) => typeof value === "string")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  const known = new Set(entries.map((value) => value.toLowerCase()));
  for (const host of ["127.0.0.1", "localhost", "::1"]) {
    if (!known.has(host)) {
      entries.push(host);
      known.add(host);
    }
  }
  const value = entries.join(",");
  environment.NO_PROXY = value;
  environment.no_proxy = value;
}

function resolveGatewayConfig(config) {
  const gateway = config && config.gateway;
  if (gateway === undefined || gateway === null) {
    return undefined;
  }
  if (!gateway || typeof gateway !== "object" || Array.isArray(gateway)) {
    failStartup("The Gateway runtime configuration is invalid");
  }
  const displayName = readBoundedString(gateway.displayName, 128);
  const baseUrl = readBoundedString(gateway.baseUrl, 2_048);
  const model = readBoundedString(gateway.model, 160);
  if (!displayName || !baseUrl || !model) {
    failStartup("The Gateway runtime configuration is invalid");
  }
  if (gateway.autoFallbackToChatGpt !== undefined && typeof gateway.autoFallbackToChatGpt !== "boolean") {
    failStartup("The Gateway automatic fallback setting is invalid");
  }
  if (gateway.active !== undefined && typeof gateway.active !== "boolean") {
    failStartup("The Gateway active route setting is invalid");
  }

  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    failStartup("The Gateway base URL is invalid");
  }
  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname.replace(/\/+$/u, "") !== "/v1"
  ) {
    failStartup("The Gateway base URL must end with /v1");
  }
  parsed.pathname = "/v1";
  return {
    displayName,
    baseUrl: parsed.toString().replace(/\/$/u, ""),
    model,
    autoFallbackToChatGpt: gateway.autoFallbackToChatGpt === true,
    active: gateway.active !== false
  };
}

function startGatewayAdapter(config) {
  return new Promise((resolve, reject) => {
    const token = randomBytes(32).toString("base64url");
    const adapter = {
      token,
      config,
      apiKey: undefined,
      chatgptAccessToken: undefined,
      route: config.active === false ? "chatgpt" : "gateway",
      modelListRouteVersion: 0,
      quotaExhausted: false,
      quotaExhaustionCount: 0,
      lastQuotaExhaustionAt: undefined,
      instanceId: randomUUID(),
      startedAt: Date.now(),
      requestCount: 0,
      successfulRequestCount: 0,
      failedRequestCount: 0,
      lastRequestAt: undefined,
      lastFailureAt: undefined,
      lastFailureOrigin: undefined,
      lastFailureStatusCode: undefined,
      lastFailureTransportCode: undefined,
      lastFailureRequestMethod: undefined,
      lastFailureRequestPath: undefined,
      lastFailureContentLength: undefined,
      lastFailureTransferEncoding: undefined,
      lastUpstreamStatusCode: undefined,
      usageDay: localGatewayUsageDay(),
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      credentialWaiters: new Set(),
      chatgptCredentialWaiters: new Set(),
      server: undefined,
      baseUrl: undefined
    };
    const server = http.createServer((request, response) => {
      void handleGatewayRequest(adapter, request, response).catch(() => {
        // The adapter only exposes a fixed request shape. Do not surface an
        // arbitrary Node error here because it could contain request details.
        safeLog("Gateway request handler failed");
        if (!response.headersSent && !response.destroyed) {
          writeGatewayError(response, 502, "The local Gateway request failed");
        } else if (!response.destroyed) {
          response.destroy();
        }
      });
    });
    adapter.server = server;
    const failStart = (error) => {
      server.close();
      reject(error);
    };
    server.once("error", failStart);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", failStart);
      server.on("error", (error) => {
        safeLog(`Gateway adapter failed: ${safeErrorMessage(error)}`);
      });
      const address = server.address();
      if (!address || typeof address === "string" || !Number.isInteger(address.port) || address.port <= 0) {
        failStart(new Error("The Gateway adapter did not receive a loopback port"));
        return;
      }
      adapter.baseUrl = `http://127.0.0.1:${address.port}/v1`;
      safeLog("Gateway adapter ready");
      resolve(adapter);
    });
  });
}

function configureGatewayAdapter(params) {
  if (!gatewayAdapter || !gatewayConfig) {
    throw new Error("The Gateway adapter is not active");
  }
  const apiKey = params && typeof params.apiKey === "string" ? params.apiKey.trim() : "";
  if (!apiKey || apiKey.length > MAX_GATEWAY_API_KEY_LENGTH) {
    throw new Error("The Gateway credential is invalid");
  }
  const becameReady = !gatewayAdapter.apiKey;
  const modelListCredentialChanged = gatewayAdapter.apiKey !== apiKey;
  gatewayAdapter.apiKey = apiKey;
  if (modelListCredentialChanged) {
    gatewayAdapter.modelListRouteVersion += 1;
  }
  releaseGatewayCredentialWaiters(gatewayAdapter);
  if (becameReady) {
    safeLog("Gateway credential configured");
  }
  return getGatewayAdapterStatus();
}

function activateGatewayAdapter() {
  if (!gatewayAdapter || !gatewayConfig) {
    throw new Error("The Gateway relay is unavailable");
  }
  finishAllRuntimeTurnActivities();
  if (!gatewayAdapter.apiKey) {
    throw new Error("The Gateway credential is not ready");
  }
  usageAttributionAccount = undefined;
  usageAttributionFailureReason = "gateway_route_active";
  if (gatewayAdapter.route !== "gateway") {
    gatewayAdapter.route = "gateway";
    gatewayAdapter.modelListRouteVersion += 1;
  }
  gatewayAdapter.quotaExhausted = false;
  return getGatewayAdapterStatus();
}

function activateChatGptGatewayRoute(accessToken) {
  if (!gatewayAdapter || !gatewayConfig) {
    throw new Error("The Gateway relay is unavailable");
  }
  finishAllRuntimeTurnActivities();
  let modelListRouteChanged = false;
  if (accessToken !== undefined) {
    if (typeof accessToken !== "string" || !accessToken.trim() || accessToken.length > 16_384) {
      throw new Error("The ChatGPT route credential is invalid");
    }
    modelListRouteChanged = gatewayAdapter.chatgptAccessToken !== accessToken;
    gatewayAdapter.chatgptAccessToken = accessToken;
  }
  if (gatewayAdapter.route !== "chatgpt") {
    gatewayAdapter.route = "chatgpt";
    modelListRouteChanged = true;
  }
  if (modelListRouteChanged) {
    gatewayAdapter.modelListRouteVersion += 1;
  }
  if (gatewayAdapter.chatgptAccessToken) {
    releaseChatGptCredentialWaiters(gatewayAdapter);
  }
  usageAttributionAccount = undefined;
  usageAttributionFailureReason = "not_activated";
}

function restoreGatewayRoute() {
  if (!gatewayAdapter || !gatewayConfig) {
    throw new Error("The Gateway relay is unavailable");
  }
  finishAllRuntimeTurnActivities();
  usageAttributionAccount = undefined;
  usageAttributionFailureReason = "gateway_route_active";
  if (gatewayAdapter.route !== "gateway") {
    gatewayAdapter.route = "gateway";
    gatewayAdapter.modelListRouteVersion += 1;
  }
}

function getGatewayAdapterStatus() {
  if (!gatewayAdapter || !gatewayConfig) {
    return {
      active: false,
      ready: false,
      requestCount: 0,
      successfulRequestCount: 0,
      failedRequestCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0
    };
  }
  ensureGatewayUsageDay(gatewayAdapter);
  return {
    active: gatewayAdapter.route === "gateway",
    ready:
      gatewayAdapter.route === "chatgpt" ||
      (typeof gatewayAdapter.apiKey === "string" && gatewayAdapter.apiKey.length > 0),
    route: gatewayAdapter.route,
    autoFallbackToChatGpt: gatewayConfig.autoFallbackToChatGpt,
    quotaExhaustionCount: gatewayAdapter.quotaExhaustionCount,
    lastQuotaExhaustionAt: gatewayAdapter.lastQuotaExhaustionAt,
    instanceId: gatewayAdapter.instanceId,
    startedAt: gatewayAdapter.startedAt,
    requestCount: gatewayAdapter.requestCount,
    successfulRequestCount: gatewayAdapter.successfulRequestCount,
    failedRequestCount: gatewayAdapter.failedRequestCount,
    lastRequestAt: gatewayAdapter.lastRequestAt,
    lastFailureAt: gatewayAdapter.lastFailureAt,
    lastFailureOrigin: gatewayAdapter.lastFailureOrigin,
    lastFailureStatusCode: gatewayAdapter.lastFailureStatusCode,
    lastFailureTransportCode: gatewayAdapter.lastFailureTransportCode,
    lastFailureRequestMethod: gatewayAdapter.lastFailureRequestMethod,
    lastFailureRequestPath: gatewayAdapter.lastFailureRequestPath,
    lastFailureContentLength: gatewayAdapter.lastFailureContentLength,
    lastFailureTransferEncoding: gatewayAdapter.lastFailureTransferEncoding,
    lastUpstreamStatusCode: gatewayAdapter.lastUpstreamStatusCode,
    usageDay: gatewayAdapter.usageDay,
    inputTokens: gatewayAdapter.inputTokens,
    outputTokens: gatewayAdapter.outputTokens,
    cachedInputTokens: gatewayAdapter.cachedInputTokens,
    reasoningTokens: gatewayAdapter.reasoningTokens,
    totalTokens: gatewayAdapter.totalTokens
  };
}

function getCodexExecProviderConfig() {
  if (!gatewayAdapter || !gatewayConfig || !gatewayAdapter.baseUrl) {
    throw new Error("The Manager Codex adapter is not available");
  }
  return {
    baseUrl: gatewayAdapter.baseUrl,
    token: gatewayAdapter.token,
    model: gatewayConfig.model,
    route: gatewayAdapter.route,
    ready:
      gatewayAdapter.route === "gateway"
        ? typeof gatewayAdapter.apiKey === "string" && gatewayAdapter.apiKey.length > 0
        : typeof gatewayAdapter.chatgptAccessToken === "string" && gatewayAdapter.chatgptAccessToken.length > 0,
    instanceId: gatewayAdapter.instanceId
  };
}

function closeGatewayAdapter() {
  if (!gatewayAdapter) {
    return;
  }
  gatewayAdapter.apiKey = undefined;
  releaseGatewayCredentialWaiters(gatewayAdapter);
  releaseChatGptCredentialWaiters(gatewayAdapter);
  gatewayAdapter.server?.close();
  gatewayAdapter = undefined;
}

function requestGatewayModelList(adapter) {
  let target;
  try {
    target = new URL("models", `${adapter.baseUrl.replace(/\/+$/u, "")}/`);
  } catch (error) {
    return Promise.reject(error);
  }
  const client = target.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      callback(value);
    };
    const request = client.request(
      target,
      {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${adapter.token}`
        }
      },
      (response) => {
        const statusCode = response.statusCode ?? 502;
        if (statusCode < 200 || statusCode >= 300) {
          response.resume();
          finish(reject, new Error("The Gateway model list request failed"));
          return;
        }
        const chunks = [];
        let bytes = 0;
        response.on("data", (chunk) => {
          if (settled) {
            return;
          }
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buffer.length;
          if (bytes > MAX_GATEWAY_JSON_USAGE_BYTES) {
            response.destroy();
            finish(reject, new Error("The Gateway model list is too large"));
            return;
          }
          chunks.push(buffer);
        });
        response.once("error", (error) => finish(reject, error));
        response.once("end", () => {
          if (settled) {
            return;
          }
          try {
            finish(resolve, readGatewayModels(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
          } catch (error) {
            finish(reject, error);
          }
        });
      }
    );
    request.setTimeout(INTERNAL_REQUEST_TIMEOUT_MS, () => {
      request.destroy(new Error("The Gateway model list request timed out"));
    });
    request.once("error", (error) => finish(reject, error));
    request.end();
  });
}

function readGatewayModels(payload) {
  const entries = Array.isArray(payload)
    ? payload
    : isPlainObject(payload) && Array.isArray(payload.data)
      ? payload.data
      : isPlainObject(payload) && Array.isArray(payload.models)
        ? payload.models
        : [];
  const seen = new Set();
  const models = [];
  for (const entry of entries) {
    if (models.length >= MAX_GATEWAY_MODELS) {
      break;
    }
    const id =
      typeof entry === "string"
        ? readBoundedString(entry, 160)
        : isPlainObject(entry)
          ? readBoundedString(entry.id, 160) || readBoundedString(entry.model, 160)
          : undefined;
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const displayName =
      isPlainObject(entry) &&
      (readBoundedString(entry.displayName, 160) ||
        readBoundedString(entry.display_name, 160) ||
        readBoundedString(entry.name, 160));
    models.push({
      id,
      model: id,
      displayName: displayName || id,
      description: "Third-party Gateway model.",
      hidden: false,
      isDefault: false,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [
        {
          reasoningEffort: "medium",
          description: "Provider default"
        }
      ],
      inputModalities: ["text"],
      supportsPersonality: false
    });
  }
  const defaultModelId = models.some((model) => model.id === gatewayConfig?.model)
    ? gatewayConfig.model
    : models[0]?.id;
  for (const model of models) {
    model.isDefault = model.id === defaultModelId;
  }
  return models;
}

function paginateGatewayModels(models, params) {
  const offset = readGatewayModelListOffset(params?.cursor);
  const limit = readGatewayModelListLimit(params?.limit);
  if (limit === 0) {
    return { data: [], nextCursor: null };
  }
  const start = Math.min(offset, models.length);
  const end = limit === undefined ? models.length : Math.min(start + limit, models.length);
  return {
    data: models.slice(start, end),
    nextCursor: end < models.length ? String(end) : null
  };
}

function readGatewayModelListOffset(value) {
  if (typeof value !== "string" || !/^\d+$/u.test(value)) {
    return 0;
  }
  const offset = Number(value);
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
}

function readGatewayModelListLimit(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

async function handleGatewayRequest(adapter, request, response) {
  if (!hasAuthorizedGatewayRequest(adapter, request.headers.authorization)) {
    safeLog("Gateway request rejected: local authorization mismatch");
    writeGatewayError(response, 401, "Invalid local Gateway authorization");
    return;
  }

  if (adapter.route === "chatgpt") {
    await handleChatGptGatewayRequest(adapter, request, response);
    return;
  }

  let target;
  try {
    target = resolveGatewayTargetUrl(adapter.config.baseUrl, request.url);
  } catch (error) {
    writeGatewayError(response, 400, safeErrorMessage(error));
    return;
  }
  if (!isAllowedGatewayRequest(target.pathname, request.method)) {
    writeGatewayError(response, 404, "The local Gateway only permits Responses and model requests");
    return;
  }

  adapter.requestCount += 1;
  adapter.lastRequestAt = Date.now();
  const requestDiagnostic = summarizeGatewayRequest(request, target);
  if (adapter.quotaExhausted) {
    writeGatewayError(response, 503, "The Gateway is waiting for ChatGPT fallback");
    return;
  }
  let recorded = false;
  let incomingRequestAborted = false;
  let cancellationLogged = false;
  let upstream;
  const logCancellation = () => {
    if (cancellationLogged) {
      return;
    }
    cancellationLogged = true;
    logGatewayRequestLifecycle("request canceled by local client", requestDiagnostic);
  };
  request.on("aborted", () => {
    incomingRequestAborted = true;
    logCancellation();
    upstream?.destroy();
  });
  const recordResult = (successful, details = {}) => {
    if (recorded) {
      return;
    }
    recorded = true;
    if (successful) {
      adapter.successfulRequestCount += 1;
    } else {
      adapter.failedRequestCount += 1;
      adapter.lastFailureAt = Date.now();
      adapter.lastFailureOrigin = details.origin === "upstream" ? "upstream" : "adapter";
      adapter.lastFailureStatusCode = Number.isInteger(details.statusCode) ? details.statusCode : undefined;
      adapter.lastFailureTransportCode = normalizeGatewayTransportCode(details.transportCode);
      adapter.lastFailureRequestMethod = requestDiagnostic.method;
      adapter.lastFailureRequestPath = requestDiagnostic.path;
      adapter.lastFailureContentLength = requestDiagnostic.contentLength;
      adapter.lastFailureTransferEncoding = requestDiagnostic.transferEncoding;
      const failure = {
        at: adapter.lastFailureAt,
        origin: adapter.lastFailureOrigin,
        statusCode: adapter.lastFailureStatusCode,
        upstreamStatusCode: details.upstreamStatusCode,
        transportCode: adapter.lastFailureTransportCode,
        request: requestDiagnostic
      };
      persistGatewayFailureDiagnostic(adapter, failure);
      logGatewayForwardingFailure(failure);
    }
  };

  if (!adapter.apiKey) {
    logGatewayRequestLifecycle("request is waiting for credential", requestDiagnostic);
    const credentialReady = await waitForGatewayCredential(adapter);
    if (incomingRequestAborted) {
      return;
    }
    if (!credentialReady || !adapter.apiKey) {
      logGatewayRequestLifecycle("credential wait timed out", requestDiagnostic);
      recordResult(false, {
        origin: "adapter",
        statusCode: 503,
        transportCode: "CREDENTIAL_TIMEOUT"
      });
      if (!response.headersSent && !response.destroyed) {
        writeGatewayError(response, 503, "The local Gateway credential is not ready");
      }
      return;
    }
  }

  logGatewayRequestLifecycle("forwarding started", requestDiagnostic);

  const headers = { ...request.headers };
  delete headers.authorization;
  delete headers["x-api-key"];
  delete headers.host;
  headers.authorization = `Bearer ${adapter.apiKey}`;
  headers.host = target.host;
  const client = target.protocol === "https:" ? https : http;
  try {
    upstream = client.request(
      target,
      {
        method: request.method,
        headers
      },
      (upstreamResponse) => {
        const statusCode = upstreamResponse.statusCode ?? 502;
        adapter.lastUpstreamStatusCode = statusCode;
        recordResult(statusCode >= 200 && statusCode < 300, {
          origin: "upstream",
          statusCode,
          upstreamStatusCode: statusCode
        });
        observeGatewayQuotaExhaustion(adapter, statusCode, upstreamResponse);
        observeGatewayResponseUsage(adapter, upstreamResponse);
        response.writeHead(statusCode, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      }
    );
  } catch (error) {
    recordResult(false, {
      origin: "adapter",
      statusCode: 502,
      transportCode: readGatewayTransportCode(error)
    });
    writeGatewayError(response, 502, "The configured Gateway endpoint is unavailable");
    return;
  }
  upstream.on("error", (error) => {
    if (incomingRequestAborted) {
      return;
    }
    recordResult(false, {
      origin: "adapter",
      statusCode: 502,
      transportCode: readGatewayTransportCode(error)
    });
    if (!response.headersSent) {
      writeGatewayError(response, 502, "The configured Gateway endpoint is unavailable");
    } else {
      response.destroy();
    }
  });
  request.pipe(upstream);
}

/**
 * The dual-route relay receives the OAuth bearer generated by Codex. It only
 * checks that a bearer exists locally, then either preserves it for ChatGPT or
 * replaces it with the SecretStorage Key for Gateway. The relay is loopback
 * only, so it never needs to persist or log the bearer.
 */
function hasAuthorizedGatewayRequest(adapter, authorization) {
  if (adapter.config.autoFallbackToChatGpt) {
    const received = Array.isArray(authorization) ? authorization[0] : authorization;
    return typeof received === "string" && /^Bearer\s+\S+$/iu.test(received);
  }
  return hasExpectedGatewayAdapterToken(adapter, authorization);
}

async function handleChatGptGatewayRequest(adapter, request, response) {
  let target;
  try {
    const incoming = new URL(request.url || "/", "http://127.0.0.1");
    if (!isAllowedGatewayRequest(incoming.pathname, request.method)) {
      writeGatewayError(response, 404, "The local Gateway only permits Responses and model requests");
      return;
    }
    target = resolveChatGptGatewayTargetUrl(request.url);
  } catch {
    writeGatewayError(response, 400, "The local Gateway request URL is invalid");
    return;
  }

  if (adapter.config.autoFallbackToChatGpt !== true && !adapter.chatgptAccessToken) {
    safeLog(`ChatGPT route request is waiting for credential: method=${request.method} path=${target.pathname}`);
    const credentialReady = await waitForChatGptCredential(adapter);
    if (!credentialReady || !adapter.chatgptAccessToken) {
      safeLog(`ChatGPT route credential wait timed out: method=${request.method} path=${target.pathname}`);
      writeGatewayError(response, 503, "The local ChatGPT credential is not ready");
      return;
    }
  }

  const headers = { ...request.headers };
  delete headers["x-api-key"];
  delete headers.host;
  if (adapter.config.autoFallbackToChatGpt !== true && adapter.chatgptAccessToken) {
    headers.authorization = `Bearer ${adapter.chatgptAccessToken}`;
  }
  headers.host = target.host;
  let upstream;
  let proxyAgent;
  try {
    const proxy = resolveChatGptGatewayProxy(target);
    proxyAgent = proxy ? createHttpsConnectProxyAgent(target, proxy) : undefined;
    upstream = https.request(
      target,
      {
        method: request.method,
        headers,
        ...(proxyAgent ? { agent: proxyAgent } : {})
      },
      (upstreamResponse) => {
        upstreamResponse.once("end", () => proxyAgent?.destroy());
        upstreamResponse.once("error", () => proxyAgent?.destroy());
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      }
    );
  } catch {
    proxyAgent?.destroy();
    writeGatewayError(response, 502, "The ChatGPT fallback relay could not start the upstream request");
    return;
  }
  upstream.on("error", () => {
    proxyAgent?.destroy();
    if (!response.headersSent) {
      writeGatewayError(response, 502, "The ChatGPT fallback relay could not reach the upstream");
    } else {
      response.destroy();
    }
  });
  request.on("aborted", () => upstream.destroy());
  request.pipe(upstream);
}

function resolveChatGptGatewayTargetUrl(requestUrl) {
  const incoming = new URL(requestUrl || "/", "http://127.0.0.1");
  const pathWithoutVersion = incoming.pathname === "/v1" ? "/" : incoming.pathname.replace(/^\/v1(?=\/|$)/u, "");
  const relative = `${pathWithoutVersion.replace(/^\/+/, "")}${incoming.search}`;
  return new URL(relative, `${CHATGPT_CODEX_BASE_URL}/`);
}

function resolveChatGptGatewayProxy(target) {
  if (shouldBypassGatewayProxy(target.hostname)) {
    return undefined;
  }
  const raw =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  try {
    const proxy = new URL(raw.trim());
    return (proxy.protocol === "http:" || proxy.protocol === "https:") && proxy.hostname ? proxy : undefined;
  } catch {
    return undefined;
  }
}

function shouldBypassGatewayProxy(hostname) {
  const normalizedHost = String(hostname || "")
    .trim()
    .toLowerCase();
  if (!normalizedHost) {
    return false;
  }
  const entries = [process.env.NO_PROXY, process.env.no_proxy]
    .filter((value) => typeof value === "string")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return entries.some((entry) => {
    if (entry === "*") {
      return true;
    }
    const host = entry
      .replace(/^\*\.?/u, "")
      .replace(/^\./u, "")
      .split(":")[0];
    return Boolean(host) && (normalizedHost === host || normalizedHost.endsWith(`.${host}`));
  });
}

function createHttpsConnectProxyAgent(target, proxy) {
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (_options, callback) => {
    let settled = false;
    const finish = (error, socket) => {
      if (settled) {
        return;
      }
      settled = true;
      callback(error, socket);
    };
    const port = target.port || "443";
    const headers = { host: `${target.hostname}:${port}` };
    const proxyAuthorization = readProxyAuthorization(proxy);
    if (proxyAuthorization) {
      headers["proxy-authorization"] = proxyAuthorization;
    }
    const proxyClient = proxy.protocol === "https:" ? https : http;
    const connectRequest = proxyClient.request({
      protocol: proxy.protocol,
      hostname: proxy.hostname,
      port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
      method: "CONNECT",
      path: `${target.hostname}:${port}`,
      headers
    });
    connectRequest.setTimeout(INTERNAL_REQUEST_TIMEOUT_MS, () => {
      connectRequest.destroy(new Error("The configured HTTP proxy tunnel timed out"));
    });
    connectRequest.once("connect", (proxyResponse, socket, head) => {
      if (proxyResponse.statusCode !== 200) {
        socket.destroy();
        finish(new Error("The configured HTTP proxy rejected the ChatGPT tunnel"));
        return;
      }
      if (head?.length) {
        socket.unshift(head);
      }
      const secureSocket = tls.connect({ socket, servername: target.hostname });
      secureSocket.once("secureConnect", () => finish(null, secureSocket));
      secureSocket.once("error", (error) => finish(error));
    });
    connectRequest.once("response", (proxyResponse) => {
      proxyResponse.resume();
      finish(new Error("The configured HTTP proxy rejected the ChatGPT tunnel"));
    });
    connectRequest.once("error", (error) => finish(error));
    connectRequest.end();
  };
  return agent;
}

function readProxyAuthorization(proxy) {
  if (!proxy.username && !proxy.password) {
    return undefined;
  }
  try {
    const username = decodeURIComponent(proxy.username);
    const password = decodeURIComponent(proxy.password);
    return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
  } catch {
    return undefined;
  }
}

function observeGatewayQuotaExhaustion(adapter, statusCode, upstreamResponse) {
  if (
    !adapter.config.autoFallbackToChatGpt ||
    adapter.route !== "gateway" ||
    adapter.quotaExhausted ||
    !isPotentialGatewayQuotaStatus(statusCode)
  ) {
    return;
  }
  const chunks = [];
  let bytes = 0;
  let exceeded = false;
  upstreamResponse.on("data", (chunk) => {
    if (exceeded) {
      return;
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_GATEWAY_QUOTA_ERROR_BODY_BYTES) {
      exceeded = true;
      chunks.length = 0;
      return;
    }
    chunks.push(buffer);
  });
  upstreamResponse.once("end", () => {
    if (exceeded || !isGatewayQuotaExhaustionBody(statusCode, Buffer.concat(chunks))) {
      return;
    }
    adapter.quotaExhausted = true;
    adapter.quotaExhaustionCount += 1;
    adapter.lastQuotaExhaustionAt = Date.now();
    safeLog("Gateway quota exhaustion confirmed; waiting for ChatGPT fallback");
  });
}

function isPotentialGatewayQuotaStatus(statusCode) {
  return statusCode === 429 || statusCode === 502 || statusCode === 503;
}

function isGatewayQuotaExhaustionBody(statusCode, body) {
  if (!isPotentialGatewayQuotaStatus(statusCode) || !body?.length) {
    return false;
  }
  try {
    return containsGatewayQuotaExhaustionMarker(JSON.parse(body.toString("utf8")));
  } catch {
    return false;
  }
}

function containsGatewayQuotaExhaustionMarker(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) {
    return false;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return [
      "quota_exhausted",
      "api_key_quota_exhausted",
      "usage_limit_reached",
      "usage_limit_exceeded",
      "no_available_account",
      "no_available_accounts",
      "insufficient_balance"
    ].some((marker) => normalized.includes(marker));
  }
  if (Array.isArray(value)) {
    return value.slice(0, 8).some((entry) => containsGatewayQuotaExhaustionMarker(entry, depth + 1));
  }
  if (!value || typeof value !== "object") {
    return false;
  }
  return ["code", "type", "message", "detail", "error"].some((key) =>
    containsGatewayQuotaExhaustionMarker(value[key], depth + 1)
  );
}

function waitForGatewayCredential(adapter) {
  if (adapter.apiKey) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const waiter = () => {
      clearTimeout(timeout);
      resolve(Boolean(adapter.apiKey));
    };
    const timeout = setTimeout(() => {
      adapter.credentialWaiters.delete(waiter);
      resolve(Boolean(adapter.apiKey));
    }, GATEWAY_CREDENTIAL_WAIT_TIMEOUT_MS);
    adapter.credentialWaiters.add(waiter);
    // The credential may have arrived between the initial check and adding
    // this waiter through the control socket's event loop turn.
    if (adapter.apiKey) {
      adapter.credentialWaiters.delete(waiter);
      clearTimeout(timeout);
      resolve(true);
    }
  });
}

function releaseGatewayCredentialWaiters(adapter) {
  for (const waiter of adapter.credentialWaiters) {
    waiter();
  }
  adapter.credentialWaiters.clear();
}

function waitForChatGptCredential(adapter) {
  if (adapter.chatgptAccessToken) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const waiter = () => {
      clearTimeout(timeout);
      resolve(Boolean(adapter.chatgptAccessToken));
    };
    const timeout = setTimeout(() => {
      adapter.chatgptCredentialWaiters.delete(waiter);
      resolve(Boolean(adapter.chatgptAccessToken));
    }, GATEWAY_CREDENTIAL_WAIT_TIMEOUT_MS);
    adapter.chatgptCredentialWaiters.add(waiter);
    // The credential may have arrived between the initial check and adding
    // this waiter through the control socket's event loop turn.
    if (adapter.chatgptAccessToken) {
      adapter.chatgptCredentialWaiters.delete(waiter);
      clearTimeout(timeout);
      resolve(true);
    }
  });
}

function releaseChatGptCredentialWaiters(adapter) {
  for (const waiter of adapter.chatgptCredentialWaiters) {
    waiter();
  }
  adapter.chatgptCredentialWaiters.clear();
}

/**
 * Persist one bounded, credential-free failure record before the user switches
 * the active transport back to ChatGPT Auth.  The shim's in-memory status is
 * otherwise lost at that switch, while this file remains inside the Manager
 * runtime directory with owner-only permissions.
 */
function persistGatewayFailureDiagnostic(adapter, details) {
  const request = normalizeGatewayDiagnosticRequest(details.request);
  const diagnostic = {
    schema: GATEWAY_DIAGNOSTIC_SCHEMA,
    recordedAt: Number.isSafeInteger(details.at) && details.at > 0 ? details.at : Date.now(),
    origin: details.origin === "upstream" ? "upstream" : "adapter",
    ...(normalizeGatewayHttpStatus(details.statusCode)
      ? { statusCode: normalizeGatewayHttpStatus(details.statusCode) }
      : {}),
    ...(normalizeGatewayHttpStatus(details.upstreamStatusCode)
      ? { upstreamStatusCode: normalizeGatewayHttpStatus(details.upstreamStatusCode) }
      : {}),
    ...(normalizeGatewayTransportCode(details.transportCode)
      ? { transportCode: normalizeGatewayTransportCode(details.transportCode) }
      : {}),
    ...(request ? { request } : {})
  };
  const temporaryPath = `${GATEWAY_DIAGNOSTIC_PATH}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(diagnostic)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporaryPath, GATEWAY_DIAGNOSTIC_PATH);
    fs.chmodSync(GATEWAY_DIAGNOSTIC_PATH, 0o600);
  } catch {
    try {
      fs.unlinkSync(temporaryPath);
    } catch {
      // The temporary file may not have been created; failure diagnostics must
      // never disrupt the active forwarding request.
    }
    safeLog("Gateway diagnostic write failed");
  }
}

function logGatewayForwardingFailure(details) {
  const request = normalizeGatewayDiagnosticRequest(details.request);
  const fields = [
    `origin=${details.origin === "upstream" ? "upstream" : "adapter"}`,
    ...(normalizeGatewayHttpStatus(details.statusCode)
      ? [`status=${normalizeGatewayHttpStatus(details.statusCode)}`]
      : []),
    ...(normalizeGatewayHttpStatus(details.upstreamStatusCode)
      ? [`upstreamStatus=${normalizeGatewayHttpStatus(details.upstreamStatusCode)}`]
      : []),
    ...(normalizeGatewayTransportCode(details.transportCode)
      ? [`transport=${normalizeGatewayTransportCode(details.transportCode)}`]
      : []),
    ...formatGatewayRequestDiagnosticFields(request)
  ];
  safeLog(`Gateway forwarding failed: ${fields.join(" ")}`);
}

function logGatewayRequestLifecycle(event, request) {
  const fields = formatGatewayRequestDiagnosticFields(request);
  safeLog(`Gateway ${event}${fields.length > 0 ? `: ${fields.join(" ")}` : ""}`);
}

function formatGatewayRequestDiagnosticFields(value) {
  const request = normalizeGatewayDiagnosticRequest(value);
  return [
    ...(request?.method ? [`method=${request.method}`] : []),
    ...(request?.path ? [`path=${request.path}`] : []),
    ...(request?.contentLength !== undefined ? [`contentLength=${request.contentLength}`] : []),
    ...(request?.transferEncoding ? [`transferEncoding=${request.transferEncoding}`] : [])
  ];
}

function summarizeGatewayRequest(request, target) {
  const method = normalizeGatewayRequestMethod(request.method);
  const path = normalizeGatewayRequestPath(target.pathname);
  const contentLength = readGatewayContentLength(request.headers["content-length"]);
  const transferEncoding = readGatewayTransferEncoding(request.headers["transfer-encoding"]);
  return {
    ...(method ? { method } : {}),
    ...(path ? { path } : {}),
    ...(contentLength !== undefined ? { contentLength } : {}),
    ...(transferEncoding ? { transferEncoding } : {})
  };
}

function normalizeGatewayDiagnosticRequest(value) {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const method = normalizeGatewayRequestMethod(value.method);
  const path = normalizeGatewayRequestPath(value.path);
  const contentLength = normalizeGatewayContentLength(value.contentLength);
  const transferEncoding = value.transferEncoding === "chunked" ? "chunked" : undefined;
  if (!method && !path && contentLength === undefined && !transferEncoding) {
    return undefined;
  }
  return {
    ...(method ? { method } : {}),
    ...(path ? { path } : {}),
    ...(contentLength !== undefined ? { contentLength } : {}),
    ...(transferEncoding ? { transferEncoding } : {})
  };
}

function normalizeGatewayRequestMethod(value) {
  return typeof value === "string" && /^[A-Z]{1,16}$/u.test(value) ? value : undefined;
}

function normalizeGatewayRequestPath(value) {
  if (value === "/v1/models" || value === "/v1/responses" || value === "/v1/responses/compact") {
    return value;
  }
  return typeof value === "string" && value.startsWith("/v1/responses/") ? "/v1/responses/*" : undefined;
}

function readGatewayContentLength(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string" || !/^\d{1,10}$/u.test(raw)) {
    return undefined;
  }
  return normalizeGatewayContentLength(Number(raw));
}

function normalizeGatewayContentLength(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_GATEWAY_DIAGNOSTIC_CONTENT_LENGTH
    ? value
    : undefined;
}

function readGatewayTransferEncoding(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "string" && raw.toLowerCase() === "chunked" ? "chunked" : undefined;
}

function readGatewayTransportCode(error) {
  return error && typeof error === "object" ? normalizeGatewayTransportCode(error.code) : undefined;
}

function normalizeGatewayTransportCode(value) {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{1,63}$/u.test(value) ? value : undefined;
}

function normalizeGatewayHttpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

/**
 * Observe only the final Responses usage envelope while preserving the
 * upstream stream byte-for-byte.  No prompt, output text, response IDs, or
 * raw payload is retained after a line has been inspected.
 */
function observeGatewayResponseUsage(adapter, upstreamResponse) {
  const contentType = String(upstreamResponse.headers["content-type"] || "").toLowerCase();
  let recorded = false;
  const record = (payload) => {
    if (recorded) {
      return;
    }
    const usage = extractGatewayResponseUsage(payload);
    if (!usage) {
      return;
    }
    recorded = true;
    recordGatewayUsage(adapter, usage);
  };

  if (contentType.includes("text/event-stream")) {
    let remainder = "";
    let eventName = "";
    upstreamResponse.on("data", (chunk) => {
      if (recorded) {
        return;
      }
      remainder += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (Buffer.byteLength(remainder, "utf8") > MAX_GATEWAY_USAGE_LINE_BYTES) {
        // A completion envelope is compact.  Discard an unexpectedly huge
        // unfinished line rather than retaining streamed model output.
        remainder = "";
        eventName = "";
        return;
      }
      const lines = remainder.split(/\r?\n/u);
      remainder = lines.pop() || "";
      for (const line of lines) {
        if (line.length === 0) {
          eventName = "";
          continue;
        }
        if (line.startsWith("event:")) {
          eventName = line.slice("event:".length).trim();
          continue;
        }
        if (!line.startsWith("data:")) {
          continue;
        }
        const data = line.slice("data:".length).trim();
        if (data === "[DONE]" || (eventName !== "response.completed" && !data.includes("response.completed"))) {
          continue;
        }
        try {
          record(JSON.parse(data));
        } catch {
          // The upstream data stream remains untouched.  A malformed event
          // simply contributes no token observation.
        }
      }
    });
    return;
  }

  if (!contentType.includes("json")) {
    return;
  }
  const chunks = [];
  let bytes = 0;
  let exceeded = false;
  upstreamResponse.on("data", (chunk) => {
    if (exceeded || recorded) {
      return;
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_GATEWAY_JSON_USAGE_BYTES) {
      exceeded = true;
      chunks.length = 0;
      return;
    }
    chunks.push(buffer);
  });
  upstreamResponse.on("end", () => {
    if (exceeded || recorded || chunks.length === 0) {
      return;
    }
    try {
      record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      // See stream case above: this observer is deliberately best-effort.
    }
  });
}

function extractGatewayResponseUsage(payload) {
  const response = isPlainObject(payload) && isPlainObject(payload.response) ? payload.response : payload;
  const usage = isPlainObject(response) && isPlainObject(response.usage) ? response.usage : undefined;
  if (!usage) {
    return undefined;
  }
  const inputTokens = nonNegativeSafeInteger(usage.input_tokens);
  const outputTokens = nonNegativeSafeInteger(usage.output_tokens);
  const totalTokens = nonNegativeSafeInteger(usage.total_tokens);
  const inputDetails = isPlainObject(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  const outputDetails = isPlainObject(usage.output_tokens_details) ? usage.output_tokens_details : undefined;
  const cachedInputTokens = inputDetails ? nonNegativeSafeInteger(inputDetails.cached_tokens) : 0;
  const reasoningTokens = outputDetails ? nonNegativeSafeInteger(outputDetails.reasoning_tokens) : 0;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return {
    inputTokens: inputTokens || 0,
    outputTokens: outputTokens || 0,
    cachedInputTokens,
    reasoningTokens,
    totalTokens: totalTokens === undefined ? (inputTokens || 0) + (outputTokens || 0) : totalTokens
  };
}

function recordGatewayUsage(adapter, usage) {
  ensureGatewayUsageDay(adapter);
  adapter.inputTokens += usage.inputTokens;
  adapter.outputTokens += usage.outputTokens;
  adapter.cachedInputTokens += usage.cachedInputTokens;
  adapter.reasoningTokens += usage.reasoningTokens;
  adapter.totalTokens += usage.totalTokens;
}

function ensureGatewayUsageDay(adapter) {
  const today = localGatewayUsageDay();
  if (adapter.usageDay === today) {
    return;
  }
  adapter.usageDay = today;
  adapter.inputTokens = 0;
  adapter.outputTokens = 0;
  adapter.cachedInputTokens = 0;
  adapter.reasoningTokens = 0;
  adapter.totalTokens = 0;
}

function localGatewayUsageDay(timestamp = Date.now()) {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function nonNegativeSafeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasExpectedGatewayAdapterToken(adapter, authorization) {
  const received = Array.isArray(authorization) ? authorization[0] : authorization;
  const expected = `Bearer ${adapter.token}`;
  if (typeof received !== "string" || received.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

function resolveGatewayTargetUrl(baseUrl, requestUrl) {
  const incoming = new URL(requestUrl || "/", "http://127.0.0.1");
  const pathWithoutVersion = incoming.pathname === "/v1" ? "/" : incoming.pathname.replace(/^\/v1(?=\/|$)/u, "");
  const relative = `${pathWithoutVersion.replace(/^\/+/, "")}${incoming.search}`;
  return new URL(relative, `${baseUrl.replace(/\/+$/u, "")}/`);
}

function isAllowedGatewayRequest(pathname, method) {
  if (pathname === "/v1/models") {
    return method === "GET";
  }
  return pathname === "/v1/responses" || pathname === "/v1/responses/compact" || pathname.startsWith("/v1/responses/");
}

function writeGatewayError(response, statusCode, message) {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(statusCode, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify({ error: { message } }));
}

function tomlString(value) {
  return `"${String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function readBoundedString(value, maximumLength) {
  return typeof value === "string" && value.trim() && value.trim().length <= maximumLength ? value.trim() : undefined;
}

function readRuntimeConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch (error) {
    failStartup(`Unable to read hot-switch runtime configuration: ${safeErrorMessage(error)}`);
  }
}

function normalizeForcedReasoningEffort(value) {
  return value === "max" ? value : undefined;
}

function resolveUsageAttributionDirectory(config) {
  const configured =
    config && typeof config.usageAttributionDirectory === "string" ? config.usageAttributionDirectory.trim() : "";
  return configured && path.isAbsolute(configured) ? configured : undefined;
}

function resolveRuntimeOwnerPath(config) {
  const configured = config && typeof config.runtimeOwnerPath === "string" ? config.runtimeOwnerPath.trim() : "";
  if (configured && path.isAbsolute(configured)) {
    return configured;
  }
  const configuredCodexHome = typeof process.env.CODEX_HOME === "string" ? process.env.CODEX_HOME.trim() : "";
  const codexHome = configuredCodexHome
    ? configuredCodexHome.replace(/^['"]|['"]$/g, "")
    : path.join(os.homedir(), ".codex");
  return path.join(codexHome, ".codex-accounts-manager-runtime-owner");
}

function readRuntimeDuration(name, fallback, minimum, maximum) {
  const configured = Number(process.env[name]);
  return Number.isInteger(configured) && configured >= minimum && configured <= maximum ? configured : fallback;
}

function safeLog(message) {
  process.stderr.write(`[codex-accounts-shim] ${message}\n`);
}

function failStartup(message) {
  safeLog(message);
  process.exit(1);
}
