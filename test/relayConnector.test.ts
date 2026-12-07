import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { createConnection, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureCodexProxyEnvironment, disposeCodexProxyEnvironment } from "../src/infrastructure/config/proxyEnvironment";
import { RelayConnector } from "../src/sharing/relayConnector";
import { fetchWithTimeout } from "../src/utils/network";

vi.mock("../src/utils/network", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/utils/network")>(),
  fetchWithTimeout: vi.fn()
}));

const fetchMock = vi.mocked(fetchWithTimeout);
const relay = "https://relay.example.invalid/codex-relay";
const inbox = "/v1/sharing/transfers/inbox";
const register = "/v1/sharing/register";

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("A local test server must bind to a TCP port");
  }
  return address.port;
}

afterEach(() => {
  disposeCodexProxyEnvironment();
  fetchMock.mockReset();
});

describe("RelayConnector", () => {
  it("uses a direct connection even with a configured proxy", async () => {
    configureCodexProxyEnvironment({ httpsProxy: "http://127.0.0.1:7890" });
    fetchMock.mockResolvedValue(Response.json({ transfers: [] }));
    const connector = new RelayConnector();

    const response = await connector.request(relay, inbox, {}, 5_000);

    expect(response.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[4]).toEqual({ proxy: "direct" });
  });

  it("keeps a working proxy and tries direct again when the proxy fails", async () => {
    configureCodexProxyEnvironment({ httpsProxy: "http://127.0.0.1:7890" });
    fetchMock
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ transfers: [] }))
      .mockResolvedValueOnce(Response.json({ transfers: [] }))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(Response.json({ transfers: [] }));
    const connector = new RelayConnector();

    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await connector.request(relay, inbox, {}, 5_000);
      expect(response.ok).toBe(true);
    }

    expect(fetchMock.mock.calls.map((call) => call[4]?.proxy)).toEqual([
      "direct", undefined, "system", "system", "system", "direct"
    ]);
  });

  it("honors the relay's no-proxy entry", async () => {
    configureCodexProxyEnvironment({ httpsProxy: "http://127.0.0.1:7890" });
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    const connector = new RelayConnector(() => ["relay.example.invalid"]);

    await expect(connector.request(relay, inbox, {}, 5_000)).rejects.toThrow("direct: connection error");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("allows a proxy when a no-proxy entry only covers a different port", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(Response.json({ transfers: [] }));
    const connector = new RelayConnector(() => ["relay.example.invalid:43120"]);

    const response = await connector.request(relay, inbox, {}, 5_000);

    expect(response.ok).toBe(true);
    expect(fetchMock.mock.calls.map((call) => call[4]?.proxy)).toEqual(["direct", "system"]);
  });

  it("does not switch routes because of a Relay authentication response", async () => {
    fetchMock.mockResolvedValue(Response.json({ error: "sharing relay authentication is invalid" }, { status: 401 }));
    const connector = new RelayConnector();

    const response = await connector.request(relay, inbox, {}, 5_000);

    expect(response.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("probes without credentials and does not replay a write after a disconnect", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("<h1>Network login</h1>", { headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(Response.json({ error: "sharing relay authentication is invalid" }, { status: 401 }))
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    const connector = new RelayConnector();

    await expect(connector.request(relay, register, {
      method: "POST",
      headers: { authorization: "Bearer fixture-token" },
      body: "{}"
    }, 5_000)).rejects.toThrow("fetch failed");

    const calls = fetchMock.mock.calls;
    expect(calls.map(([url, , , , options]) => [url, options?.proxy])).toEqual([
      [`${relay}/v1/sharing/me`, "direct"],
      [`${relay}/v1/sharing/me`, "system"],
      [`${relay}${register}`, "system"]
    ]);
    for (const [, init] of calls.slice(0, 2)) {
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      expect(init?.body).toBeUndefined();
    }
    expect(calls[2]?.[1]).toMatchObject({ method: "POST", redirect: "manual" });
  });

  it("reaches a Relay through a real HTTP proxy when the direct name is unreachable", async () => {
    const network = await vi.importActual<typeof import("../src/utils/network")>("../src/utils/network");
    fetchMock.mockImplementation(network.fetchWithTimeout);
    const requests: Array<{ method?: string; authorization?: string }> = [];
    const relayServer = createServer((request, response) => {
      requests.push({ method: request.method, authorization: request.headers.authorization });
      request.resume();
      const isProbe = request.method === "GET";
      response.writeHead(isProbe ? 401 : 201, { "content-type": "application/json" });
      response.end(JSON.stringify(isProbe ? { error: "sharing relay authentication is invalid" } : { registered: true }));
    });
    const relayPort = await listen(relayServer);
    const proxyServer = createServer();
    const sockets = new Set<Socket>();
    proxyServer.on("connect", (_request, downstream, head) => {
      const upstream = createConnection(relayPort, "127.0.0.1");
      sockets.add(downstream);
      sockets.add(upstream);
      upstream.once("connect", () => {
        downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) {
          upstream.write(head);
        }
        downstream.pipe(upstream).pipe(downstream);
      });
      upstream.on("error", () => downstream.destroy());
      downstream.on("error", () => upstream.destroy());
    });
    try {
      const proxyPort = await listen(proxyServer);
      configureCodexProxyEnvironment({ httpProxy: `http://127.0.0.1:${proxyPort}` });
      const response = await new RelayConnector().request(
        "http://relay-connector-fixture.invalid/codex-relay", register,
        { method: "POST", headers: { authorization: "Bearer fixture-token" }, body: "{}" }, 5_000
      );

      expect(response.status).toBe(201);
      expect(requests).toEqual([
        { method: "GET", authorization: undefined },
        { method: "POST", authorization: "Bearer fixture-token" }
      ]);
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      relayServer.closeAllConnections();
      await Promise.all([proxyServer, relayServer].map((server) =>
        new Promise<void>((resolve) => server.close(() => resolve()))
      ));
    }
  }, 12_000);
});
