import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type {
  DashboardAccountUsageSourceViewModel,
  DashboardAccountViewModel,
  DashboardActionPayload,
  DashboardCopy,
  DashboardLocalUsageTokenTotals,
  DashboardSettings,
  DashboardState
} from "../../src/domain/dashboard/types";
import {
  formatTimestamp,
  getAccountHealthCategory,
  getDashboardHealthFilter,
  getDashboardSharingFilter,
  getDashboardAccountCardDomId,
  getSensitiveDisplayValue,
  isAccountInvalid,
  isAccountReauthorizationRequired
} from "./helpers";
import {
  CopyIcon,
  SuccessIcon,
  renderDetailsIcon,
  renderRefreshIcon,
  renderReauthorizeIcon,
  renderReloadIcon,
  renderRemoveIcon,
  renderResetCreditsIcon,
  renderSwitchIcon
} from "./icons";
import { ActionButton } from "./primitives";
import { MetricRow, renderHealthPill } from "./accountMetricPrimitives";
import { AccountDiagnosticPanel } from "./accountDiagnostics";
import { estimateStandardApiCost } from "./localUsageInsights";
import { ClockIcon } from "./wakeupModal";
import { getWakeupCopy } from "../../src/domain/wakeup/copy";

export function SavedAccountCard(props: {
  account: DashboardAccountViewModel;
  lang: DashboardState["lang"];
  copy: DashboardCopy;
  settings: DashboardSettings;
  now: number;
  privacyMode: boolean;
  busy: boolean;
  reloadPromptPending: boolean;
  switchPending: boolean;
  reauthorizePending: boolean;
  refreshPending: boolean;
  sharedUsageRefreshAvailable?: boolean;
  copyImportJsonPending: boolean;
  copyImportJsonSucceeded: boolean;
  shareAccountsPending: boolean;
  returnSharedAccountPending: boolean;
  sharingEnabled?: boolean;
  accountNameCopyPending: boolean;
  accountNameCopySucceeded: boolean;
  removePending: boolean;
  poolTogglePending: boolean;
  consumeResetCreditPending: boolean;
  providerActionPending: boolean;
  priorityNumber?: number;
  prioritySelectionAvailable?: boolean;
  priorityDragging?: boolean;
  onPriorityToggle: () => void;
  onPriorityDragStart: (event: DragEvent) => void;
  onPriorityDragEnd: () => void;
  onPriorityDragOver: (event: DragEvent) => void;
  onPriorityDrop: (event: DragEvent) => void;
  selected: boolean;
  onToggleSelected: () => void;
  onConfigureWakeup: () => void;
  onAction: (
    action:
      | "switch"
      | "reloadPrompt"
      | "reauthorize"
      | "refresh"
      | "copyAccountImportJson"
      | "shareAccounts"
      | "returnSharedAccount"
      | "copyText"
      | "remove"
      | "toggleBalancePool"
      | "consumeResetCredit"
      | "integrationAction"
      | "openExternalUrl",
    accountId?: string,
    payload?: DashboardActionPayload
  ) => void;
  onRequestShare?: () => void;
}) {
  const { account, copy, settings, now, onAction, privacyMode } = props;
  const virtual = account.accountKind === "sub2api" || account.manualOnly === true;
  const priorityEligible =
    settings.seamlessSwitchEnabled &&
    !virtual &&
    !account.isHidden &&
    account.balancePoolEnabled &&
    !account.isCurrentWindowAccount;
  const showPriorityControl =
    props.priorityNumber !== undefined || (priorityEligible && props.prioritySelectionAvailable !== false);
  const emailDisplay = getSensitiveDisplayValue(account.email, privacyMode, "email");
  const backEmailDisplay = getSensitiveDisplayValue(account.email, privacyMode, "email");
  const selectionLabel = props.selected ? copy.deselectAccount : copy.selectAccount;
  const poolToggleLabel = account.isHidden
    ? props.lang === "zh"
      ? "隐藏账号不参与无感切号"
      : props.lang === "zh-hant"
        ? "隱藏帳號不參與無感切換"
        : "Hidden accounts do not participate in seamless switching"
    : account.balancePoolEnabled
      ? props.lang === "zh"
        ? "移出无感切号池"
        : props.lang === "zh-hant"
          ? "移出無感切換池"
          : "Remove from seamless-switch pool"
      : props.lang === "zh"
        ? "加入无感切号池"
        : props.lang === "zh-hant"
          ? "加入無感切換池"
          : "Add to seamless-switch pool";
  const [flipped, setFlipped] = useState(false);
  const [showDiagnostic, setShowDiagnostic] = useState(false);
  const healthFilter = getDashboardHealthFilter(account);
  const sharingFilter = getDashboardSharingFilter(account);
  const syncFollower = account.credentialSyncRole === "follower";
  const syncPrimary = account.credentialSyncRole === "primary";
  const incomingSharedAccount = sharingFilter === "received" || syncFollower;
  const outgoingSharedAccount = sharingFilter === "shared" || syncPrimary;
  const hasErrorHealth = healthFilter === "auth_invalid";
  const hasUsableRenewalWarning = healthFilter === "usable_no_renewal";
  const hasWarningHealth =
    !account.dismissedHealth &&
    ["expiring", "refresh_failed", "refresh_token_invalid"].includes(account.healthKind);
  const hasUnknownHealth = healthFilter === "unknown";
  const hasRecoverableRenewalWarning =
    !account.dismissedHealth &&
    !hasUsableRenewalWarning &&
    getAccountHealthCategory(account.healthKind) === "temporary_error";
  const showReauthorizeButton =
    !virtual &&
    !account.dismissedHealth &&
    (isAccountReauthorizationRequired(account.healthKind) ||
      hasRecoverableRenewalWarning ||
      hasUsableRenewalWarning ||
      hasUnknownHealth);
  const gatewayActive = virtual && account.providerActive;
  const providerCard = virtual ? account.providerCard : undefined;
  const profileSelectionActions =
    providerCard?.actions?.filter((action) => action.id.startsWith("selectProfile:")) ?? [];
  const providerActions = providerCard?.actions?.filter((action) => !action.id.startsWith("selectProfile:")) ?? [];
  const selectedProfileAction = profileSelectionActions.find((action) => action.enabled === false);
  const usesGatewayActionIcons = providerCard?.integrationId === "sub2api-gateway";
  const runProviderAction = (actionId: string): void => {
    if (!providerCard) {
      return;
    }
    onAction("integrationAction", account.id, {
      integrationId: providerCard.integrationId,
      integrationActionId: actionId
    });
  };
  const cardStateClass = [
    account.isActive || account.providerActive ? "active" : "",
    gatewayActive ? "gateway-active" : "",
    account.isHidden ? "is-hidden-account" : "",
    props.busy ? "is-busy" : "",
    props.selected ? "selected" : "",
    hasErrorHealth ? "health-error" : "",
    hasWarningHealth ? "health-warning" : "",
    hasUsableRenewalWarning ? "health-usable" : "",
    hasUnknownHealth ? "health-unknown" : "",
    incomingSharedAccount ? "sharing-incoming" : "",
    outgoingSharedAccount ? "sharing-outgoing" : "",
    props.priorityDragging ? "priority-dragging" : ""
  ]
    .filter(Boolean)
    .join(" ");
  const localQuotaFailed = account.tokenUsageSources?.some((row) => !row.syncId && row.quotaUnavailable);
  const visibleMetrics = virtual ? [] : account.metrics.filter((metric) => metric.visible).map((metric) => {
    if (account.credentialSyncRole && (localQuotaFailed || (metric.resetAt != null && metric.resetAt * 1000 <= now))) {
      return { ...metric, percentage: undefined, requestsLeft: undefined, requestsLimit: undefined, resetAt: undefined };
    }
    return metric;
  });
  const usageCopy = sharedUsageCopy[props.lang === "zh" || props.lang === "zh-hant" ? props.lang : "en"];
  const refreshFollowerUsage =
    syncPrimary &&
    props.sharedUsageRefreshAvailable === true &&
    account.tokenUsageSources?.some((source) => source.sourceRole === "follower" && source.syncId) === true;
  const stopFlip = (event: Event): void => {
    event.stopPropagation();
  };
  const handleFlipKey = (event: KeyboardEvent, nextFlipped: boolean): void => {
    if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) {
      return;
    }

    event.preventDefault();
    setShowDiagnostic(false);
    setFlipped(nextFlipped);
  };

  return (
    <article
      id={getDashboardAccountCardDomId(account.id)}
      class={`saved-card-container ${cardStateClass}`}
      onDragOver={props.priorityNumber !== undefined ? props.onPriorityDragOver : undefined}
      onDrop={props.priorityNumber !== undefined ? props.onPriorityDrop : undefined}
    >
      <div class={`saved-card-inner ${flipped ? "flipped" : ""}`}>
        <section
          class={`saved-card saved-card-front ${cardStateClass}`}
          role="button"
          tabIndex={0}
          aria-label={copy.detailsBtn}
          onClick={() => {
            setShowDiagnostic(false);
            setFlipped(true);
          }}
          onKeyDown={(event) => handleFlipKey(event, true)}
        >
          <div class="saved-head">
            <div class="saved-title">
              <h3>
                <button
                  class={`saved-select-toggle ${props.selected ? "selected" : ""}`}
                  type="button"
                  aria-pressed={props.selected}
                  aria-label={selectionLabel}
                  onClick={(event) => {
                    stopFlip(event);
                    props.onToggleSelected();
                  }}
                >
                  <span class="saved-select-toggle-mark" aria-hidden="true"></span>
                  <span class="saved-control-tip align-left below" aria-hidden="true">
                    {selectionLabel}
                  </span>
                </button>
                <span class="saved-title-text">{emailDisplay}</span>
              </h3>
              <div class="saved-meta">
                <span class="pill plan">{account.planTypeLabel}</span>
                {account.isHidden ? (
                  <span class="pill hidden">
                    {props.lang === "zh" ? "已隐藏" : props.lang === "zh-hant" ? "已隱藏" : "Hidden"}
                  </span>
                ) : null}
                {account.accountGroup ? (
                  <span class={`pill account-group group-${account.accountGroup.toLowerCase()}`}>
                    {resolveAccountGroupLabel(account.accountGroup, props.lang)}
                  </span>
                ) : null}
                {virtual ? (
                  <span class="pill gateway-active">{gatewayActive ? "Gateway · 手动 · 当前" : "Gateway · 手动"}</span>
                ) : null}
                {account.isCurrentWindowAccount && !virtual ? <span class="pill active">{copy.current}</span> : null}
                {account.balancePoolEnabled && !virtual ? (
                  <span class="pill active">
                    {props.lang === "zh" ? "无感" : props.lang === "zh-hant" ? "無感" : "Seamless"}
                  </span>
                ) : null}
                {!virtual && account.sharingState ? (
                  <span class={`pill sharing-pill ${incomingSharedAccount ? "sharing-incoming" : "sharing-outgoing"}`}>
                    {account.sharingState === "received"
                      ? props.lang === "zh" || props.lang === "zh-hant"
                        ? "借入"
                        : "Received"
                      : account.sharingState === "return_pending"
                        ? props.lang === "zh" || props.lang === "zh-hant"
                          ? "待归还"
                          : "Return pending"
                        : props.lang === "zh" || props.lang === "zh-hant"
                          ? "已共享"
                          : "Shared"}
                  </span>
                ) : null}
                {!virtual && account.credentialSyncRole ? (
                  <span class={`pill sharing-pill ${syncFollower ? "sharing-incoming" : "sharing-outgoing"}`}>
                    {syncFollower
                      ? props.lang === "zh" || props.lang === "zh-hant"
                        ? "从设备"
                        : "Follower"
                      : props.lang === "zh" || props.lang === "zh-hant"
                        ? "主设备"
                        : "Primary"}
                  </span>
                ) : null}
                {!virtual ? renderHealthPill(account, props.lang) : null}
              </div>
            </div>
            {showPriorityControl ? (
              <button
                class={`saved-priority-handle ${props.priorityNumber !== undefined ? "is-numbered" : "is-empty"}`}
                type="button"
                aria-label={
                  props.priorityNumber !== undefined
                    ? `Remove account from switch order ${props.priorityNumber}`
                    : "Add account to switch order"
                }
                draggable={props.priorityNumber !== undefined}
                onClick={(event) => {
                  stopFlip(event);
                  props.onPriorityToggle();
                }}
                onDragStart={(event) => {
                  stopFlip(event);
                  props.onPriorityDragStart(event);
                }}
                onDragEnd={(event) => {
                  stopFlip(event);
                  props.onPriorityDragEnd();
                }}
              >
                {props.priorityNumber ?? "+"}
              </button>
            ) : null}
          </div>

          <div class="saved-progress">
            {virtual && providerCard?.metrics?.length ? (
              <div class="saved-provider-usage">
                {providerCard.metrics.map((metric) => (
                  <div class="saved-provider-metric" key={`${metric.label}:${metric.value}`} title={metric.description}>
                    <span>{metric.label}</span>
                    <strong>{metric.value}</strong>
                  </div>
                ))}
              </div>
            ) : visibleMetrics.length > 0 ? (
              visibleMetrics.map((metric) => (
                <MetricRow
                  key={metric.key}
                  metric={metric}
                  lang={props.lang}
                  settings={settings}
                  copy={copy}
                  now={now}
                />
              ))
            ) : !virtual ? (
              <div class="quota-empty-placeholder">{copy.resetUnknown}</div>
            ) : null}
          </div>
          {account.resetCreditsAvailable != null && account.resetCreditsAvailable > 0 ? (
            <div class="saved-credits-line saved-reset-credits-line">
              {copy.resetCreditsLabel ?? "重置次数"}: {account.resetCreditsAvailable}
              {account.resetCreditsNextExpiresAt != null && account.resetCreditsNextExpiresAt > 0
                ? ` (${formatResetCreditsExpiry(account.resetCreditsNextExpiresAt)})`
                : ""}
            </div>
          ) : null}
          {account.tokenUsageSources?.length ? (
            <div class="saved-token-usage-sources">
              {account.tokenUsageSources.map((report) => {
                const source = report.tokenUsage && report.tokenUsage.resetAt * 1000 <= now
                  ? { ...report, tokenUsage: undefined, cycleMismatch: true }
                  : report;
                const status = resolveUsageRefreshStatus(source, now);
                const calculatedAt = source.calculatedAt ?? source.tokenUsage?.calculatedAt;
                const startedAt = usageWindowStart(source, account.metrics);
                return (
                  <div
                    class={`saved-token-usage-source ${source.stale ? "is-stale" : ""}`}
                    key={`${source.sourceUserId}:${source.syncId ?? "local"}`}
                    title={formatAccountTokenUsageSourceTitle(source, props.lang)}
                  >
                    <div class="saved-token-usage-source-info">
                      <span class="saved-token-usage-source-label" title={source.sourceLabel}>{source.sourceLabel}</span>
                    </div>
                    <div class="saved-token-usage-source-value">
                      {formatAccountTokenUsageSource(source, props.lang)}
                      {status ? (
                        <span class="saved-token-usage-source-meta" aria-live="polite">
                          {usageCopy[status]}
                        </span>
                      ) : null}
                    </div>
                    {startedAt || calculatedAt ? (
                      <div class="saved-token-usage-source-time">
                        {source.tokenUsage?.status === "tracking" ? (
                          <span title={formatTimestamp(startedAt, "")}>{usageCopy.start} {startedAt ? compactUsageTime(startedAt) : "—"}</span>
                        ) : null}
                        {calculatedAt ? <span title={formatTimestamp(calculatedAt, "")}>{usageCopy.updatedAt} {compactUsageTime(calculatedAt)}</span> : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : account.tokenUsage ? (
            <>
              <div class="saved-token-usage-line" title={formatAccountTokenUsageTitle(account, props.lang)}>
                {formatAccountTokenUsage(account, props.lang)}
              </div>
            </>
          ) : null}
          <div class="saved-card-divider"></div>
          <div class="saved-actions" onClick={stopFlip}>
            {!virtual ? (
              <button
                class={`saved-control saved-status-toggle saved-pool-toggle ${account.balancePoolEnabled ? "is-checked" : ""} ${props.poolTogglePending ? "is-pending" : ""} ${account.isHidden ? "disabled" : ""}`}
                type="button"
                aria-label={poolToggleLabel}
                aria-pressed={account.balancePoolEnabled}
                disabled={props.busy || account.isHidden}
                onClick={() => onAction("toggleBalancePool", account.id)}
              >
                <span class="saved-status-toggle-indicator" aria-hidden="true">
                  <span></span>
                </span>
                <span class="saved-control-tip align-left" aria-hidden="true">
                  {poolToggleLabel}
                </span>
              </button>
            ) : null}
            {!virtual && account.isActive && !account.isCurrentWindowAccount ? (
              <ActionButton
                icon={renderReloadIcon()}
                iconOnly
                label={copy.reloadBtn}
                pending={props.reloadPromptPending}
                disabled={props.busy}
                onClick={() => onAction("reloadPrompt", account.id)}
              />
            ) : null}
            {showReauthorizeButton ? (
              <ActionButton
                icon={renderReauthorizeIcon()}
                iconOnly
                label={copy.reauthorizeBtn}
                pending={props.reauthorizePending}
                disabled={props.busy}
                onClick={() => onAction("reauthorize", account.id)}
              />
            ) : null}
            <ActionButton
              icon={renderSwitchIcon()}
              iconOnly
              label={copy.switchBtn}
              pending={props.switchPending}
              disabled={props.busy || account.isHidden}
              onClick={() => onAction("switch", account.id)}
            />
            {!virtual && !settings.autoStartQuotaCountdownEnabled ? (
              <ActionButton
                icon={<ClockIcon />}
                iconOnly
                label={getWakeupCopy(props.lang).configureAccount}
                disabled={props.busy}
                onClick={props.onConfigureWakeup}
              />
            ) : null}
            {profileSelectionActions.length > 1 ? (
              <select
                class="saved-provider-profile-select"
                aria-label="选择 Gateway 配置"
                title={selectedProfileAction?.tooltip ?? "选择 Gateway 配置"}
                value={selectedProfileAction?.id ?? profileSelectionActions[0]?.id ?? ""}
                disabled={props.busy || props.providerActionPending}
                onChange={(event) => {
                  const action = profileSelectionActions.find(
                    (candidate) => candidate.id === event.currentTarget.value
                  );
                  if (!action || action.enabled === false) {
                    return;
                  }
                  runProviderAction(action.id);
                }}
              >
                {profileSelectionActions.map((action) => (
                  <option key={action.id} value={action.id} disabled={action.enabled === false} title={action.tooltip}>
                    {action.label}
                  </option>
                ))}
              </select>
            ) : null}
            {providerActions.map((action) => (
              <ActionButton
                key={action.id}
                icon={usesGatewayActionIcons ? renderProviderActionIcon(action.id) : undefined}
                iconOnly={usesGatewayActionIcons}
                label={action.label}
                tooltip={action.tooltip}
                pending={props.providerActionPending}
                disabled={props.busy || action.enabled === false}
                onClick={() => runProviderAction(action.id)}
              />
            ))}
            {!virtual ? (
              <ActionButton
                icon={renderRefreshIcon()}
                iconOnly
                label={copy.refreshBtn}
                pending={props.refreshPending}
                disabled={props.busy}
                onClick={() =>
                  refreshFollowerUsage
                    ? onAction("refresh", account.id, { refreshFollowerUsage: true })
                    : onAction("refresh", account.id)
                }
              />
            ) : null}
            {!virtual ? (
              <ActionButton
                icon={props.copyImportJsonSucceeded ? <SuccessIcon /> : <CopyIcon />}
                iconOnly
                label={props.copyImportJsonSucceeded ? copy.copySuccess : copy.copyAccountImportJsonBtn}
                pending={props.copyImportJsonPending}
                disabled={props.busy || Boolean(account.sharingState) || Boolean(account.credentialSyncRole)}
                onClick={() => onAction("copyAccountImportJson", account.id)}
              />
            ) : null}
            {!virtual &&
            !incomingSharedAccount &&
            account.resetCreditsAvailable != null &&
            account.resetCreditsAvailable > 0 ? (
              <ActionButton
                icon={renderResetCreditsIcon()}
                iconOnly
                label={`${copy.resetCreditsBtn ?? "重置配额"} (${account.resetCreditsAvailable})`}
                pending={props.consumeResetCreditPending}
                disabled={props.busy}
                onClick={() => onAction("consumeResetCredit", account.id)}
              />
            ) : null}
            <ActionButton
              icon={renderRemoveIcon()}
              iconOnly
              label={copy.removeBtn}
              pending={props.removePending}
              disabled={props.busy}
              onClick={() => onAction("remove", account.id)}
            />
          </div>
        </section>

        <section
          class={`saved-card saved-card-back ${cardStateClass}`}
          role="button"
          tabIndex={0}
          aria-label={copy.detailsBtn}
          onClick={() => {
            setShowDiagnostic(false);
            setFlipped(false);
          }}
          onKeyDown={(event) => handleFlipKey(event, false)}
        >
          <div class="saved-back-body">
            <div class="saved-back-header">
              <div class="saved-back-icon" aria-hidden="true"></div>
              <span class="saved-back-email">{backEmailDisplay}</span>
            </div>
            {showDiagnostic ? (
              <AccountDiagnosticPanel account={account} settings={settings} lang={props.lang} />
            ) : (
              <div class="saved-detail-list">
                {providerCard?.details?.map((detail) => (
                  <CardDetailRow
                    key={`${detail.label}:${detail.value}`}
                    label={detail.label}
                    value={detail.value}
                    color={
                      detail.emphasis === "positive"
                        ? "var(--accent-green)"
                        : detail.emphasis === "warning"
                          ? "#f59e0b"
                          : undefined
                    }
                  />
                ))}
                {!virtual ? (
                  <CardDetailRow
                    label={resolveBackLabel("subscription", props.lang)}
                    value={account.subscriptionText}
                    title={account.subscriptionTitle}
                    color={account.subscriptionColor}
                  />
                ) : null}
                <CardDetailRow label={resolveBackLabel("addMethod", props.lang)} value={account.addMethodLabel} />
                <CardDetailRow
                  label={resolveBackLabel(
                    account.accountTimeSource === "registration" ? "registrationAt" : "importedAt",
                    props.lang
                  )}
                  value={account.accountTimeLabel}
                />
                {!virtual ? (
                  account.tokenUsageSources?.length ? (
                    account.tokenUsageSources.map((source) => (
                      <CardDetailRow
                        key={`lifetime:${source.sourceUserId}:${source.syncId ?? "local"}`}
                        label={resolveBackLabel("lifetimeUsage", props.lang)}
                        value={`${source.sourceLabel}: ${formatLifetimeTokenUsage(source.lifetimeTokenUsage, props.lang)}`}
                      />
                    ))
                  ) : (
                    <CardDetailRow
                      label={resolveBackLabel("lifetimeUsage", props.lang)}
                      value={formatLifetimeTokenUsage(account.lifetimeTokenUsage, props.lang)}
                    />
                  )
                ) : null}
                <CardDetailRow
                  label={resolveBackLabel("maxConcurrency", props.lang)}
                  value={formatMaxConcurrency(account.maxConcurrency, props.lang)}
                  source={formatMetricSource(account.maxConcurrencySource, props.lang)}
                />
                <CardDetailRow
                  label={resolveBackLabel("averageTokenRate", props.lang)}
                  value={formatAverageTokenRate(account.averageTokenRate, props.lang)}
                  source={formatMetricSource(account.averageTokenRateSource, props.lang)}
                />
                <CardDetailRow
                  label={resolveBackLabel("status", props.lang)}
                  value={resolveBackStatus(account, props.lang)}
                  color={account.statusColor}
                />
              </div>
            )}
            <div class="saved-back-footer" onClick={stopFlip} onKeyDown={stopFlip}>
              {props.sharingEnabled !== false && !virtual && account.credentialSyncRole === "follower" ? (
                <ActionButton
                  class="saved-back-share-action saved-back-return-action"
                  icon={<span aria-hidden="true">↩</span>}
                  iconOnly
                  label={
                    account.credentialSyncRole === "follower"
                      ? props.lang === "zh" || props.lang === "zh-hant"
                        ? "归还账号"
                        : "Return account"
                      : props.lang === "zh" || props.lang === "zh-hant"
                        ? "停止同步"
                        : "Stop sync"
                  }
                  pending={props.returnSharedAccountPending}
                  disabled={props.busy}
                  onClick={() => onAction("returnSharedAccount", account.id)}
                />
              ) : props.sharingEnabled !== false && !virtual && incomingSharedAccount ? (
                <ActionButton
                  class="saved-back-share-action saved-back-return-action"
                  icon={<span aria-hidden="true">↩</span>}
                  iconOnly
                  label={props.lang === "zh" || props.lang === "zh-hant" ? "归还账号" : "Return account"}
                  pending={props.returnSharedAccountPending}
                  disabled={props.busy}
                  onClick={() => onAction("returnSharedAccount", account.id)}
                />
              ) : props.sharingEnabled !== false && !virtual && (!outgoingSharedAccount || syncPrimary) ? (
                <ActionButton
                  class="saved-back-share-action"
                  icon={<span aria-hidden="true">⇄</span>}
                  iconOnly
                  label={props.lang === "zh" || props.lang === "zh-hant" ? "共享账号" : "Share account"}
                  pending={props.shareAccountsPending}
                  disabled={props.busy}
                  onClick={() => {
                    if (props.onRequestShare) {
                      props.onRequestShare();
                    } else {
                      onAction("shareAccounts", account.id);
                    }
                  }}
                />
              ) : null}
              <ActionButton
                class="saved-back-diagnostic-action"
                icon={<span aria-hidden="true">?</span>}
                iconOnly
                label={resolveDiagnosticToggleLabel(props.lang, showDiagnostic)}
                onClick={() => setShowDiagnostic((visible) => !visible)}
              />
              <ActionButton
                class="saved-back-copy-action"
                icon={props.accountNameCopySucceeded ? <SuccessIcon /> : <CopyIcon />}
                iconOnly
                label={props.accountNameCopySucceeded ? copy.copySuccess : resolveAccountNameCopyLabel(props.lang)}
                pending={props.accountNameCopyPending}
                disabled={props.busy}
                onClick={() => onAction("copyText", account.id, { text: account.email })}
              />
            </div>
          </div>
        </section>
      </div>
    </article>
  );
}

function renderProviderActionIcon(actionId: string): ComponentChildren {
  switch (actionId) {
    case "deactivate":
      return renderSwitchIcon();
    case "configureCredential":
      return renderReauthorizeIcon();
    case "refresh":
      return renderRefreshIcon();
    case "openConfig":
      return renderDetailsIcon();
    default:
      return renderDetailsIcon();
  }
}

function resolveBackLabel(
  key:
    | "subscription"
    | "addMethod"
    | "registrationAt"
    | "importedAt"
    | "lifetimeUsage"
    | "maxConcurrency"
    | "averageTokenRate"
    | "status",
  lang: DashboardState["lang"]
): string {
  const zh = lang === "zh" || lang === "zh-hant";
  const labels = {
    subscription: zh ? "订阅到期" : "Subscription",
    addMethod: zh ? "添加方式" : "Added by",
    registrationAt: zh ? "注册时间" : "Registered at",
    importedAt: zh ? "导入时间" : "Imported at",
    lifetimeUsage: zh ? "累积用量" : "Cumulative usage",
    maxConcurrency: zh ? "最大并发" : "Max concurrency",
    averageTokenRate: zh ? "平均速率" : "Average rate",
    status: zh ? "状态" : "Status"
  };
  return labels[key];
}

function formatMetricSource(
  source: DashboardAccountViewModel["maxConcurrencySource"],
  lang: DashboardState["lang"]
): string | undefined {
  if (!source) return undefined;
  const previous = source.period === "previous";
  if (lang === "zh") return previous ? "上次 1h" : "当前 1h";
  if (lang === "zh-hant") return previous ? "上次 1h" : "目前 1h";
  return previous ? "Last 1h" : "Current 1h";
}

function formatMaxConcurrency(value: number | undefined, lang: DashboardState["lang"]): string {
  if (value == null || value <= 0) {
    return lang === "zh" ? "暂无记录" : lang === "zh-hant" ? "暫無記錄" : "No record";
  }
  if (lang === "zh" || lang === "zh-hant") {
    return `${value} ${lang === "zh" ? "个会话" : "個工作階段"}`;
  }
  return `${value} session${value === 1 ? "" : "s"}`;
}

function formatAverageTokenRate(value: number | undefined, lang: DashboardState["lang"]): string {
  if (value == null || !Number.isFinite(value) || value <= 0) {
    return lang === "zh" ? "暂无记录" : lang === "zh-hant" ? "暫無記錄" : "No record";
  }
  return value < 1_000 ? `${Number(value.toPrecision(3))} Token/s` : `${(value / 1_000).toFixed(2)}K Token/s`;
}

function formatLifetimeTokenUsage(
  usage: DashboardAccountViewModel["lifetimeTokenUsage"],
  lang: DashboardState["lang"]
): string {
  if (!usage) {
    return lang === "zh" ? "暂无记录" : lang === "zh-hant" ? "暫無記錄" : "No record";
  }
  const price = estimateStandardApiCost(usage.byModel);
  return `${formatCompactTokenCount(usage.totalTokens)} ($${price.amountUsd.toFixed(2)})`;
}

function resolveBackStatus(account: DashboardAccountViewModel, lang: DashboardState["lang"]): string {
  if (account.accountKind === "sub2api" || account.manualOnly) {
    return account.providerActive ? "Gateway · 手动" : "Gateway · 可手动切换";
  }
  if (!account.dismissedHealth && isAccountInvalid(account.healthKind)) {
    return account.healthLabel;
  }
  if (account.isActive) {
    return lang === "zh" ? "当前激活" : lang === "zh-hant" ? "目前啟用" : "Current active";
  }
  return account.healthLabel;
}

function resolveAccountGroupLabel(group: "A" | "B" | "C", lang: DashboardState["lang"]): string {
  if (lang === "zh") {
    return `分组 ${group}`;
  }
  if (lang === "zh-hant") {
    return `分組 ${group}`;
  }
  return `Group ${group}`;
}

function resolveDiagnosticToggleLabel(lang: DashboardState["lang"], showing: boolean): string {
  if (lang === "zh") {
    return showing ? "返回账号详情" : "查看账号诊断";
  }
  if (lang === "zh-hant") {
    return showing ? "返回帳號詳情" : "查看帳號診斷";
  }
  return showing ? "Back to account details" : "View account diagnostics";
}

function resolveAccountNameCopyLabel(lang: DashboardState["lang"]): string {
  if (lang === "zh") {
    return "复制账号名称";
  }
  if (lang === "zh-hant") {
    return "複製帳號名稱";
  }
  return "Copy account name";
}

function CardDetailRow(props: { label: string; value: string; title?: string; color?: string; source?: string }) {
  return (
    <div class={props.source ? "saved-detail-row saved-detail-stat" : "saved-detail-row"}>
      <span class="saved-detail-label">{props.label}:</span>
      <span
        class="saved-detail-value"
        title={props.title ?? props.value}
        style={props.color ? { color: props.color } : undefined}
      >
        {props.value}
      </span>
      {props.source ? <span class="saved-stat-source">{props.source}</span> : null}
    </div>
  );
}

function formatResetCreditsExpiry(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const h = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const s = String(d.getSeconds()).padStart(2, "0");
  return `最近到期: ${y}/${mo}/${day} ${h}:${mi}:${s}`;
}

function formatAccountTokenUsage(account: DashboardAccountViewModel, lang: DashboardState["lang"]): string {
  const usage = account.tokenUsage;
  if (!usage) {
    return "";
  }
  return formatTokenUsageSummary(usage, lang);
}

function compactUsageTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function usageWindowStart(source: DashboardAccountUsageSourceViewModel, metrics: DashboardAccountViewModel["metrics"]) {
  const usage = source.tokenUsage;
  if (usage?.status !== "tracking") return undefined;
  const minutes = metrics.find((metric) => metric.key === usage.window)?.windowMinutes;
  const start = source.windowStartedAt ?? (minutes && minutes > 0 ? (usage.resetAt - minutes * 60) * 1000 : undefined);
  const observed = usage.calculatedAt ?? source.calculatedAt;
  if (!start || start <= 0 || start >= usage.resetAt * 1000 || (observed && start > observed)) return undefined;
  return Number.isFinite(new Date(start).getTime()) ? start : undefined;
}

const sharedUsageCopy = {
  en: {
    start: "Cycle start",
    updatedAt: "Last refresh",
    pending: "Waiting for device",
    updated: "Updated",
    cached: "Cached reply",
    failed: "Scan failed",
    timedOut: "No update received"
  },
  zh: {
    start: "本轮开始",
    updatedAt: "最后刷新",
    pending: "等待设备更新",
    updated: "已更新",
    cached: "仅收到缓存",
    failed: "统计失败",
    timedOut: "本次未收到更新"
  },
  "zh-hant": {
    start: "本輪開始",
    updatedAt: "最後更新",
    pending: "等待裝置更新",
    updated: "已更新",
    cached: "僅收到快取",
    failed: "統計失敗",
    timedOut: "本次未收到更新"
  }
};

function resolveUsageRefreshStatus(source: DashboardAccountUsageSourceViewModel, now: number) {
  if (source.quotaUnavailable || source.cycleMismatch) {
    if (source.refreshStatus !== "pending" && source.refreshStatus !== "timedOut") return undefined;
  }
  if (source.refreshStatus === "pending" && source.refreshExpiresAt !== undefined && source.refreshExpiresAt <= now) {
    return "timedOut";
  }
  return source.refreshStatus;
}

function formatAccountTokenUsageSource(
  source: NonNullable<DashboardAccountViewModel["tokenUsageSources"]>[number],
  lang: DashboardState["lang"]
): string {
  if (source.quotaUnavailable) {
    return lang === "zh" ? "配额查询失败" : lang === "zh-hant" ? "配額查詢失敗" : "Quota check failed";
  }
  if (source.cycleMismatch) {
    return lang === "zh" ? "周期不一致" : lang === "zh-hant" ? "週期不一致" : "Different cycle";
  }
  if (!source.tokenUsage) {
    return source.stale
      ? lang === "zh"
        ? "暂未同步"
        : lang === "zh-hant"
          ? "暫未同步"
          : "Not synced"
      : lang === "zh"
        ? "暂无记录"
        : lang === "zh-hant"
          ? "暫無記錄"
          : "No record";
  }
  if (source.tokenUsage.status === "loading") {
    return lang === "zh" ? "统计中" : lang === "zh-hant" ? "統計中" : "Calculating";
  }
  if (source.tokenUsage.status === "waiting") {
    return lang === "zh" ? "待启用" : lang === "zh-hant" ? "待啟用" : "Pending";
  }
  const price = formatAccountTokenUsagePrice(source.tokenUsage.byModel, lang);
  return `${formatCompactTokenCount(source.tokenUsage.totalTokens)} · ${price}`;
}

function formatAccountTokenUsageSourceTitle(
  source: NonNullable<DashboardAccountViewModel["tokenUsageSources"]>[number],
  lang: DashboardState["lang"]
): string {
  if (!source.tokenUsage) {
    return formatAccountTokenUsageSource(source, lang);
  }
  const suffix = source.stale
    ? lang === "zh"
      ? "\n从设备数据可能已过期"
      : lang === "zh-hant"
        ? "\n從設備資料可能已過期"
        : "\nFollower data may be stale"
    : "";
  return `${formatTokenUsageTitle(source.tokenUsage, lang)}${suffix}`;
}

function formatTokenUsageSummary(
  usage: NonNullable<DashboardAccountViewModel["tokenUsage"]>,
  lang: DashboardState["lang"]
): string {
  const label = resolveTokenUsageLabel(lang);
  if (usage.status === "loading") {
    return `${label}: ${lang === "zh" ? "统计中" : lang === "zh-hant" ? "統計中" : "Calculating"}`;
  }
  if (usage.status === "waiting") {
    return `${label}: ${lang === "zh" ? "待启用账号" : lang === "zh-hant" ? "待啟用帳號" : "Account pending activation"}`;
  }

  const price = formatAccountTokenUsagePrice(usage.byModel, lang);
  if (lang === "zh") {
    return `${label}: ${formatCompactTokenCount(usage.totalTokens)} · ${price}`;
  }
  if (lang === "zh-hant") {
    return `${label}: ${formatCompactTokenCount(usage.totalTokens)} · ${price}`;
  }
  return `${label}: ${formatCompactTokenCount(usage.totalTokens)} · ${price}`;
}

function formatTokenUsageTitle(
  usage: NonNullable<DashboardAccountViewModel["tokenUsage"]>,
  lang: DashboardState["lang"]
): string {
  if (usage.status !== "tracking") {
    return formatTokenUsageSummary(usage, lang);
  }
  const label = resolveTokenUsageLabel(lang);
  const price = formatAccountTokenUsagePrice(usage.byModel, lang);
  const details = formatTokenUsageDetails(usage, lang);
  const suffix = lang === "zh" ? " Token" : lang === "zh-hant" ? " Token" : " tokens";
  return `${label}: ${usage.totalTokens.toLocaleString()}${suffix} · ${price}\n${details}`;
}

function formatAccountTokenUsageTitle(account: DashboardAccountViewModel, lang: DashboardState["lang"]): string {
  const usage = account.tokenUsage;
  if (usage?.status !== "tracking") {
    return formatAccountTokenUsage(account, lang);
  }
  return formatTokenUsageTitle(usage, lang);
}

function formatTokenUsageDetails(
  usage: Pick<DashboardLocalUsageTokenTotals, "inputTokens" | "cachedInputTokens" | "outputTokens">,
  lang: DashboardState["lang"]
): string {
  const labels =
    lang === "zh"
      ? { input: "输入", cached: "缓存", output: "输出" }
      : lang === "zh-hant"
        ? { input: "輸入", cached: "快取", output: "輸出" }
        : { input: "Input", cached: "Cached", output: "Output" };
  return `${labels.input}: ${formatCompactTokenCount(usage.inputTokens)} (${labels.cached}: ${formatCompactTokenCount(usage.cachedInputTokens)}) · ${labels.output}: ${formatCompactTokenCount(usage.outputTokens)}`;
}

function formatAccountTokenUsagePrice(
  byModel: NonNullable<DashboardAccountViewModel["tokenUsage"]>["byModel"],
  lang: DashboardState["lang"]
): string {
  const price = estimateStandardApiCost(byModel);
  const label = lang === "zh" ? "价格" : lang === "zh-hant" ? "價格" : "Price";
  const value =
    price.pricedTokens > 0
      ? `US$${new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(price.amountUsd)}`
      : "—";
  return `${label}: ${value}`;
}

function resolveTokenUsageLabel(lang: DashboardState["lang"]): string {
  if (lang === "zh") {
    return "本轮窗口 Token";
  }
  if (lang === "zh-hant") {
    return "本輪窗口 Token";
  }
  return "Current window tokens";
}

function formatCompactTokenCount(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}K`;
  }
  return String(value);
}
