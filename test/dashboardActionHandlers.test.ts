import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { DashboardActionPayload } from "../src/domain/dashboard/types";
import type { DashboardActionContext } from "../src/presentation/dashboard/actionHandlers";
import {
  getActiveManagerIntegrationHost,
  ManagerIntegrationHost,
  setActiveManagerIntegrationHost
} from "../src/integrations";

const { clearStaleCodexSessionLocksMock, consumeResetCreditMock, startQuotaCountdownMock } = vi.hoisted(() => ({
  clearStaleCodexSessionLocksMock: vi.fn(),
  consumeResetCreditMock: vi.fn().mockResolvedValue(undefined),
  startQuotaCountdownMock: vi.fn().mockResolvedValue("started")
}));

vi.mock("../src/services/quota", async () => {
  const actual = await vi.importActual<typeof import("../src/services/quota")>("../src/services/quota");
  return {
    ...actual,
    consumeResetCredit: consumeResetCreditMock
  };
});

vi.mock("../src/application/accounts/quotaCountdown", () => ({
  startQuotaCountdownForAccount: startQuotaCountdownMock
}));

vi.mock("../src/sessions", async () => {
  const actual = await vi.importActual<typeof import("../src/sessions")>("../src/sessions");
  return {
    ...actual,
    clearStaleCodexSessionLocks: clearStaleCodexSessionLocksMock
  };
});

import { executeDashboardActionMessage } from "../src/presentation/dashboard/actionHandlers";

