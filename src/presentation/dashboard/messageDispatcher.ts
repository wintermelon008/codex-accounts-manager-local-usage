import * as vscode from "vscode";
import type { DashboardClientMessage, DashboardSettingKey, DashboardSettingValue } from "../../domain/dashboard/types";

export type DashboardMessageHandlers = {
  onReady: () => void | Promise<void>;
  onAccountOrder: (accountIds: string[]) => void;
  onAccountScope: (accountIds: string[]) => void;
  onAccountPriority: (accountIds: string[]) => void;
  onAction: (message: Extract<DashboardClientMessage, { type: "dashboard:action" }>) => Promise<void>;
  onSetting: (key: DashboardSettingKey, value: DashboardSettingValue) => Promise<void>;
  onPickCodexAppPath: () => Promise<void>;
  onClearCodexAppPath: () => Promise<void>;
  onOpenSettingsJson: () => Promise<void>;
};

export async function dispatchDashboardClientMessage(
  message: DashboardClientMessage,
  handlers: DashboardMessageHandlers
): Promise<void> {
  switch (message.type) {
    case "dashboard:ready":
      await handlers.onReady();
      return;
    case "dashboard:account-order":
      handlers.onAccountOrder(message.accountIds);
      return;
    case "dashboard:account-scope":
      handlers.onAccountScope(message.accountIds);
      return;
    case "dashboard:account-priority":
      handlers.onAccountPriority(message.accountIds);
      return;
    case "dashboard:action":
      await handlers.onAction(message);
      return;
    case "dashboard:setting":
      await handlers.onSetting(message.key, message.value);
      return;
    case "dashboard:pickCodexAppPath":
      await handlers.onPickCodexAppPath();
      return;
    case "dashboard:clearCodexAppPath":
      await handlers.onClearCodexAppPath();
      return;
    case "dashboard:shareIdeThread":
      await vscode.commands.executeCommand("codexAccounts.shareIdeThread");
      return;
    case "dashboard:openSettingsJson":
      await handlers.onOpenSettingsJson();
      return;
    default:
      return;
  }
}

export async function clearDashboardCodexAppPath(): Promise<void> {
  await vscode.workspace
    .getConfiguration("codexAccounts")
    .update("codexAppPath", "", vscode.ConfigurationTarget.Global);
}

export async function openDashboardSettingsJson(): Promise<void> {
  await vscode.commands.executeCommand("workbench.action.openSettingsJson");
}
