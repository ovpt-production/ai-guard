import { useEffect, useState } from "react";
import { AlertTriangle, ArrowRight, Building2, RefreshCw, RotateCcw, Shield, UserCheck } from "lucide-react";
import type { HumanContext, HumanIdentity } from "../human-model.ts";
import { can } from "../access-model.ts";
import { formatCount, formatDurationSeconds, humanCapabilityLabel, humanTenantName, isOpaqueMachineId } from "../human-display.ts";
import { Card } from "../ui/Card.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { TechDetailsButton } from "../ui/TechDetailsDrawer.tsx";
import { useI18n } from "../i18n/index.tsx";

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
      items.push(locale === "fr" ? "synthèse" : "overview");
    }
    if (can(ctx, "launch_approve") || can(ctx, "egress_grant_approve")) {
      items.push(locale === "fr" ? "validations" : "approvals");
    }
    if (
      can(ctx, "egress_policies_read") ||
      can(ctx, "egress_grant_approve") ||
      can(ctx, "egress_grant_revoke")
    ) {
      items.push(locale === "fr" ? "règles réseau" : "network policies");
    }
    if (can(ctx, "memberships_manage") || can(ctx, "grants_manage")) {
      items.push(locale === "fr" ? "utilisateurs & partages" : "users & sharing");
    }
    if (can(ctx, "events_read_metadata") || can(ctx, "events_export")) {
      items.push(locale === "fr" ? "journal d’audit" : "audit log");
    }
    if (
      can(ctx, "workers_read") ||
      can(ctx, "brokers_read") ||
      can(ctx, "quota_read") ||
      can(ctx, "usage_read")
    ) {
      items.push(locale === "fr" ? "flotte & quotas" : "fleet & quotas");
    }
    if (can(ctx, "configuration_read")) {
      items.push(locale === "fr" ? "paramètres" : "settings");
    }
  } else {
    if (can(ctx, "session_launch") || can(ctx, "session_launch_prepare")) {
      items.push(locale === "fr" ? "lancer des sessions IA" : "launch AI sessions");
    }
    if (can(ctx, "session_message_send")) {
      items.push(locale === "fr" ? "envoyer des consignes" : "send session prompts");
    }
    if (can(ctx, "resources_read") || can(ctx, "events_read_metadata")) {
      items.push(locale === "fr" ? "consulter vos espaces autorisés" : "view authorized workspaces");
    }
  }
  if (items.length === 0) {
    const hasAnyAvailable = ctx.operations.some(
      (op) => op.permission === "granted" && op.availability === "available",
    );
    if (hasAnyAvailable) {
      return locale === "fr"
        ? "Opérations autorisées disponibles dans cet espace."
        : "Authorized operations available in this space.";
    }
    return locale === "fr"
      ? "Aucune opération active sur cet espace."
      : "No active operations in this space.";
  }
  return locale === "fr"
    ? `Usages autorisés : ${items.join(", ")}.`
    : `Allowed actions: ${items.join(", ")}.`;
}

