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
              {locale === "fr" ? "Actualisation de vos espaces autorisés…" : "Refreshing your authorized workspaces…"}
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
              <h1
                data-view-heading=""
                tabIndex={-1}
                className="text-lg font-semibold focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
              >
                {locale === "fr" ? "Impossible d’actualiser vos espaces autorisés" : "Unable to refresh your authorized workspaces"}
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
                <Badge tone="accent">
                  {locale === "fr" ? "Démarrage personnel confiné" : "Confined personal onboarding"}
                </Badge>
              </div>
              <div className="space-y-2">
                <h1
                  data-view-heading=""
                  tabIndex={-1}
                  title={t("noContextsTitle")}
                  className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
                >
                  {locale === "fr"
                    ? "Démarrez votre espace personnel Unleash"
                    : "Start your personal Unleash workspace"}
                </h1>
                <p className="text-sm text-[var(--ovpt-text-secondary)] leading-relaxed max-w-2xl">
                  {locale === "fr"
                    ? `${identity.display_name}, aucun contexte n’est encore rattaché à votre compte. Activez votre espace personnel confiné en un clic pour ouvrir directement Unleash.`
                    : `${identity.display_name}, no active scope is attached to your account yet. Activate your confined personal space in one click to open Unleash directly.`}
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
              {locale === "fr"
                ? "Garanties d’isolation et zéro élévation"
                : "Isolation & zero-escalation guarantees"}
            </h2>
            <ul className="space-y-3 text-xs text-[var(--ovpt-text-secondary)]">
              <li className="flex items-start gap-2.5">
                <Shield className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                <span>
                  <strong className="text-[var(--ovpt-text-primary)]">
                    {locale === "fr" ? "Zéro droit d’administration" : "Zero admin privileges"}
                  </strong>
                  {" — "}
                  {locale === "fr"
                    ? "périmètre strictement personnel, sans accès aux paramètres ni aux autres comptes."
                    : "strictly personal scope with zero access to settings or other accounts."}
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <Lock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                <span>
                  <strong className="text-[var(--ovpt-text-primary)]">
                    {locale === "fr" ? "Isolation locataire stricte" : "Strict tenant isolation"}
                  </strong>
                  {" — "}
                  {locale === "fr"
                    ? "rattaché côté contrôle à votre organisation authentifiée uniquement."
                    : "bound server-side exclusively to your authenticated tenant."}
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <HardDrive className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                <span>
                  <strong className="text-[var(--ovpt-text-primary)]">
                    {locale === "fr" ? "Volume persistant confiné" : "Confined persistent storage"}
                  </strong>
                  {" — "}
                  {locale === "fr"
                    ? "dossier /workspace/work dédié, sans secret LLM dans le worker."
                    : "dedicated /workspace/work folder with zero LLM secrets inside the worker."}
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <GlobeLock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                <span>
                  <strong className="text-[var(--ovpt-text-primary)]">
                    {locale === "fr" ? "Sorties réseau refusées par défaut" : "Default-deny network egress"}
                  </strong>
                  {" — "}
                  {locale === "fr"
                    ? "toutes les actions sont inscrites dans l’audit durable avant effet."
                    : "every action is committed to durable audit before taking effect."}
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <FileCheck2 className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                <span>
                  {locale === "fr"
                    ? "Si vous attendez un rôle d’administration spécifique, actualisez vos accès après validation par votre opérateur."
                    : "If you are waiting for an administration role, refresh access once granted by your operator."}
                </span>
              </li>
            </ul>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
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
          <Button variant="secondary" size="sm" onClick={onRefreshIdentity}>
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
            : locale === "fr"
              ? `Espace personnel · ${tenantLabel}`
              : `Personal workspace · ${tenantLabel}`;
          const primaryCtaLabel = isAdmin
            ? locale === "fr"
              ? "Ouvrir la console d’administration"
              : "Open administration console"
            : locale === "fr"
              ? "Ouvrir mon espace Unleash"
              : "Open my Unleash workspace";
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
                        {cardTitle}
                      </h2>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <Badge tone={isAdmin ? "accent" : "neutral"}>
                      {isAdmin && identity.contexts.length > 1
                        ? locale === "fr"
                          ? `${modeLabel} · Recommandé`
                          : `${modeLabel} · Recommended`
                        : modeLabel}
                    </Badge>
                    {expired ? <Badge tone="rose">{t("expired")}</Badge> : null}
                    {isActive ? <Badge tone="emerald">{t("activeWorkspace")}</Badge> : null}
                  </div>
                </div>
                <p className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--ovpt-text-secondary)]">
                  <Building2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("organization")}</span>
                  {!isOpaqueMachineId(ctx.organization_scope) ? (
                    <>
                      <span aria-hidden="true" className="hidden sm:inline">·</span>
                      <span className="break-all font-medium">{ctx.organization_scope}</span>
                    </>
                  ) : null}
                </p>

                <p className="text-xs text-[var(--ovpt-text-secondary)] leading-relaxed">
                  {summarizeContextOperations(ctx, locale)}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--ovpt-border)]">
                <TechDetailsButton
                  label={t("techDetailsShort")}
                  ariaLabel={`${t("techDetailsShort")} — ${cardTitle}`}
                  entries={[
                    { label: locale === "fr" ? "Validité de l’accès" : "Access validity", value: ttlDetailValue },
                    { label: locale === "fr" ? "Capacités" : "Capabilities", value: capabilitiesCountLabel },
                    ...(capabilitiesDetails
                      ? [{ label: locale === "fr" ? "Détail des capacités" : "Capability list", value: capabilitiesDetails }]
                      : []),
                    { label: locale === "fr" ? "Nom de l’espace" : "Workspace name", value: tenantLabel },
                    { label: locale === "fr" ? "Identifiant locataire" : "Tenant ID", value: ctx.tenant_id },
                    { label: locale === "fr" ? "Périmètre d’organisation" : "Organization Scope", value: ctx.organization_scope },
                    { label: locale === "fr" ? "Identifiant de contexte" : "Context ID", value: ctx.id },
                    { label: locale === "fr" ? "Version d’autorisation" : "Authorization Version", value: ctx.authorization_version },
                    { label: locale === "fr" ? "Révision d’appartenance" : "Membership Revision", value: ctx.membership_revision },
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
                        {locale === "fr"
                          ? `Reprendre · ${interruptedResume.viewLabel}`
                          : `Resume · ${interruptedResume.viewLabel}`}
                      </span>
                    </Button>
                  ) : null}
                  {!isAdmin && onOpenUnleashDirect ? (
                    <Button
                      variant="secondary"
                      disabled={expired}
                      data-testid="context-open-unleash-personal"
                      aria-label={`${t("openInUnleash")} — ${tenantLabel}`}
                      onClick={() => onOpenUnleashDirect(ctx)}
                    >
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("openInUnleash")}</span>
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
