import * as path from "node:path";
import { getErrorMessage } from "../core/errors";
import { refreshImportedAccountQuotaHeadlessly } from "../application/accounts/headlessQuota";
import type { AccountsRepository } from "../storage";
import type { SharedFileLease } from "../storage/accountsWriteCoordinator";
import { DeviceSharingService } from "../sharing/deviceSharingService";
import { SHARING_POLL_INTERVAL_MS } from "../sharing/accountSharingService";
import {
  DAEMON_SHARING_SETTINGS_FILE,
  DAEMON_SHARING_VIEW_FILE,
  dispatchSharingAction,
  type DaemonSharingView
} from "../sharing/daemonSharingProtocol";
import { SHARING_PREFERENCE_KEYS, type SharingEditor } from "../sharing/sharingHost";
import { writePeerFile } from "../sharing/peerFiles";
import { createNodeAccountsContext, NodeJsonKeyValueStore } from "./nodeHost";

// The l11 Extension Host already holds this lease while it owns a direct link.
const SHARING_LEASE_MS = 30_000;

export class DaemonSharing {
  private readonly settings: NodeJsonKeyValueStore;
  private readonly filename: string;
  private service?: DeviceSharingService;
  private lease?: SharedFileLease;
  private timer?: NodeJS.Timeout;
  private tick?: Promise<void>;
  private actions = Promise.resolve();
  private stopped = false;
  private error?: string;
  private write = Promise.resolve();
  private writtenView?: string;
  private preferences: Record<string, unknown> = {};

  constructor(
    private readonly privateRoot: string,
    private readonly repo: AccountsRepository
  ) {
    this.settings = new NodeJsonKeyValueStore(path.join(privateRoot, DAEMON_SHARING_SETTINGS_FILE));
    this.filename = path.join(privateRoot, DAEMON_SHARING_VIEW_FILE);
  }

  async start(): Promise<void> {
    await this.settings.load();
    this.preferences = this.settings.get("preferences") ?? {};
    await this.maintain();
    this.timer = setInterval(() => {
      void this.maintain();
    }, SHARING_POLL_INTERVAL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.tick;
    await this.actions;
    await this.release();
    await this.write;
  }

  canRenewPrimary(accountId: string): boolean {
    return Boolean(this.lease && this.service?.isEnabled() && this.service.hasPrimarySync(accountId));
  }

  isTokenRefreshEnabled(): boolean {
    return this.preferences["backgroundTokenRefreshEnabled"] !== false;
  }

  getView(): DaemonSharingView {
    const enabled =
      this.service?.isEnabled() ?? this.settings.get<boolean>("codexAccounts.accountSharing.enabled.v1") !== false;
    return {
      enabled,
      ready: Boolean(this.lease && this.service),
      error: this.error,
      sharing: enabled ? this.service?.getDashboardView() : undefined
    };
  }

  configure(input: unknown): Promise<void> {
    return this.runAction(async () => {
      if (!input || typeof input !== "object") {
        throw new Error("Invalid Manager sharing settings");
      }
      const values = input as Record<string, unknown>;
      const next = Object.fromEntries(SHARING_PREFERENCE_KEYS.map((key) => [key, values[key]]));
      await this.savePreferences(next);
    });
  }

  dispatch(input: unknown): Promise<unknown> {
    return this.runAction(async () => {
      if (!this.lease || !this.service) {
        throw new Error(this.error ?? "Manager daemon is waiting for the current sharing host");
      }
      this.repo.invalidateExternalStateCaches({ invalidateTokens: false });
      return dispatchSharingAction(this.service, input);
    });
  }

  private runAction<T>(perform: () => Promise<T>): Promise<T> {
    if (this.stopped) {
      return Promise.reject(new Error("Manager daemon is stopping"));
    }
    const work = this.actions.then(perform).finally(() => this.publish());
    this.actions = work.then(
      () => undefined,
      () => undefined
    );
    return work;
  }

  private maintain(): Promise<void> {
    this.tick ??= this.maintainLease()
      .catch((error: unknown) => {
        this.error = getErrorMessage(error);
        this.publish();
      })
      .finally(() => {
        this.tick = undefined;
      });
    return this.tick;
  }

  private async maintainLease(): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (this.lease) {
      if (await this.lease.renew(SHARING_LEASE_MS).catch(() => false)) {
        return;
      }
      await this.release();
    }
    const lease = await this.repo.tryAcquireSchedulerLease("direct-sharing", SHARING_LEASE_MS);
    if (!lease) {
      this.error = "等待已有 Manager 共享服务释放占用";
      this.publish();
      return;
    }
    this.lease = lease;
    const context = { ...createNodeAccountsContext(this.privateRoot), globalState: this.settings };
    const service = new DeviceSharingService(context, this.repo, () => this.publish(), {
      editor: this.editor(),
      retainUsageRequests: true,
      refreshImportedAccountQuota: refreshImportedAccountQuotaHeadlessly,
      ownsSharingLease: () => this.lease === lease && !this.stopped
    });
    try {
      await service.initialize();
      this.service = service;
      this.error = undefined;
      service.start();
      this.publish();
    } catch (error) {
      await service.dispose();
      await this.release();
      throw error;
    }
  }

  private async release(): Promise<void> {
    const lease = this.lease;
    this.lease = undefined;
    const service = this.service;
    this.service = undefined;
    try {
      await service?.dispose();
    } finally {
      await lease?.release();
      this.publish();
    }
  }

  private publish(): void {
    const view = this.getView();
    const encoded = JSON.stringify(view);
    if (encoded === this.writtenView) {
      return;
    }
    this.writtenView = encoded;
    this.write = this.write
      .then(() => writePeerFile(this.filename, view))
      .catch((error: unknown) => {
        if (this.writtenView === encoded) {
          this.writtenView = undefined;
        }
        console.warn("[codexAccounts] daemon sharing status write failed:", getErrorMessage(error));
      });
  }

  private async savePreferences(preferences: Record<string, unknown>): Promise<void> {
    if (JSON.stringify(preferences) !== JSON.stringify(this.preferences)) {
      await this.settings.update("preferences", preferences);
      this.preferences = preferences;
    }
  }

  private editor(): SharingEditor {
    const unavailable = (): Promise<undefined> => Promise.resolve(undefined);
    return {
      ConfigurationTarget: { Global: 1 },
      env: { clipboard: { readText: () => Promise.resolve(""), writeText: unavailable } },
      window: {
        showInformationMessage: unavailable,
        showWarningMessage: unavailable,
        showQuickPick: unavailable,
        showInputBox: unavailable
      },
      workspace: {
        getConfiguration: () => ({
          get: <T>(key: string, fallback?: T): T => (this.preferences[key] ?? fallback) as T,
          update: (key, value) => this.savePreferences({ ...this.preferences, [key]: value })
        })
      }
    };
  }
}
