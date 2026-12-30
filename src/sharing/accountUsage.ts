import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { CodexQuotaSummary } from "../core/types";
import type {
  DashboardAccountLifetimeTokenUsageViewModel,
  DashboardAccountUsageRefreshStatus,
  DashboardAccountTokenUsageViewModel,
  DashboardLocalUsageModelViewModel
} from "../domain/dashboard/types";
import { ACCOUNT_USAGE_RESET_DRIFT_TOLERANCE_SECONDS, addTotals, emptyTotals } from "../services/localUsageAnalytics";
import type { AccountUsagePackage } from "./types";
import { mergePeerRecords } from "./peerFiles";

export const ACCOUNT_USAGE_STATE_SCHEMA = "codex-account-shared-usage/v1" as const;
export const ACCOUNT_USAGE_STATE_FILE_NAME = "shared-account-usage-v1.json" as const;

export type AccountUsageState = {
  schema: typeof ACCOUNT_USAGE_STATE_SCHEMA;
  pendingRequests: AccountUsagePendingRequest[];
  queuedRefreshSyncIds?: string[];
  sources: AccountUsageSource[];
  refreshResults?: AccountUsageRefreshResult[];
};

export type AccountUsageRefreshResult = {
  syncId: string;
  requestId: string;
  createdAt: number;
  status: Exclude<DashboardAccountUsageRefreshStatus, "pending">;
};

export type AccountUsagePendingRequest = {
  requestId: string;
  syncId: string;
  refresh?: true;
  createdAt: number;
  expiresAt: number;
};

export type AccountUsageSource = {
  syncId: string;
  /** Absent in pre-upgrade caches. An empty string records a new legacy reply. */
  managerVersion?: string;
  missingVersionSince?: number;
  sourceUserId: string;
  sourceDisplayName?: string;
  revision: number;
  calculatedAt?: number;
  receivedAt: number;
  accounts: AccountUsagePackage["accounts"];
  usageHistory?: AccountUsageHistory[];
};

type AccountUsageEntry = AccountUsagePackage["accounts"][number];

type ObservedUsagePeriod = {
  usage: DashboardAccountTokenUsageViewModel;
  startAt?: number;
  endAt: number;
};

type AccountUsageHistory = {
  accountId: string;
  periods: ObservedUsagePeriod[];
  reportedLifetime?: DashboardAccountLifetimeTokenUsageViewModel;
};

export function recordReceivedAccountUsage(
  previous: AccountUsageSource | undefined,
  accounts: AccountUsagePackage["accounts"],
  quotaByAccount: ReadonlyMap<string, CodexQuotaSummary | undefined>
): AccountUsageHistory[] {
  const history = new Map(previous?.usageHistory?.map((entry) => [entry.accountId, entry]));
  for (const entry of accounts) {
    const recorded = history.get(entry.accountId);
    const previousEntry = previous?.accounts.find((account) => account.accountId === entry.accountId);
    const periods = [...(recorded?.periods ?? [])];
    const quota = quotaByAccount.get(entry.accountId);
    if (!recorded) {
      recordUsagePeriod(periods, previousEntry?.tokenUsage, quota);
    }
    recordUsagePeriod(periods, entry.tokenUsage, quota);
    const reportedLifetime = higherLifetimeUsage(
      recorded?.reportedLifetime ?? previousEntry?.lifetimeTokenUsage,
      entry.lifetimeTokenUsage
    );
    history.set(entry.accountId, { accountId: entry.accountId, periods, reportedLifetime });
  }
  return [...history.values()];
}

export function resolveReceivedAccountLifetimeUsage(
  source: AccountUsageSource | undefined,
  accountId: string,
  entry: AccountUsageEntry | undefined
): DashboardAccountLifetimeTokenUsageViewModel | undefined {
  const history = source?.usageHistory?.find((record) => record.accountId === accountId);
  // Legacy reports could include activity after their own reset. Keep the
  // stored history, but never count a known cross-cycle total as one period.
  const periods = (history?.periods ?? []).filter((period) => period.endAt <= period.usage.resetAt);
  if (!history) {
    recordUsagePeriod(periods, entry?.tokenUsage, undefined);
  }
  const reported = higherLifetimeUsage(history?.reportedLifetime, entry?.lifetimeTokenUsage);
  return higherLifetimeUsage(aggregateReceivedUsagePeriods(periods), reported);
}

function higherLifetimeUsage(
  first: DashboardAccountLifetimeTokenUsageViewModel | undefined,
  second: DashboardAccountLifetimeTokenUsageViewModel | undefined
): DashboardAccountLifetimeTokenUsageViewModel | undefined {
  return second && (!first || second.totalTokens >= first.totalTokens) ? second : first;
}

