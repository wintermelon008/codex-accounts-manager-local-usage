import { getErrorMessage } from "../core/errors";
import type { LocalUsageAnalyticsService } from "../services/localUsageAnalytics";

const DAY_MS = 24 * 60 * 60 * 1000;
const CLOCK_CHECK_MS = 60_000;
const RETRY_MS = 5 * 60_000;

export type DailyUsageRefreshStatus = {
  nextAt: number;
  lastSuccessAt?: number;
  error?: string;
};

/** 00:05 Beijing time is 16:05 UTC on the preceding day. */
export function mostRecentUsageRefreshTime(now: number): number {
  const today = new Date(now).setUTCHours(16, 5, 0, 0);
  return today <= now ? today : today - DAY_MS;
}

export class DailyUsageRefresh {
  private timer?: NodeJS.Timeout;
  private tick?: Promise<void>;
  private scan?: Promise<void>;
  private lastSuccessAt?: number;
  private retryAt?: number;
  private error?: string;
  private stopped = true;

  constructor(private readonly usage: Pick<LocalUsageAnalyticsService, "getSnapshots" | "refreshNow">) {}

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.check();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await Promise.allSettled([this.tick, this.scan]);
  }

  status(): DailyUsageRefreshStatus {
    const dueAt = mostRecentUsageRefreshTime(Date.now());
    const retryAt = (this.lastSuccessAt ?? 0) < dueAt ? this.retryAt : undefined;
    return {
      nextAt: retryAt ?? dueAt + DAY_MS,
      lastSuccessAt: this.lastSuccessAt,
      error: this.error
    };
  }

  refresh(): Promise<void> {
    this.scan ??= this.scanAndRead()
      .catch((error: unknown) => {
        this.error = getErrorMessage(error);
        this.retryAt = Date.now() + RETRY_MS;
        throw error;
      })
      .finally(() => {
        this.scan = undefined;
      });
    return this.scan;
  }

  private check(): void {
    this.tick = this.refreshIfDue()
      .catch((error: unknown) => {
        console.warn("[codexAccounts] daily local usage refresh failed:", getErrorMessage(error));
      })
      .finally(() => {
        this.tick = undefined;
        if (!this.stopped) {
          const delay = Math.max(1, Math.min(CLOCK_CHECK_MS, this.status().nextAt - Date.now()));
          this.timer = setTimeout(() => this.check(), delay);
          this.timer.unref();
        }
      });
  }

  private async refreshIfDue(): Promise<void> {
    const now = Date.now();
    const dueAt = mostRecentUsageRefreshTime(now);
    if ((this.lastSuccessAt ?? 0) >= dueAt || (this.retryAt ?? 0) > now) {
      return;
    }
    const calculatedAt = await this.cacheTime();
    if (this.stopped) {
      return;
    }
    if (calculatedAt >= dueAt) {
      this.recordSuccess(calculatedAt);
      return;
    }
    await this.refresh();
  }

  private async scanAndRead(): Promise<void> {
    const startedAt = Date.now();
    if (!(await this.usage.refreshNow())) {
      throw new Error("Local usage scan failed");
    }
    const calculatedAt = await this.cacheTime();
    if (calculatedAt < startedAt) {
      throw new Error("Local usage scan has not published a fresh cache");
    }
    this.recordSuccess(calculatedAt);
  }

  private async cacheTime(): Promise<number> {
    const { localUsage, accountTokenUsage } = await this.usage.getSnapshots();
    if (localUsage.status === "loading" || accountTokenUsage.status === "loading") {
      return 0;
    }
    return Math.min(localUsage.calculatedAt ?? 0, accountTokenUsage.calculatedAt ?? 0);
  }

  private recordSuccess(at: number): void {
    this.lastSuccessAt = at;
    this.retryAt = undefined;
    this.error = undefined;
  }
}
