import { useEffect, useRef, useState } from "react";
import { Activity, CheckCircle2, AlertTriangle, Check, Copy, RefreshCw, Server, ShieldCheck } from "lucide-react";
import {
  acquireSharedBuildIdentityStore,
  BuildIdentityAnnouncements,
  formatCopyableIdentity,
  formatReleaseTag,
  identityRowDiverges,
  identityRows,
  identitySummary,
  resolveEffectiveFrontend,
  shortRevisionTag,
  type BuildIdentityStore,
  type ServiceIdentities,
} from "../build-identity.ts";
import { FRONTEND_IDENTITY } from "../frontend-version.ts";
import type { DeploymentMode, HumanCapabilitiesV1 } from "../capabilities-model.ts";
import { humanDeploymentModeLabel } from "../human-display.ts";
import { NativeDialog } from "../ui/Dialog.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { useI18n } from "../i18n/index.tsx";

export function HealthStatusPill({
  capabilities,
  authMethod,
  openExternal,
  onOpenExternalChange,
  onVersionsChecked,
  onRefreshCapabilities,
  announce = true,
}: {
  capabilities: HumanCapabilitiesV1 | null;
  authMethod?: "oidc" | "local";
  openExternal?: boolean;
  onOpenExternalChange?: (open: boolean) => void;
  onVersionsChecked?: (versionsMatch: boolean) => void;
  onRefreshCapabilities?: () => void | Promise<void>;
  /** Single live-region owner control (AUI-4411). */
  announce?: boolean;
}) {
  const { t, locale } = useI18n();
  const storeRef = useRef<BuildIdentityStore | null>(null);
  const announcementsRef = useRef<BuildIdentityAnnouncements | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [copied, setCopied] = useState(false);
  const [state, setState] = useState<ServiceIdentities>({
    dashboard: { kind: "loading" },
    gateway: { kind: "loading" },
    checkedAt: null,
  });
  const [internalOpen, setInternalOpen] = useState(false);

  const open = openExternal ?? internalOpen;
  const setOpen = (next: boolean) => {
    setInternalOpen(next);
    onOpenExternalChange?.(next);
  };

  useEffect(() => {
    const { store, release } = acquireSharedBuildIdentityStore();
    storeRef.current = store;
    const unsub = store.subscribe(setState);
    return () => {
      unsub();
      release();
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const effectiveFrontend = resolveEffectiveFrontend(FRONTEND_IDENTITY, state);
  const displayRelease = formatReleaseTag(effectiveFrontend.version, effectiveFrontend.release) ?? effectiveFrontend.version;
  const rawRevision =
    effectiveFrontend.build.revision ??
    (state.dashboard.kind === "available" ? state.dashboard.identity.build.revision : null) ??
    (state.gateway.kind === "available" ? state.gateway.identity.build.revision : null);
  const revTag = shortRevisionTag(rawRevision);
  const copyPayload = formatCopyableIdentity(FRONTEND_IDENTITY, state);
  const summary = identitySummary(FRONTEND_IDENTITY, state, locale);
  const rows = identityRows(FRONTEND_IDENTITY, state, locale);
  const loading = state.dashboard.kind === "loading" || state.gateway.kind === "loading";
  const allReachable = state.dashboard.kind === "available" && state.gateway.kind === "available";
  const versionsMatch = allReachable && !summary.mismatch;

  useEffect(() => {
    if (!announce) return;
    if (!announcementsRef.current) {
      announcementsRef.current = new BuildIdentityAnnouncements(FRONTEND_IDENTITY, setAnnouncement);
    }
    announcementsRef.current.update(state, locale);
  }, [state, locale, announce]);

  const versionsCheckedAt = state.checkedAt ?? null;

  useEffect(() => {
    onVersionsChecked?.(versionsMatch);
  }, [versionsMatch, onVersionsChecked]);

  const effectiveMode: DeploymentMode | undefined =
    capabilities?.deployment_mode ??
    (state.gateway.kind === "available" ? state.gateway.identity.deployment_mode : undefined) ??
    (state.dashboard.kind === "available" ? state.dashboard.identity.deployment_mode : undefined);

  const modeLabel = effectiveMode ? humanDeploymentModeLabel(effectiveMode, locale) : t("unavailable");
  const result = loading ? t("healthChecking") : versionsMatch ? t("versionsAgree") : t("versionsUnconfirmed");
  const compactResult = loading ? "…" : versionsMatch ? "OK" : locale === "fr" ? "À vérifier" : "Check";

  const handleRefresh = () => {
    void storeRef.current?.refresh();
    if (onRefreshCapabilities) void onRefreshCapabilities();
  };

  const handleCopyIdentity = async () => {
    try {
      await navigator.clipboard?.writeText(copyPayload);
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable in restricted browser context
    }
  };

  return (
    <>
      {announce ? (
        <span
          className="sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="health-status-announcement"
        >
          {announcement}
        </span>
      ) : null}
      <div className="hidden xl:inline-flex shrink-0">
        <button
          type="button"
          onClick={() => setOpen(true)}
          data-testid="header-health-pill"
          aria-label={`${t("serviceVersions")} · ${modeLabel} · ${result}`}
          title={`${t("serviceVersions")} · ${modeLabel} · ${result}`}
          className="inline-flex min-h-8 h-8 items-center gap-1.5 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2 text-xs font-medium text-[var(--ovpt-text-secondary)] shadow-[var(--ovpt-shadow-sm)] hover:border-[var(--ovpt-control-border-hover)] hover:text-[var(--ovpt-text-primary)] transition-colors cursor-pointer shrink-0"
        >
          <span
            aria-hidden="true"
            className={cn(
              "h-2 w-2 rounded-full shrink-0",
              loading
                ? "bg-[var(--ovpt-text-muted)] ag-pulse"
                : versionsMatch
                  ? "bg-[var(--ovpt-ok-solid)]"
                  : "bg-[var(--ovpt-warn-solid)]",
            )}
          />
          <span className="font-semibold text-[var(--ovpt-text-primary)] truncate max-w-[78px] xl:max-w-[110px]">
            {modeLabel}
          </span>
          <span className="2xl:hidden text-[11px] text-[var(--ovpt-text-secondary)]">
            · {compactResult}
          </span>
          <span className="hidden 2xl:inline text-[var(--ovpt-text-secondary)]">
            · {result}
          </span>
        </button>
      </div>

      <NativeDialog
        open={open}
        onClose={() => setOpen(false)}
        title={t("serviceVersions")}
        subtitle={`${modeLabel} · ${summary.message}`}
        dataTestId="health-diagnostic-dialog"
        footer={
          <Button
            variant="secondary"
            size="sm"
            data-testid="health-refresh-btn"
            onClick={handleRefresh}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {onRefreshCapabilities
                ? t("refresh")
                : locale === "fr"
                  ? "Actualiser les versions"
                  : "Refresh versions"}
            </span>
          </Button>
        }
      >
        <div className="space-y-4">
          <div
            className={cn(
              "flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs",
              versionsMatch
                ? "border-[var(--ovpt-ok-border)] bg-[var(--ovpt-ok-bg)] text-[var(--ovpt-ok-ink)]"
                : "border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] text-[var(--ovpt-warn-ink)]",
            )}
          >
            <span className="flex items-center gap-2 font-semibold">
              {versionsMatch ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              <span>{result}</span>
            </span>
            <Badge tone={versionsMatch ? "emerald" : "amber"}>{modeLabel}</Badge>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 text-xs">
            <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                {locale === "fr" ? "Authentification" : "Authentication"}
              </p>
              <p className="mt-1 font-semibold text-[var(--ovpt-text-primary)]">
                {authMethod === "oidc"
                  ? locale === "fr"
                    ? "SSO d’organisation"
                    : "Organization SSO"
                  : locale === "fr"
                    ? "Jeton personnel local"
                    : "Local personal token"}
              </p>
            </div>
            <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                {locale === "fr" ? "Moteur de décision" : "Decision engine"}
              </p>
              <p className="mt-1 font-semibold text-[var(--ovpt-text-primary)]">
                {capabilities?.decision_engine.label ?? t("unavailable")}
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2 text-xs">
              <div className="min-w-0">
                <p className="font-semibold text-[var(--ovpt-text-primary)]">OVPT · AI-Guard · {displayRelease}</p>
                {revTag ? (
                  <p className="font-mono text-[11px] text-[var(--ovpt-text-secondary)]">{revTag}</p>
                ) : null}
              </div>
              <Button
                variant="secondary"
                size="sm"
                data-testid="health-identity-copy-btn"
                onClick={() => void handleCopyIdentity()}
              >
                {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                <span>
                  {copied
                    ? locale === "fr"
                      ? "Copié"
                      : "Copied"
                    : locale === "fr"
                      ? "Copier"
                      : "Copy"}
                </span>
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--ovpt-text-secondary)]">
                <Server className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{locale === "fr" ? "Services observés" : "Observed services"}</span>
              </p>
              {loading ? (
                <span className="text-[11px] text-[var(--ovpt-text-secondary)]">
                  {t("healthChecking")}
                </span>
              ) : versionsCheckedAt ? (
                <time dateTime={versionsCheckedAt} className="text-[11px] text-[var(--ovpt-text-secondary)] tabular-nums">
                  {locale === "fr" ? "Dernière vérification : " : "Last checked: "}
                  {new Intl.DateTimeFormat(locale === "fr" ? "fr-FR" : "en-US", {
                    day: "2-digit",
                    month: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                  }).format(new Date(versionsCheckedAt))}
                </time>
              ) : null}
            </div>
            {rows.map((row) => {
              const ok = row.version !== null;
              const divergent = identityRowDiverges(effectiveFrontend, rows, row);
              return (
                <div
                  key={row.component}
                  data-component={row.component}
                  data-divergent={divergent ? "true" : "false"}
                  className={cn(
                    "flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between rounded-xl border px-3.5 py-2.5 text-xs",
                    divergent
                      ? "border-[var(--rose-border)] bg-[var(--rose-bg)]"
                      : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)]",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="font-semibold text-[var(--ovpt-text-primary)]">{row.label}</p>
                      {divergent ? (
                        <Badge tone="rose">{locale === "fr" ? "Divergent" : "Divergent"}</Badge>
                      ) : null}
                    </div>
                    <p className="text-[var(--ovpt-text-secondary)]">{row.message}</p>
                    {ok ? (
                      <p className="mt-1 text-[11px] font-mono text-[var(--ovpt-text-secondary)] break-all">
                        {locale === "fr" ? "Révision : " : "Revision: "}
                        {row.build?.revision ?? (locale === "fr" ? "indisponible" : "unavailable")}
                      </p>
                    ) : null}
                  </div>
                  <div className="min-w-0 sm:max-w-[45%] sm:text-right space-y-1">
                    <Badge tone={divergent ? "rose" : ok ? "emerald" : "amber"} dot>
                      {ok ? (row.release ?? row.version) : t("unavailable")}
                    </Badge>
                    {row.build?.id ? (
                      <p className="text-[11px] font-mono text-[var(--ovpt-text-secondary)] break-all">{row.build.id}</p>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>

          {capabilities ? (
            <div className="space-y-1 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5 text-xs text-[var(--ovpt-text-secondary)]">
              <div className="flex flex-wrap items-center gap-2">
                <ShieldCheck className="h-3.5 w-3.5 text-[var(--ovpt-ok-solid)] shrink-0" aria-hidden="true" />
                <span>
                  {capabilities.features.ai_assistant_enabled
                    ? locale === "fr"
                      ? `Explication des décisions : ${t("aiSourceAssistant")} (${capabilities.features.ai_assistant_provider_label ?? t("active")})`
                      : `Decision explanations: ${t("aiSourceAssistant")} (${capabilities.features.ai_assistant_provider_label ?? t("active")})`
                    : locale === "fr"
                      ? `Explication des décisions : ${t("aiSourceDeterministic")}`
                      : `Decision explanations: ${t("aiSourceDeterministic")}`}
                </span>
                {capabilities.features.persistent_sessions_enabled ? (
                  <span className="inline-flex items-center gap-1">
                    · <Activity className="h-3 w-3" aria-hidden="true" /> {t("persistentSessionsTitle")}
                  </span>
                ) : null}
              </div>
              {!onRefreshCapabilities ? (
                <p className="text-[11px] text-[var(--ovpt-text-secondary)]" data-testid="health-capabilities-scope-note">
                  {locale === "fr"
                    ? "Mode, moteur de décision et fonctions reflètent les capacités du contexte actif ; le bouton ci-dessous relit uniquement les versions des services."
                    : "Mode, decision engine, and features reflect the active context capabilities; the button below refreshes service versions only."}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </NativeDialog>
    </>
  );
}