export function ContextsView({
  identity,
  activeContextId,
  loading,
  error,
  interruptedResume,
  onSelect,
  onRefreshIdentity,
}: {
  identity: HumanIdentity;
  activeContextId: string | null;
  loading: boolean;
  error?: string | null;
  interruptedResume?: InterruptedContextResume | null;
  onSelect: (context: HumanContext) => void;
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
            <h1 className="text-xl font-semibold text-[var(--ovpt-text-primary)]">
              {locale === "fr" ? "Relecture de vos espaces autorisés…" : "Refreshing your authorized workspaces…"}
            </h1>
            <p className="text-sm text-[var(--ovpt-text-secondary)]">
              {locale === "fr"
                ? "Vérification des accès en cours auprès du contrôle."
                : "Checking your current workspace offers with the control plane."}
            </p>
          </div>
          <TableSkeleton rows={2} />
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
              <h1 className="text-lg font-semibold">
                {locale === "fr" ? "Impossible de relire vos espaces autorisés" : "Unable to refresh your authorized workspaces"}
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
      <EmptyState
        icon={<Shield className="h-6 w-6" />}
        title={t("noContextsTitle")}
        description={t("noContextsDesc")}
        action={
          <Button variant="secondary" onClick={onRefreshIdentity} loading={loading}>
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {t("rereadAccess")}
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)]">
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
          <Button variant="secondary" size="sm" onClick={onRefreshIdentity}>
            {t("retry")}
          </Button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {identity.contexts.map((ctx) => {
          const isAdmin = ctx.mode === "administration";
          const isActive = ctx.id === activeContextId;
          const remSec = Math.max(0, Math.floor((Date.parse(ctx.expires_at) - now) / 1000));
          const expired = remSec <= 0;
          const tenantLabel = humanTenantName(ctx, locale);
          const canResume = Boolean(!expired && interruptedResume && interruptedResume.isEquivalent(ctx));
          const modeLabel = isAdmin ? t("adminMode") : t("personalMode");

          return (
            <Card key={ctx.id} data-testid={`context-card-${ctx.mode}`} className="p-5 flex flex-col justify-between gap-5">
              <div className="space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2.5">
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
                        {tenantLabel}
                      </h2>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <Badge tone={isAdmin ? "indigo" : "neutral"}>{modeLabel}</Badge>
                    {isActive ? <Badge tone="emerald">{t("activeWorkspace")}</Badge> : null}
                  </div>
                </div>
                <p className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--ovpt-text-secondary)]">
                  <Building2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("organization")}</span>
                  {!isOpaqueMachineId(ctx.organization_scope) ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="break-all font-medium">{ctx.organization_scope}</span>
                    </>
                  ) : null}
                </p>

                <div className="space-y-1.5">
                  <p className="text-xs text-[var(--ovpt-text-secondary)] leading-relaxed">
                    {summarizeContextOperations(ctx, locale)}
                  </p>
                  {ctx.capabilities.length > 0 ? (
                    <details className="text-xs text-[var(--ovpt-text-secondary)]">
                      <summary className="cursor-pointer font-medium text-[var(--ovpt-text-primary)] hover:underline">
                        {formatCount(ctx.capabilities.length, locale, {
                          fr: ["capacité accordée", "capacités accordées"],
                          en: ["granted capability", "granted capabilities"],
                        })}
                      </summary>
                      <ul className="mt-1.5 flex flex-wrap gap-1.5">
                        {ctx.capabilities.map((cap) => (
                          <li
                            key={cap}
                            className="rounded-md border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2 py-0.5 text-[11px] text-[var(--ovpt-text-secondary)]"
                          >
                            {humanCapabilityLabel(cap, locale)}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-muted)]">
                  <span>
                    {expired ? (
                      <span className="text-[var(--rose-ink)] font-medium">{t("expired")}</span>
                    ) : (
                      <>
                        {t("expiresIn")}{" "}
                        <strong className="text-[var(--ink-secondary)] tabular-nums">
                          {formatDurationSeconds(remSec, locale)}
                        </strong>
                      </>
                    )}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--ovpt-border)]">
                {isAdmin ? (
                  <TechDetailsButton
                    label={t("techDetailsShort")}
                    ariaLabel={`${t("techDetailsShort")} — ${modeLabel} · ${tenantLabel}`}
                    entries={[
                      { label: locale === "fr" ? "Nom de l’espace" : "Workspace name", value: tenantLabel },
                      { label: locale === "fr" ? "Identifiant locataire" : "Tenant ID", value: ctx.tenant_id },
                      { label: locale === "fr" ? "Périmètre d'organisation" : "Organization Scope", value: ctx.organization_scope },
                      { label: locale === "fr" ? "Identifiant de contexte" : "Context ID", value: ctx.id },
                      { label: locale === "fr" ? "Version d'autorisation" : "Authorization Version", value: ctx.authorization_version },
                      { label: locale === "fr" ? "Révision d'appartenance" : "Membership Revision", value: ctx.membership_revision },
                    ]}
                  />
                ) : (
                  <span />
                )}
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
                        {locale === "fr"
                          ? `Reprendre · ${interruptedResume.viewLabel}`
                          : `Resume · ${interruptedResume.viewLabel}`}
                      </span>
                    </Button>
                  ) : null}
                  <Button
                    variant="primary"
                    disabled={expired}
                    data-testid={`context-enter-${ctx.mode}`}
                    aria-label={`${t("enterWorkspace")} — ${modeLabel} · ${tenantLabel}`}
                    onClick={() => onSelect(ctx)}
                  >
                    <span>{t("enterWorkspace")}</span>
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
