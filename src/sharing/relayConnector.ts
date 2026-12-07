import { NetworkError } from "../core/errors";
import { getActiveCodexProxySettings } from "../infrastructure/config/proxyEnvironment";
import { fetchWithTimeout, isRetriableNetworkError, matchesNoProxy } from "../utils/network";

type RelayRoute = "direct" | "manager proxy" | "system proxy";

const PROBE_PATH = "/v1/sharing/me";
const PROBE_TIMEOUT_MS = 3_000;
const RELAY_AUTHENTICATION_ERRORS = new Set([
  "sharing relay authentication is invalid",
  "a registered sharing user token is required"
]);

export class RelayConnector {
  private readonly workingRoutes = new Map<string, RelayRoute>();

  constructor(private readonly getNoProxy: () => readonly string[] | undefined = () => []) {}

  async request(baseUrl: string, path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const routes = this.getRoutes(baseUrl);
    const previous = this.workingRoutes.get(baseUrl);
    const preferred = previous && routes.includes(previous) ? previous : undefined;
    const method = (init.method ?? "GET").toUpperCase();
    if (method === "GET") {
      const candidates = preferred ? [preferred, ...routes.filter((route) => route !== preferred)] : routes;
      return this.tryRoutes(baseUrl, candidates, init.signal, (route) =>
        this.send(baseUrl, path, init, timeoutMs, route)
      );
    }

    // Check a cold route without authorization or a body. Once the write is
    // sent, a connection failure cannot tell us whether Relay applied it.
    const route = preferred ?? await this.tryRoutes(baseUrl, routes, init.signal, async (candidate) => {
      const response = await this.send(baseUrl, PROBE_PATH, { signal: init.signal }, PROBE_TIMEOUT_MS, candidate);
      const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
      if (response.status !== 401 || typeof body?.error !== "string" || !RELAY_AUTHENTICATION_ERRORS.has(body.error)) {
        throw new NetworkError(`Relay probe returned an unexpected response (HTTP ${response.status})`);
      }
      return candidate;
    });

    try {
      return await this.send(baseUrl, path, init, timeoutMs, route);
    } catch (error) {
      this.forgetRoute(baseUrl, route);
      throw error;
    }
  }

  private getRoutes(baseUrl: string): RelayRoute[] {
    const url = new URL(baseUrl);
    if (url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d+){3}$/u.test(url.hostname)) {
      return ["direct"];
    }
    const settings = getActiveCodexProxySettings();
    const editorNoProxy = this.getNoProxy();
    const noProxy = [settings?.noProxy, Array.isArray(editorNoProxy) ? editorNoProxy.join(",") : ""].join(",");
    if (matchesNoProxy(url, noProxy)) {
      return ["direct"];
    }
    return settings?.httpsProxy || settings?.httpProxy
      ? ["direct", "manager proxy", "system proxy"]
      : ["direct", "system proxy"];
  }

  private async tryRoutes<T>(
    baseUrl: string,
    routes: readonly RelayRoute[],
    signal: AbortSignal | null | undefined,
    operation: (route: RelayRoute) => Promise<T>
  ): Promise<T> {
    const attempts: string[] = [];
    let lastError: unknown;
    for (const route of routes) {
      signal?.throwIfAborted();
      try {
        const result = await operation(route);
        this.workingRoutes.set(baseUrl, route);
        return result;
      } catch (error) {
        signal?.throwIfAborted();
        if (!isRetriableNetworkError(error)) {
          throw error;
        }
        this.forgetRoute(baseUrl, route);
        lastError = error;
        attempts.push(`${route}: ${describeFailure(error)}`);
      }
    }
    throw new NetworkError(`Relay connection failed (${attempts.join("; ")})`, { cause: lastError });
  }

  private async send(
    baseUrl: string,
    path: string,
    init: RequestInit,
    timeoutMs: number,
    route: RelayRoute
  ): Promise<Response> {
    const response = await fetchWithTimeout(
      `${baseUrl}${path}`,
      { ...init, redirect: "manual" },
      timeoutMs,
      "Sharing Relay request",
      { proxy: route === "direct" ? "direct" : route === "system proxy" ? "system" : undefined }
    );
    const status = response.status;
    if (
      status === 0 || (status >= 300 && status < 400) || status === 407 || (status >= 502 && status <= 504) ||
      response.headers.get("content-type")?.toLowerCase().startsWith("text/html")
    ) {
      throw new NetworkError(`Unexpected Relay response (HTTP ${status})`, { statusCode: status });
    }
    return response;
  }

  private forgetRoute(baseUrl: string, route: RelayRoute): void {
    if (this.workingRoutes.get(baseUrl) === route) {
      this.workingRoutes.delete(baseUrl);
    }
  }
}

function describeFailure(error: unknown): string {
  if (error instanceof NetworkError && error.statusCode !== undefined) {
    return `HTTP ${error.statusCode}`;
  }
  if (error instanceof NetworkError && error.message.includes("timed out")) {
    return "timed out";
  }
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause && typeof cause === "object" && "code" in cause &&
      typeof cause.code === "string" && /^[A-Z][A-Z0-9_]{2,60}$/u.test(cause.code)) {
    return cause.code;
  }
  return error instanceof NetworkError ? "no valid Relay response" : "connection error";
}
