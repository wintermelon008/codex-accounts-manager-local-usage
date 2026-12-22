import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type {
  DashboardCopy,
  DashboardLocalUsageRange,
  DashboardLocalUsageViewModel,
  DashboardSettings,
  DashboardState
} from "../../src/domain/dashboard/types";
import {
  deriveLocalUsageRange,
  estimateStandardApiCost,
  formatLocalUsageAxisLabel,
  type LocalUsagePriceEstimate
} from "./localUsageInsights";
import { ActionButton } from "./primitives";

export function LocalUsageSection(props: {
  usage?: DashboardLocalUsageViewModel;
  copy: DashboardCopy;
  settings: DashboardSettings;
  daemon?: DashboardState["daemon"];
  language?: DashboardState["lang"];
  refreshPending: boolean;
  onRefresh: () => void;
}) {
  const { usage, copy, settings } = props;
  const enabledRanges: readonly DashboardLocalUsageRange[] =
    settings.localUsageEnabledRanges.length > 0 ? settings.localUsageEnabledRanges : ["24h"];
  const [selectedRange, setSelectedRange] = useState<DashboardLocalUsageRange>(enabledRanges[0] ?? "24h");

  useEffect(() => {
    if (!enabledRanges.includes(selectedRange)) {
      setSelectedRange(enabledRanges[0] ?? "24h");
    }
  }, [enabledRanges, selectedRange]);

  if (!usage) {
    return null;
  }

  const range = deriveLocalUsageRange(usage, selectedRange);
  const price = estimateStandardApiCost(range.byModel);
  const freshness = usage.isRefreshing
    ? copy.localUsageRefreshing
    : usage.calculatedAt != null
      ? `${copy.localUsageUpdated}: ${formatTimestamp(usage.calculatedAt)}`
      : undefined;
  const priceSub = price.unpricedTokens > 0 ? copy.localUsagePriceUnpriced : undefined;
  const showPrice = settings.localUsageShowEquivalentPrice;
  const visibleModels = range.byModel.filter((row) => row.model !== "unknown");
  const zh = props.language === "zh" || props.language === "zh-hant";
  const nextDaemonRefresh = props.daemon
    ? new Intl.DateTimeFormat(zh ? "zh-CN" : "en-US", {
        timeZone: "Asia/Shanghai", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
      }).format(props.daemon.dailyUsage.nextAt)
    : undefined;

  return (
    <section class="section local-usage-section">
      <div class="header local-usage-header">
        <div>
          <div class="local-usage-title-row">
            <div class="header-title">{copy.localUsageTitle}</div>
            <div class="local-usage-refresh-controls">
              <ActionButton
                class="toolbar-btn local-usage-refresh-btn"
                pending={props.refreshPending}
                disabled={usage.isRefreshing || props.refreshPending}
                onClick={props.onRefresh}
              >
                {copy.localUsageRefreshBtn}
              </ActionButton>
              {nextDaemonRefresh ? (
                <span class="local-usage-next-refresh" title={props.daemon?.dailyUsage.error}>
                  {zh ? "下次自动刷新" : "Next automatic refresh"} {nextDaemonRefresh} {zh ? "北京时间" : "CST (Beijing)"}
                </span>
              ) : null}
            </div>
          </div>
        </div>
        {freshness ? (
          <div class={`local-usage-freshness ${usage.isRefreshing ? "is-refreshing" : ""}`}>{freshness}</div>
        ) : null}
      </div>
      {usage.status === "loading" ? <div class="local-usage-status">{copy.localUsageLoading}</div> : null}
      {usage.status === "unavailable" ? <div class="local-usage-status">{copy.localUsageUnavailable}</div> : null}

      {usage.status === "ready" || usage.isRefreshing ? (
        <>
          <div class="local-usage-cards">
            <UsageMetric label={copy.localUsageTotal} value={range.total.totalTokens} tone="primary" />
            {showPrice ? (
              <UsageMetric
                label={copy.localUsagePrice}
                value={formatUsd(price.amountUsd)}
                sub={priceSub}
                title={copy.localUsagePriceNote}
                tone="price"
              />
            ) : null}
            <UsageMetric label={copy.localUsageInput} value={range.total.inputTokens} />
            <UsageMetric label={copy.localUsageOutput} value={range.total.outputTokens} />
            <UsageMetric label={copy.localUsageCached} value={range.total.cachedInputTokens} />
          </div>

          <div class="local-usage-layout">
            <UsageChart
              title={copy.localUsageDaily}
              rows={range.bars.map((row) => ({
                key: row.key,
                label: row.label,
                startAt: row.startAt,
                endAt: row.endAt,
                value: row.total.totalTokens,
                price: row.price
              }))}
              control={
                <RangeSelector
                  copy={copy}
                  ranges={enabledRanges}
                  selectedRange={selectedRange}
                  onChange={(nextRange) => {
                    setSelectedRange(nextRange);
                  }}
                />
              }
              showPrice={showPrice}
              animationKey={range.range}
              range={range.range}
              timeZone={usage.timeZone}
            />
            <UsageBars
              title={copy.localUsageByModel}
              rows={visibleModels.slice(0, 8).map((row) => ({
                key: `model-${row.model}`,
                label: row.model,
                value: row.totalTokens,
                price: estimateStandardApiCost([row])
              }))}
              emptyLabel={copy.localUsageUnavailable}
              showPrice={showPrice}
              animationKey={range.range}
            />
          </div>

          <div class="local-usage-footer">
            <span>
              {copy.localUsageEvents}: {formatNumber(range.eventCount)}
            </span>
            <span>{copy.localUsageNote}</span>
          </div>
        </>
      ) : null}
    </section>
  );
}

