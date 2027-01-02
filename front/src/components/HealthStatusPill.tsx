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
import { OvptStatusBadge } from "./ovpt-ui/OvptStatusBadge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { useI18n } from "../i18n/index.tsx";
import { getLocaleDefinition } from "../i18n/locales/index.ts";

export function HealthStatusPill({
  capabilities,
  authMethod,
  openExternal,
  onOpenExternalChange,
  onVersionsChecked,
  onRefreshCapabilities,
  onOpenConfiguration,
  announce = true,
}: {
  capabilities: HumanCapabilitiesV1 | null;
  authMethod?: "oidc" | "local";
  openExternal?: boolean;
  onOpenExternalChange?: (open: boolean) => void;
  onVersionsChecked?: (versionsMatch: boolean) => void;
  onRefreshCapabilities?: () => void | Promise<void>;
  onOpenConfiguration?: () => void;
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
  const compactResult = loading ? "…" : versionsMatch ? "OK" : t("HealthStatusPill.check_8cc399");

  const handleRefresh = () => {
    void storeRef.current?.refresh();
    if (onRefreshCapabilities) void onRefreshCapabilities();
  };

  const handleCopyIdentity = async () => {
    if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
      return;
    }
    try {
      await navigator.clipboard.writeText(copyPayload);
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
        className="max-w-2xl"
        dataTestId="health-diagnostic-dialog"
        footer={
          <div className="flex flex-wrap items-center gap-2">
            {onOpenConfiguration ? (
              <Button
                variant="secondary"
                size="sm"
                data-testid="m321-open-config-from-diag"
                onClick={() => {
                  setOpen(false);
                  onOpenConfiguration();
                }}
              >
                <Server className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("m321.shell.openConfiguration")}</span>
              </Button>
            ) : null}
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
                  : t("HealthStatusPill.refresh_versions_a14358")}
              </span>
            </Button>
          </div>
        }
      >
        <div className="space-y-5">
          {/* Unified concordance & release identity bar */}
          <div
            data-testid="health-identity-summary"
            className={cn(
              "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3.5",
              loading
                ? "border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)]"
                : versionsMatch
                  ? "border-[var(--ovpt-ok-border)] bg-[var(--ovpt-ok-bg)]"
                  : "border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)]",
            )}
          >
            <div className="flex items-start gap-3 min-w-0">
              <span
                className={cn(
                  "mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border",
                  loading
                    ? "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)]"
                    : versionsMatch
                      ? "border-[var(--ovpt-ok-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-ok-ink)]"
                      : "border-[var(--ovpt-warn-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-warn-ink)]",
                )}
              >
                {versionsMatch ? (
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                )}
              </span>
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p
                    className={cn(
                      "text-sm font-semibold",
                      loading
                        ? "text-[var(--ovpt-text-primary)]"
                        : versionsMatch
                          ? "text-[var(--ovpt-ok-ink)]"
                          : "text-[var(--ovpt-warn-ink)]",
                    )}
                  >
                    {result}
                  </p>
                  <OvptStatusBadge
                    testId="health-status-badge"
                    tone={versionsMatch ? "success" : "warning"}
                    label={modeLabel}
                  />
                </div>
                <p className="text-xs text-[var(--ovpt-text-secondary)] tabular-nums">
                  <span className="font-medium text-[var(--ovpt-text-primary)]">
                    OVPT · AI-Guard · {displayRelease}
                  </span>
                  {revTag ? (
                    <>
                      {" · "}
                      <span className="font-mono" title={rawRevision ?? undefined}>
                        {revTag}
                      </span>
                    </>
                  ) : null}
                </p>
              </div>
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
                  ? t("BuildIdentityPill.copied_4d474c")
                  : t("copyValue")}
              </span>
            </Button>
          </div>

          {/* Aligned service versions table */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--ovpt-text-primary)]">
                <Server className="h-3.5 w-3.5 text-[var(--ovpt-text-secondary)]" aria-hidden="true" />
                <span>{t("HealthStatusPill.observed_services_51b1b1")}</span>
              </h2>
              {loading ? (
                <span className="text-xs text-[var(--ovpt-text-secondary)]">
                  {t("healthChecking")}
                </span>
              ) : versionsCheckedAt ? (
                <time dateTime={versionsCheckedAt} className="text-xs text-[var(--ovpt-text-secondary)] tabular-nums">
                  {t("BuildIdentityPill.last_checked_0c52d0")}
                  {new Intl.DateTimeFormat(getLocaleDefinition(locale).intlTag, {
                    day: "2-digit",
                    month: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                  }).format(new Date(versionsCheckedAt))}
                </time>
              ) : null}
            </div>

            <div className="overflow-x-auto rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)]">
              <table
                data-testid="service-versions-table"
                className="w-full border-collapse text-left text-xs"
              >
                <thead className="hidden sm:table-header-group border-b border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-text-secondary)]">
                  <tr>
                    <th scope="col" className="px-4 py-2.5 font-medium">
                      {t("m322.versions.colService")}
                    </th>
                    <th scope="col" className="px-3 py-2.5 font-medium">
                      {t("m322.versions.colVersion")}
                    </th>
                    <th scope="col" className="px-3 py-2.5 font-medium">
                      {t("m322.versions.colRevision")}
                    </th>
                    <th scope="col" className="px-4 py-2.5 text-right font-medium">
                      {t("m322.versions.colStatus")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--ovpt-border)]">
                  {rows.map((row) => {
                    const ok = row.version !== null;
                    const divergent = identityRowDiverges(effectiveFrontend, rows, row);
                    const rowShortRev = shortRevisionTag(row.build?.revision);
                    const showDistinctBuildId = Boolean(row.build?.id && row.build.id !== rowShortRev);
                    return (
                      <tr
                        key={row.component}
                        data-component={row.component}
                        data-divergent={divergent ? "true" : "false"}
                        className={cn(
                          "block sm:table-row px-4 py-3 sm:p-0 transition-colors",
                          divergent ? "bg-[var(--rose-bg)]" : "hover:bg-[var(--ovpt-surface-elevated)]/60",
                        )}
                      >
                        <th
                          scope="row"
                          className="block sm:table-cell sm:px-4 sm:py-3 font-normal align-top"
                        >
                          <p className="font-semibold text-[var(--ovpt-text-primary)]">{row.label}</p>
                          <p className="mt-0.5 text-[11px] text-[var(--ovpt-text-secondary)] leading-snug">
                            {row.message}
                          </p>
                        </th>
                        <td className="mt-2 sm:mt-0 inline-block sm:table-cell sm:px-3 sm:py-3 align-top tabular-nums">
                          <span className="sm:hidden mr-1.5 text-[11px] text-[var(--ovpt-text-secondary)]">
                            {t("m322.versions.colVersion")}:
                          </span>
                          <span className="font-mono font-semibold text-[var(--ovpt-text-primary)]">
                            {ok ? (row.release ?? row.version) : "—"}
                          </span>
                        </td>
                        <td className="mt-1 sm:mt-0 block sm:table-cell sm:px-3 sm:py-3 align-top tabular-nums">
                          {ok ? (
                            <div className="space-y-0.5">
                              <span
                                className={cn(
                                  "font-mono text-[11px] text-[var(--ovpt-text-primary)]",
                                  rowShortRev ? "whitespace-nowrap" : "break-all",
                                )}
                                title={row.build?.revision ?? undefined}
                              >
                                {rowShortRev ?? row.build?.revision ?? t("BuildIdentityPill.unavailable_427da6")}
                                {row.build?.revision && rowShortRev ? (
                                  <span className="sr-only"> ({row.build.revision})</span>
                                ) : null}
                              </span>
                              {showDistinctBuildId && row.build?.id ? (
                                <p className="font-mono text-[11px] text-[var(--ovpt-text-secondary)] break-all">
                                  {row.build.id}
                                </p>
                              ) : null}
                            </div>
                          ) : (
                            <span className="text-[var(--ovpt-text-secondary)]">—</span>
                          )}
                        </td>
                        <td className="mt-2 sm:mt-0 block sm:table-cell sm:px-4 sm:py-3 sm:text-right align-top">
                          <Badge data-testid={`health-status-badge-divergent-item-${row.component}`} tone={divergent ? "rose" : ok ? "emerald" : "amber"} dot>
                            {divergent
                              ? t("BuildIdentityPill.divergent_b9e726")
                              : ok
                                ? t("m322.versions.statusAligned")
                                : loading
                                  ? t("m322.versions.statusChecking")
                                  : t("unavailable")}
                          </Badge>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Quiet environment metadata strip */}
          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 border-t border-[var(--ovpt-border)] pt-4 sm:grid-cols-2 text-xs">
            <div>
              <dt className="text-[var(--ovpt-text-secondary)]">
                {t("HealthStatusPill.authentication_5ceba9")}
              </dt>
              <dd className="mt-0.5 font-medium text-[var(--ovpt-text-primary)]">
                {authMethod === "oidc"
                  ? t("HealthStatusPill.organization_sso_f3d6b3")
                  : t("HealthStatusPill.local_personal_token_cba724")}
              </dd>
            </div>
            <div>
              <dt className="text-[var(--ovpt-text-secondary)]">
                {t("HealthStatusPill.decision_engine_b8b360")}
              </dt>
              <dd className="mt-0.5 font-medium text-[var(--ovpt-text-primary)]">
                {capabilities?.decision_engine.label ?? t("unavailable")}
              </dd>
            </div>
            {capabilities ? (
              <div className="sm:col-span-2 space-y-1">
                <dt className="text-[var(--ovpt-text-secondary)]">
                  {t("m322.versions.explanationsLabel")}
                </dt>
                <dd className="flex flex-wrap items-center gap-2 font-medium text-[var(--ovpt-text-primary)]">
                  <ShieldCheck className="h-3.5 w-3.5 text-[var(--ovpt-ok-solid)] shrink-0" aria-hidden="true" />
                  <span>
                    {capabilities.features.ai_assistant_enabled
                      ? t("HealthStatusPill.decision_explanations_55ffff", { v0: t("aiSourceAssistant"), v1: capabilities.features.ai_assistant_provider_label ?? t("active") })
                      : t("HealthStatusPill.decision_explanations_057751", { v0: t("aiSourceDeterministic") })}
                  </span>
                  {capabilities.features.persistent_sessions_enabled ? (
                    <Badge data-testid="health-status-badge-persistent-sessions-title" tone="neutral">
                      <Activity className="h-3 w-3" aria-hidden="true" />
                      <span>{t("persistentSessionsTitle")}</span>
                    </Badge>
                  ) : null}
                </dd>
                {!onRefreshCapabilities ? (
                  <p className="text-[11px] text-[var(--ovpt-text-secondary)]" data-testid="health-capabilities-scope-note">
                    {t("HealthStatusPill.mode_decision_engine_and_fea_4138c8")}
                  </p>
                ) : null}
              </div>
            ) : null}
          </dl>
        </div>
      </NativeDialog>
    </>
  );
}
