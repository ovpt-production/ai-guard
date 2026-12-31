import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  ExternalLink,
  FileCheck2,
  GlobeLock,
  HardDrive,
  Lock,
  RefreshCw,
  RotateCcw,
  Shield,
  Sparkles,
  UserCheck,
} from "lucide-react";
import type { HumanContext, HumanIdentity } from "../human-model.ts";
import { can } from "../access-model.ts";
import { formatCount, formatDurationSeconds, humanCapabilityLabel, humanTenantName, isOpaqueMachineId } from "../human-display.ts";
import { Card } from "../ui/Card.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { TechDetailsButton } from "../ui/TechDetailsDrawer.tsx";
import { cn } from "../ui/cn.ts";
import { useI18n } from "../i18n/index.tsx";
import { translateMessage } from "../i18n/locales/index.ts";

export interface InterruptedContextResume {
  viewLabel: string;
  isEquivalent: (context: HumanContext) => boolean;
  onResume: (context: HumanContext) => void;
}

/**
 * AUI-4806: Summarize active allowed usages strictly from `ctx.operations` via `can(ctx, ...)`
 * (never querying individual `ctx.capabilities`, per `source-boundary.test.mjs`).
 */
export function summarizeContextOperations(ctx: HumanContext, locale: "fr" | "en"): string {
  const isAdmin = ctx.mode === "administration";
  const items: string[] = [];
  if (isAdmin) {
    if (can(ctx, "summary_read")) {
      items.push(translateMessage(locale, "ContextsView.overview_3d29ce"));
    }
    if (can(ctx, "launch_approve") || can(ctx, "egress_grant_approve")) {
      items.push(translateMessage(locale, "ContextsView.approvals_e52561"));
    }
    if (
      can(ctx, "egress_policies_read") ||
      can(ctx, "egress_grant_approve") ||
      can(ctx, "egress_grant_revoke")
    ) {
      items.push(translateMessage(locale, "ContextsView.network_policies_d86dd4"));
    }
    if (can(ctx, "memberships_manage") || can(ctx, "grants_manage")) {
      items.push(translateMessage(locale, "ContextsView.users_sharing_4820e9"));
    }
    if (can(ctx, "events_read_metadata") || can(ctx, "events_export")) {
      items.push(translateMessage(locale, "ContextsView.audit_log_ab125e"));
    }
    if (
      can(ctx, "workers_read") ||
      can(ctx, "brokers_read") ||
      can(ctx, "quota_read") ||
      can(ctx, "usage_read")
    ) {
      items.push(translateMessage(locale, "ContextsView.fleet_quotas_c6adea"));
    }
    if (can(ctx, "configuration_read")) {
      items.push(translateMessage(locale, "ContextsView.settings_28ca26"));
    }
  } else {
    if (can(ctx, "session_launch") || can(ctx, "session_launch_prepare")) {
      items.push(translateMessage(locale, "ContextsView.launch_ai_sessions_b6353b"));
    }
    if (can(ctx, "session_message_send")) {
      items.push(translateMessage(locale, "ContextsView.send_session_prompts_717c66"));
    }
    if (can(ctx, "resources_read") || can(ctx, "events_read_metadata")) {
      items.push(translateMessage(locale, "ContextsView.view_authorized_workspaces_55a77b"));
    }
  }
  if (items.length === 0) {
    const hasAnyAvailable = ctx.operations.some(
      (op) => op.permission === "granted" && op.availability === "available",
    );
    if (hasAnyAvailable) {
      return translateMessage(locale, "ContextsView.authorized_operations_availa_1b73f7");
    }
    return translateMessage(locale, "ContextsView.no_active_operations_in_this_a1879a");
  }
  return translateMessage(locale, "ContextsView.allowed_actions_a4485a", { v0: items.join(", ") });
}

