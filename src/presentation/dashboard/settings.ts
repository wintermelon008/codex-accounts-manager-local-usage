import * as vscode from "vscode";
import { getDashboardCopy } from "../../application/dashboard/copy";
import type { DashboardSettingKey, DashboardSettingValue } from "../../domain/dashboard/types";
import {
  ExtensionSettingsStore,
  getCodexAccountsConfiguration,
  normalizeAutoRefreshMinutes,
  normalizeDashboardTheme,
  normalizeHotSwitchGraceSeconds,
  normalizeHotSwitchLongTurnPolicy,
  normalizeLocalUsageRange,
  normalizeLocalUsageRanges,
  normalizeSharedUsageSyncIntervalMinutes,
  normalizeProxyAddresses,
  normalizeSeamlessQuotaBandSize,
  normalizeSeamlessSwitchThreshold,
  isValidWeeklyQuotaThreshold,
  resolveWeeklyQuotaThresholds
} from "../../infrastructure/config/extensionSettings";
import { isSupportedProxyUrl } from "../../infrastructure/config/proxyEnvironment";
import { isDashboardLanguageOption } from "../../localization/languages";
import { resetSeamlessSwitchRuntimeState } from "../workbench/seamlessSwitchState";

type DashboardConfigurationKey = DashboardSettingKey | "codexAppPath";

