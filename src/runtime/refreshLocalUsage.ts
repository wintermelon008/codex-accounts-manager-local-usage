import { AccountsRepository } from "../storage/accounts";
import { createNodeAccountsContext } from "./nodeHost";
import * as path from "node:path";
import { getErrorMessage } from "../core/errors";
import { LocalUsageAnalyticsService } from "../services/localUsageAnalytics";

async function main(): Promise<void> {
  const privateRoot = process.env["CODEX_ACCOUNTS_PRIVATE_DIR"]?.trim();
  if (!privateRoot || !path.isAbsolute(privateRoot)) {
    throw new Error("CODEX_ACCOUNTS_PRIVATE_DIR must be an absolute path");
  }

  const repo = new AccountsRepository(createNodeAccountsContext(privateRoot));
  const usage = new LocalUsageAnalyticsService({
    globalStoragePath: privateRoot,
    listAccounts: () => repo.listAccounts(),
    backgroundRefreshEnabled: false
  });
  const startedAt = Date.now();
  const refreshed = await usage.refreshNow().finally(() => repo.dispose());
  const { status, calculatedAt } = await usage.getSnapshot();
  if (!refreshed || status === "loading" || calculatedAt === undefined || calculatedAt < startedAt) {
    throw new Error("The local usage cache did not receive a fresh snapshot");
  }
  console.info(`[codexAccounts] local usage cache refreshed (${status})`);
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(`[codexAccounts] local usage refresh failed: ${getErrorMessage(error)}`);
    process.exitCode = 1;
  });
}