export function ContextsView({
  identity,
  activeContextId,
  loading,
  error,
  interruptedResume,
  bootstrappingPersonal = false,
  onSelect,
  onOpenUnleashDirect,
  onBootstrapAndOpenUnleash,
  onRefreshIdentity,
}: {
  identity: HumanIdentity;
  activeContextId: string | null;
  loading: boolean;
  error?: string | null;
  interruptedResume?: InterruptedContextResume | null;
  bootstrappingPersonal?: boolean;
  onSelect: (context: HumanContext) => void;
  onOpenUnleashDirect?: (context: HumanContext) => void;
  onBootstrapAndOpenUnleash?: () => void;
  onRefreshIdentity: () => void;
}) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);

  if (identity.contexts.length === 0) {
    if (loading) {
      return (
        <div
          role="status"
          aria-busy="true"
          data-testid="contexts-loading"
          className="space-y-4 rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-6"
        >
          <div className="space-y-1">
            <h1
              data-view-heading=""
              tabIndex={-1}
              className="text-xl font-semibold text-[var(--ovpt-text-primary)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
            >
              {t("ContextsView.refreshing_your_authorized_w_0df9a2")}
            </h1>
            <p className="text-sm text-[var(--ovpt-text-secondary)]">
              {t("ContextsView.checking_your_current_worksp_3338c4")}
            </p>
          </div>
          <TableSkeleton data-testid="contexts-loading-2" rows={2} />
        </div>
      );
    }

    if (error) {
      return (
        <div
          role="alert"
          data-testid="contexts-load-error"
          className="space-y-4 rounded-2xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] p-6 text-[var(--ovpt-danger-ink)]"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <h1
                data-view-heading=""
                tabIndex={-1}
                className="text-lg font-semibold focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
              >
                {t("ContextsView.unable_to_refresh_your_autho_e5cb1e")}
              </h1>
              <p className="text-sm">{error}</p>
            </div>
          </div>
          <Button variant="secondary" onClick={onRefreshIdentity} loading={loading} data-testid="contexts-retry-btn">
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            <span>{t("rereadAccess")}</span>
          </Button>
        </div>
      );
    }

    return (
      <Card
        data-testid="contexts-empty-onboarding"
        className="w-full overflow-hidden border-[var(--ovpt-border-control)] shadow-[var(--ovpt-shadow-lg)]"
      >
        <div className="h-1.5 w-full bg-[var(--ovpt-volt)]" aria-hidden="true" />
        <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-[var(--ovpt-border)]">
          <div className="lg:col-span-7 p-6 sm:p-8 flex flex-col justify-between gap-6">
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[var(--ovpt-volt)] text-[var(--ovpt-volt-ink)] border border-[var(--ovpt-volt-deep)]">
                  <Sparkles className="h-5 w-5" aria-hidden="true" />
                </span>
                <Badge data-testid="contexts-badge-confined-personal" tone="accent">
                  {t("ContextsView.confined_personal_onboarding_3bd468")}
                </Badge>
              </div>
              <div className="space-y-2">
                <h1
                  data-view-heading=""
                  tabIndex={-1}
                  title={t("noContextsTitle")}
                  className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
                >
                  {t("ContextsView.start_your_personal_unleash_d75ea6")}
                </h1>
                <p className="text-sm text-[var(--ovpt-text-secondary)] leading-relaxed max-w-2xl">
                  {t("ContextsView.no_active_scope_is_attached_14fe6a", { v0: identity.display_name })}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-2">
              {onBootstrapAndOpenUnleash ? (
                <Button
                  variant="primary"
                  size="lg"
                  loading={bootstrappingPersonal}
                  disabled={bootstrappingPersonal || loading}
                  onClick={onBootstrapAndOpenUnleash}
                  data-testid="contexts-create-unleash-btn"
                  className="min-h-11 px-6"
                >
                  <ExternalLink className="h-4 w-4" aria-hidden="true" />
                  <span>{t("createSpaceOpenUnleash")}</span>
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="lg"
                onClick={onRefreshIdentity}
                loading={loading}
                disabled={bootstrappingPersonal}
                data-testid="contexts-refresh-btn"
                className="min-h-11"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                <span>{t("rereadAccess")}</span>
              </Button>
            </div>
          </div>

          <div className="lg:col-span-5 bg-[var(--ovpt-surface-elevated)] p-6 sm:p-8 space-y-4">
            <h2 className="text-sm font-semibold text-[var(--ovpt-text-primary)]">
              {t("ContextsView.isolation_zero_escalation_gu_21682d")}
            </h2>
            <ul className="space-y-3 text-xs text-[var(--ovpt-text-secondary)]">
              <li className="flex items-start gap-2.5">
                <Shield className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                <span>
                  <strong className="text-[var(--ovpt-text-primary)]">
                    {t("ContextsView.zero_admin_privileges_025902")}
                  </strong>
                  {" — "}
                  {t("ContextsView.strictly_personal_scope_with_09495e")}
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <Lock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                <span>
                  <strong className="text-[var(--ovpt-text-primary)]">
                    {t("ContextsView.strict_tenant_isolation_8be28b")}
                  </strong>
                  {" — "}
                  {t("ContextsView.bound_server_side_exclusivel_bad9c9")}
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <HardDrive className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                <span>
                  <strong className="text-[var(--ovpt-text-primary)]">
                    {t("ContextsView.confined_persistent_storage_baac14")}
                  </strong>
                  {" — "}
                  {t("ContextsView.dedicated_workspace_work_fol_527e25")}
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <GlobeLock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                <span>
                  <strong className="text-[var(--ovpt-text-primary)]">
                    {t("ContextsView.default_deny_network_egress_00fc1c")}
                  </strong>
                  {" — "}
                  {t("ContextsView.every_action_is_committed_to_04d482")}
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <FileCheck2 className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                <span>
                  {t("ContextsView.if_you_are_waiting_for_an_ad_1f6b0c")}
                </span>
              </li>
            </ul>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <div data-testid="contexts-view" className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1
            data-view-heading=""
            tabIndex={-1}
            className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
          >
            {t("chooseWorkspace")}
          </h1>
          <p className="mt-1 text-sm text-[var(--ink-secondary)]">
            {identity.display_name} · {t("chooseWorkspaceSub")}
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={onRefreshIdentity} loading={loading} data-testid="context-refresh-btn">
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {t("rereadAccess")}
        </Button>
      </div>

      {error ? (
        <div
          role="alert"
          data-testid="contexts-load-error"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs text-[var(--ovpt-danger-ink)]"
        >
          <span>{error}</span>
          <Button data-testid="contexts-btn-retry" variant="secondary" size="sm" onClick={onRefreshIdentity}>
            {t("retry")}
          </Button>
        </div>
      ) : null}

      <div
        className={cn(
          "grid grid-cols-1 gap-5",
          identity.contexts.length === 2 && "md:grid-cols-2",
          identity.contexts.length >= 3 && "md:grid-cols-2 xl:grid-cols-3",
        )}
      >
        {identity.contexts.map((ctx) => {
          const isAdmin = ctx.mode === "administration";
          const isActive = ctx.id === activeContextId;
          const remSec = Math.max(0, Math.floor((Date.parse(ctx.expires_at) - now) / 1000));
          const expired = remSec <= 0;
          const tenantLabel = humanTenantName(ctx, locale);
          const canResume = Boolean(!expired && interruptedResume && interruptedResume.isEquivalent(ctx));
          const modeLabel = isAdmin ? t("adminMode") : t("personalMode");
          const cardTitle = isAdmin
            ? `Administration · ${tenantLabel}`
            : t("ContextsView.personal_workspace_a29b03", { v0: tenantLabel });
          const primaryCtaLabel = isAdmin
            ? t("ContextsView.open_administration_console_903afe")
            : t("ContextsView.open_my_secure_workspace_a1e807");
          const ttlDetailValue = expired
            ? t("expired")
            : `${t("expiresIn")} ${formatDurationSeconds(remSec, locale)}`;
          const capabilitiesCountLabel = formatCount(ctx.capabilities.length, locale, {
            fr: ["capacité accordée", "capacités accordées"],
            en: ["granted capability", "granted capabilities"],
          });
          const capabilitiesDetails = ctx.capabilities
            .map((cap) => humanCapabilityLabel(cap, locale))
            .join(", ");

          return (
            <Card key={ctx.id} data-testid={`context-card-${ctx.mode}`} className="p-5 flex flex-col justify-between gap-5">
              <div className="space-y-3">
                <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-start sm:justify-between gap-2.5">
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-subtle)] text-[var(--ink)] border border-[var(--border)]">
                      {isAdmin ? (
                        <Shield className="h-5 w-5" aria-hidden="true" />
                      ) : (
                        <UserCheck className="h-5 w-5" aria-hidden="true" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <h2 className="text-base font-semibold leading-snug text-[var(--ovpt-text-primary)] break-words">
                        {cardTitle}
                      </h2>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <Badge data-testid={`contexts-badge-recommended-item-${ctx.id}`} tone={isAdmin ? "accent" : "neutral"}>
                      {isAdmin && identity.contexts.length > 1
                        ? t("ContextsView.recommended_9af61b", { v0: modeLabel })
                        : modeLabel}
                    </Badge>
                    {expired ? <Badge data-testid={`contexts-badge-expired-item-${ctx.id}`} tone="rose">{t("expired")}</Badge> : null}
                    {isActive ? <Badge data-testid={`contexts-badge-active-workspace-item-${ctx.id}`} tone="emerald">{t("activeWorkspace")}</Badge> : null}
                  </div>
                </div>
                <p className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--ovpt-text-secondary)]">
                  <Building2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("organization")}</span>
                  <span aria-hidden="true" className="hidden sm:inline">·</span>
                  <span className="break-words font-medium">{tenantLabel}</span>
                </p>

                <p className="text-xs text-[var(--ovpt-text-secondary)] leading-relaxed">
                  {summarizeContextOperations(ctx, locale)}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--ovpt-border)]">
                <TechDetailsButton data-testid={`contexts-btn-tech-details-short-item-${ctx.id}`}
                  label={t("techDetailsShort")}
                  ariaLabel={`${t("techDetailsShort")} — ${cardTitle}`}
                  entries={[
                    { label: t("ContextsView.access_validity_f139ba"), value: ttlDetailValue },
                    { label: t("ContextsView.capabilities_33a243"), value: capabilitiesCountLabel },
                    ...(capabilitiesDetails
                      ? [{ label: t("ContextsView.capability_list_555fdf"), value: capabilitiesDetails }]
                      : []),
                    { label: t("ContextsView.workspace_name_f8457b"), value: tenantLabel },
                    { label: t("ContextsView.tenant_id_b534ed"), value: ctx.tenant_id },
                    { label: t("ContextsView.organization_scope_f2a22f"), value: ctx.organization_scope },
                    { label: t("ContextsView.context_id_4e3058"), value: ctx.id },
                    { label: t("ContextsView.authorization_version_69e542"), value: ctx.authorization_version },
                    { label: t("ContextsView.membership_revision_8c835c"), value: ctx.membership_revision },
                  ]}
                />
                <div className="flex flex-wrap items-center gap-2">
                  {canResume && interruptedResume ? (
                    <Button
                      variant="secondary"
                      disabled={expired}
                      data-testid={`context-resume-${ctx.mode}`}
                      onClick={() => interruptedResume.onResume(ctx)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {t("ContextsView.resume_739129", { v0: interruptedResume.viewLabel })}
                      </span>
                    </Button>
                  ) : null}
                  {!isAdmin && onOpenUnleashDirect ? (
                    <Button
                      variant="secondary"
                      disabled={expired}
                      data-testid="context-open-unleash-personal"
                      aria-label={`${t("launchUnleashDirect")} — ${tenantLabel}`}
                      onClick={() => onOpenUnleashDirect(ctx)}
                    >
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("launchUnleashDirect")}</span>
                    </Button>
                  ) : null}
                  <Button
                    variant="primary"
                    disabled={expired}
                    data-testid={`context-enter-${ctx.mode}`}
                    aria-label={`${primaryCtaLabel} — ${tenantLabel}`}
                    onClick={() => onSelect(ctx)}
                  >
                    <span>{primaryCtaLabel}</span>
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