function recordUsagePeriod(
  periods: ObservedUsagePeriod[],
  usage: DashboardAccountTokenUsageViewModel | undefined,
  quota: CodexQuotaSummary | undefined
): void {
  if (usage?.status !== "tracking" || !Number.isFinite(usage.resetAt) || !(usage.totalTokens > 0)) {
    return;
  }
  const minutes = usage.window === "hourly" ? quota?.hourlyWindowMinutes : quota?.weeklyWindowMinutes;
  const observedAt = getUsageObservedAt(usage);
  if (observedAt != null && observedAt >= usage.resetAt * 1000) return;
  const endAt = observedAt === undefined ? usage.resetAt : (observedAt + 1) / 1_000;
  const quotaStartAt = usage.startAt ?? (minutes != null && Number.isFinite(minutes) && minutes > 0
    ? usage.resetAt - minutes * 60
    : undefined);
  const startAt = quotaStartAt !== undefined && quotaStartAt < endAt ? quotaStartAt : undefined;
  const samePeriod = periods.findIndex((period) =>
    period.usage.window === usage.window &&
    Math.abs(period.usage.resetAt - usage.resetAt) <= ACCOUNT_USAGE_RESET_DRIFT_TOLERANCE_SECONDS
  );
  if (samePeriod < 0) {
    periods.push({ usage, startAt, endAt });
    return;
  }
  const previous = periods[samePeriod]!;
  periods[samePeriod] = {
    usage: previous.usage.totalTokens > usage.totalTokens ? previous.usage : usage,
    startAt: startAt !== undefined && previous.startAt !== undefined
      ? Math.min(startAt, previous.startAt)
      : startAt ?? previous.startAt,
    endAt: Math.max(endAt, previous.endAt)
  };
}

function aggregateReceivedUsagePeriods(
  periods: readonly ObservedUsagePeriod[]
): DashboardAccountLifetimeTokenUsageViewModel | undefined {
  if (periods.length === 0) {
    return undefined;
  }
  // A longer quota window can cover the same activity as one or more shorter
  // windows. Choose the largest sum of mutually disjoint observations.
  const ordered = periods
    .filter((period): period is ObservedUsagePeriod & { startAt: number } => period.startAt !== undefined)
    .sort((a, b) => a.endAt - b.endAt);
  const best: number[] = [0];
  const selectedFrom: Array<number | undefined> = [];
  for (let index = 0; index < ordered.length; index++) {
    const period = ordered[index]!;
    const compatible = countPeriodsEndingBy(ordered, index, period.startAt);
    const sum = best[compatible]! + period.usage.totalTokens;
    const previous = best[index]!;
    selectedFrom.push(sum > previous ? compatible : undefined);
    best.push(Math.max(sum, previous));
  }
  const largest = periods.reduce((a, b) => a.usage.totalTokens >= b.usage.totalTokens ? a : b);
  if (largest.usage.totalTokens >= best[ordered.length]!) {
    return summarizeObservedPeriods([largest]);
  }
  const selected: ObservedUsagePeriod[] = [];
  let count = ordered.length;
  while (count > 0) {
    const previous = selectedFrom[count - 1];
    if (previous === undefined) {
      count--;
    } else {
      selected.push(ordered[count - 1]!);
      count = previous;
    }
  }
  return summarizeObservedPeriods(selected);
}

function countPeriodsEndingBy(periods: readonly ObservedUsagePeriod[], limit: number, startAt: number): number {
  let left = 0;
  let right = limit;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (periods[middle]!.endAt <= startAt) {
      left = middle + 1;
    } else {
      right = middle;
    }
  }
  return left;
}

function summarizeObservedPeriods(periods: readonly ObservedUsagePeriod[]): DashboardAccountLifetimeTokenUsageViewModel {
  const totals = emptyTotals();
  const models = new Map<string, DashboardLocalUsageModelViewModel>();
  let lastObservedAt: number | undefined;
  for (const { usage } of periods) {
    addTotals(totals, usage);
    const observedAt = getUsageObservedAt(usage);
    if (observedAt !== undefined) {
      lastObservedAt = Math.max(lastObservedAt ?? 0, observedAt);
    }
    for (const model of usage.byModel) {
      const total = models.get(model.model) ?? { model: model.model, ...emptyTotals() };
      addTotals(total, model);
      models.set(model.model, total);
    }
  }
  return {
    ...totals,
    byModel: [...models.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model)),
    windowCount: periods.length,
    lastObservedAt
  };
}

function getUsageObservedAt(usage: DashboardAccountTokenUsageViewModel): number | undefined {
  const observedAt = "lastObservedAt" in usage && typeof usage.lastObservedAt === "number" && Number.isFinite(usage.lastObservedAt)
    ? usage.lastObservedAt
    : usage.calculatedAt;
  return observedAt !== undefined && Number.isFinite(observedAt) ? observedAt : undefined;
}

export function createEmptyAccountUsageState(): AccountUsageState {
  return {
    schema: ACCOUNT_USAGE_STATE_SCHEMA,
    pendingRequests: [],
    sources: []
  };
}