describe("executeDashboardActionMessage", () => {
  it("cancels a waiting sync by its ID after the account marker has been cleared", async () => {
    const stopCredentialSyncForAccount = vi.fn().mockResolvedValue(true);
    const returnAccount = vi.fn();
    const schedulePublishState = vi.fn();
    const result = await executeDashboardActionMessage({
      repo: { getAccount: vi.fn().mockResolvedValue({ id: "owner" }) },
      resolveLanguage: () => "zh",
      schedulePublishState,
      accountSharing: { stopCredentialSyncForAccount, returnAccount }
    } as unknown as DashboardActionContext, {
      type: "dashboard:action", requestId: "cancel-wait", action: "returnSharedAccount",
      accountId: "owner", payload: { sharingSyncId: "wait-1" }
    });
    expect(result.status).toBe("completed");
    expect(stopCredentialSyncForAccount).toHaveBeenCalledExactlyOnceWith("owner", "wait-1");
    expect(returnAccount).not.toHaveBeenCalled();
    expect(schedulePublishState).toHaveBeenCalledOnce();
  });

  it.each<{ payload: DashboardActionPayload; expectedInput: string | undefined }>([
    { payload: { sharingOperation: "copyDirectInvitation", url: "http://127.0.0.1:43121" }, expectedInput: "http://127.0.0.1:43121" },
    { payload: { sharingOperation: "configureDirect", url: "http://127.0.0.1:43121" }, expectedInput: "http://127.0.0.1:43121" },
    { payload: { sharingOperation: "joinDirect", text: "manager-peer:fixture" }, expectedInput: "manager-peer:fixture" },
    { payload: { sharingOperation: "joinDirect" }, expectedInput: undefined }
  ])("forwards the sharing form input for $payload.sharingOperation", async ({ payload, expectedInput }) => {
    const useInput = vi.fn();
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "en",
        schedulePublishState: vi.fn(),
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.21", locale: "en" }),
        accountSharing: { [payload.sharingOperation!]: useInput } as unknown as DashboardActionContext["accountSharing"]
      },
      { type: "dashboard:action", action: "manageSharing", requestId: "req-direct-form", payload }
    );

    expect(result.status).toBe("completed");
    expect(useInput).toHaveBeenCalledWith(expectedInput);
  });

  it("shows the error when submitting a direct invitation fails", async () => {
    const errorMessage = "直连邀请无效或已过期";
    const joinDirect = vi.fn().mockRejectedValue(new Error(errorMessage));
    const showError = vi.mocked(vscode.window.showErrorMessage);
    showError.mockClear();
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "zh",
        schedulePublishState: vi.fn(),
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.21", locale: "zh" }),
        accountSharing: { joinDirect } as unknown as DashboardActionContext["accountSharing"]
      },
      {
        type: "dashboard:action",
        action: "manageSharing",
        requestId: "req-join-direct",
        payload: { sharingOperation: "joinDirect" }
      }
    );

    expect(result).toMatchObject({ status: "failed", errorMessage });
    expect(showError).toHaveBeenCalledWith(errorMessage);
  });

  it("forces a panel state publish for refreshView", async () => {
    const publishState = vi.fn().mockResolvedValue(undefined);
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "en",
        schedulePublishState: vi.fn(),
        publishState,
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({
          version: "0.1.15",
          locale: "en"
        })
      },
      {
        type: "dashboard:action",
        action: "refreshView",
        requestId: "req-1"
      }
    );

    expect(publishState).toHaveBeenCalledWith(true);
    expect(result.status).toBe("completed");
  });

  it("uses the extended Dashboard refresh hook when one is provided", async () => {
    const refreshDashboard = vi.fn().mockResolvedValue(undefined);
    const publishState = vi.fn().mockResolvedValue(undefined);
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "en",
        schedulePublishState: vi.fn(),
        publishState,
        refreshDashboard,
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.19", locale: "en" })
      },
      {
        type: "dashboard:action",
        action: "refreshView",
        requestId: "req-extended-refresh"
      }
    );

    expect(refreshDashboard).toHaveBeenCalledOnce();
    expect(publishState).not.toHaveBeenCalled();
    expect(result.status).toBe("completed");
  });

  it("reloads the VS Code window without consulting the hot-switch runtime", async () => {
    const executeCommand = vi.mocked(vscode.commands.executeCommand);
    executeCommand.mockClear();
    executeCommand.mockResolvedValueOnce(undefined);
    const state = new Map<string, unknown>();
    const globalState = {
      get: vi.fn((key: string) => state.get(key)),
      update: vi.fn(async (key: string, value: unknown) => {
        if (value === undefined) {
          state.delete(key);
        } else {
          state.set(key, value);
        }
      })
    };

    const result = await executeDashboardActionMessage(
      {
        context: { globalState } as unknown as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "en",
        schedulePublishState: vi.fn(),
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.19", locale: "en" })
      },
      {
        type: "dashboard:action",
        action: "restartServices",
        requestId: "req-restart-services"
      }
    );

    expect(executeCommand).toHaveBeenCalledWith("workbench.action.reloadWindow");
    expect(state.get("codexAccounts.restartRecovery.pending.v1")).toMatchObject({ version: 1 });
    expect(result.status).toBe("completed");
  });

  it("removes the recovery marker when the reload command is rejected", async () => {
    const executeCommand = vi.mocked(vscode.commands.executeCommand);
    executeCommand.mockClear();
    executeCommand.mockRejectedValueOnce(new Error("reload unavailable"));
    const state = new Map<string, unknown>();
    const globalState = {
      get: vi.fn((key: string) => state.get(key)),
      update: vi.fn(async (key: string, value: unknown) => {
        if (value === undefined) {
          state.delete(key);
        } else {
          state.set(key, value);
        }
      })
    };

    const result = await executeDashboardActionMessage(
      {
        context: { globalState } as unknown as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "en",
        schedulePublishState: vi.fn(),
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.19", locale: "en" })
      },
      {
        type: "dashboard:action",
        action: "restartServices",
        requestId: "req-restart-services-failed"
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(result.status).toBe("completed");
    expect(state.has("codexAccounts.restartRecovery.pending.v1")).toBe(false);
  });

  it("forces a fresh account index read when sharing status is refreshed", async () => {
    const invalidateExternalStateCaches = vi.fn();
    const poll = vi.fn().mockResolvedValue(undefined);
    const publishState = vi.fn().mockResolvedValue(undefined);
    const schedulePublishState = vi.fn();
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: { invalidateExternalStateCaches } as unknown as DashboardActionContext["repo"],
        resolveLanguage: () => "en",
        schedulePublishState,
        publishState,
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.19", locale: "en" }),
        accountSharing: { poll } as unknown as DashboardActionContext["accountSharing"]
      },
      {
        type: "dashboard:action",
        action: "manageSharing",
        requestId: "req-refresh-sharing-status",
        payload: { sharingOperation: "refreshStatus" }
      }
    );

    expect(invalidateExternalStateCaches).toHaveBeenNthCalledWith(1, { invalidateTokens: false });
    expect(poll).toHaveBeenCalledOnce();
    expect(invalidateExternalStateCaches).toHaveBeenNthCalledWith(2, { invalidateTokens: false });
    expect(publishState).toHaveBeenCalledWith(true);
    expect(schedulePublishState).toHaveBeenCalledOnce();
    expect(result.status).toBe("completed");
  });

  it("runs only local usage aggregation from the single Dashboard refresh action", async () => {
    const refreshLocalUsage = vi.fn().mockResolvedValue(undefined);
    const refreshRemoteAccountUsage = vi.fn().mockResolvedValue(undefined);
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "zh",
        schedulePublishState: vi.fn(),
        publishState: vi.fn(),
        refreshLocalUsage,
        accountSharing: { refreshRemoteAccountUsage } as unknown as DashboardActionContext["accountSharing"],
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "refreshLocalUsage",
        requestId: "req-local-usage-refresh"
      }
    );

    expect(refreshLocalUsage).toHaveBeenCalledOnce();
    expect(refreshRemoteAccountUsage).not.toHaveBeenCalled();
    expect(result.status).toBe("completed");
  });

  it.each(["quota only", "follower pending", "relay failed"])("completes quota refresh with %s", async (mode) => {
    const account = { id: "shared-account" };
    const refreshRemoteAccountUsage = vi.fn(
      () => mode === "relay failed" ? Promise.reject(new Error("Relay unavailable")) : new Promise<void>(() => {})
    );
    const refreshLocalUsage = vi.fn().mockResolvedValue(undefined);
    const quotaCommand = vi.mocked(vscode.commands.executeCommand);
    quotaCommand.mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const includeFollowers = mode !== "quota only";
      const result = await executeDashboardActionMessage(
        {
          context: {} as DashboardActionContext["context"],
          repo: { getAccount: vi.fn().mockResolvedValue(account) } as unknown as DashboardActionContext["repo"],
          resolveLanguage: () => "zh",
          schedulePublishState: vi.fn(),
          publishState: vi.fn(),
          refreshLocalUsage,
          accountSharing: {
            isEnabled: () => true,
            refreshRemoteAccountUsage
          } as unknown as DashboardActionContext["accountSharing"],
          oauth: {} as DashboardActionContext["oauth"],
          announcements: {} as DashboardActionContext["announcements"],
          getAnnouncementOptions: () => ({ version: "0.1.21-l9", locale: "zh" })
        },
        {
          type: "dashboard:action",
          action: "refresh",
          requestId: "req-quota-refresh",
          accountId: account.id,
          payload: includeFollowers ? { refreshFollowerUsage: true } : undefined
        }
      );

      expect(quotaCommand).toHaveBeenCalledExactlyOnceWith("codexAccounts.refreshQuota", account);
      if (includeFollowers) {
        expect(refreshRemoteAccountUsage).toHaveBeenCalledExactlyOnceWith(account.id);
      } else {
        expect(refreshRemoteAccountUsage).not.toHaveBeenCalled();
      }
      expect(refreshLocalUsage).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: "completed", errorMessage: undefined });
      expect(warn).toHaveBeenCalledTimes(mode === "relay failed" ? 1 : 0);
    } finally {
      warn.mockRestore();
    }
  });

  it("force-clears stale Codex session locks and reports active writers", async () => {
    clearStaleCodexSessionLocksMock.mockResolvedValueOnce({
      removedSessionIds: ["stale-session"],
      terminatedSessionIds: ["terminated-session"],
      activeSessionIds: ["active-session"]
    });
    const showWarningMessage = vi.mocked(vscode.window.showWarningMessage);
    showWarningMessage.mockClear();

    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "zh",
        schedulePublishState: vi.fn(),
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "unlockCodexSessionLocks",
        requestId: "req-session-unlock"
      }
    );

    expect(clearStaleCodexSessionLocksMock).toHaveBeenCalledOnce();
    expect(showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining("强制解锁 1 个由其他窗口运行时持有的会话锁")
    );
    expect(result.status).toBe("completed");
  });

  it("repairs runtime after clearing session locks and schedules a verified reload when required", async () => {
    clearStaleCodexSessionLocksMock.mockClear();
    clearStaleCodexSessionLocksMock.mockResolvedValueOnce({
      removedSessionIds: ["stale-session"],
      terminatedSessionIds: [],
      activeSessionIds: []
    });
    const executeCommand = vi.mocked(vscode.commands.executeCommand);
    executeCommand.mockClear();
    executeCommand
      .mockResolvedValueOnce({
        providerRoute: "unknown",
        providerRouteReconciled: false,
        recoveredOwnerPid: 1234,
        requiresReload: true
      })
      .mockResolvedValueOnce(undefined);
    const publishState = vi.fn().mockResolvedValue(undefined);
    const state = new Map<string, unknown>();
    const globalState = {
      get: vi.fn((key: string) => state.get(key)),
      update: vi.fn(async (key: string, value: unknown) => {
        if (value === undefined) {
          state.delete(key);
        } else {
          state.set(key, value);
        }
      })
    };
    const showInformationMessage = vi.mocked(vscode.window.showInformationMessage);
    showInformationMessage.mockClear();

    const result = await executeDashboardActionMessage(
      {
        context: { globalState } as unknown as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "zh",
        schedulePublishState: vi.fn(),
        publishState,
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.19", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "repairRuntime",
        requestId: "req-repair-runtime"
      }
    );
    await Promise.resolve();

    expect(clearStaleCodexSessionLocksMock).toHaveBeenCalledOnce();
    expect(executeCommand).toHaveBeenNthCalledWith(1, "codexAccounts.resetSeamlessSwitchRuntime");
    expect(executeCommand).toHaveBeenNthCalledWith(2, "workbench.action.reloadWindow");
    expect(publishState).toHaveBeenCalledWith(true);
    expect(showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("已回收孤儿 Runtime"));
    expect(state.get("codexAccounts.restartRecovery.pending.v1")).toMatchObject({ version: 1 });
    expect(result.status).toBe("completed");
  });

  it("copies one saved account as Manager-importable JSON without returning tokens to the Webview", async () => {
    const writeText = vi.mocked(vscode.env.clipboard.writeText);
    writeText.mockClear();
    const account = {
      id: "account-copy",
      email: "copy@example.com",
      createdAt: 1,
      updatedAt: 1
    };
    const tokens = {
      idToken: "secret-id-token",
      accessToken: "secret-access-token",
      refreshToken: "secret-refresh-token",
      accountId: "account-token-id"
    };
    const getTokens = vi.fn().mockResolvedValue(tokens);
    const repo = {
      getAccount: vi.fn().mockResolvedValue(account),
      getTokens
    } as unknown as DashboardActionContext["repo"];

    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo,
        resolveLanguage: () => "zh",
        schedulePublishState: vi.fn(),
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "copyAccountImportJson",
        requestId: "req-copy-account-json",
        accountId: account.id
      }
    );

    expect(getTokens).toHaveBeenCalledWith(account.id);
    const copied = JSON.parse(writeText.mock.calls[0]?.[0] as string);
    expect(copied).toEqual({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: tokens.idToken,
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        account_id: tokens.accountId
      },
      last_refresh: expect.any(String)
    });
    expect(result.status).toBe("completed");
    expect(result.payload).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("secret-access-token");
  });

  it("does not offer export credentials for a manual virtual account", async () => {
    const writeText = vi.mocked(vscode.env.clipboard.writeText);
    writeText.mockClear();
    const getTokens = vi.fn();
    const repo = {
      getAccount: vi.fn().mockResolvedValue({
        id: "gateway-account",
        email: "gateway@example.com",
        accountKind: "sub2api",
        manualOnly: true
      }),
      getTokens
    } as unknown as DashboardActionContext["repo"];

    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo,
        resolveLanguage: () => "zh",
        schedulePublishState: vi.fn(),
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "copyAccountImportJson",
        requestId: "req-copy-virtual-json",
        accountId: "gateway-account"
      }
    );

    expect(result.status).toBe("failed");
    expect(getTokens).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("resets seamless-switch runtime state through the registered command", async () => {
    const executeCommandMock = vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined);
    const publishState = vi.fn().mockResolvedValue(undefined);
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "zh",
        schedulePublishState: vi.fn(),
        publishState,
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "resetSeamlessSwitchRuntime",
        requestId: "req-seamless-reset"
      }
    );

    expect(executeCommandMock).toHaveBeenCalledWith("codexAccounts.resetSeamlessSwitchRuntime");
    expect(publishState).toHaveBeenCalledWith(true);
    expect(result.status).toBe("completed");
  });

  it("reloads once when the reset command reclaims an orphan runtime", async () => {
    const executeCommandMock = vi.mocked(vscode.commands.executeCommand);
    executeCommandMock.mockClear();
    executeCommandMock.mockResolvedValueOnce({ requiresReload: true }).mockResolvedValueOnce(undefined);

    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "zh",
        schedulePublishState: vi.fn(),
        publishState: vi.fn().mockResolvedValue(undefined),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "resetSeamlessSwitchRuntime",
        requestId: "req-seamless-reset-reload"
      }
    );

    await Promise.resolve();
    expect(executeCommandMock).toHaveBeenNthCalledWith(1, "codexAccounts.resetSeamlessSwitchRuntime");
    expect(executeCommandMock).toHaveBeenNthCalledWith(2, "workbench.action.reloadWindow");
    expect(result.status).toBe("completed");
  });

  it("waits for quota refresh after consuming a reset credit", async () => {
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue("Reset Rate Limit" as never);
    vi.mocked(vscode.window.showInformationMessage).mockResolvedValue(undefined);
    const executeCommandMock = vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined);
    const requestQuotaCountdownAfterManualReset = vi.fn();
    const repo = {
      getAccount: vi.fn(async () => ({
        id: "account-1",
        email: "dev@example.com",
        accountId: "acct-1",
        quotaSummary: {
          resetCreditsAvailable: 1
        }
      })),
      getTokens: vi.fn(async () => ({
        accessToken: "access-token"
      }))
    } as unknown as DashboardActionContext["repo"];

    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo,
        resolveLanguage: () => "en",
        schedulePublishState: vi.fn(),
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        requestQuotaCountdownAfterManualReset,
        getAnnouncementOptions: () => ({
          version: "0.1.15",
          locale: "en"
        })
      },
      {
        type: "dashboard:action",
        action: "consumeResetCredit",
        requestId: "req-2",
        accountId: "account-1"
      }
    );

    expect(executeCommandMock).toHaveBeenCalledWith(
      "codexAccounts.refreshQuota",
      expect.objectContaining({ id: "account-1" })
    );
    expect(requestQuotaCountdownAfterManualReset).toHaveBeenCalledWith("account-1");
    expect(result.status).toBe("completed");
  });

  it("sends a one-time quota countdown message for selected accounts", async () => {
    const schedulePublishState = vi.fn();
    const account = { id: "account-1", email: "dev@example.com" };
    const repo = {
      getAccount: vi.fn().mockResolvedValue(account)
    } as unknown as DashboardActionContext["repo"];

    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo,
        resolveLanguage: () => "zh",
        schedulePublishState,
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "sendQuotaCountdownOnce",
        requestId: "req-send-countdown",
        payload: { accountIds: [account.id] }
      }
    );

    expect(startQuotaCountdownMock).toHaveBeenCalledWith(repo, account.id);
    expect(schedulePublishState).toHaveBeenCalledOnce();
    expect(result.status).toBe("completed");
  });

  it("removes any selected accounts from the seamless-switch pool", async () => {
    const removeFromBalancePool = vi.fn().mockResolvedValue([]);
    const schedulePublishState = vi.fn();
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: { removeFromBalancePool } as unknown as DashboardActionContext["repo"],
        resolveLanguage: () => "zh",
        schedulePublishState,
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "removeFromBalancePool",
        requestId: "req-remove-pool",
        payload: { accountIds: ["account-1"] }
      }
    );

    expect(removeFromBalancePool).toHaveBeenCalledWith(["account-1"]);
    expect(schedulePublishState).toHaveBeenCalledOnce();
    expect(result.status).toBe("completed");
  });

  it("toggles one saved account's seamless-switch pool membership", async () => {
    const setBalancePoolMembership = vi.fn().mockResolvedValue(undefined);
    const schedulePublishState = vi.fn();
    const account = {
      id: "account-1",
      email: "dev@example.com",
      isActive: false,
      balancePoolEnabled: false,
      createdAt: 1,
      updatedAt: 1
    };
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: {
          getAccount: vi.fn().mockResolvedValue(account),
          setBalancePoolMembership
        } as unknown as DashboardActionContext["repo"],
        resolveLanguage: () => "zh",
        schedulePublishState,
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "toggleBalancePool" as never,
        requestId: "req-toggle-pool",
        accountId: account.id
      }
    );

    expect(setBalancePoolMembership).toHaveBeenCalledWith(account.id, true);
    expect(schedulePublishState).toHaveBeenCalledOnce();
    expect(result.status).toBe("completed");
  });

  it("hides selected accounts and resets the seamless-switch runtime state", async () => {
    const hideAccounts = vi.fn().mockResolvedValue([]);
    const schedulePublishState = vi.fn();
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: { hideAccounts } as unknown as DashboardActionContext["repo"],
        resolveLanguage: () => "zh",
        schedulePublishState,
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "hideAccounts",
        requestId: "req-hide-accounts",
        payload: { accountIds: ["account-1", "account-2"] }
      }
    );

    expect(hideAccounts).toHaveBeenCalledWith(["account-1", "account-2"]);
    expect(schedulePublishState).toHaveBeenCalledOnce();
    expect(result.status).toBe("completed");
    expect(result.payload).toEqual({ affectedAccountIds: ["account-1", "account-2"] });
  });

  it("unhides selected accounts and restores their seamless-switch pool membership", async () => {
    const unhideAccounts = vi.fn().mockResolvedValue([]);
    const schedulePublishState = vi.fn();
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: { unhideAccounts } as unknown as DashboardActionContext["repo"],
        resolveLanguage: () => "en",
        schedulePublishState,
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "en" })
      },
      {
        type: "dashboard:action",
        action: "unhideAccounts",
        requestId: "req-unhide-accounts",
        payload: { accountIds: ["account-1"] }
      }
    );

    expect(unhideAccounts).toHaveBeenCalledWith(["account-1"]);
    expect(schedulePublishState).toHaveBeenCalledOnce();
    expect(result.status).toBe("completed");
  });

  it("can unhide accounts into the seamless-switch pool without retaining their group", async () => {
    const unhideAccounts = vi.fn().mockResolvedValue([]);
    const schedulePublishState = vi.fn();
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: { unhideAccounts } as unknown as DashboardActionContext["repo"],
        resolveLanguage: () => "zh",
        schedulePublishState,
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "unhideAccounts",
        requestId: "req-unhide-ungrouped",
        payload: { accountIds: ["account-1"], clearAccountGroup: true }
      }
    );

    expect(unhideAccounts).toHaveBeenCalledWith(["account-1"], { clearAccountGroup: true });
    expect(schedulePublishState).toHaveBeenCalledOnce();
    expect(result.status).toBe("completed");
  });

  it("sets a selected account group and resets seamless scheduling", async () => {
    const setAccountGroup = vi.fn().mockResolvedValue([]);
    const schedulePublishState = vi.fn();
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: { setAccountGroup } as unknown as DashboardActionContext["repo"],
        resolveLanguage: () => "zh",
        schedulePublishState,
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "zh" })
      },
      {
        type: "dashboard:action",
        action: "setAccountGroup",
        requestId: "req-set-group",
        payload: { accountIds: ["account-1", "account-2"], accountGroup: "C" }
      }
    );

    expect(setAccountGroup).toHaveBeenCalledWith(["account-1", "account-2"], "C");
    expect(schedulePublishState).toHaveBeenCalledOnce();
    expect(result.status).toBe("completed");
  });

  it("passes the Dashboard-visible account ids to one-click quota refresh", async () => {
    const executeCommandMock = vi.mocked(vscode.commands.executeCommand).mockResolvedValue(undefined);
    const result = await executeDashboardActionMessage(
      {
        context: {} as DashboardActionContext["context"],
        repo: {} as DashboardActionContext["repo"],
        resolveLanguage: () => "en",
        schedulePublishState: vi.fn(),
        publishState: vi.fn(),
        oauth: {} as DashboardActionContext["oauth"],
        announcements: {} as DashboardActionContext["announcements"],
        getAnnouncementOptions: () => ({ version: "0.1.16", locale: "en" })
      },
      {
        type: "dashboard:action",
        action: "refreshAll",
        requestId: "req-visible-refresh",
        payload: { accountIds: ["visible-account"] }
      }
    );

    expect(executeCommandMock).toHaveBeenCalledWith("codexAccounts.refreshAllQuotas", {
      accountIds: ["visible-account"]
    });
    expect(result.status).toBe("completed");
  });

  it("cleans linked Mailbox records after Dashboard blocked-account removal", async () => {
    const previousHost = getActiveManagerIntegrationHost();
    const host = new ManagerIntegrationHost({} as never);
    const removeDeactivatedMailboxes = vi.fn(async (emails: readonly string[]) => ({
      requested: emails.length,
      removed: emails.length,
      failed: 0,
      failures: []
    }));
    host.api.registerDashboardIntegration({
      id: "mailbox",
      getViewModel: () => ({ id: "mailbox", title: "Mailbox", status: "ready", actions: [] }),
      runAction: vi.fn(),
      removeDeactivatedMailboxes
    });
    setActiveManagerIntegrationHost(host);
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValue("删除" as never);
    const removeAccount = vi.fn().mockResolvedValue(undefined);

    try {
      const result = await executeDashboardActionMessage(
        {
          context: {} as DashboardActionContext["context"],
          repo: {
            getAccount: vi.fn().mockResolvedValue({ id: "blocked-1", email: "blocked@example.com" }),
            removeAccount
          } as unknown as DashboardActionContext["repo"],
          resolveLanguage: () => "zh",
          schedulePublishState: vi.fn(),
          publishState: vi.fn(),
          oauth: {} as DashboardActionContext["oauth"],
          announcements: {} as DashboardActionContext["announcements"],
          getAnnouncementOptions: () => ({ version: "0.1.19", locale: "zh" })
        },
        {
          type: "dashboard:action",
          action: "batchRemove",
          requestId: "req-remove-blocked",
          payload: { accountIds: ["blocked-1"], removeLinkedMailboxes: true }
        }
      );

      expect(removeAccount).toHaveBeenCalledWith("blocked-1");
      expect(removeDeactivatedMailboxes).toHaveBeenCalledWith(["blocked@example.com"]);
      expect(result.status).toBe("completed");
      expect(result.payload?.batchResult?.mailboxCleanup).toEqual({
        requested: 1,
        removed: 1,
        failed: 0,
        failures: []
      });
    } finally {
      host.dispose();
      setActiveManagerIntegrationHost(previousHost);
    }
  });
});
