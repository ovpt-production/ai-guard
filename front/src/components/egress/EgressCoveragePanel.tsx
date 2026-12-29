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
              ? locale === "fr"
                ? "Validation opérateur requise"
                : "Operator review required"
              : locale === "fr"
                ? "Aucune dans le relevé récent (max 4 096)"
                : "None in recent window (max 4,096)"
          }
          onClick={canPendingTab ? () => onJumpTab("pending") : undefined}
        />
        <AlignedEgressKpiCard
          testId="egress-kpi-active-grants"
          label={locale === "fr" ? "Autorisations temporaires actives" : "Active temporary grants"}
          value={summary.active_grants}
          tone={summary.active_grants > 0 ? "emerald" : "neutral"}
          icon={<GlobeLock className="h-4 w-4" aria-hidden="true" />}
          sublabel={
            summary.allowed_attempts > 0
              ? canGrantsTab
                ? `${formatCount(summary.allowed_attempts, locale, {
                    fr: ["autorisée", "autorisées"],
                    en: ["allowed", "allowed"],
                  })} · ${locale === "fr" ? "filtre actives" : "active filter"}`
                : formatCount(summary.allowed_attempts, locale, {
                    fr: ["autorisée", "autorisées"],
                    en: ["allowed", "allowed"],
                  })
              : canGrantsTab
                ? locale === "fr"
                  ? "Actives uniquement · ouvre le filtre actives"
                  : "Active only · opens active filter"
                : locale === "fr"
                  ? "Actives uniquement"
                  : "Active only"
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
      <p
        data-testid="egress-summary-scope-note"
        className="text-[11px] text-[var(--ink-secondary)]"
      >
        {locale === "fr"
          ? "Synthèse bornée aux 4 096 événements les plus récents par source (décisions et mouvements d’autorisation, ordre décroissant) · évaluation serveur "
          : "Summary bounded to the 4,096 most recent events per source (decisions and grant movements, newest first) · server evaluation "}
        <RelativeTime iso={summary.evaluated_at} />
        {locale === "fr"
          ? " · potentiellement tronquée et non exhaustive au-delà de cette limite."
          : " · potentially truncated and not exhaustive beyond this limit."}
      </p>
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
                {locale === "fr" ? "Évaluation serveur" : "Server evaluation"} ·{" "}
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
              <TechDetailsButton
                label={locale === "fr" ? "Preuve technique des tentatives" : "Attempts technical proof"}
                title={
                  locale === "fr"
                    ? "Preuve technique — répartition des tentatives"
                    : "Technical proof — attempts breakdown"
                }
                entries={[
                  {
                    label: locale === "fr" ? "Identifiant de requête" : "Request ID",
                    value: summary.read_receipt.request_id,
                  },
                  {
                    label: locale === "fr" ? "Identifiant d'événement d'audit" : "Audit Event ID",
                    value: summary.read_receipt.audit_event_id,
                  },
                  {
                    label: locale === "fr" ? "Évalué à" : "Evaluated At",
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
                {locale === "fr"
                  ? "Aucune tentative réseau observée dans la fenêtre la plus récente (relevé borné, non exhaustif)."
                  : "No network attempts observed in the most recent window (bounded, non-exhaustive sample)."}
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
                {locale === "fr" ? "Blocages directs" : "Direct drops"}:{" "}
                <strong className="text-[var(--ink)]">{summary.direct_drops}</strong>
              </span>
            </div>
            <p data-testid="egress-breakdown-scope-note" className="text-[11px] text-[var(--ink-secondary)]">
              {locale === "fr"
                ? "Répartition calculée sur au plus les 4 096 événements de décision les plus récents (potentiellement tronquée et non exhaustive au-delà de cette limite)."
                : "Breakdown aggregated over at most the 4,096 most recent decision events (potentially truncated and not exhaustive beyond this limit)."}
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
                {locale === "fr" ? "Matrice évaluée" : "Coverage evaluated"} ·{" "}
                <RelativeTime iso={coverage.evaluated_at} />
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="emerald" dot data-testid="egress-enforcement-mode-badge">
                {humanEgressEnforcementMode(coverage.enforcement_mode, locale)}
              </Badge>
              <TechDetailsButton
                label={locale === "fr" ? "Preuve technique de la couverture" : "Coverage technical proof"}
                title={
                  locale === "fr"
                    ? "Preuve technique — couverture réseau"
                    : "Technical proof — network coverage"
                }
                entries={[
                  {
                    label: locale === "fr" ? "Matrice évaluée à" : "Coverage Evaluated At",
                    value: coverage.evaluated_at,
                  },
                  {
                    label: locale === "fr" ? "Dernière observation capteur" : "Last Sensor Observation",
                    value:
                      coverage.direct_attempt_sensor.last_observation_at ??
                      (locale === "fr" ? "aucune" : "none"),
                  },
                  {
                    label: locale === "fr" ? "Mode d'application" : "Enforcement Mode",
                    value: coverage.enforcement_mode,
                  },
                  {
                    label: locale === "fr" ? "Politique par défaut" : "Default Policy",
                    value: coverage.default_policy,
                  },
                  {
                    label: locale === "fr" ? "Moteur de capteur" : "Sensor Backend",
                    value: coverage.direct_attempt_sensor.backend,
                  },
                  {
                    label: locale === "fr" ? "Plateforme hôte" : "Host Platform",
                    value: coverage.direct_attempt_sensor.host_platform,
                  },
                  {
                    label: locale === "fr" ? "Note capteur (source)" : "Sensor Source Note",
                    value: coverage.direct_attempt_sensor.honesty_note,
                  },
                  {
                    label: locale === "fr" ? "Identifiant de reçu" : "Read Receipt ID",
                    value: coverage.read_receipt.request_id,
                  },
                  {
                    label: locale === "fr" ? "Identifiant d'événement d'audit" : "Audit Event ID",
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
                  locale === "fr"
                    ? "Canal médié sur worker sans réseau externe"
                    : "Mediated channel on isolated worker"
                }
                icon={<Radio className="h-4 w-4" aria-hidden="true" />}
                action={
                  <Badge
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
                        ? locale === "fr"
                          ? "Configuré"
                          : "Configured"
                        : t("inactive")}
                  </Badge>
                }
              />
              <div className="px-5 pb-5 space-y-2 text-xs text-[var(--ink-secondary)]">
                <div className="flex items-center justify-between border-t border-[var(--border)] pt-3">
                  <span>{locale === "fr" ? "Canaux ouverts" : "Open channels"}</span>
                  <span className="font-semibold text-[var(--ink)] tabular-nums">
                    {coverage.broker_proxy.open_channels}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>{locale === "fr" ? "Dernier canal observé" : "Last observed channel"}</span>
                  <span className="font-medium text-[var(--ink)]">
                    {coverage.broker_proxy.last_channel_at ? (
                      <RelativeTime iso={coverage.broker_proxy.last_channel_at} />
                    ) : locale === "fr" ? (
                      "Aucun canal observé"
                    ) : (
                      "No channel observed"
                    )}
                  </span>
                </div>
              </div>
            </Card>

            {/* 2. Dedicated Web Egress Mediator */}
            <Card data-testid="egress-coverage-mediator-card">
              <CardHeader
                title={t("egressMediatorTitle")}
                subtitle={
                  locale === "fr"
                    ? "Médiateur de sorties Web dédié"
                    : "Dedicated web egress mediator"
                }
                icon={<Activity className="h-4 w-4" aria-hidden="true" />}
                action={
                  <Badge tone={mediatorConfigured ? "emerald" : "amber"} dot>
                    {mediatorConfigured
                      ? locale === "fr"
                        ? "Configuré"
                        : "Configured"
                      : locale === "fr"
                        ? "Non configuré"
                        : "Not configured"}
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
                      ? locale === "fr"
                        ? "Plafond théorique de révocation"
                        : "Configured revocation ceiling"
                      : locale === "fr"
                        ? "Latence max de révocation"
                        : "Max revocation latency"}
                  </span>
                  <span className="font-semibold text-[var(--ink)] tabular-nums text-right">
                    {mediatorConfigured
                      ? `≤ ${coverage.web_egress_mediator.revocation_latency_max_seconds} s`
                      : locale === "fr"
                        ? "Non applicable (non configuré)"
                        : "Not applicable (not configured)"}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5 pt-1">
                  <Badge
                    data-testid="egress-mediator-pinned-ip-badge"
                    tone={coverage.web_egress_mediator.enforces_pinned_ip_dial ? "emerald" : "neutral"}
                  >
                    {locale === "fr"
                      ? coverage.web_egress_mediator.enforces_pinned_ip_dial
                        ? "Connexion IP épinglée : active"
                        : "Connexion IP épinglée : inactive"
                      : coverage.web_egress_mediator.enforces_pinned_ip_dial
                        ? "Pinned-IP dial: active"
                        : "Pinned-IP dial: inactive"}
                  </Badge>
                  <Badge
                    data-testid="egress-mediator-ssrf-badge"
                    tone={coverage.web_egress_mediator.enforces_ssrf_block ? "emerald" : "neutral"}
                  >
                    {locale === "fr"
                      ? coverage.web_egress_mediator.enforces_ssrf_block
                        ? "Blocage SSRF : actif"
                        : "Blocage SSRF : inactif"
                      : coverage.web_egress_mediator.enforces_ssrf_block
                        ? "SSRF block: active"
                        : "SSRF block: inactive"}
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
                  <span>{locale === "fr" ? "Blocages directs relevés" : "Observed direct drops"}</span>
                  <span className="font-semibold text-[var(--ink)] tabular-nums">
                    {sensorObserved
                      ? coverage.direct_attempt_sensor.observed_drops_total
                      : locale === "fr"
                        ? "Non observé"
                        : "Unobserved"}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>{locale === "fr" ? "Plateforme hôte" : "Host platform"}</span>
                  <span className="font-medium text-[var(--ink)]">
                    {coverage.direct_attempt_sensor.host_platform === "linux" ? "Linux" : "macOS"}
                  </span>
                </div>
                <div
                  data-testid="egress-sensor-last-observation"
                  className="flex items-center justify-between"
                >
                  <span>{locale === "fr" ? "Dernière observation" : "Last observation"}</span>
                  <span className="font-medium text-[var(--ink)]">
                    {coverage.direct_attempt_sensor.last_observation_at ? (
                      <RelativeTime iso={coverage.direct_attempt_sensor.last_observation_at} />
                    ) : locale === "fr" ? (
                      "Aucune observation"
                    ) : (
                      "No observation"
                    )}
                  </span>
                </div>
                <p
                  data-testid="egress-direct-sensor-honesty"
                  className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-2 text-[11px] leading-relaxed text-[var(--ovpt-text-secondary)]"
                >
                  {locale === "fr"
                    ? !sensorObserved && coverage.direct_attempt_sensor.host_platform === "macos"
                      ? "Les compteurs noyau/CNI de tentatives directes ne sont pas observables sur macOS ; les conteneurs restent isolés sans route externe et médiés par le proxy."
                      : sensorObserved
                        ? "Les tentatives directes hors proxy sont observées par le capteur noyau/CNI de la plateforme Linux et bloquées avant sortie."
                        : "Les compteurs noyau/CNI de tentatives directes ne sont pas actifs sur cet hôte ; l'isolation réseau sans route externe et la médiation par proxy restent appliquées."
                    : coverage.direct_attempt_sensor.honesty_note}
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
                  <Badge tone={coverage.remote_tools.web_tools_mediated ? "emerald" : "amber"}>
                    <Wrench className="h-3 w-3" aria-hidden="true" />
                    <span>
                      {locale === "fr"
                        ? coverage.remote_tools.web_tools_mediated
                          ? "Outils Web médiés"
                          : "Outils Web non médiés"
                        : coverage.remote_tools.web_tools_mediated
                          ? "Web tools mediated"
                          : "Web tools unmediated"}
                    </span>
                  </Badge>
                  <Badge tone={coverage.remote_tools.mcp_remote_mediated ? "emerald" : "amber"}>
                    <span>
                      {locale === "fr"
                        ? coverage.remote_tools.mcp_remote_mediated
                          ? "MCP distants médiés"
                          : "MCP distants non médiés"
                        : coverage.remote_tools.mcp_remote_mediated
                          ? "Remote MCP mediated"
                          : "Remote MCP unmediated"}
                    </span>
                  </Badge>
                </div>
                {coverage.remote_tools.uncovered_paths.length > 0 ? (
                  <div className="space-y-1">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                      {locale === "fr" ? "Limites explicites" : "Explicit coverage limits"}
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
