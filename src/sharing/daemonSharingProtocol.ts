import type { DashboardSharingViewModel } from "../domain/dashboard/types";
import type { DeviceSharingService } from "./deviceSharingService";

export const DAEMON_SHARING_VIEW_FILE = "manager-sharing-view.json";
export const DAEMON_SHARING_SETTINGS_FILE = "manager-sharing-settings.json";

export type DaemonSharingView = {
  enabled: boolean;
  ready: boolean;
  error?: string;
  sharing?: DashboardSharingViewModel;
};

const actions = {
  poll: (service) => service.poll(),
  setEnabled: (service, args) => service.setEnabled(boolean(args[0])),
  configureDirect: (service, args) => service.configureDirect(text(args[0])),
  createDirectInvitation: (service, args) => service.createDirectInvitation(optionalText(args[0])),
  acceptDirectInvitation: (service, args) => service.acceptDirectInvitation(text(args[0])),
  acceptRequest: (service, args) => service.acceptRequest(text(args[0]), boolean(args[1])),
  startCredentialSyncWithPeer: (service, args) =>
    service.startCredentialSyncWithPeer(accountIds(args[0]), text(args[1])),
  shareAccountsWithPeer: (service, args) => {
    const expiresAt = args[2];
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
      throw new Error("Invalid sharing expiry");
    }
    return service.shareAccountsWithPeer(accountIds(args[0]), text(args[1]), expiresAt);
  },
  stopCredentialSyncForAccount: (service, args) =>
    service.stopCredentialSyncForAccount(text(args[0]), optionalText(args[1])),
  returnAccount: (service, args) => service.returnAccount(text(args[0])),
  refreshRemoteAccountUsage: (service, args) => service.refreshRemoteAccountUsage(text(args[0]), optionalText(args[1])),
  migrateSync: (service, args) => service.migrateSync(text(args[0])),
  migrateLegacySharing: (service) => service.migrateLegacySharing(),
  removePeer: (service, args) => service.removePeer(text(args[0]), true),
  setPeerNote: (service, args) => service.setPeerNote(text(args[0]), text(args[1])),
  resetIdentity: (service) => service.resetIdentity(true),
  addPeerById: (service, args) => service.addPeerById(text(args[0])),
  setRelayUrl: (service, args) => service.setRelayUrl(text(args[0]))
} satisfies Record<string, (service: DeviceSharingService, args: unknown[]) => Promise<unknown>>;

export type DaemonSharingAction = keyof typeof actions;

export function dispatchSharingAction(service: DeviceSharingService, request: unknown): Promise<unknown> {
  if (
    !request ||
    typeof request !== "object" ||
    !("action" in request) ||
    typeof request.action !== "string" ||
    !Object.hasOwn(actions, request.action) ||
    !("args" in request) ||
    !Array.isArray(request.args)
  ) {
    throw new Error("Unknown Manager sharing action");
  }
  return actions[request.action as DaemonSharingAction](service, request.args);
}

function text(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Invalid Manager sharing argument");
  }
  return value;
}

function optionalText(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : text(value);
}

function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new Error("Invalid Manager sharing flag");
  }
  return value;
}

function accountIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    throw new Error("Choose 1–50 accounts to share");
  }
  return value.map(text);
}