export async function handleDashboardSettingUpdate(
  key: DashboardSettingKey,
  value: DashboardSettingValue
): Promise<boolean> {
  const config = getCodexAccountsConfiguration();
  let updated = false;

  switch (key) {
    case "dashboardTheme":
      if (typeof value === "string") {
        await updateDashboardConfiguration(config, key, normalizeDashboardTheme(value));
        updated = true;
      }
      break;
    case "accountIsolationEnabled":
      if (typeof value !== "boolean" || vscode.env.remoteName) return false;
      await config.update(key, value, vscode.ConfigurationTarget.Global);
      return true;
    case "codexAppRestartEnabled":
    case "advancedAppearanceEnabled":
    case "forceFastModeEnabled":
    case "autoStartQuotaCountdownEnabled":
    case "autoSwitchEnabled":
    case "seamlessSwitchEnabled":
    case "seamlessSwitchQuotaBandsEnabled":
    case "seamlessSwitchLowQuotaEnabled":
    case "seamlessSwitchGroupAVisible":
    case "seamlessSwitchGroupBVisible":
    case "seamlessSwitchGroupCVisible":
    case "hourlyQuotaControlEnabled":
    case "autoSwitchReloadWindowEnabled":
    case "backgroundTokenRefreshEnabled":
    case "quotaWarningEnabled":
    case "debugNetwork":
    case "localUsageShowEquivalentPrice":
      if (typeof value === "boolean") {
        await updateDashboardConfiguration(config, key, value);
        if (
          key === "seamlessSwitchEnabled" ||
          key === "seamlessSwitchQuotaBandsEnabled" ||
          key === "seamlessSwitchGroupAVisible" ||
          key === "seamlessSwitchGroupBVisible" ||
          key === "seamlessSwitchGroupCVisible"
        ) {
          resetSeamlessSwitchRuntimeState();
        }
        updated = true;
      }
      break;
    case "sharedUsageSyncIntervalMinutes":
      if (typeof value === "number") {
        await updateDashboardConfiguration(config, key, normalizeSharedUsageSyncIntervalMinutes(value));
        updated = true;
      }
      break;
    case "seamlessSwitchQuotaBandSize":
      if (typeof value === "number") {
        await updateDashboardConfiguration(config, key, normalizeSeamlessQuotaBandSize(value));
        resetSeamlessSwitchRuntimeState();
        updated = true;
      }
      break;
    case "seamlessSwitchThreshold":
      if (typeof value === "number") {
        await updateDashboardConfiguration(config, key, normalizeSeamlessSwitchThreshold(value));
        updated = true;
      }
      break;
    case "codexAppRestartMode":
      if (value === "auto" || value === "manual") {
        await updateDashboardConfiguration(config, key, value);
        updated = true;
      }
      break;
    case "hotSwitchLongTurnPolicy":
      if (typeof value === "string") {
        await updateDashboardConfiguration(config, key, normalizeHotSwitchLongTurnPolicy(value));
        updated = true;
      }
      break;
    case "autoSwitchHourlyThreshold":
    case "autoSwitchWeeklyThreshold":
    case "quotaWarningThreshold":
    case "quotaGreenThreshold":
    case "quotaYellowThreshold":
    case "autoSwitchLockMinutes":
      if (typeof value === "number") {
        await updateDashboardConfiguration(config, key, value);
        updated = true;
      }
      break;
    case "hideWeeklyQuotaThreshold":
    case "unhideWeeklyQuotaThreshold":
      if (isValidWeeklyQuotaThreshold(value)) {
        const current = resolveWeeklyQuotaThresholds(config);
        const next =
          key === "hideWeeklyQuotaThreshold"
            ? { hide: value, unhide: current.unhide }
            : { hide: current.hide, unhide: value };
        if (next.hide <= next.unhide) {
          await updateDashboardConfiguration(config, key, value);
          updated = true;
        }
      }
      break;
    case "hotSwitchGraceSeconds":
      if (typeof value === "number") {
        await updateDashboardConfiguration(config, key, normalizeHotSwitchGraceSeconds(value));
        updated = true;
      }
      break;
    case "autoRefreshMinutes":
      if (typeof value === "number") {
        await updateDashboardConfiguration(config, key, normalizeAutoRefreshMinutes(value));
        updated = true;
      }
      break;
    case "localUsageDefaultRange":
      if (typeof value === "string") {
        await updateDashboardConfiguration(config, key, normalizeLocalUsageRange(value));
        updated = true;
      }
      break;
    case "localUsageEnabledRanges":
      if (Array.isArray(value)) {
        await updateDashboardConfiguration(config, key, normalizeLocalUsageRanges(value));
        updated = true;
      }
      break;
    case "displayLanguage":
      if (typeof value === "string" && isDashboardLanguageOption(value)) {
        await updateDashboardConfiguration(config, key, value);
        updated = true;
      }
      break;
    case "proxyAddress": {
      if (typeof value === "string") {
        const normalized = value.trim();
        const options = normalizeProxyAddresses(config.get<unknown>("proxyAddresses", [""]));
        if ((normalized === "" || isSupportedProxyUrl(normalized)) && options.includes(normalized)) {
          await updateDashboardConfiguration(config, key, normalized);
          updated = true;
        }
      }
      break;
    }
    default:
      return false;
  }

  return updated;
}

async function updateDashboardConfiguration(
  config: vscode.WorkspaceConfiguration,
  key: DashboardConfigurationKey,
  value: DashboardSettingValue
): Promise<void> {
  await config.update(key, value, resolveConfigurationTarget(config, key));
}

function resolveConfigurationTarget(
  config: vscode.WorkspaceConfiguration,
  key: DashboardConfigurationKey
): vscode.ConfigurationTarget {
  const inspected = config.inspect(key);
  if (inspected?.workspaceFolderValue !== undefined) {
    return vscode.ConfigurationTarget.WorkspaceFolder;
  }
  if (inspected?.workspaceValue !== undefined) {
    return vscode.ConfigurationTarget.Workspace;
  }
  return vscode.ConfigurationTarget.Global;
}

export async function pickDashboardCodexAppPath(
  settingsStore: Pick<ExtensionSettingsStore, "resolveLanguage">
): Promise<void> {
  const pickerCopy = getDashboardCopy(settingsStore.resolveLanguage());
  const selected = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: pickerCopy.pickPath
  });

  if (!selected?.[0]) {
    return;
  }

  const config = getCodexAccountsConfiguration();
  const target = resolveConfigurationTarget(config, "codexAppPath");
  await config.update("codexAppPath", selected[0].fsPath, target);
}
