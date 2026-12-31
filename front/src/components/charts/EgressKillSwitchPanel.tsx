import { memo, useId, useState } from "react";
import { AlertOctagon, ChevronDown, ChevronUp, ShieldAlert, ShieldOff, GlobeLock, KeyRound } from "lucide-react";
import { Bar, BarChart, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import {
  isTelemetrySectionObserved,
  type GuardTelemetry,
} from "../../guard-telemetry-model.ts";
import {
  formatCount,
  humanGuardRevocationSubject,
  humanGuardScopeLabel,
  stripBidiControls,
} from "../../human-display.ts";
import { useI18n } from "../../i18n/index.tsx";
import { RelativeTime } from "../../ui/RelativeTime.tsx";
import { Badge } from "../../ui/Badge.tsx";
import { Button } from "../../ui/Button.tsx";
import { formatNumberForLocale, getLocaleDefinition } from "../../i18n/locales/index.ts";

const RECENT_PREVIEW_LIMIT = 3;

export const EgressKillSwitchPanel = memo(function EgressKillSwitchPanel({
  telemetry,
  onOpenEmergencyContain,
}: {
  telemetry: GuardTelemetry;
  onOpenEmergencyContain?: () => void;
}) {
  const { t, locale } = useI18n();
  const [showAllRecent, setShowAllRecent] = useState(false);
  const recentListId = useId();
  const numTag = getLocaleDefinition(locale).intlTag;
  const egressObserved = isTelemetrySectionObserved(telemetry, "egress");
  const egressGrantsObserved = egressObserved && isTelemetrySectionObserved(telemetry, "egress_grants");
  const killSwitchesObserved = isTelemetrySectionObserved(telemetry, "kill_switches");
  const recentItems = killSwitchesObserved ? telemetry.kill_switches.recent : [];
  const visibleRecent = showAllRecent ? recentItems : recentItems.slice(0, RECENT_PREVIEW_LIMIT);
  const hiddenRecentCount = Math.max(0, recentItems.length - visibleRecent.length);
  const totalCount = telemetry.kill_switches.total_count;
  const killSwitchesTruncated = Boolean(
    killSwitchesObserved && telemetry.coverage?.kill_switches?.truncated,
  );
  const killSwitchesSampleLimit = telemetry.coverage?.kill_switches?.sample_limit ?? 500;
  const notMeasuredLabel = t("charts.EgressKillSwitchPanel.not_measured_934b4e");
  // AUI-4648: Keep chart series in the exact same reading order as the summary tiles above.
  const chartData = [
    ...(egressObserved
      ? [
          { name: t("egressBlocked"), value: telemetry.egress.blocked_count, fill: "var(--rose-solid)" },
          { name: t("egressAllowed"), value: telemetry.egress.allowed_count, fill: "var(--emerald-solid)" },
        ]
      : []),
    ...(killSwitchesObserved
      ? [{ name: t("activeKillSwitches"), value: telemetry.kill_switches.active_count, fill: "var(--amber-solid)" }]
      : []),
  ];

  return (
    <div className="@container space-y-4">
      {onOpenEmergencyContain ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)]">
          <span className="font-semibold">{t("m321.emergency.title")}</span>
          <Button
            variant="danger"
            size="sm"
            data-testid="m321-overview-emergency-contain-btn"
            onClick={onOpenEmergencyContain}
          >
            <AlertOctagon className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("m321.shell.openEmergencyCenter")}</span>
          </Button>
        </div>
      ) : null}
      <div
        data-testid="egress-panel-tiles-grid"
        className="grid grid-cols-2 gap-3 @[540px]:grid-cols-4"
      >
        <div
          data-testid="egress-panel-blocked-tile"
          className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3"
        >
          <div className="flex items-start gap-1.5 text-[11px] font-medium leading-snug text-[var(--ovpt-text-secondary)]">
            <GlobeLock className="mt-0.5 h-3.5 w-3.5 text-[var(--rose-solid)] shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{t("egressBlocked")}</span>
          </div>
          <div>
            <p className="text-xl font-semibold text-[var(--ovpt-text-primary)] tabular-nums">
              {egressObserved ? telemetry.egress.blocked_count.toLocaleString(numTag) : "—"}
            </p>
            {!egressObserved ? (
              <p className="mt-0.5 text-[11px] text-[var(--ovpt-text-secondary)]">{notMeasuredLabel}</p>
            ) : null}
          </div>
        </div>
        <div
          data-testid="egress-panel-allowed-tile"
          className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3"
        >
          <div className="flex items-start gap-1.5 text-[11px] font-medium leading-snug text-[var(--ovpt-text-secondary)]">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 text-[var(--emerald-solid)] shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{t("egressAllowed")}</span>
          </div>
          <div>
            <p className="text-xl font-semibold text-[var(--ovpt-text-primary)] tabular-nums">
              {egressObserved ? telemetry.egress.allowed_count.toLocaleString(numTag) : "—"}
            </p>
            {!egressObserved ? (
              <p className="mt-0.5 text-[11px] text-[var(--ovpt-text-secondary)]">{notMeasuredLabel}</p>
            ) : null}
          </div>
        </div>
        <div
          data-testid="egress-panel-killswitch-tile"
          className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3"
        >
          <div className="flex items-start gap-1.5 text-[11px] font-medium leading-snug text-[var(--ovpt-text-secondary)]">
            <ShieldOff className="mt-0.5 h-3.5 w-3.5 text-[var(--amber-solid)] shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{t("activeKillSwitches")}</span>
          </div>
          <div>
            <p
              data-testid="egress-panel-killswitch-value"
              className="text-xl font-semibold text-[var(--ovpt-text-primary)] tabular-nums"
            >
              {killSwitchesObserved
                ? `${telemetry.kill_switches.active_count.toLocaleString(numTag)}${killSwitchesTruncated ? "+" : ""}`
                : "—"}
            </p>
            {!killSwitchesObserved ? (
              <p
                data-testid="egress-panel-killswitch-unavailable"
                className="mt-0.5 text-[11px] text-[var(--ovpt-text-secondary)]"
              >
                {notMeasuredLabel}
              </p>
            ) : killSwitchesTruncated ? (
              <p className="mt-0.5 text-[10px] text-[var(--amber-ink)]">
                {t("charts.EgressKillSwitchPanel.capped_cd8d80", { v0: formatNumberForLocale(killSwitchesSampleLimit, locale) })}
              </p>
            ) : null}
          </div>
        </div>
        <div
          data-testid="egress-panel-grants-tile"
          className="flex min-w-0 flex-col justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3"
        >
          <div className="flex items-start gap-1.5 text-[11px] font-medium leading-snug text-[var(--ovpt-text-secondary)]">
            <KeyRound className="mt-0.5 h-3.5 w-3.5 text-[var(--indigo-solid)] shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{t("activeEgressGrants")}</span>
          </div>
          <div>
            <p
              data-testid="egress-panel-grants-value"
              className="text-xl font-semibold text-[var(--ovpt-text-primary)] tabular-nums"
            >
              {egressGrantsObserved ? telemetry.egress.active_grants.toLocaleString(numTag) : "—"}
            </p>
            {!egressGrantsObserved ? (
              <p
                data-testid="egress-panel-grants-unavailable"
                className="mt-0.5 text-[11px] text-[var(--ovpt-text-secondary)]"
              >
                {notMeasuredLabel}
              </p>
            ) : null}
          </div>
        </div>
      </div>

      {!killSwitchesObserved || !egressObserved || !egressGrantsObserved ? (
        <p
          role="status"
          data-testid="egress-panel-coverage-notice"
          className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2 text-xs text-[var(--ovpt-text-secondary)]"
        >
          {!killSwitchesObserved && !egressObserved
            ? t("charts.EgressKillSwitchPanel.network_egress_temporary_gra_ce43d6")
            : !egressObserved
              ? t("charts.EgressKillSwitchPanel.network_egress_and_temporary_852bc8")
              : !killSwitchesObserved && !egressGrantsObserved
                ? t("charts.EgressKillSwitchPanel.kill_switches_organization_v_ce9e1c")
                : !killSwitchesObserved
                  ? t("charts.EgressKillSwitchPanel.kill_switches_are_not_measur_f790fe")
                  : t("charts.EgressKillSwitchPanel.temporary_network_grants_are_c45ac6")}
        </p>
      ) : null}

      {chartData.length > 0 ? (
        <div className="space-y-1.5">
          <p
            data-testid="egress-panel-chart-caption"
            className="text-[11px] text-[var(--ovpt-text-secondary)]"
          >
            {t("charts.EgressKillSwitchPanel.comparison_active_temporary_30147e", { v0: chartData.map((d) => d.name).join(", ") })}
          </p>
          <div className="h-36 w-full text-[var(--ovpt-text-primary)]" role="img" aria-label={t("egressKillSwitchTitle")}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chartData} layout="vertical" margin={{ top: 0, right: 16, left: 4, bottom: 0 }}>
              <XAxis type="number" allowDecimals={false} hide />
              <YAxis
                type="category"
                dataKey="name"
                width={185}
                tickLine={false}
                axisLine={false}
                tick={({ x, y, payload }) => {
                  const label = String(payload?.value ?? "");
                  return (
                    <g transform={`translate(${x},${y})`}>
                      <text
                        x={-6}
                        y={0}
                        dy={4}
                        textAnchor="end"
                        fill="var(--ovpt-text-secondary)"
                        fontSize={11}
                      >
                        <title>{label}</title>
                        {label}
                      </text>
                    </g>
                  );
                }}
              />
              <Tooltip
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  const row = payload[0];
                  const num = typeof row?.value === "number" ? row.value.toLocaleString(numTag) : row?.value;
                  return (
                    <div className="rounded-lg border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-popover)] text-[var(--ovpt-text-primary)] px-2.5 py-1.5 text-xs shadow-[var(--shadow-sm)]">
                      <span className="font-medium text-[var(--ovpt-text-primary)]">{row?.name}: </span>
                      <strong className="tabular-nums">{num}</strong>
                    </div>
                  );
                }}
              />
              <Bar dataKey="value" radius={[0, 6, 6, 0]} barSize={16} isAnimationActive={false}>
                {chartData.map((entry) => (
                  <Cell key={entry.name} fill={entry.fill} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
        </div>
      ) : null}

      {recentItems.length > 0 ? (
        <div className="space-y-2" data-testid="egress-killswitch-recent-section">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ovpt-text-secondary)]">
            <p data-testid="egress-killswitch-recent-summary" className="tabular-nums">
              {t("charts.EgressKillSwitchPanel.recent_stops_shown_of_33871d", { v0: visibleRecent.length, v1: recentItems.length })}
              {killSwitchesTruncated
                ? t("charts.EgressKillSwitchPanel.at_least_in_sample_capped_at_731e99", { v0: totalCount.toLocaleString(numTag), v1: formatNumberForLocale(killSwitchesSampleLimit, locale) })
                : totalCount > recentItems.length
                  ? t("charts.EgressKillSwitchPanel.total_9dae62", { v0: totalCount.toLocaleString(numTag) })
                  : ""}
            </p>
            {recentItems.length > RECENT_PREVIEW_LIMIT ? (
              <button
                type="button"
                aria-expanded={showAllRecent}
                aria-controls={recentListId}
                data-testid="egress-killswitch-toggle-recent"
                onClick={() => setShowAllRecent((prev) => !prev)}
                className="inline-flex min-h-[44px] sm:min-h-[28px] items-center gap-1 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 py-1 text-xs font-medium text-[var(--ovpt-text-primary)] hover:bg-[var(--ovpt-surface-elevated)] cursor-pointer"
              >
                {showAllRecent ? (
                  <>
                    <ChevronUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {t("charts.EgressKillSwitchPanel.show_latest_only_ddb931", { v0: RECENT_PREVIEW_LIMIT })}
                    </span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {t("charts.EgressKillSwitchPanel.show_faed35", { v0: formatCount(hiddenRecentCount, locale, { fr: ["autre arrêt", "autres arrêts"], en: ["more stop", "more stops"] }) })}
                    </span>
                  </>
                )}
              </button>
            ) : null}
          </div>
          <ul
            id={recentListId}
            data-testid="egress-killswitch-recent-list"
            className="divide-y divide-[var(--ovpt-border)] rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)]"
          >
            {visibleRecent.map((rev) => {
              const subjectLabel = humanGuardRevocationSubject(rev.subject_kind, rev.subject_label, locale);
              const reasonClean = stripBidiControls(rev.reason);
              const actorLabel = humanGuardScopeLabel(rev.actor_display_name, locale);
              return (
                <li
                  key={rev.revocation_id}
                  data-testid="egress-killswitch-recent-item"
                  className="flex flex-col gap-2 px-3.5 py-2.5 text-xs sm:flex-row sm:items-start sm:justify-between sm:gap-3"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="font-medium text-[var(--ovpt-text-primary)] break-words">
                      {subjectLabel}
                    </p>
                    <p className="text-[var(--ovpt-text-secondary)] break-words leading-snug">
                      <span data-audit-user-text="true">{reasonClean}</span>
                    </p>
                    <p className="text-[11px] text-[var(--ovpt-text-secondary)] break-words">
                      {t("charts.EgressKillSwitchPanel.actor_24b247")} : {actorLabel}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <Badge data-testid={`egress-kill-switch-badge-active-item-${rev.revocation_id}`} tone={rev.active ? "rose" : "neutral"}>{rev.active ? t("active") : t("closed")}</Badge>
                    <RelativeTime iso={rev.revoked_at} className="text-[var(--ovpt-text-secondary)]" />
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
});
