import type { ReactNode } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  EyeOff,
  GlobeLock,
  Lock,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import type { EgressCoverageV1, EgressSummaryV1 } from "../../egress-model.ts";
import {
  formatCount,
  humanEgressEnforcementMode,
  humanEgressSensorBackend,
  humanEgressUncoveredPath,
} from "../../human-display.ts";
import { useI18n } from "../../i18n/index.tsx";
import { pickLocalizedValue } from "../../i18n/locales/index.ts";
import { Card, CardHeader } from "../../ui/Card.tsx";
import { Badge } from "../../ui/Badge.tsx";
import { RelativeTime } from "../../ui/RelativeTime.tsx";
import { TechDetailsButton } from "../../ui/TechDetailsDrawer.tsx";
import { cn } from "../../ui/cn.ts";

export type EgressTabId =
  | "policies"
  | "coverage"
  | "pending"
  | "grants"
  | "revocations"
  | "attempts"
  | "denied";

/**
 * AUI-4105: Row-aligned KPI card reserving a uniform 2-line title zone (`min-h-[2.5rem]`)
 * so numeric values stay horizontally aligned across 2-column and 4-column grids even when
 * one label wraps onto two lines.
 */
function AlignedEgressKpiCard({
  label,
  value,
  sublabel,
  icon,
  tone = "neutral",
  onClick,
  testId,
}: {
  label: string;
  value: ReactNode;
  sublabel?: ReactNode;
  icon?: ReactNode;
  tone?: "neutral" | "emerald" | "rose" | "amber";
  onClick?: () => void;
  testId: string;
}) {
  const accentBar =
    tone === "emerald"
      ? "bg-[var(--emerald-solid)]"
      : tone === "rose"
        ? "bg-[var(--rose-solid)]"
        : tone === "amber"
          ? "bg-[var(--amber-solid)]"
          : "bg-transparent";

  const content = (
    <div
      className={cn(
        "relative flex h-full flex-col overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-[var(--shadow-sm)]",
        onClick ? "transition-colors hover:border-[var(--border-strong)]" : undefined,
      )}
    >
      {tone !== "neutral" ? (
        <span aria-hidden="true" className={cn("absolute inset-x-0 top-0 h-0.5", accentBar)} />
      ) : null}
      <div className="flex min-h-[2.5rem] items-start gap-2">
        {icon ? <span className="mt-0.5 shrink-0 text-[var(--ink-secondary)]">{icon}</span> : null}
        <span className="text-xs font-medium uppercase leading-5 tracking-wider text-[var(--ink-muted)]">
          {label}
        </span>
      </div>
      <div className="mt-2 flex items-baseline gap-2">
        <span className="text-3xl font-semibold tracking-tight text-[var(--ink)] tabular-nums">
          {value}
        </span>
      </div>
      {sublabel ? <p className="mt-auto pt-2 text-xs text-[var(--ink-muted)]">{sublabel}</p> : null}
    </div>
  );

  // AUI-5160: Render a non-interactive card (never a dead <button> in Tab order) when the target tab is unavailable.
  if (!onClick) {
    return (
      <div data-testid={testId} className="block h-full w-full text-left rounded-2xl">
        {content}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      className="block h-full w-full text-left cursor-pointer rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--primary)]"
    >
      {content}
    </button>
  );
}

/** Compact 4-KPI summary strip shown at the top of EgressView (clicks jump straight to available tabs). */
export function EgressSummaryKpiStrip({
  summary,
  availableTabs,
  onJumpTab,
  onJumpActiveGrants,
}: {
  summary: EgressSummaryV1;
  availableTabs?: ReadonlyArray<EgressTabId>;
  onJumpTab: (tab: EgressTabId) => void;
  onJumpActiveGrants?: () => void;
}) {
  const { t, locale } = useI18n();
  const blockedTotal = summary.denied_attempts + summary.direct_drops;
  const hasTab = (tab: EgressTabId): boolean =>
    availableTabs === undefined ? true : availableTabs.includes(tab);
  const canPoliciesTab = hasTab("policies");
  const canPendingTab = hasTab("pending");
  const canGrantsTab = hasTab("grants");
  const canDeniedTab = hasTab("denied");

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="egress-summary-kpi-grid">
        <AlignedEgressKpiCard
          testId="egress-kpi-active-policies"
          label={t("egressKpiActivePolicies")}
          value={summary.active_policies}
          tone={summary.active_policies > 0 ? "emerald" : "neutral"}
          icon={<ShieldCheck className="h-4 w-4" aria-hidden="true" />}
          sublabel={
            summary.revoking_policies > 0
              ? formatCount(summary.revoking_policies, locale, {
                  fr: ["en révocation", "en révocation"],
                  en: ["revoking", "revoking"],
                })
              : t("defaultDenyBadge")
          }
          onClick={canPoliciesTab ? () => onJumpTab("policies") : undefined}
        />
        <AlignedEgressKpiCard
          testId="egress-kpi-pending-reviews"
          label={t("egressKpiPendingReviews")}
          value={summary.pending_reviews}
          tone={summary.pending_reviews > 0 ? "amber" : "neutral"}
          icon={<AlertTriangle className="h-4 w-4" aria-hidden="true" />}
          sublabel={
            summary.pending_reviews > 0
              ? t("egress.EgressCoveragePanel.operator_review_required_85254d")
              : t("egress.EgressCoveragePanel.none_in_recent_window_max_4_c7520f")
          }
          onClick={canPendingTab ? () => onJumpTab("pending") : undefined}
        />
        <AlignedEgressKpiCard
          testId="egress-kpi-active-grants"
          label={t("egress.EgressCoveragePanel.active_temporary_grants_b5a539")}
          value={summary.active_grants}
          tone={summary.active_grants > 0 ? "emerald" : "neutral"}
          icon={<GlobeLock className="h-4 w-4" aria-hidden="true" />}
          sublabel={
            summary.allowed_attempts > 0
              ? canGrantsTab
                ? `${formatCount(summary.allowed_attempts, locale, {
                    fr: ["autorisée", "autorisées"],
                    en: ["allowed", "allowed"],
                  })} · ${t("egress.EgressCoveragePanel.active_filter_f9d303")}`
                : formatCount(summary.allowed_attempts, locale, {
                    fr: ["autorisée", "autorisées"],
                    en: ["allowed", "allowed"],
                  })
              : canGrantsTab
                ? t("egress.EgressCoveragePanel.active_only_opens_active_fil_e942e3")
                : t("egress.EgressCoveragePanel.active_only_641b7c")
          }
          onClick={
            canGrantsTab
              ? () => (onJumpActiveGrants ? onJumpActiveGrants() : onJumpTab("grants"))
              : undefined
          }
        />
        <AlignedEgressKpiCard
          testId="egress-kpi-denied-drops"
          label={t("egressKpiDeniedAndDrops")}
          value={blockedTotal}
          tone={blockedTotal > 0 ? "rose" : "neutral"}
          icon={<ShieldAlert className="h-4 w-4" aria-hidden="true" />}
          sublabel={`${formatCount(summary.denied_attempts, locale, {
            fr: ["refus", "refus"],
            en: ["denied", "denied"],
          })} · ${formatCount(summary.direct_drops, locale, {
            fr: ["blocage direct", "blocages directs"],
            en: ["direct drop", "direct drops"],
          })}`}
          onClick={canDeniedTab ? () => onJumpTab("denied") : undefined}
        />
      </div>
      <div
        data-testid="egress-summary-scope-note"
        className="text-[11px] text-[var(--ink-secondary)]"
      >
        {t("egress.EgressCoveragePanel.summary_bounded_to_the_4_096_d47037")}
        <RelativeTime iso={summary.evaluated_at} />
        {t("egress.EgressCoveragePanel.potentially_truncated_and_no_2e41f6")}
      </div>
    </div>
  );
}

