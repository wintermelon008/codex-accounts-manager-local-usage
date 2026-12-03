import type * as vscode from "vscode";
import type { AccountsRepositoryContext } from "../storage";

export const SHARING_ENABLED_KEY = "codexAccounts.accountSharing.enabled.v1";

export type SharingContext = Pick<AccountsRepositoryContext, "extensionUri" | "globalStorageUri" | "secrets"> & {
  globalState: {
    get<T>(key: string, defaultValue?: T): T | undefined;
    update(key: string, value: unknown): Thenable<void>;
  };
};

export type SharingEditor = {
  window: Pick<
    typeof vscode.window,
    "showInformationMessage" | "showWarningMessage" | "showInputBox" | "showQuickPick"
  >;
  workspace: {
    getConfiguration(section: string): Pick<vscode.WorkspaceConfiguration, "get"> & {
      update(key: string, value: unknown, target?: vscode.ConfigurationTarget): Thenable<void>;
    };
  };
  env: Pick<typeof vscode.env, "clipboard">;
  ConfigurationTarget: Pick<typeof vscode.ConfigurationTarget, "Global">;
};

export const SHARING_PREFERENCE_KEYS = [
  "sharingRelayUrl",
  "sharingRelaySshFallback",
  "sharingPeerBackupAddresses",
  "sharedUsageSyncIntervalMinutes",
  "backgroundTokenRefreshEnabled"
] as const;
