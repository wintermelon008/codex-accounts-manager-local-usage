import { useEffect, useState } from "preact/hooks";
import type {
  DashboardActionName,
  DashboardActionPayload,
  DashboardSharingPeerViewModel,
  DashboardSharingViewModel
} from "../../src/domain/dashboard/types";
import type { DashboardLanguage } from "../../src/localization/languages";
import { normalizePeerNote } from "../../src/sharing/peerNote";
import { ModalShell } from "./primitives";

type SharingAction = (action: DashboardActionName, accountId?: string, payload?: DashboardActionPayload) => void;
type PeerNoteDraft = { text: string; submitted?: string };

function getPeerDisplayLabel(peer: DashboardSharingPeerViewModel): string {
  const note = peer.note?.trim();
  return note ? note : peer.displayName;
}

export function SharingModal(props: {
  open: boolean;
  lang: DashboardLanguage;
  sharing?: DashboardSharingViewModel;
  accountIds: readonly string[];
  pending: boolean;
  onClose: () => void;
  onAction: SharingAction;
}) {
  const [peerId, setPeerId] = useState("");
  const [noteDrafts, setNoteDrafts] = useState<Record<string, PeerNoteDraft>>({});
  const [invitation, setInvitation] = useState("");
  const [addressDraft, setAddressDraft] = useState<string>();
  const [sharePeerId, setSharePeerId] = useState("");
  const [sharingMode, setSharingMode] = useState<"renewalSync" | "lease">("renewalSync");
  const [shareDeadlineMs, setShareDeadlineMs] = useState(24 * 60 * 60 * 1_000);
  const zh = props.lang === "zh";
  const hant = props.lang === "zh-hant";
  const localized = (simplified: string, traditional: string, english: string): string =>
    zh ? simplified : hant ? traditional : english;
  const defaultAddress = props.sharing?.directAddress ?? props.sharing?.suggestedDirectAddress ?? "";
  const listenAddress = (addressDraft ?? defaultAddress).trim();
  const invitationText = invitation.trim();
  const peers = props.sharing?.peers;

  useEffect(() => {
    if (!peers) {
      return;
    }
    setNoteDrafts((current) => {
      let next = current;
      for (const [userId, draft] of Object.entries(current)) {
        const peer = peers.find((entry) => entry.userId === userId);
        if (!peer || draft.submitted === (peer.note ?? "")) {
          if (next === current) {
            next = { ...current };
          }
          delete next[userId];
        }
      }
      return next;
    });
  }, [peers]);

  useEffect(() => {
    const trustedPeers = (props.sharing?.peers ?? []).filter((peer) => peer.relationship === "trusted");
    if (!trustedPeers.some((peer) => peer.userId === sharePeerId)) {
      setSharePeerId(trustedPeers[0]?.userId ?? "");
    }
  }, [props.sharing?.peers, sharePeerId]);

  useEffect(() => {
    if (props.open) {
      setSharingMode("renewalSync");
    }
    setInvitation("");
    setAddressDraft(undefined);
  }, [props.open]);

  const submitDirectInvitation = (event: Event): void => {
    event.preventDefault();
    props.onAction("manageSharing", undefined, {
      sharingOperation: "joinDirect",
      text: invitationText || undefined
    });
    setInvitation("");
  };

  const savePeerNote = (peer: DashboardSharingPeerViewModel): void => {
    const userId = peer.userId;
    const note = noteDrafts[userId]?.text ?? peer.note ?? "";
    setNoteDrafts((current) => {
      const draft = current[userId];
      return draft?.text === note
        ? { ...current, [userId]: { text: note, submitted: normalizePeerNote(note) } }
        : current;
    });
    props.onAction("manageSharing", undefined, {
      sharingOperation: "setPeerNote",
      sharingUserId: userId,
      sharingNote: note
    });
  };

  const submitListenAddress = (event: Event): void => {
    event.preventDefault();
    if (listenAddress) {
      props.onAction("manageSharing", undefined, {
        sharingOperation: "configureDirect",
        url: listenAddress
      });
    }
  };

  const submitPeer = (event: Event): void => {
    event.preventDefault();
    const normalized = peerId.trim();
    if (!normalized) {
      return;
    }
    props.onAction("manageSharing", undefined, {
      sharingOperation: "addPeer",
      sharingUserId: normalized
    });
    setPeerId("");
  };

  const submitShare = (): void => {
    if (!sharePeerId || props.accountIds.length === 0) {
      return;
    }
    props.onAction("shareAccounts", undefined, {
      accountIds: [...props.accountIds],
      sharingPeerUserId: sharePeerId,
      sharingMode,
      ...(sharingMode === "lease" ? { sharingDeadlineMs: shareDeadlineMs } : {})
    });
    props.onClose();
  };

  return (
    <ModalShell
      open={props.open}
      title={localized("账号共享", "帳號共享", "Account sharing")}
      closeLabel={localized("关闭", "關閉", "Close")}
      className="sharing-modal"
      onClose={props.onClose}
    >
      {!props.sharing ? (
        <div class="modal-note">
          {localized("共享服务尚未启动。", "共享服務尚未啟動。", "Sharing is not ready yet.")}
        </div>
      ) : (
        <div class="sharing-modal-stack">
          <section class="sharing-panel-section sharing-identity-section">
            <div class="sharing-section-title">{localized("我的共享 ID", "我的共享 ID", "My sharing ID")}</div>
            <div class="sharing-id-row">
              <code>{props.sharing.userId}</code>
              <button
                class="modal-secondary-btn"
                type="button"
                disabled={props.pending}
                onClick={() => props.onAction("copyText", undefined, { text: props.sharing?.userId ?? "" })}
              >
                {localized("复制", "複製", "Copy")}
              </button>
            </div>
            <div class={`sharing-sync-status ${props.sharing.lastSyncError ? "has-error" : ""}`}>
              {props.sharing.lastSyncError
                ? `${localized("同步失败", "同步失敗", "Sync failed")}: ${props.sharing.lastSyncError}`
                : props.sharing.lastSyncAt
                  ? `${localized("最近同步", "最近同步", "Last sync")}: ${new Date(props.sharing.lastSyncAt).toLocaleTimeString()}`
                  : localized("尚未完成同步。", "尚未完成同步。", "No sync completed yet.")}
            </div>
            <div class="sharing-inline-actions">
              <button
                class="modal-secondary-btn"
                type="button"
                disabled={props.pending}
                onClick={() => props.onAction("manageSharing", undefined, { sharingOperation: "refreshStatus" })}
              >
                {localized("刷新状态", "刷新狀態", "Refresh status")}
              </button>
              <button
                class="modal-secondary-btn"
                type="button"
                disabled={props.pending}
                onClick={() => props.onAction("manageSharing", undefined, { sharingOperation: "sync" })}
              >
                {localized("立即同步", "立即同步", "Sync now")}
              </button>
              <button
                class="modal-secondary-btn sharing-danger-text"
                type="button"
                disabled={props.pending}
                onClick={() => props.onAction("manageSharing", undefined, { sharingOperation: "resetIdentity" })}
              >
                {localized("重新生成 ID", "重新產生 ID", "Regenerate ID")}
              </button>
            </div>
          </section>

          <section class="sharing-panel-section">
            <div class="sharing-section-title">{localized("直连好友", "直連好友", "Direct sharing")}</div>
            <div class="sharing-inline-actions">
              <button
                class="modal-primary-btn"
                type="button"
                disabled={props.pending || !listenAddress}
                onClick={() => props.onAction("manageSharing", undefined, {
                  sharingOperation: "copyDirectInvitation",
                  url: listenAddress
                })}
              >
                {localized("复制直连邀请", "複製直連邀請", "Copy invitation")}
              </button>
            </div>
            <form class="sharing-add-form" onSubmit={submitDirectInvitation}>
              <input
                class="modal-input"
                type="text"
                value={invitation}
                aria-label={localized("好友邀请", "好友邀請", "Friend's invitation")}
                placeholder={localized("好友邀请（manager-peer:…）", "好友邀請（manager-peer:…）", "Friend's invitation (manager-peer:…)")}
                autoComplete="off"
                spellcheck={false}
                disabled={props.pending}
                onInput={(event) => setInvitation(event.currentTarget.value)}
              />
              <button class="modal-secondary-btn" type="submit" disabled={props.pending}>
                {invitationText
                  ? localized("发送请求", "傳送請求", "Send request")
                  : localized("粘贴并发送", "貼上並傳送", "Paste and send")}
              </button>
            </form>
            <details class="modal-disclosure" open={!defaultAddress}>
              <summary>{localized("本机监听设置", "本機監聽設定", "Listening address settings")}</summary>
              <form class="modal-disclosure-body" onSubmit={submitListenAddress}>
                <div class="sharing-add-form">
                  <input
                    class="modal-input"
                    type="text"
                    value={addressDraft ?? defaultAddress}
                    aria-label={localized("本机 Tailscale 或局域网地址", "本機 Tailscale 或區域網路位址", "This device's Tailscale or LAN address")}
                    placeholder="http://100.x.x.x:43121"
                    autoComplete="off"
                    spellcheck={false}
                    disabled={props.pending}
                    onInput={(event) => setAddressDraft(event.currentTarget.value)}
                  />
                  <button
                    class="modal-secondary-btn"
                    type="submit"
                    disabled={props.pending || !listenAddress || listenAddress === props.sharing.directAddress}
                  >
                    {localized("保存地址", "儲存位址", "Save address")}
                  </button>
                </div>
              </form>
            </details>
          </section>

          {props.sharing.pendingRequests.length > 0 ? (
            <section class="sharing-panel-section">
              <div class="sharing-section-title">
                {localized("待处理请求", "待處理請求", "Pending requests")} ({props.sharing.pendingRequests.length})
              </div>
              <div class="sharing-request-list">
                {props.sharing.pendingRequests.map((request) => (
                  <div class="sharing-request-row" key={request.id}>
                    <div class="sharing-peer-copy">
                      <strong>{request.fromDisplayName}</strong>
                      <code>{request.fromUserId}</code>
                    </div>
                    <div class="sharing-inline-actions">
                      <button
                        class="modal-primary-btn"
                        type="button"
                        disabled={props.pending}
                        onClick={() =>
                          props.onAction("manageSharing", undefined, {
                            sharingOperation: "acceptRequest",
                            sharingRequestId: request.id
                          })
                        }
                      >
                        {localized("接受", "接受", "Accept")}
                      </button>
                      <button
                        class="modal-secondary-btn"
                        type="button"
                        disabled={props.pending}
                        onClick={() =>
                          props.onAction("manageSharing", undefined, {
                            sharingOperation: "rejectRequest",
                            sharingRequestId: request.id
                          })
                        }
                      >
                        {localized("拒绝", "拒絕", "Reject")}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {props.accountIds.length > 0 ? (
            <section class="sharing-panel-section sharing-start-section">
              <div class="sharing-section-title">
                {localized("共享所选账号", "共享所選帳號", "Share selected accounts")}
              </div>
              <div class="modal-note">
                {sharingMode === "renewalSync"
                  ? localized(
                      `当前选择 ${props.accountIds.length} 个账号。主设备保留账号可见和使用，并负责续期；从设备只接收凭据更新。`,
                      `目前選擇 ${props.accountIds.length} 個帳號。主設備保留帳號可見和使用，並負責續期；從設備只接收憑證更新。`,
                      `${props.accountIds.length} account(s) selected. The primary keeps using and renewing them; followers only receive credential updates.`
                    )
                  : localized(
                      `当前选择 ${props.accountIds.length} 个账号。限时借出期间，账号会从主设备无感池移出并在归还后恢复。`,
                      `目前選擇 ${props.accountIds.length} 個帳號。限時借出期間，帳號會從主設備無感池移出並在歸還後恢復。`,
                      `${props.accountIds.length} account(s) selected. A timed loan removes them from the primary seamless pool until return.`
                    )}
              </div>
              <div class="sharing-share-form">
                <label class="sharing-form-field">
                  <span>{localized("共享给", "共享給", "Share with")}</span>
                  <select
                    class="modal-input"
                    value={sharePeerId}
                    onChange={(event) => setSharePeerId(event.currentTarget.value)}
                  >
                    {(props.sharing.peers ?? [])
                      .filter((peer) => peer.relationship === "trusted")
                      .map((peer) => (
                        <option key={peer.userId} value={peer.userId}>
                          {getPeerDisplayLabel(peer)} · {peer.userId}
                        </option>
                      ))}
                  </select>
                </label>
                <label class="sharing-form-field">
                  <span>{localized("方式", "方式", "Mode")}</span>
                  <select
                    class="modal-input"
                    value={sharingMode}
                    onChange={(event) => setSharingMode(event.currentTarget.value as "renewalSync" | "lease")}
                  >
                    <option value="renewalSync">
                      {localized("主设备续期同步", "主設備續期同步", "Primary renewal sync")}
                    </option>
                    <option value="lease">{localized("限时借出", "限時借出", "Timed loan")}</option>
                  </select>
                </label>
                {sharingMode === "lease" ? (
                  <label class="sharing-form-field">
                    <span>{localized("归还期限", "歸還期限", "Return deadline")}</span>
                    <select
                      class="modal-input"
                      value={String(shareDeadlineMs)}
                      onChange={(event) => setShareDeadlineMs(Number(event.currentTarget.value))}
                    >
                      <option value={String(10 * 60 * 1_000)}>{localized("10 分钟", "10 分鐘", "10 minutes")}</option>
                      <option value={String(30 * 60 * 1_000)}>{localized("30 分钟", "30 分鐘", "30 minutes")}</option>
                      <option value={String(60 * 60 * 1_000)}>{localized("1 小时", "1 小時", "1 hour")}</option>
                      <option value={String(6 * 60 * 60 * 1_000)}>{localized("6 小时", "6 小時", "6 hours")}</option>
                      <option value={String(24 * 60 * 60 * 1_000)}>
                        {localized("24 小时", "24 小時", "24 hours")}
                      </option>
                      <option value={String(3 * 24 * 60 * 60 * 1_000)}>{localized("3 天", "3 天", "3 days")}</option>
                    </select>
                  </label>
                ) : null}
              </div>
              <button
                class="modal-primary-btn"
                type="button"
                disabled={!sharePeerId || props.pending}
                onClick={submitShare}
              >
                {sharingMode === "renewalSync"
                  ? localized("开始续期同步", "開始續期同步", "Start renewal sync")
                  : localized("开始借出", "開始借出", "Start loan")}
              </button>
            </section>
          ) : null}

          {(props.sharing.credentialSyncs?.length ?? 0) > 0 ? (
            <section class="sharing-panel-section">
              <div class="sharing-section-title">{localized("续期同步", "續期同步", "Renewal sync")}</div>
              <div class="sharing-peer-list">
                {(props.sharing.credentialSyncs ?? []).map((sync) => {
                  const peer = props.sharing?.peers.find((peer) => peer.userId === sync.peerUserId);
                  const peerNote = peer?.note?.trim();
                  const peerLabel = peerNote?.length ? peerNote : sync.peerDisplayName;
                  const awaitingUpgrade = sync.state === "awaitingUpgrade";
                  return (
                    <div class="sharing-peer-row" key={sync.syncId}>
                      <div class="sharing-peer-copy">
                        <strong>
                          {sync.role === "primary"
                            ? localized("主设备", "主設備", "Primary")
                            : localized("从设备", "從設備", "Follower")}
                          {peerLabel ? ` · ${peerLabel}` : ""}
                        </strong>
                        <code>{sync.peerUserId}</code>
                        <span class="sharing-peer-state">
                          {sync.transport === "direct" ? localized("直连 · ", "直連 · ", "Direct · ") : ""}
                          {awaitingUpgrade
                            ? localized("等待从端升级 · 自动恢复", "等待從端升級 · 自動恢復", "Resumes after follower upgrade")
                            : sync.state === "pending"
                              ? localized("等待同步", "等待同步", "Waiting to sync")
                              : localized(
                                  `账号 ${sync.accountIds.length} · 版本 ${sync.version}`,
                                  `帳號 ${sync.accountIds.length} · 版本 ${sync.version}`,
                                  `${sync.accountIds.length} account(s) · version ${sync.version}`
                                )}
                        </span>
                      </div>
                      {sync.role === "primary" && sync.state === "active" && !sync.transport && peer?.direct ? (
                        <button
                          class="modal-secondary-btn"
                          type="button"
                          disabled={props.pending}
                          onClick={() => props.onAction("manageSharing", undefined, {
                            sharingOperation: "migrateSync", sharingSyncId: sync.syncId
                          })}
                        >
                          {localized("迁到直连", "遷到直連", "Move to direct")}
                        </button>
                      ) : null}
                      <button
                        class="modal-secondary-btn sharing-danger-text"
                        type="button"
                        disabled={props.pending || sync.accountIds.length === 0}
                        onClick={() =>
                          props.onAction("returnSharedAccount", sync.accountIds[0], {
                            sharingSyncId: sync.syncId
                          })
                        }
                      >
                        {awaitingUpgrade
                          ? localized("取消自动恢复", "取消自動恢復", "Cancel auto-resume")
                          : sync.role === "follower"
                            ? localized("归还账号", "歸還帳號", "Return account")
                            : localized("停止同步", "停止同步", "Stop sync")}
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          <section class="sharing-panel-section">
            <div class="sharing-section-title">{localized("好友备注", "好友備註", "Friend notes")}</div>
            {props.sharing.peers.length === 0 ? (
              <div class="modal-note">{localized("还没有好友。", "還沒有好友。", "No friends yet.")}</div>
            ) : (
              <div class="sharing-peer-list">
                {props.sharing.peers.map((peer) => (
                  <div class="sharing-peer-row" key={peer.userId}>
                    <div class="sharing-peer-copy">
                      <strong title={peer.note?.trim() || undefined}>{getPeerDisplayLabel(peer)}</strong>
                      <code>{peer.userId}</code>
                      {peer.relationship === "pending_outgoing" ? (
                        <span class="sharing-peer-state">
                          {localized("等待接受", "等待接受", "Awaiting acceptance")}
                        </span>
                      ) : null}
                      {peer.direct && peer.lastSyncError ? (
                        <span class="sharing-sync-status has-error">{peer.lastSyncError}</span>
                      ) : peer.direct && peer.lastSyncAt ? (
                        <span class="sharing-peer-state">
                          {localized("最近直连", "最近直連", "Last direct exchange")} {new Date(peer.lastSyncAt).toLocaleTimeString()}
                        </span>
                      ) : null}
                    </div>
                    <div class="sharing-note-row">
                      <input
                        class="modal-input"
                        type="text"
                        value={noteDrafts[peer.userId]?.text ?? peer.note ?? ""}
                        placeholder={localized("备注名（仅本机）", "備註名（僅本機）", "Local note")}
                        onInput={(event) => {
                          const text = event.currentTarget.value;
                          setNoteDrafts((current) => ({ ...current, [peer.userId]: { text } }));
                        }}
                      />
                      <button
                        class="modal-secondary-btn"
                        type="button"
                        disabled={props.pending}
                        onClick={() => savePeerNote(peer)}
                      >
                        {localized("保存", "儲存", "Save")}
                      </button>
                      <button
                        class="modal-secondary-btn sharing-danger-text"
                        type="button"
                        disabled={props.pending}
                        onClick={() =>
                          props.onAction("manageSharing", undefined, {
                            sharingOperation: "removePeer",
                            sharingUserId: peer.userId
                          })
                        }
                      >
                        {localized("删除好友", "刪除好友", "Remove")}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {props.sharing.legacyRelayConfigured ? (
            <details class="sharing-panel-section modal-disclosure sharing-legacy-section">
              <summary class="sharing-section-title">
                {localized("旧 Relay 好友", "舊 Relay 好友", "Legacy Relay friends")}
              </summary>
              <div class="sharing-legacy-body">
                {props.sharing.canMigrateLegacySharing ? (
                  <button
                    class="modal-secondary-btn"
                    type="button"
                    disabled={props.pending}
                    onClick={() => props.onAction("manageSharing", undefined, { sharingOperation: "migrateLegacySharing" })}
                  >
                    {localized("一键迁移旧 Relay", "一鍵遷移舊 Relay", "Migrate legacy sharing")}
                  </button>
                ) : null}
                {props.sharing.pendingLegacyMigrations ? (
                  <div class="modal-note" role="status">
                    {localized("等待设备连接或续期确认", "等待裝置連線或續期確認", "Waiting for peer connections or renewal confirmation")}
                    {` (${props.sharing.pendingLegacyMigrations})`}
                  </div>
                ) : null}
                {props.sharing.legacySyncError ? (
                  <div class="sharing-sync-status has-error">{props.sharing.legacySyncError}</div>
                ) : null}
                <form class="sharing-add-form" onSubmit={submitPeer}>
                  <input
                    class="modal-input"
                    type="text"
                    value={peerId}
                    placeholder={localized("输入对方共享 ID", "輸入對方共享 ID", "Enter the other user's sharing ID")}
                    onInput={(event) => setPeerId(event.currentTarget.value)}
                  />
                  <button class="modal-primary-btn" type="submit" disabled={!peerId.trim() || props.pending}>
                    {localized("发送请求", "傳送請求", "Send request")}
                  </button>
                </form>
                <button
                  class="modal-secondary-btn"
                  type="button"
                  disabled={props.pending}
                  onClick={() => props.onAction("manageSharing", undefined, { sharingOperation: "configureRelay" })}
                >
                  {localized("配置旧 Relay", "配置舊 Relay", "Configure legacy Relay")}
                </button>
              </div>
            </details>
          ) : null}
        </div>
      )}
    </ModalShell>
  );
}