export function mergeAccountUsageState(base: AccountUsageState, local: AccountUsageState, latest: AccountUsageState): AccountUsageState {
  return normalizeAccountUsageState({
    schema: ACCOUNT_USAGE_STATE_SCHEMA,
    pendingRequests: mergePeerRecords(base.pendingRequests, local.pendingRequests, latest.pendingRequests, (item) => item.requestId),
    queuedRefreshSyncIds: mergePeerRecords(base.queuedRefreshSyncIds ?? [], local.queuedRefreshSyncIds ?? [], latest.queuedRefreshSyncIds ?? [], (id) => id),
    sources: mergePeerRecords(base.sources, local.sources, latest.sources, (item) => item.syncId),
    refreshResults: mergePeerRecords(base.refreshResults ?? [], local.refreshResults ?? [], latest.refreshResults ?? [], (item) => item.syncId)
  });
}

export async function readAccountUsageState(privateRoot: string): Promise<AccountUsageState> {
  try {
    const parsed = JSON.parse(await readFile(getAccountUsageStatePath(privateRoot), "utf8")) as unknown;
    return normalizeAccountUsageState(parsed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn("[codexAccounts] shared account usage cache ignored", error);
    }
    return createEmptyAccountUsageState();
  }
}

export async function writeAccountUsageState(privateRoot: string, state: AccountUsageState): Promise<void> {
  await mkdir(privateRoot, { recursive: true, mode: 0o700 });
  const target = getAccountUsageStatePath(privateRoot);
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(normalizeAccountUsageState(state))}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    await rename(temporary, target);
    await chmod(target, 0o600).catch(() => undefined);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function getAccountUsageStatePath(privateRoot: string): string {
  return path.join(privateRoot, ACCOUNT_USAGE_STATE_FILE_NAME);
}

function normalizeAccountUsageState(value: unknown): AccountUsageState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return createEmptyAccountUsageState();
  }
  const candidate = value as Partial<AccountUsageState>;
  if (candidate.schema !== ACCOUNT_USAGE_STATE_SCHEMA) {
    return createEmptyAccountUsageState();
  }
  return {
    schema: ACCOUNT_USAGE_STATE_SCHEMA,
    pendingRequests: Array.isArray(candidate.pendingRequests)
      ? candidate.pendingRequests.filter(isPendingRequest).slice(-64)
      : [],
    queuedRefreshSyncIds: Array.isArray(candidate.queuedRefreshSyncIds)
      ? Array.from(new Set(candidate.queuedRefreshSyncIds.filter((id) => typeof id === "string")))
      : undefined,
    sources: Array.isArray(candidate.sources) ? candidate.sources.filter(isUsageSource).slice(-64).map((source) => ({
      ...source,
      usageHistory: Array.isArray(source.usageHistory) ? source.usageHistory.filter(isAccountUsageHistory) : undefined
    })) : [],
    refreshResults: Array.isArray(candidate.refreshResults) ? candidate.refreshResults.filter(isRefreshResult).slice(-64) : undefined
  };
}

function isRefreshResult(value: AccountUsageRefreshResult): boolean {
  return Boolean(value && typeof value.syncId === "string" && typeof value.requestId === "string" &&
    Number.isFinite(value.createdAt) && ["updated", "cached", "failed", "timedOut"].includes(value.status));
}

function isPendingRequest(value: unknown): value is AccountUsagePendingRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<AccountUsagePendingRequest>;
  return Boolean(
    typeof candidate.requestId === "string" &&
    typeof candidate.syncId === "string" &&
    (candidate.refresh === undefined || candidate.refresh === true) &&
    typeof candidate.createdAt === "number" &&
    typeof candidate.expiresAt === "number"
  );
}

function isUsageSource(value: unknown): value is AccountUsageSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<AccountUsageSource>;
  return Boolean(
    typeof candidate.syncId === "string" &&
    typeof candidate.sourceUserId === "string" &&
    (candidate.sourceDisplayName === undefined || typeof candidate.sourceDisplayName === "string") &&
    Number.isSafeInteger(candidate.revision) &&
    (candidate.calculatedAt === undefined || typeof candidate.calculatedAt === "number") &&
    typeof candidate.receivedAt === "number" &&
    Array.isArray(candidate.accounts) &&
    candidate.accounts.every(isUsageAccount)
  );
}

function isAccountUsageHistory(entry: AccountUsageHistory): boolean {
  return Boolean(entry && typeof entry.accountId === "string" && Array.isArray(entry.periods) &&
    entry.periods.every((period) => period && Number.isFinite(period.endAt) &&
      (period.startAt === undefined || Number.isFinite(period.startAt) && period.startAt < period.endAt) &&
      period.usage && Number.isFinite(period.usage.resetAt) && Number.isFinite(period.usage.totalTokens) &&
      Array.isArray(period.usage.byModel)));
}

function isUsageAccount(value: unknown): value is AccountUsageSource["accounts"][number] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<AccountUsageSource["accounts"][number]>;
  return typeof candidate.accountId === "string" && candidate.accountId.trim().length > 0;
}
