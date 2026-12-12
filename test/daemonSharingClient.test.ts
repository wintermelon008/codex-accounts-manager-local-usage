import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonSharingClient } from "../src/presentation/workbench/daemonSharingClient";
import type { ManagerControlClient } from "../src/integrations/managerControlClient";
import type { DaemonSharingView } from "../src/sharing/daemonSharingProtocol";

const directories: string[] = [];
const clients: DaemonSharingClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.dispose();
  }
  vi.clearAllTimers();
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function sharingView(displayName: string): DaemonSharingView {
  return {
    enabled: true,
    ready: true,
    sharing: {
      userId: "rw_local_1234567890",
      displayName,
      relayConfigured: true,
      peers: [],
      pendingRequests: []
    }
  };
}

describe("DaemonSharingClient health recovery", () => {
  it("marks a stopped daemon unavailable and reloads the view when it returns", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "manager-daemon-client-"));
    directories.push(directory);
    let status: { ready: boolean; sharing: boolean; build: string; dailyUsage: { nextAt: number } } | undefined = {
      ready: true,
      sharing: true,
      build: "0.1.21-l13",
      dailyUsage: { nextAt: 1 }
    };
    let view = sharingView("initial");
    const control = {
      readDaemonStatus: vi.fn(async () => status),
      daemonRequest: vi.fn(async (route: string) => {
        if (route === "sharing") {
          return view;
        }
        return { view };
      })
    };
    const client = new DaemonSharingClient(
      { globalState: { update: vi.fn(async () => undefined) } } as never,
      control as unknown as ManagerControlClient,
      {} as never,
      vi.fn(),
      vi.fn(async () => true),
      directory
    );
    clients.push(client);

    await client.initialize();
    client.start();
    status = undefined;
    await (client as unknown as { refreshDaemonView: () => Promise<void> }).refreshDaemonView();
    expect(client.getDashboardView().lastSyncError).toBe("Manager daemon is unavailable");

    status = { ready: true, sharing: true, build: "0.1.21-l13", dailyUsage: { nextAt: 2 } };
    view = sharingView("recovered");
    await (client as unknown as { refreshDaemonView: () => Promise<void> }).refreshDaemonView();
    expect(client.getDashboardView()).toMatchObject({ displayName: "recovered" });
    expect(control.readDaemonStatus).toHaveBeenCalled();
    client.dispose();
  });
});
