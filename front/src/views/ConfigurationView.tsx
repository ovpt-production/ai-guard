import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, CheckCircle2, ChevronDown, Cpu, HardDrive, ShieldAlert, ShieldCheck, Sliders } from "lucide-react";
import { Bar, BarChart, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { HumanApiClient } from "../human-api.ts";
import { HumanSuperseded } from "../human-api.ts";
import type { HumanContext } from "../human-model.ts";
import { access } from "../access-model.ts";
import type { ConfigurationProvenance, HumanAuditIntegrity, HumanConfiguration } from "../admin-model.ts";
import type { HumanCapabilitiesV1 } from "../capabilities-model.ts";
import { formatCount, humanConfigKey, humanConfigValue } from "../human-display.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { TechDetailsButton, TechDetailsInline } from "../ui/TechDetailsDrawer.tsx";
import { useToast } from "../ui/Toast.tsx";
import { cn } from "../ui/cn.ts";

const INTERNAL_DIAGNOSTIC_KEYS = new Set([
  "oidc_close_debt",
  "oidc_close_debt_count",
  "oidc_close_debt_unattributed",
  "oidc_close_debt_unattributed_dropped",
  "oidc_close_debt_oldest_age_seconds",
  "oidc_close_debt_last_failure",
]);

const AXIS_LABELS: Record<"fr" | "en", Record<string, string>> = {
  fr: {
    build: "Version",
    topology: "Topologie",
    identity: "Identité",
    storage: "Stockage",
    decision: "Décision",
    runtime: "Exécution",
    egress: "Sorties réseau",
    providers: "Clients IA",
  },
  en: {
    build: "Version",
    topology: "Topology",
    identity: "Identity",
    storage: "Storage",
    decision: "Decision",
    runtime: "Runtimes",
    egress: "Network Egress",
    providers: "AI Clients",
  },
};

const PROVENANCE_LABELS: Record<"fr" | "en", Record<ConfigurationProvenance, string>> = {
  fr: {
    configured: "Configuré",
    default: "Par défaut",
    derived: "Dérivé",
    declared: "Déclaré",
    unknown: "Inconnue",
  },
  en: {
    configured: "Configured",
    default: "Default",
    derived: "Derived",
    declared: "Declared",
    unknown: "Unknown",
  },
};

const EXTRA_CONFIG_VALUE_LABELS: Record<"fr" | "en", Record<string, string>> = {
  fr: {
    default_deny: "Refus par défaut",
    tls_required: "TLS requis",
    deterministic_only: "Déterministe uniquement",
  },
  en: {
    default_deny: "Default deny",
    tls_required: "TLS required",
    deterministic_only: "Deterministic only",
  },
};

function formatConfigEntryValue(value: string, locale: "fr" | "en"): string {
  return EXTRA_CONFIG_VALUE_LABELS[locale][value] ?? humanConfigValue(value, locale);
}

function readConfigUrlParams(): { axis: string; diag: boolean } {
  if (typeof window === "undefined" || window.location?.protocol === "about:") {
    return { axis: "all", diag: false };
  }
  const params = new URLSearchParams(window.location.search);
  return {
    axis: params.get("axis") || "all",
    diag: params.get("diag") === "1",
  };
}

function writeConfigUrlParams(axis: string, diag: boolean): void {
  if (typeof window === "undefined" || window.location?.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (axis && axis !== "all") params.set("axis", axis);
    else params.delete("axis");
    if (diag) params.set("diag", "1");
    else params.delete("diag");
    const qs = params.toString();
    const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}`;
    window.history.replaceState(window.history.state, "", nextUrl);
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

function navigateSpa(targetPath: string): void {
  if (typeof window === "undefined") return;
  window.history.pushState({}, "", targetPath);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function ConfigurationView({
  api,
  context,
  capabilities,
  refreshSignal,
}: {
  api: HumanApiClient;
  context?: HumanContext | null;
  capabilities?: HumanCapabilitiesV1 | null;
  refreshSignal: number;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const initialUrl = useMemo(readConfigUrlParams, []);
  const [config, setConfig] = useState<HumanConfiguration | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [axisFilter, setAxisFilterState] = useState<string>(initialUrl.axis);
  const [showAdvanced, setShowAdvancedState] = useState<boolean>(initialUrl.diag);

  const axisRef = useRef(axisFilter);
  axisRef.current = axisFilter;
  const diagRef = useRef(showAdvanced);
  diagRef.current = showAdvanced;

  const setAxisFilter = useCallback((next: string) => {
    setAxisFilterState(next);
    writeConfigUrlParams(next, diagRef.current);
  }, []);

  const setShowAdvanced = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setShowAdvancedState((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      writeConfigUrlParams(axisRef.current, resolved);
      return resolved;
    });
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onPopState = () => {
      const parsed = readConfigUrlParams();
      setAxisFilterState(parsed.axis);
      setShowAdvancedState(parsed.diag);
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("popstate", onPopState);
      }
    };
  }, []);

  // On-demand Audit Chain Integrity (NEVER called automatically!)
  const [integrity, setIntegrity] = useState<HumanAuditIntegrity | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [integrityError, setIntegrityError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const integrityAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const effectiveContext = context ?? (typeof api.context === "object" ? api.context : null);
  const eventsMetaOp = effectiveContext ? access(effectiveContext, "events_read_metadata") : null;
  const canVerifyIntegrity =
    effectiveContext === null
      ? true
      : effectiveContext.mode === "administration" &&
        eventsMetaOp?.permission === "granted" &&
        (eventsMetaOp.scope === "organization" || eventsMetaOp.scope === "tenant") &&
        eventsMetaOp.availability === "available";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      integrityAbortRef.current?.abort();
    };
  }, []);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const res = await api.configuration(controller.signal);
      if (!controller.signal.aborted && mountedRef.current) setConfig(res);
    } catch (err) {
      if (!(err instanceof HumanSuperseded) && !controller.signal.aborted && mountedRef.current) {
        setConfig(null);
        setIntegrity(null);
        setError(err instanceof Error ? err.message : t("unavailable"));
      }
    } finally {
      if (!controller.signal.aborted && mountedRef.current) setLoading(false);
    }
  }, [api, t]);

  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load, refreshSignal]);

  const handleVerifyIntegrity = async () => {
    if (verifying || !canVerifyIntegrity) return;
    integrityAbortRef.current?.abort();
    const controller = new AbortController();
    integrityAbortRef.current = controller;
    setVerifying(true);
    setIntegrityError(null);
    try {
      const report = await api.adminIntegrity(controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      setIntegrity(report);
      if (report.valid) toast.success(t("chainValid"));
      else toast.error(t("chainBroken"));
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current || err instanceof HumanSuperseded) return;
      // CDX-GUARD-020: invalidate any previous integrity verdict when a new
      // check fails so a stale green banner never coexists with an error alert.
      setIntegrity(null);
      const msg = err instanceof Error ? err.message : t("unavailable");
      setIntegrityError(msg);
      toast.error(msg);
    } finally {
      if (integrityAbortRef.current === controller) integrityAbortRef.current = null;
      if (!controller.signal.aborted && mountedRef.current) setVerifying(false);
    }
  };

  const capabilitiesUnknown = capabilities == null;
  const storageBackendEntry = config?.entries.find((e) => e.axis === "storage" && e.key === "backend");
  const enterpriseGovernanceUnsupported =
    capabilities?.features.enterprise_governance_enabled === false ||
    storageBackendEntry?.value === "mysql";

  const { primaryEntries, diagnosticEntries, axes } = useMemo(() => {
    const entries = config?.entries ?? [];
    const k8sExplicitlyDisabled = capabilities != null && capabilities.features.kubernetes_enabled === false;
    const contextual = entries.filter((e) => {
      if (k8sExplicitlyDisabled && e.key === "kubernetes_held_create") return false;
      return true;
    });
    const primary = contextual.filter((e) => !INTERNAL_DIAGNOSTIC_KEYS.has(e.key));
    const diag = contextual.filter((e) => INTERNAL_DIAGNOSTIC_KEYS.has(e.key));
    const distinctAxes = Array.from(new Set(primary.map((e) => e.axis)));
    return { primaryEntries: primary, diagnosticEntries: diag, axes: distinctAxes };
  }, [capabilities, config]);

  const axisFilterValid = axisFilter === "all" || axes.includes(axisFilter);
  const effectiveAxisFilter = axisFilterValid ? axisFilter : "all";

  useEffect(() => {
    if (!loading && config && axisFilter !== "all" && !axisFilterValid) {
      setAxisFilter("all");
    }
  }, [axisFilter, axisFilterValid, config, loading, setAxisFilter]);

  const visibleEntries = useMemo(
    () => (effectiveAxisFilter === "all" ? primaryEntries : primaryEntries.filter((e) => e.axis === effectiveAxisFilter)),
    [effectiveAxisFilter, primaryEntries],
  );

  const integrityChartData = useMemo(() => {
    if (!integrity) return [];
    return [
      { name: t("liveEvents"), value: integrity.stored_events, fill: "var(--emerald-solid)" },
      { name: t("archivedEvents"), value: integrity.retention.reclaimed_events, fill: "var(--indigo-solid)" },
    ];
  }, [integrity, t]);

  const honestIntegritySubtitle =
    locale === "fr"
      ? "Vérification à la demande de la tête de chaîne d’audit vivante et du registre de rétention (sans examen des fichiers d’archives hors-ligne)."
      : "On-demand check of the live audit chain head and retention ledger (offline archive files are not verified by this check).";

  return (
    <div className="space-y-6" data-testid="config-view">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)]">{t("configTitle")}</h1>
          <p className="mt-1 text-sm text-[var(--ink-secondary)]">{t("configSub")}</p>
        </div>
        {config ? (
          <TechDetailsButton
            label={t("techDetailsShort")}
            entries={[
              {
                label: locale === "fr" ? "Identifiant de requête (reçu)" : "Read Receipt Request ID",
                value: config.read_receipt.request_id,
              },
              {
                label: locale === "fr" ? "Identifiant d'événement d'audit" : "Audit Event ID",
                value: config.read_receipt.audit_event_id,
              },
              {
                label: locale === "fr" ? "Évalué à" : "Evaluated At",
                value: config.evaluated_at,
              },
            ]}
          />
        ) : null}
      </div>

      {/* Enterprise Governance Direct Access (/providers & /policies) — AUI-3575 storage dependency */}
      {enterpriseGovernanceUnsupported ? (
        <div
          role="status"
          data-testid="config-enterprise-storage-unavailable"
          className="rounded-2xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-5 py-4 text-xs text-[var(--ovpt-warn-ink)] space-y-2"
        >
          <p className="font-semibold">
            {locale === "fr"
              ? "Fournisseurs IA & Politiques Espaces indisponibles sur ce profil de stockage"
              : "AI Providers & Workspace Policies unavailable on this storage profile"}
          </p>
          <p>
            {locale === "fr"
              ? "Le stockage actif de cet espace est MySQL. La gestion des fournisseurs IA, du catalogue dynamique et des politiques d’espaces persistants requiert actuellement un stockage SQLite local."
              : "The active storage backend for this workspace is MySQL. Managing AI providers, dynamic model catalogs, and persistent workspace policies currently requires local SQLite storage."}
          </p>
        </div>
      ) : (
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <a
          href="/providers"
          onClick={(e) => {
            if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
              e.preventDefault();
              navigateSpa("/providers");
            }
          }}
          data-testid="config-link-providers"
          className="group flex items-center justify-between gap-4 rounded-2xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] p-4 shadow-[var(--shadow-xs)] hover:border-[var(--ovpt-accent)] transition-colors"
        >
          <div className="flex items-center gap-3 min-w-0">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-accent-subtle-ink)]">
              <Cpu className="h-5 w-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-[var(--ovpt-text-primary)] truncate" title={locale === "fr" ? "Fournisseurs IA & Modèles" : "AI Providers & Models"}>
                {locale === "fr" ? "Fournisseurs IA & Modèles" : "AI Providers & Models"}
              </p>
              <p className="text-xs text-[var(--ovpt-text-secondary)] truncate" title={locale === "fr" ? "Gérer les fournisseurs, le coffre de secrets et le catalogue dynamique" : "Manage providers, secret vault references and dynamic model catalog"}>
                {locale === "fr"
                  ? "Gérer les fournisseurs, le coffre de secrets et le catalogue dynamique"
                  : "Manage providers, secret vault references and dynamic model catalog"}
              </p>
            </div>
          </div>
          <ArrowRight className="h-4 w-4 shrink-0 text-[var(--ovpt-text-secondary)] group-hover:text-[var(--ovpt-accent-subtle-ink)]" aria-hidden="true" />
        </a>

        <a
          href="/policies"
          onClick={(e) => {
            if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
              e.preventDefault();
              navigateSpa("/policies");
            }
          }}
          data-testid="config-link-policies"
          className="group flex items-center justify-between gap-4 rounded-2xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] p-4 shadow-[var(--shadow-xs)] hover:border-[var(--ovpt-accent)] transition-colors"
        >
          <div className="flex items-center gap-3 min-w-0">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-accent-subtle-ink)]">
              <HardDrive className="h-5 w-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-[var(--ovpt-text-primary)] truncate" title={locale === "fr" ? "Politique Espaces & Stockage PVC" : "Workspaces & PVC Storage Policy"}>
                {locale === "fr" ? "Politique Espaces & Stockage PVC" : "Workspaces & PVC Storage Policy"}
              </p>
              <p className="text-xs text-[var(--ovpt-text-secondary)] truncate" title={locale === "fr" ? "Cycle de vie, quotas 256–512 Mio, auto-veille et compétences AIFM" : "Lifecycle mode, 256–512 MiB storage, idle sleep and AIFM skills sync"}>
                {locale === "fr"
                  ? "Cycle de vie, quotas 256–512 Mio, auto-veille et compétences AIFM"
                  : "Lifecycle mode, 256–512 MiB storage, idle sleep and AIFM skills sync"}
              </p>
            </div>
          </div>
          <ArrowRight className="h-4 w-4 shrink-0 text-[var(--ovpt-text-secondary)] group-hover:text-[var(--ovpt-accent-subtle-ink)]" aria-hidden="true" />
        </a>
      </div>
      )}

      {!loading && error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-5 py-4 text-sm text-[var(--rose-ink)]"
        >
          <span>{error}</span>
          <Button variant="secondary" size="sm" onClick={() => void load()}>
            {t("retry")}
          </Button>
        </div>
      ) : null}

      {/* Hero On-Demand Audit Integrity Card */}
      <Card>
        <CardHeader
          className="flex-wrap"
          title={t("integrityTitle")}
          subtitle={honestIntegritySubtitle}
          icon={<ShieldCheck className="h-4 w-4" />}
          action={
            canVerifyIntegrity ? (
              <Button
                variant="primary"
                size="sm"
                loading={verifying}
                data-testid="config-verify-integrity-btn"
                onClick={() => void handleVerifyIntegrity()}
              >
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                <span>{verifying ? t("verifying") : t("verifyIntegrity")}</span>
              </Button>
            ) : (
              <Badge tone="neutral">{locale === "fr" ? "Droit requis" : "Permission required"}</Badge>
            )
          }
        />

        {!canVerifyIntegrity ? (
          <div className="px-5 pb-5">
            <div
              role="status"
              data-testid="config-integrity-unavailable"
              className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-3 text-xs text-[var(--ovpt-text-secondary)]"
            >
              {locale === "fr"
                ? "Prérequis manquant : ce diagnostic exige le contexte d’administration et la capacité « Métadonnées de l’organisation ». Aucune requête n’est envoyée sans ce droit."
                : "Missing prerequisite: this diagnostic requires an Administration context holding the “Organization metadata” capability. No request is sent without it."}
            </div>
          </div>
        ) : null}

        {integrityError ? (
          <div className="px-5 pb-5">
            <div role="alert" className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-4 py-3 text-xs text-[var(--rose-ink)]">
              {integrityError}
            </div>
          </div>
        ) : null}

        {integrity ? (
          <div className="px-5 pb-5 space-y-4" data-testid="config-integrity-result">
            <div
              className={cn(
                "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3",
                integrity.valid
                  ? "border-[var(--emerald-border)] bg-[var(--emerald-bg)] text-[var(--emerald-ink)]"
                  : "border-[var(--rose-border)] bg-[var(--rose-bg)] text-[var(--rose-ink)]",
              )}
            >
              <div className="flex items-center gap-2.5 text-sm font-semibold">
                {integrity.valid ? (
                  <CheckCircle2 className="h-5 w-5 shrink-0" aria-hidden="true" />
                ) : (
                  <ShieldAlert className="h-5 w-5 shrink-0" aria-hidden="true" />
                )}
                <span>{integrity.valid ? t("chainValid") : t("chainBroken")}</span>
              </div>
              <div className="flex items-center gap-2 text-xs font-medium">
                <span>{t("integrityVerifiedAt")}:</span>
                <RelativeTime iso={integrity.read_receipt.received_at} />
                <span className="tabular-nums">
                  ({new Intl.DateTimeFormat(locale === "fr" ? "fr-FR" : "en-US", { timeStyle: "medium" }).format(
                    new Date(integrity.read_receipt.received_at),
                  )})
                </span>
              </div>
            </div>

            <p
              data-testid="config-integrity-scope-note"
              className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5 text-xs text-[var(--ovpt-text-secondary)]"
            >
              {integrity.retention.segments > 0
                ? locale === "fr"
                  ? `Portée attestée : tête de la base vivante et registre de rétention uniquement. Les fichiers d’archives hors-ligne (${formatCount(integrity.retention.segments, "fr", { fr: ["segment", "segments"], en: ["segment", "segments"] })}) ne sont pas examinés par cet appel et relèvent d’une vérification d’archives dédiée.`
                  : `Attested scope: live store head and retention ledger only. Offline archive files (${formatCount(integrity.retention.segments, "en", { fr: ["segment", "segments"], en: ["segment", "segments"] })}) are not inspected by this endpoint and require dedicated archive verification.`
                : locale === "fr"
                  ? "Portée attestée : tête de la base vivante et registre de rétention uniquement (aucun segment d’archive déclaré ; l’examen des fichiers d’archives reste une opération distincte)."
                  : "Attested scope: live store head and retention ledger only (no archive segments recorded; offline archive file verification is a separate operation)."}
            </p>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
                <p className="text-xs text-[var(--ovpt-text-secondary)]">{t("totalEvents")}</p>
                <p className="mt-1 text-2xl font-semibold text-[var(--ovpt-text-primary)] tabular-nums">
                  {integrity.event_count.toLocaleString(locale === "fr" ? "fr-FR" : "en-US")}
                </p>
              </div>
              <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
                <p className="text-xs text-[var(--ovpt-text-secondary)]">{t("liveEvents")}</p>
                <p className="mt-1 text-2xl font-semibold text-[var(--ovpt-text-primary)] tabular-nums">
                  {integrity.stored_events.toLocaleString(locale === "fr" ? "fr-FR" : "en-US")}
                </p>
              </div>
              <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
                <p className="text-xs text-[var(--ovpt-text-secondary)]">{t("archivedEvents")}</p>
                <p className="mt-1 text-2xl font-semibold text-[var(--ovpt-text-primary)] tabular-nums">
                  {integrity.retention.reclaimed_events.toLocaleString(locale === "fr" ? "fr-FR" : "en-US")}
                </p>
                <p className="mt-0.5 text-[11px] text-[var(--ovpt-text-secondary)] tabular-nums">
                  {formatCount(integrity.retention.segments, locale, {
                    fr: ["segment", "segments"],
                    en: ["segment", "segments"],
                  })}{" "}
                  · {locale === "fr" ? "registre seul" : "ledger only"}
                </p>
              </div>
            </div>

            <div className="h-24 w-full" role="img" aria-label={t("integrityTitle")}>
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={integrityChartData} layout="vertical" margin={{ top: 0, right: 16, left: 10, bottom: 0 }}>
                  <XAxis type="number" allowDecimals={false} hide />
                  <YAxis
                    type="category"
                    dataKey="name"
                    width={145}
                    tickLine={false}
                    axisLine={false}
                    tick={{ fill: "var(--ovpt-text-secondary)", fontSize: 11 }}
                  />
                  <Tooltip
                    content={({ active, payload }) => {
                      if (!active || !payload?.length) return null;
                      const row = payload[0];
                      const num =
                        typeof row?.value === "number"
                          ? row.value.toLocaleString(locale === "fr" ? "fr-FR" : "en-US")
                          : row?.value;
                      return (
                        <div className="rounded-lg border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-popover)] text-[var(--ovpt-text-primary)] px-2.5 py-1.5 text-xs shadow-[var(--shadow-sm)]">
                          <span>{row?.name}: </span>
                          <strong className="tabular-nums">{num}</strong>
                        </div>
                      );
                    }}
                  />
                  <Bar dataKey="value" radius={[0, 6, 6, 0]} barSize={14} isAnimationActive={false}>
                    {integrityChartData.map((entry) => (
                      <Cell key={entry.name} fill={entry.fill} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>

            {/* Head hash & durable receipt UUID tucked inside collapsed cryptographic proof! */}
            <TechDetailsInline
              entries={[
                { label: t("integrityHeadHash"), value: integrity.head_hash },
                { label: t("integrityReceiptId"), value: integrity.read_receipt.audit_event_id },
                { label: t("integrityRequestId"), value: integrity.read_receipt.request_id },
                { label: locale === "fr" ? "Vérifié à (UTC)" : "Verified At (UTC)", value: integrity.read_receipt.received_at },
                { label: t("integrityArchivedSeq"), value: String(integrity.retention.archived_through_seq) },
                ...(integrity.error ? [{ label: t("integrityErrorLabel"), value: integrity.error }] : []),
              ]}
            />
          </div>
        ) : null}
      </Card>

      {/* Effective Configuration (humanized labels, values & provenance!) */}
      {loading ? (
        <TableSkeleton rows={5} />
      ) : config ? (
        <Card>
          <CardHeader
            title={t("settingsTitle")}
            icon={<Sliders className="h-4 w-4" />}
          />
          <div className="px-5 pb-5 space-y-4">
            {capabilitiesUnknown ? (
              <p
                role="status"
                data-testid="config-capabilities-unknown-note"
                className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2 text-xs text-[var(--amber-ink)]"
              >
                {locale === "fr"
                  ? "Capacités d’exécution non confirmées : seuls les paramètres dépendant des capacités restent inclus (les filtres de catégorie et la section de diagnostics restent actifs)."
                  : "Runtime capabilities not confirmed: only capability-dependent settings remain unfiltered (category tabs and the diagnostics disclosure remain active)."}
              </p>
            ) : null}

            <div className="flex flex-wrap gap-1.5 min-w-0 max-w-full">
              <button
                type="button"
                onClick={() => setAxisFilter("all")}
                aria-pressed={effectiveAxisFilter === "all"}
                className={cn(
                  "min-h-8 rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors",
                  effectiveAxisFilter === "all"
                    ? "bg-[var(--primary)] text-[var(--primary-ink)]"
                    : "bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                )}
              >
                {t("allCategories")}
              </button>
              {axes.map((axis) => (
                <button
                  key={axis}
                  type="button"
                  onClick={() => setAxisFilter(axis)}
                  aria-pressed={effectiveAxisFilter === axis}
                  className={cn(
                    "min-h-8 rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors",
                    effectiveAxisFilter === axis
                      ? "bg-[var(--primary)] text-[var(--primary-ink)]"
                      : "bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                  )}
                >
                  {AXIS_LABELS[locale][axis] ?? axis}
                </button>
              ))}
            </div>

            {visibleEntries.length === 0 ? (
              <div
                role="status"
                data-testid="config-entries-empty"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-4 text-xs text-[var(--ovpt-text-secondary)]"
              >
                <span>
                  {primaryEntries.length === 0
                    ? locale === "fr"
                      ? "Aucun paramètre effectif n’a été déclaré dans cette réponse."
                      : "No effective settings were returned in this response."
                    : locale === "fr"
                      ? "Aucun paramètre disponible pour la catégorie sélectionnée."
                      : "No settings available for the selected category."}
                </span>
                {effectiveAxisFilter !== "all" ? (
                  <Button variant="secondary" size="sm" onClick={() => setAxisFilter("all")}>
                    {locale === "fr" ? "Afficher toutes les catégories" : "Show all categories"}
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {visibleEntries.map((entry) => (
                  <div
                    key={`${entry.axis}/${entry.key}`}
                    className="flex items-start justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-3"
                  >
                    <div className="min-w-0">
                      <p className="text-xs text-[var(--ink-muted)]">
                        {AXIS_LABELS[locale][entry.axis] ?? entry.axis}
                      </p>
                      <p className="mt-0.5 text-sm font-medium text-[var(--ink)]">
                        {humanConfigKey(entry.axis, entry.key, locale)}
                      </p>
                      <p
                        data-testid={`config-provenance-${entry.axis}-${entry.key}`}
                        className="mt-1 text-[11px] text-[var(--ink-muted)]"
                      >
                        {t("provenance")} : {PROVENANCE_LABELS[locale][entry.provenance]}
                      </p>
                    </div>
                    <div className="text-right shrink-0 space-y-1">
                      <Badge
                        tone={
                          entry.value === "unknown" || entry.value === "selected_unavailable"
                            ? "amber"
                            : entry.value === "disabled" ||
                                entry.value === "absent" ||
                                entry.value === "none" ||
                                entry.value === "not_configured" ||
                                entry.value === "not_applicable"
                              ? "neutral"
                              : "emerald"
                        }
                      >
                        {formatConfigEntryValue(entry.value, locale)}
                      </Badge>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {diagnosticEntries.length > 0 ? (
              <div className="border-t border-[var(--border)] pt-3">
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  aria-expanded={showAdvanced}
                  className="flex w-full items-center justify-between text-xs font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer"
                >
                  <span>
                    {t("advancedDiagnostics")} ({diagnosticEntries.length})
                  </span>
                  <ChevronDown className={cn("h-4 w-4 transition-transform", showAdvanced && "rotate-180")} aria-hidden="true" />
                </button>
                {showAdvanced ? (
                  <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {diagnosticEntries.map((entry) => (
                      <div
                        key={entry.key}
                        className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <span className="block text-[var(--ink-secondary)]">
                            {humanConfigKey(entry.axis, entry.key, locale)}
                          </span>
                          <span className="block text-[10px] text-[var(--ink-muted)]">
                            {t("provenance")} : {PROVENANCE_LABELS[locale][entry.provenance]}
                          </span>
                        </div>
                        <span className="font-medium text-[var(--ink)] shrink-0">
                          {formatConfigEntryValue(entry.value, locale)}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