function UsageChart(props: {
  title: string;
  control?: ComponentChildren;
  rows: Array<{
    key: string;
    label: string;
    startAt: number;
    endAt: number;
    value: number;
    price?: LocalUsagePriceEstimate;
  }>;
  showPrice: boolean;
  animationKey: string;
  range: DashboardLocalUsageRange;
  timeZone: string;
}) {
  const maxValue = Math.max(...props.rows.map((row) => row.value), 0);

  return (
    <div class="local-usage-panel">
      <div class="local-usage-panel-head">
        <div class="local-usage-panel-title">{props.title}</div>
        {props.control}
      </div>
      <div
        key={props.animationKey}
        class="local-usage-chart is-range-transition"
        style={{ "--local-usage-bar-count": props.rows.length }}
        aria-label={props.title}
      >
        {props.rows.map((row, index) => {
          const value = formatTokenAndPrice(row.value, row.price, props.showPrice);
          const tooltip = `${row.label}: ${value}`;
          const barHeight = maxValue > 0 && row.value > 0 ? Math.max((row.value / maxValue) * 100, 2) : 0;
          return (
            <div
              class="local-usage-chart-column"
              style={{ "--usage-anchor": `${(100 * index) / Math.max(1, props.rows.length - 1)}%` }}
              key={row.key}
              data-tooltip={tooltip}
              aria-label={tooltip}
              role="img"
              tabIndex={0}
            >
              <div class="local-usage-chart-track">
                <div class="local-usage-chart-fill" style={{ height: `${barHeight}%` }} />
              </div>
              <span class="local-usage-chart-label">{formatLocalUsageAxisLabel(row, props.range, props.timeZone)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function RangeSelector(props: {
  copy: DashboardCopy;
  ranges: readonly DashboardLocalUsageRange[];
  selectedRange: DashboardLocalUsageRange;
  onChange: (range: DashboardLocalUsageRange) => void;
}) {
  return (
    <div class="local-usage-range" aria-label={props.copy.localUsageEnabledRangesTitle}>
      {props.ranges.map((range) => (
        <button
          key={range}
          class={`local-usage-range-btn ${props.selectedRange === range ? "active" : ""}`}
          type="button"
          aria-pressed={props.selectedRange === range}
          onClick={() => props.onChange(range)}
        >
          {rangeLabel(props.copy, range)}
        </button>
      ))}
    </div>
  );
}

function UsageMetric(props: {
  label: string;
  value: number | string;
  sub?: string;
  title?: string;
  tone?: "primary" | "price";
}) {
  return (
    <div
      class={`local-usage-card ${props.tone === "primary" ? "is-primary" : ""} ${props.tone === "price" ? "is-price" : ""}`}
      title={props.title}
    >
      <div class="local-usage-card-label">{props.label}</div>
      <div class="local-usage-card-value">
        {typeof props.value === "number" ? formatTokenMillions(props.value) : props.value}
      </div>
      {props.sub ? <div class="local-usage-card-sub">{props.sub}</div> : null}
    </div>
  );
}

function UsageBars(props: {
  title: string;
  control?: ComponentChildren;
  rows: Array<{ key: string; label: string; value: number; price?: LocalUsagePriceEstimate }>;
  emptyLabel?: string;
  scrollable?: boolean;
  showPrice: boolean;
  animationKey: string;
}) {
  return (
    <div class="local-usage-panel">
      <div class="local-usage-panel-head">
        <div class="local-usage-panel-title">{props.title}</div>
        {props.control}
      </div>
      {props.rows.length > 0 ? (
        <div
          key={props.animationKey}
          class={`local-usage-bars is-range-transition ${props.scrollable ? "is-scrollable" : ""}`}
        >
          {props.rows.map((row) => {
            const value = formatTokenAndPrice(row.value, row.price, props.showPrice);
            return (
              <div class="local-usage-bar-row" key={row.key}>
                <span class="local-usage-bar-label" title={row.label}>
                  {row.label}
                </span>
                <span class="local-usage-bar-value" title={value}>
                  {value}
                </span>
              </div>
            );
          })}
        </div>
      ) : (
        <div class="local-usage-empty">{props.emptyLabel}</div>
      )}
    </div>
  );
}

function rangeLabel(copy: DashboardCopy, range: DashboardLocalUsageRange): string {
  switch (range) {
    case "24h":
      return copy.localUsageRange24Hours;
    case "3d":
      return copy.localUsageRange3Days;
    case "7w":
      return copy.localUsageRange7Weeks;
    case "7m":
      return copy.localUsageRange7Months;
    case "14d":
      return copy.localUsageRange14Days;
    case "7d":
      return copy.localUsageRange7Days;
  }
}

function formatTokenAndPrice(tokens: number, price: LocalUsagePriceEstimate | undefined, showPrice: boolean): string {
  const tokenText = formatTokenMillions(tokens);
  if (!showPrice || !price) {
    return tokenText;
  }
  if (price.pricedTokens <= 0) {
    return `${tokenText} (—)`;
  }
  return `${tokenText} (${formatCompactUsd(price.amountUsd)})`;
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(Math.round(value));
}

function formatTokenMillions(value: number): string {
  return `${new Intl.NumberFormat(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(value / 1_000_000)} M`;
}

function formatUsd(value: number): string {
  return `US$${new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)}`;
}

function formatCompactUsd(value: number): string {
  return `US$${new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value)}`;
}

function formatTimestamp(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(new Date(timestamp));
}