/** View 1: État & Couverture (`egress_coverage_read` + `egress_summary_read`). */
export function EgressCoveragePanel({
  coverage,
  summary,
  canCoverage,
  canSummary,
}: {
  coverage: EgressCoverageV1 | null;
  summary: EgressSummaryV1 | null;
  canCoverage: boolean;
  canSummary: boolean;
}) {
  const { t, locale } = useI18n();

  if (!canCoverage && !canSummary) {
    return (
      <Card className="p-5 text-sm text-[var(--ink-secondary)]" data-testid="egress-coverage-unavailable">
        {t("egressOperationUnavailable")}
      </Card>
    );
  }

  const totalAttempts = summary
    ? summary.allowed_attempts + summary.denied_attempts + summary.pending_reviews + summary.direct_drops
    : 0;
  const allowPct = totalAttempts > 0 && summary ? (summary.allowed_attempts / totalAttempts) * 100 : 0;
  const reviewPct = totalAttempts > 0 && summary ? (summary.pending_reviews / totalAttempts) * 100 : 0;
  const denyPct = totalAttempts > 0 && summary ? (summary.denied_attempts / totalAttempts) * 100 : 0;
  const dropPct = totalAttempts > 0 && summary ? (summary.direct_drops / totalAttempts) * 100 : 0;

  const sensorObserved = coverage?.direct_attempt_sensor.status === "observed";
  const mediatorConfigured = coverage?.web_egress_mediator.status === "configured";

  return (
    <div className="space-y-4 scroll-mt-20 sm:scroll-mt-24" data-testid="egress-coverage-panel">
      {/* Decision & Drop Breakdown Bar (SVG — zero inline style, strict CSP) */}
      {summary ? (
        <Card className="p-5 space-y-4 scroll-mt-20 sm:scroll-mt-24" data-testid="egress-coverage-breakdown">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-[var(--ink)]">{t("egressDecisionBreakdown")}</h2>
              <p className="text-xs text-[var(--ink-muted)]">
                {t("egress.EgressCoveragePanel.server_evaluation_06c38f")} ·{" "}
                <RelativeTime iso={summary.evaluated_at} />
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {summary.active_kill_switches > 0 ? (
                <Badge tone="rose" dot pulse data-testid="egress-emergency-stop-badge">
                  {formatCount(summary.active_kill_switches, locale, {
                    fr: ["arrêt d’urgence actif", "arrêts d’urgence actifs"],
                    en: ["active emergency stop", "active emergency stops"],
                  })}
                </Badge>
              ) : null}
              <TechDetailsButton data-testid="egress-coverage-btn-technical-proof-attempts"
                label={t("egress.EgressCoveragePanel.attempts_technical_proof_02e99f")}
                title={
                  t("egress.EgressCoveragePanel.technical_proof_attempts_bre_f48e69")
                }
                entries={[
                  {
                    label: t("integrityRequestId"),
                    value: summary.read_receipt.request_id,
                  },
                  {
                    label: t("egress.EgressCoveragePanel.audit_event_id_0e1cb5"),
                    value: summary.read_receipt.audit_event_id,
                  },
                  {
                    label: t("egress.EgressCoveragePanel.evaluated_at_6ea258"),
                    value: summary.evaluated_at,
                  },
                ]}
              />
            </div>
          </div>

          <div className="space-y-2">
            {totalAttempts > 0 ? (
              <svg
                viewBox="0 0 100 6"
                preserveAspectRatio="none"
                className="h-3 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]"
                role="img"
                data-testid="egress-breakdown-bar"
                aria-label={t("egressDecisionBreakdown")}
              >
                <rect x={0} y={0} width={allowPct} height={6} className="fill-[var(--emerald-solid)]" />
                <rect x={allowPct} y={0} width={reviewPct} height={6} className="fill-[var(--amber-solid)]" />
                <rect x={allowPct + reviewPct} y={0} width={denyPct} height={6} className="fill-[var(--rose-solid)]" />
                <rect
                  x={allowPct + reviewPct + denyPct}
                  y={0}
                  width={dropPct}
                  height={6}
                  className="fill-[var(--indigo-solid)]"
                />
              </svg>
            ) : (
              <p
                data-testid="egress-breakdown-empty"
                className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--bg-subtle)] px-3.5 py-2 text-xs text-[var(--ink-secondary)]"
              >
                {t("egress.EgressCoveragePanel.no_network_attempts_observed_a1b251")}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-[var(--ink-secondary)] tabular-nums">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-[var(--emerald-solid)]" aria-hidden="true" />
                {t("allow")}: <strong className="text-[var(--ink)]">{summary.allowed_attempts}</strong>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-[var(--amber-solid)]" aria-hidden="true" />
                {t("review")}: <strong className="text-[var(--ink)]">{summary.pending_reviews}</strong>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-[var(--rose-solid)]" aria-hidden="true" />
                {t("deny")}: <strong className="text-[var(--ink)]">{summary.denied_attempts}</strong>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-[var(--indigo-solid)]" aria-hidden="true" />
                {t("egress.EgressCoveragePanel.direct_drops_8828cc")}:{" "}
                <strong className="text-[var(--ink)]">{summary.direct_drops}</strong>
              </span>
            </div>
            <p data-testid="egress-breakdown-scope-note" className="text-[11px] text-[var(--ink-secondary)]">
              {t("egress.EgressCoveragePanel.breakdown_aggregated_over_at_2f89d2")}
            </p>
          </div>
        </Card>
      ) : null}

      {/* Coverage Matrix Cards */}
      {coverage ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-[var(--ink)]">{t("egressCoverageTitle")}</h2>
              <p className="text-xs text-[var(--ink-muted)]">{t("egressCoverageSub")}</p>
              <p
                data-testid="egress-coverage-evaluated-at"
                className="mt-0.5 text-xs text-[var(--ink-secondary)]"
              >
                {t("egress.EgressCoveragePanel.coverage_evaluated_c59f5b")} ·{" "}
                <RelativeTime iso={coverage.evaluated_at} />
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="emerald" dot data-testid="egress-enforcement-mode-badge">
                {humanEgressEnforcementMode(coverage.enforcement_mode, locale)}
              </Badge>
              <TechDetailsButton data-testid="egress-coverage-btn-technical-proof-network"
                label={t("egress.EgressCoveragePanel.coverage_technical_proof_5d4596")}
                title={
                  t("egress.EgressCoveragePanel.technical_proof_network_cove_6bd8c5")
                }
                entries={[
                  {
                    label: t("egress.EgressCoveragePanel.coverage_evaluated_at_4232ec"),
                    value: coverage.evaluated_at,
                  },
                  {
                    label: t("egress.EgressCoveragePanel.last_sensor_observation_6740dc"),
                    value:
                      coverage.direct_attempt_sensor.last_observation_at ??
                      (t("verdictEmptyLabel")),
                  },
                  {
                    label: t("egress.EgressCoveragePanel.enforcement_mode_e24722"),
                    value: coverage.enforcement_mode,
                  },
                  {
                    label: t("egress.EgressCoveragePanel.default_policy_f62a52"),
                    value: coverage.default_policy,
                  },
                  {
                    label: t("egress.EgressCoveragePanel.sensor_backend_0b8775"),
                    value: coverage.direct_attempt_sensor.backend,
                  },
                  {
                    label: t("egress.EgressCoveragePanel.host_platform_1549a5"),
                    value: coverage.direct_attempt_sensor.host_platform,
                  },
                  {
                    label: t("egress.EgressCoveragePanel.sensor_source_note_ad2415"),
                    value: coverage.direct_attempt_sensor.honesty_note,
                  },
                  {
                    label: t("egress.EgressCoveragePanel.read_receipt_id_40f7cb"),
                    value: coverage.read_receipt.request_id,
                  },
                  {
                    label: t("egress.EgressCoveragePanel.audit_event_id_0e1cb5"),
                    value: coverage.read_receipt.audit_event_id,
                  },
                ]}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {/* 1. Broker Proxy */}
            <Card data-testid="egress-coverage-broker-card">
              <CardHeader
                title={t("egressBrokerProxyTitle")}
                subtitle={
                  t("egress.EgressCoveragePanel.mediated_channel_on_isolated_aadbbc")
                }
                icon={<Radio className="h-4 w-4" aria-hidden="true" />}
                action={
                  <Badge data-testid="egress-coverage-badge-active"
                    tone={
                      coverage.broker_proxy.status === "active"
                        ? "emerald"
                        : coverage.broker_proxy.status === "configured"
                          ? "indigo"
                          : "neutral"
                    }
                    dot
                  >
                    {coverage.broker_proxy.status === "active"
                      ? t("active")
                      : coverage.broker_proxy.status === "configured"
                        ? t("egress.EgressCoveragePanel.configured_150595")
                        : t("inactive")}
                  </Badge>
                }
              />
              <div className="px-5 pb-5 space-y-2 text-xs text-[var(--ink-secondary)]">
                <div className="flex items-center justify-between border-t border-[var(--border)] pt-3">
                  <span>{t("egress.EgressCoveragePanel.open_channels_019b67")}</span>
                  <span className="font-semibold text-[var(--ink)] tabular-nums">
                    {coverage.broker_proxy.open_channels}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>{t("egress.EgressCoveragePanel.last_observed_channel_b62202")}</span>
                  <span className="font-medium text-[var(--ink)]">
                    {coverage.broker_proxy.last_channel_at ? (
                      <RelativeTime iso={coverage.broker_proxy.last_channel_at} />
                    ) : t("egress.EgressCoveragePanel.no_channel_observed_ba9b2e")}
                  </span>
                </div>
              </div>
            </Card>

            {/* 2. Dedicated Web Egress Mediator */}
            <Card data-testid="egress-coverage-mediator-card">
              <CardHeader
                title={t("egressMediatorTitle")}
                subtitle={
                  t("egress.EgressCoveragePanel.dedicated_web_egress_mediato_25d2b3")
                }
                icon={<Activity className="h-4 w-4" aria-hidden="true" />}
                action={
                  <Badge data-testid="egress-coverage-badge-configured" tone={mediatorConfigured ? "emerald" : "amber"} dot>
                    {mediatorConfigured
                      ? t("egress.EgressCoveragePanel.configured_150595")
                      : t("egress.EgressCoveragePanel.not_configured_378e60")}
                  </Badge>
                }
              />
              <div className="px-5 pb-5 space-y-2 text-xs text-[var(--ink-secondary)]">
                <div
                  data-testid="egress-mediator-latency"
                  className="flex items-center justify-between gap-2 border-t border-[var(--border)] pt-3"
                >
                  <span>
                    {mediatorConfigured
                      ? t("egress.EgressCoveragePanel.configured_revocation_ceilin_7c4634")
                      : t("egress.EgressCoveragePanel.max_revocation_latency_f87aa2")}
                  </span>
                  <span className="font-semibold text-[var(--ink)] tabular-nums text-right">
                    {mediatorConfigured
                      ? `≤ ${coverage.web_egress_mediator.revocation_latency_max_seconds} s`
                      : t("egress.EgressCoveragePanel.not_applicable_not_configure_3711f7")}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5 pt-1">
                  <Badge
                    data-testid="egress-mediator-pinned-ip-badge"
                    tone={coverage.web_egress_mediator.enforces_pinned_ip_dial ? "emerald" : "neutral"}
                  >
                    {(coverage.web_egress_mediator.enforces_pinned_ip_dial ? t("egress.EgressCoveragePanel.pinned_ip_dial_active_0ce7ee") : t("egress.EgressCoveragePanel.pinned_ip_dial_inactive_31738c"))}
                  </Badge>
                  <Badge
                    data-testid="egress-mediator-ssrf-badge"
                    tone={coverage.web_egress_mediator.enforces_ssrf_block ? "emerald" : "neutral"}
                  >
                    {(coverage.web_egress_mediator.enforces_ssrf_block ? t("egress.EgressCoveragePanel.ssrf_block_active_a6d7b6") : t("egress.EgressCoveragePanel.ssrf_block_inactive_620982"))}
                  </Badge>
                </div>
              </div>
            </Card>

            {/* 3. Honest Direct-Attempt Sensor */}
            <Card data-testid="egress-coverage-sensor-card">
              <CardHeader
                title={t("egressDirectSensorTitle")}
                subtitle={humanEgressSensorBackend(coverage.direct_attempt_sensor.backend, locale)}
                icon={
                  sensorObserved ? (
                    <CheckCircle2 className="h-4 w-4 text-[var(--emerald-solid)]" aria-hidden="true" />
                  ) : (
                    <EyeOff className="h-4 w-4 text-[var(--amber-solid)]" aria-hidden="true" />
                  )
                }
                action={
                  <Badge
                    tone={sensorObserved ? "emerald" : "amber"}
                    dot
                    data-testid="egress-direct-sensor-badge"
                  >
                    {sensorObserved ? t("egressSensorObserved") : t("egressSensorUnobserved")}
                  </Badge>
                }
              />
              <div className="px-5 pb-5 space-y-2.5 text-xs text-[var(--ink-secondary)]">
                <div className="flex items-center justify-between border-t border-[var(--border)] pt-3">
                  <span>{t("egress.EgressCoveragePanel.observed_direct_drops_895eb2")}</span>
                  <span className="font-semibold text-[var(--ink)] tabular-nums">
                    {sensorObserved
                      ? coverage.direct_attempt_sensor.observed_drops_total
                      : t("egress.EgressCoveragePanel.unobserved_046c7a")}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>{t("egress.EgressCoveragePanel.host_platform_524d5d")}</span>
                  <span className="font-medium text-[var(--ink)]">
                    {coverage.direct_attempt_sensor.host_platform === "linux" ? "Linux" : "macOS"}
                  </span>
                </div>
                <div
                  data-testid="egress-sensor-last-observation"
                  className="flex items-center justify-between"
                >
                  <span>{t("egress.EgressCoveragePanel.last_observation_f27fca")}</span>
                  <span className="font-medium text-[var(--ink)]">
                    {coverage.direct_attempt_sensor.last_observation_at ? (
                      <RelativeTime iso={coverage.direct_attempt_sensor.last_observation_at} />
                    ) : t("egress.EgressCoveragePanel.no_observation_3c92df")}
                  </span>
                </div>
                <p
                  data-testid="egress-direct-sensor-honesty"
                  className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-2 text-[11px] leading-relaxed text-[var(--ovpt-text-secondary)]"
                >
                  {pickLocalizedValue(locale, {
                    fr: t(
                      !sensorObserved && coverage.direct_attempt_sensor.host_platform === "macos"
                        ? "EgressCoveragePanel.sensorMacos"
                        : sensorObserved
                          ? "EgressCoveragePanel.sensorObserved"
                          : "EgressCoveragePanel.sensorInactive",
                    ),
                    en: coverage.direct_attempt_sensor.honesty_note,
                  })}
                </p>
              </div>
            </Card>

            {/* 4. Opaque TLS & Remote Tools Honesty */}
            <Card data-testid="egress-coverage-tls-tools-card">
              <CardHeader
                title={t("egressTlsOpaqueTitle")}
                subtitle={t("egressRemoteToolsTitle")}
                icon={<Lock className="h-4 w-4" aria-hidden="true" />}
                action={
                  <Badge tone="indigo" data-testid="egress-tls-opaque-badge">
                    {t("egressTlsOpaqueBadge")}
                  </Badge>
                }
              />
              <div className="px-5 pb-5 space-y-3 text-xs text-[var(--ink-secondary)]">
                <p className="border-t border-[var(--border)] pt-3 leading-relaxed">
                  {t("egressTlsNoDecrypt")}
                </p>
                <div className="flex flex-wrap gap-1.5" data-testid="egress-remote-tools-badges">
                  <Badge data-testid="egress-coverage-badge-web-tools-mediated" tone={coverage.remote_tools.web_tools_mediated ? "emerald" : "amber"}>
                    <Wrench className="h-3 w-3" aria-hidden="true" />
                    <span>
                      {(coverage.remote_tools.web_tools_mediated ? t("egress.EgressCoveragePanel.web_tools_mediated_221f32") : t("egress.EgressCoveragePanel.web_tools_unmediated_7d7da6"))}
                    </span>
                  </Badge>
                  <Badge data-testid="egress-coverage-badge-remote-mcp-mediated" tone={coverage.remote_tools.mcp_remote_mediated ? "emerald" : "amber"}>
                    <span>
                      {(coverage.remote_tools.mcp_remote_mediated ? t("egress.EgressCoveragePanel.remote_mcp_mediated_efc79a") : t("egress.EgressCoveragePanel.remote_mcp_unmediated_30c167"))}
                    </span>
                  </Badge>
                </div>
                {coverage.remote_tools.uncovered_paths.length > 0 ? (
                  <div className="space-y-1">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                      {t("egress.EgressCoveragePanel.explicit_coverage_limits_5cc55f")}
                    </p>
                    <ul className="space-y-1">
                      {coverage.remote_tools.uncovered_paths.map((code) => (
                        <li
                          key={code}
                          className="flex items-start gap-1.5 text-[11px] text-[var(--ink-secondary)]"
                        >
                          <AlertTriangle
                            className="mt-0.5 h-3 w-3 shrink-0 text-[var(--amber-solid)]"
                            aria-hidden="true"
                          />
                          <span>{humanEgressUncoveredPath(code, locale)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </Card>
          </div>
        </div>
      ) : null}
    </div>
  );
}
