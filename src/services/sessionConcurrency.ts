import type { AccountActivityTurn } from "../core/types";
import { activityKey, mergeHourlyActivity, retainHourlyActivity } from "../application/accounts/accountConcurrency";

/** Thread and turn identifiers are used only while parsing a local log. */
export class ScannedTurn {
  accountId?: string;
  tokens = 0;
  lastTokenAt = 0;
  ambiguous = false;
  readonly samples: AccountActivityTurn["samples"] = [];

  constructor(
    readonly threadId: string,
    readonly turnId: string | undefined,
    readonly start: number
  ) {}

  observe(accountId: string | undefined, tokens: number, timestamp: number): void {
    if (!accountId || (this.accountId && this.accountId !== accountId)) {
      this.ambiguous = true;
      return;
    }
    if (tokens <= 0 || timestamp < this.start) return;
    this.accountId = accountId;
    this.tokens += tokens;
    this.lastTokenAt = Math.max(this.lastTokenAt, timestamp);
    this.samples.push([timestamp, tokens]);
  }
}

export type MeasuredTurn = { turn: ScannedTurn; end: number };

export function scanConcurrency(turns: MeasuredTurn[]): Record<string, AccountActivityTurn[]> {
  const byAccount = new Map<string, AccountActivityTurn[]>();
  for (const { turn, end } of turns) {
    if (!turn.accountId || turn.ambiguous || !(turn.tokens > 0) || end <= turn.start) continue;
    const owned = byAccount.get(turn.accountId) ?? [];
    owned.push({
      id: activityKey(JSON.stringify([turn.threadId, turn.turnId ?? turn.start])),
      session: activityKey(`codex-thread:${turn.threadId}`),
      start: turn.start,
      end,
      totalTokens: turn.tokens,
      samples: turn.samples
    });
    byAccount.set(turn.accountId, owned);
  }

  const result: Record<string, AccountActivityTurn[]> = Object.create(null);
  for (const [accountId, owned] of byAccount) {
    result[accountId] = retainHourlyActivity(mergeHourlyActivity(owned));
  }
  return result;
}

export function mergeScannedConcurrency(
  previous: Record<string, AccountActivityTurn[]> | undefined,
  scanned: Record<string, AccountActivityTurn[]> | undefined
): Record<string, AccountActivityTurn[]> {
  const merged = { ...previous };
  for (const [id, rows] of Object.entries(scanned ?? {})) {
    merged[id] = retainHourlyActivity(mergeHourlyActivity(previous?.[id], rows));
  }
  return merged;
}
