import { useEffect, useRef, useState } from "react";
import { Activity, CheckCircle2, AlertTriangle, RefreshCw, Server, ShieldCheck } from "lucide-react";
import {
  acquireSharedBuildIdentityStore,
  BuildIdentityAnnouncements,
  identityRows,
  identitySummary,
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
}: {
  capabilities: HumanCapabilitiesV1 | null;
  authMethod?: "oidc" | "local";
  openExternal?: boolean;
  onOpenExternalChange?: (open: boolean) => void;
  onVersionsChecked?: (versionsMatch: boolean) => void;
  onRefreshCapabilities?: () => void | Promise<void>;
}) {
  const { t, locale } = useI18n();
  const storeRef = useRef<BuildIdentityStore | null>(null);
  const announcementsRef = useRef<BuildIdentityAnnouncements | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [versionsCheckedAt, setVersionsCheckedAt] = useState<string | null>(null);
  const [state, setState] = useState<ServiceIdentities>({
    dashboard: { kind: "loading" },
    gateway: { kind: "loading" },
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
    };
  }, []);

  const summary = identitySummary(FRONTEND_IDENTITY, state, locale);
  const rows = identityRows(FRONTEND_IDENTITY, state, locale);
  const loading = state.dashboard.kind === "loading" || state.gateway.kind === "loading";
  const allReachable = state.dashboard.kind === "available" && state.gateway.kind === "available";
  const versionsMatch = allReachable && !summary.mismatch;

  useEffect(() => {
    if (!announcementsRef.current) {
      announcementsRef.current = new BuildIdentityAnnouncements(FRONTEND_IDENTITY, setAnnouncement);
    }
    announcementsRef.current.update(state, locale);
    if (!loading) {
      setVersionsCheckedAt(new Date().toISOString());
    }
  }, [state, locale, loading]);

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

  return (
    <>
      <span
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="health-status-announcement"
      >
        {announcement}
      </span>
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-testid="header-health-pill"
        aria-label={`${t("serviceVersions")} · ${modeLabel} · ${result}`}
        title={`${t("serviceVersions")} · ${modeLabel} · ${result}`}
        className="hidden md:inline-flex min-h-8 h-8 items-center gap-1.5 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2 text-xs font-medium text-[var(--ovpt-text-secondary)] shadow-[var(--ovpt-shadow-sm)] hover:border-[var(--ovpt-control-border-hover)] hover:text-[var(--ovpt-text-primary)] transition-colors cursor-pointer shrink-0"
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
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 text-xs font-semibold text-[var(--ovpt-text-secondary)]">
                <Server className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{locale === "fr" ? "Services observés" : "Observed services"}</span>
              </p>
              {versionsCheckedAt ? (
                <time dateTime={versionsCheckedAt} className="text-[11px] text-[var(--ovpt-text-secondary)] tabular-nums">
                  {locale === "fr" ? "Versions relues : " : "Versions read: "}
                  {new Intl.DateTimeFormat(locale === "fr" ? "fr-FR" : "en-US", {
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                  }).format(new Date(versionsCheckedAt))}
                </time>
              ) : null}
            </div>
            {rows.map((row) => {
              const ok = row.version !== null;
              const divergent =
                ok &&
                (row.version !== FRONTEND_IDENTITY.version ||
                  (FRONTEND_IDENTITY.build.id && row.build?.id && row.build.id !== FRONTEND_IDENTITY.build.id) ||
                  (FRONTEND_IDENTITY.build.revision &&
                    row.build?.revision &&
                    row.build.revision.toLowerCase() !== FRONTEND_IDENTITY.build.revision.toLowerCase()));
              return (
                <div
                  key={row.component}
                  data-component={row.component}
                  className={cn(
                    "flex items-start justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-xs",
                    divergent
                      ? "border-[var(--rose-border)] bg-[var(--rose-bg)]"
                      : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)]",
                  )}
                >
                  <div className="min-w-0">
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
                  <div className="text-right shrink-0 space-y-1">
                    <Badge tone={divergent ? "rose" : ok ? "emerald" : "amber"} dot>
                      {ok ? row.version : t("unavailable")}
                    </Badge>
                    {row.build?.id ? (
                      <p className="text-[11px] font-mono text-[var(--ovpt-text-secondary)]">{row.build.id}</p>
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
                    ? `${t("aiSourceAssistant")} : ${capabilities.features.ai_assistant_provider_label ?? t("active")}`
                    : t("aiSourceDeterministic")}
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
