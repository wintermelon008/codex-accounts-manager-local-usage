import { createHash, randomUUID } from "node:crypto";
import type { AccountActivityTurn, AccountMetricSource, CodexAccountRecord } from "../../core/types";

export const ACTIVITY_HOUR_MS = 60 * 60 * 1000;

export type AccountSessionActivity = {
  sessionId: string;
  accountId: string;
  active: boolean;
  sampleId?: string;
  observedAt?: number;
  previousTokens?: number;
  tokens?: number;
  durationMs?: number;
};

export type AccountConcurrencySnapshot = {
  current: number;
  max: number;
  totalTokens: number;
  totalDurationMs: number;
  averageTokenRate?: number;
};

export type AccountConcurrencyRecordResult =
  | { changed: false; accountId?: string; snapshot?: AccountConcurrencySnapshot }
  | { changed: true; accountId: string; activity: AccountSessionActivity; snapshot?: AccountConcurrencySnapshot };

type DisplaySnapshot = AccountConcurrencySnapshot & {
  maxConcurrencySource?: AccountMetricSource;
  averageTokenRateSource?: AccountMetricSource;
  nextChangeAt?: number;
};

export function activityKey(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function positive(value?: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

// Retain the latest observed hour for each metric. An idle account can still
// show its last reading, but those samples never enter the current hour.
export function retainHourlyActivity(turns: readonly AccountActivityTurn[]): AccountActivityTurn[] {
  let lastEnd = 0;
  let lastToken = 0;
  for (const turn of turns) {
    lastEnd = Math.max(lastEnd, turn.end);
    lastToken = Math.max(lastToken, turn.samples.at(-1)?.[0] ?? 0);
  }
  return turns
    .filter(
      (turn) =>
        turn.end > lastEnd - ACTIVITY_HOUR_MS || (turn.samples.at(-1)?.[0] ?? -Infinity) > lastToken - ACTIVITY_HOUR_MS
    )
    .map((turn) => ({
      ...turn,
      samples: turn.samples.filter(([at]) => at > lastToken - ACTIVITY_HOUR_MS)
    }));
}

/** Runtime, durable storage and session logs can all report the same turn. */
export function mergeHourlyActivity(...sources: (readonly AccountActivityTurn[] | undefined)[]): AccountActivityTurn[] {
  const turns = new Map<string, AccountActivityTurn>();
  for (const source of sources) {
    for (const turn of source ?? []) {
      const previous = turns.get(turn.id);
      if (
        !previous ||
        turn.end > previous.end ||
        (turn.end === previous.end && turn.totalTokens >= previous.totalTokens)
      ) {
        turns.set(turn.id, turn);
      }
    }
  }
  return [...turns.values()];
}

export function recordHourlyActivity(
  turns: readonly AccountActivityTurn[] = [],
  activity: AccountSessionActivity,
  now = activity.observedAt ?? Date.now(),
  current = 0
): AccountActivityTurn[] {
  const id = activity.sampleId ?? randomUUID();
  const last = turns.find((turn) => turn.id === id);
  if (last && now < last.end) return [...turns];
  // A bare start is an observation at now, not a completed interval.
  const elapsed = activity.active && !positive(activity.tokens) ? 0 : positive(activity.durationMs);
  const tokens = elapsed ? positive(activity.tokens) : 0;
  // Another session can move the entire old turn out of the retained hour
  // while it is still running. Its next cumulative count must stay a delta.
  const prior = Math.max(last?.totalTokens ?? 0, positive(activity.previousTokens));
  const delta = tokens - prior;
  const samples = last?.samples.slice() ?? [];
  if (delta > 0) samples.push([now, delta]);
  const turn: AccountActivityTurn = {
    id,
    session: last?.session ?? activityKey(activity.sessionId),
    // Keep the observed start for concurrency. Subtracting a sub-millisecond
    // duration from a rounded end can move a turn before its actual start.
    start: last?.start ?? now - elapsed,
    end: now,
    ...(elapsed > 0 && { durationMs: elapsed }),
    totalTokens: Math.max(prior, tokens),
    samples
  };
  // A second window may only see the start reports of overlapping turns.
  // Keep the count with its original timestamp so a later update cannot renew it.
  if (last?.peak) turn.peak = last.peak;
  else if (activity.active && current > 1) turn.peak = [now, current];
  return retainHourlyActivity([...turns.filter((item) => item.id !== id), turn]);
}

/** Count each token delta at its observation time and clip the matching turn
 * duration to the window. Multiple sessions contribute their own elapsed time. */
function measureHour(turns: readonly AccountActivityTurn[], now: number, open?: ReadonlySet<string>) {
  const cutoff = now - ACTIVITY_HOUR_MS;
  const events: Array<{ at: number; session: string; change: number }> = [];
  let max = open?.size ?? 0;
  let totalTokens = 0;
  let totalDurationMs = 0;
  let nextChangeAt = Infinity;
  for (const turn of turns) {
    const running = open?.has(turn.id);
    if (turn.start > now || (!running && turn.end <= cutoff)) continue;
    const start = Math.max(turn.start, cutoff);
    const end = Math.min(turn.end, now);
    // Only a live session can extend beyond its last observation. End events
    // sort before starts at a common boundary, so adjacent turns never overlap.
    max = Math.max(max, 1);
    if (turn.peak && turn.peak[0] > cutoff && turn.peak[0] <= now) {
      max = Math.max(max, turn.peak[1]);
      nextChangeAt = Math.min(nextChangeAt, turn.peak[0] + ACTIVITY_HOUR_MS);
    }
    if (running || end > start) {
      events.push({ at: start, session: turn.session, change: 1 });
      if (!running) events.push({ at: end, session: turn.session, change: -1 });
    }
    if (end > cutoff) nextChangeAt = Math.min(nextChangeAt, end + ACTIVITY_HOUR_MS);
    const measuredStart = turn.durationMs != null ? turn.end - turn.durationMs : turn.start;
    const rateStart = Math.max(measuredStart, cutoff);
    if (end <= rateStart) continue;

    let tokens = 0;
    for (const [at, delta] of turn.samples) {
      if (at <= cutoff || at > now) continue;
      tokens += delta;
      nextChangeAt = Math.min(nextChangeAt, at + ACTIVITY_HOUR_MS);
    }
    if (tokens > 0) {
      totalTokens += tokens;
      totalDurationMs += end - rateStart;
      // Once the left edge reaches a measured turn its contribution shrinks
      // continuously, even when there are no new token events.
      nextChangeAt = Math.min(nextChangeAt, measuredStart > cutoff ? measuredStart + ACTIVITY_HOUR_MS : now + 5000);
    }
  }

  const active = new Map<string, number>();
  for (const { session, change } of events.sort((a, b) => a.at - b.at || a.change - b.change)) {
    const count = (active.get(session) ?? 0) + change;
    if (count > 0) active.set(session, count);
    else active.delete(session);
    max = Math.max(max, active.size);
  }
  const result: AccountConcurrencySnapshot = {
    current: open?.size ?? 0,
    max,
    totalTokens,
    totalDurationMs,
    ...(totalDurationMs > 0 ? { averageTokenRate: totalTokens / (totalDurationMs / 1000) } : {})
  };
  return { result, nextChangeAt };
}

function displayHour(
  turns: AccountActivityTurn[],
  now: number,
  open?: ReadonlySet<string>
): DisplaySnapshot | undefined {
  const { result, nextChangeAt } = measureHour(turns, now, open);
  const snapshot: DisplaySnapshot = { ...result };
  const current = { window: "hourly", windowMinutes: 60, period: "current" } as const;
  const previous = { ...current, period: "previous" } as const;
  if (Number.isFinite(nextChangeAt)) snapshot.nextChangeAt = nextChangeAt;
  if (snapshot.max) snapshot.maxConcurrencySource = current;
  if (snapshot.averageTokenRate) snapshot.averageTokenRateSource = current;
  if (!snapshot.max || !snapshot.averageTokenRate) {
    let lastEnd = -Infinity;
    let lastRate = -Infinity;
    for (const turn of turns) {
      if (turn.end > now) continue;
      lastEnd = Math.max(lastEnd, turn.end);
      const tokenAt = turn.samples.at(-1)?.[0];
      if (tokenAt != null) {
        lastRate = Math.max(lastRate, turn.end - tokenAt < ACTIVITY_HOUR_MS ? turn.end : tokenAt);
      }
    }
    if (!snapshot.max && Number.isFinite(lastEnd)) {
      snapshot.max = measureHour(turns, lastEnd).result.max;
      if (snapshot.max) snapshot.maxConcurrencySource = previous;
    }
    if (!snapshot.averageTokenRate && Number.isFinite(lastRate)) {
      const rate = measureHour(turns, lastRate).result;
      if (rate.averageTokenRate) {
        snapshot.totalTokens = rate.totalTokens;
        snapshot.totalDurationMs = rate.totalDurationMs;
        snapshot.averageTokenRate = rate.averageTokenRate;
        snapshot.averageTokenRateSource = previous;
      }
    }
  }
  return snapshot.max || snapshot.averageTokenRate ? snapshot : undefined;
}

export function resolveAccountConcurrencySnapshot(
  account: CodexAccountRecord,
  scanned?: readonly AccountActivityTurn[],
  now = Date.now()
): DisplaySnapshot | undefined {
  return accountConcurrencyTracker.resolve(account.id, account.hourlyActivity, scanned, now);
}

export class AccountConcurrencyTracker {
  private readonly activeSessions = new Map<
    string,
    { accountId: string; id: string; tokens: number; durationMs: number }
  >();
  private readonly turns = new Map<string, AccountActivityTurn[]>();

  record(activity: AccountSessionActivity): AccountConcurrencyRecordResult {
    const sessionId = activity.sessionId.trim();
    const accountId = activity.accountId.trim();
    if (!sessionId || !accountId) return { changed: false };
    const observedAt = Date.now();
    let session = this.activeSessions.get(sessionId);
    const start =
      activity.active &&
      (!session || session.accountId !== accountId || (activity.sampleId != null && session.id !== activity.sampleId));
    if (start) {
      session = { accountId, id: activity.sampleId ?? randomUUID(), tokens: 0, durationMs: 0 };
      this.activeSessions.set(sessionId, session);
    }
    if (!session || (activity.sampleId && session.id !== activity.sampleId)) {
      return { changed: false, accountId, snapshot: this.get(accountId) };
    }

    const owner = session.accountId;
    const previousTokens = session.tokens;
    const tokens = positive(activity.tokens);
    const durationMs = positive(activity.durationMs);
    const advance =
      tokens > 0 &&
      durationMs > 0 &&
      tokens >= session.tokens &&
      durationMs >= session.durationMs &&
      (tokens > session.tokens || durationMs > session.durationMs);
    if (activity.active && !start && !advance) {
      return { changed: false, accountId: owner, snapshot: this.get(owner) };
    }
    if (advance) {
      session.tokens = tokens;
      session.durationMs = durationMs;
    }
    if (!activity.active) this.activeSessions.delete(sessionId);
    const report = { ...activity, accountId: owner, sessionId, sampleId: session.id, observedAt, previousTokens };
    const open = this.openIds(owner);
    const turns = recordHourlyActivity(this.turns.get(owner), report, observedAt, open.size);
    this.turns.set(owner, turns);
    return { changed: true, accountId: owner, activity: report, snapshot: measureHour(turns, observedAt, open).result };
  }

  private openIds(accountId: string): Set<string> {
    const ids = new Set<string>();
    for (const session of this.activeSessions.values()) {
      if (session.accountId === accountId) ids.add(session.id);
    }
    return ids;
  }

  get(accountId: string): AccountConcurrencySnapshot | undefined {
    const id = accountId.trim();
    const turns = this.turns.get(id);
    return turns && measureHour(turns, Date.now(), this.openIds(id)).result;
  }

  resolve(
    id: string,
    stored: AccountActivityTurn[] | undefined,
    scanned: readonly AccountActivityTurn[] | undefined,
    now: number
  ) {
    return displayHour(mergeHourlyActivity(scanned, stored, this.turns.get(id)), now, this.openIds(id));
  }

  reset(): void {
    this.activeSessions.clear();
    this.turns.clear();
  }
}

export const accountConcurrencyTracker = new AccountConcurrencyTracker();
