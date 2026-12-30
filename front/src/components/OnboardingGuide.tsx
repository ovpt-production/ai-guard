import { useId, useState } from "react";
import { CheckCircle2, ChevronDown, ChevronUp, GlobeLock, Play, ShieldCheck, Sparkles, X } from "lucide-react";
import { Card } from "../ui/Card.tsx";
import { Button } from "../ui/Button.tsx";
import { Badge } from "../ui/Badge.tsx";
import { useI18n } from "../i18n/index.tsx";
import { cn } from "../ui/cn.ts";

export type OnboardingEgressPolicyStatus = "configured" | "none" | "unknown";

export function OnboardingGuide({
  versionsMatched,
  hasEgressRules,
  egressPolicyStatus,
  canManageEgress,
  hasSimulatedAction = false,
  hasOpenedWorkspaceOrSession = false,
  onOpenHealth,
  onOpenEgressWizard,
  onOpenSimulator,
  onOpenSessions,
  onDismiss,
}: {
  versionsMatched: boolean;
  hasEgressRules?: boolean;
  egressPolicyStatus?: OnboardingEgressPolicyStatus;
  canManageEgress: boolean;
  hasSimulatedAction?: boolean;
  hasOpenedWorkspaceOrSession?: boolean;
  onOpenHealth: () => void;
  onOpenEgressWizard: () => void;
  onOpenSimulator: () => void;
  onOpenSessions: () => void;
  onDismiss: () => void;
}) {
  const { t, locale } = useI18n();
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const [collapsedOverrideExpanded, setCollapsedOverrideExpanded] = useState<boolean | null>(null);
  const stepsRegionId = useId();
  const resolvedEgressStatus: OnboardingEgressPolicyStatus =
    egressPolicyStatus ?? (hasEgressRules === undefined ? "unknown" : hasEgressRules ? "configured" : "none");
  const tryDone = Boolean(hasSimulatedAction || hasOpenedWorkspaceOrSession);

  const steps = [
    {
      id: "health",
      number: "01",
      done: versionsMatched,
      badgeText: versionsMatched ? "OK" : null,
      icon: <ShieldCheck className="h-4 w-4" aria-hidden="true" />,
      title: t("serviceVersions"),
      desc:
        locale === "fr"
          ? "Comparez les versions. Le stockage et l’audit nécessitent des contrôles séparés."
          : "Compare versions. Storage and audit availability require separate checks.",
      cta: locale === "fr" ? "Voir les versions" : "View versions",
      testId: "onboarding-step-health",
      onClick: onOpenHealth,
    },
    {
      id: "network",
      number: "02",
      done: resolvedEgressStatus === "configured",
      badgeText:
        resolvedEgressStatus === "configured"
          ? "OK"
          : resolvedEgressStatus === "unknown"
            ? locale === "fr"
              ? "Statut non vérifié"
              : "Not verified"
            : null,
      icon: <GlobeLock className="h-4 w-4" aria-hidden="true" />,
      title: locale === "fr" ? "Politique réseau" : "Network policy",
      desc:
        resolvedEgressStatus === "unknown"
          ? locale === "fr"
            ? "État des politiques réseau non vérifié depuis cette synthèse. Consultez la vue Réseau pour contrôler vos règles."
            : "Network policy status could not be verified from this overview. Open Egress to inspect active rules."
          : resolvedEgressStatus === "none"
            ? canManageEgress
              ? locale === "fr"
                ? "Refus par défaut actif sans règle explicite détectée. Choisissez un profil (Strict, Équilibré ou Local) si besoin."
                : "Default-deny is active with no explicit policy rules detected. Pick a preset (Strict, Balanced, or Local only) if needed."
              : locale === "fr"
                ? "Refus par défaut actif sans règle explicite détectée. Consultez les règles actives et adressez toute demande d’ouverture à un administrateur."
                : "Default-deny is active with no explicit policy rules detected. Review active rules and contact an administrator to request changes."
            : locale === "fr"
              ? "Au moins une politique réseau explicite est active pour cet espace."
              : "At least one explicit network policy is active for this workspace.",
      cta: canManageEgress
        ? locale === "fr"
          ? "Configurer l’accès réseau"
          : "Configure network access"
        : locale === "fr"
          ? "Voir les règles réseau"
          : "View network rules",
      testId: "onboarding-step-egress",
      onClick: onOpenEgressWizard,
    },
    {
      id: "try",
      number: "03",
      done: tryDone,
      badgeText: tryDone ? "OK" : null,
      icon: <Play className="h-4 w-4" aria-hidden="true" />,
      title: locale === "fr" ? "Tester ou démarrer" : "Test or launch",
      desc:
        locale === "fr"
          ? "Ouvrez le simulateur pour vérifier une action sans effet, ou consultez les espaces Unleash."
          : "Open the simulator to test an action with no side effects, or open Unleash workspaces.",
      cta: locale === "fr" ? "Ouvrir le simulateur" : "Open simulator",
      secondaryCta: locale === "fr" ? "Ouvrir Espaces" : "Open Workspaces",
      testId: "onboarding-step-simulate",
      onClick: onOpenSimulator,
      onSecondaryClick: onOpenSessions,
    },
  ];

  const completedCount = steps.filter((step) => step.done).length;
  // R2-VIS-B-009: Collapse onboarding checklist by default on all viewports once >= 1 step is completed.
  const collapsedByDefault = completedCount >= 1;
  const isExpanded = collapsedByDefault ? (collapsedOverrideExpanded ?? false) : mobileExpanded;

  return (
    <Card
      data-testid="onboarding-guide"
      className="border-[var(--ovpt-border-strong)] bg-[var(--ovpt-surface)] p-4 md:p-5 space-y-3 md:space-y-4"
    >
      <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-3">
        <div className="flex items-center gap-2.5 w-full md:w-auto md:flex-1 min-w-0">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--ovpt-accent)] text-[var(--ovpt-accent-ink)]">
            <Sparkles className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-[var(--ovpt-text-primary)]">{t("onboardingTitle")}</h2>
              <span
                data-testid="onboarding-mobile-progress"
                className={cn(
                  "inline-flex items-center rounded-full border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ovpt-text-secondary)] tabular-nums",
                  !collapsedByDefault && "md:hidden",
                )}
              >
                {completedCount}/{steps.length}
              </span>
            </div>
            <p className="hidden md:block text-xs text-[var(--ovpt-text-secondary)]">
              {locale === "fr"
                ? "Parcours guidé rapide pour vérifier et configurer la gouvernance en moins de 2 minutes."
                : "Quick guided checklist to verify and configure governance in under 2 minutes."}
            </p>
          </div>
        </div>
        <div className="w-full md:w-auto flex flex-wrap items-center gap-2 shrink-0">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              if (collapsedByDefault) {
                setCollapsedOverrideExpanded((prev) => !(prev ?? false));
              } else {
                setMobileExpanded((prev) => !prev);
              }
            }}
            aria-expanded={isExpanded}
            aria-controls={stepsRegionId}
            data-testid="onboarding-mobile-toggle"
            className={cn("min-h-[44px] md:min-h-0", !collapsedByDefault && "md:hidden")}
          >
            {isExpanded ? (
              <>
                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{locale === "fr" ? "Replier les étapes" : "Collapse steps"}</span>
              </>
            ) : (
              <>
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{locale === "fr" ? "Afficher les 3 étapes" : "Show 3 steps"}</span>
              </>
            )}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onDismiss}
            data-testid="onboarding-dismiss"
            aria-label={t("onboardingDismiss")}
            className="min-h-[44px] md:min-h-0"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("onboardingDismiss")}</span>
          </Button>
        </div>
      </div>

      <div
        id={stepsRegionId}
        data-testid="onboarding-steps-grid"
        className={
          collapsedByDefault
            ? isExpanded
              ? "grid grid-cols-1 md:grid-cols-3 gap-3"
              : "hidden"
            : cn(
                mobileExpanded ? "grid grid-cols-1 gap-3" : "hidden md:grid",
                "md:grid-cols-3 md:gap-3",
              )
        }
      >
        {steps.map((step) => (
          <div
            key={step.id}
            className={cn(
              "flex flex-col justify-between gap-3 rounded-xl border p-4 transition-colors",
              step.done
                ? "border-[var(--ovpt-ok-border)] bg-[var(--ovpt-ok-bg)]"
                : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)]",
            )}
          >
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--ovpt-text-primary)]">
                  <span className="text-[11px] font-bold text-[var(--ovpt-text-secondary)] tabular-nums">{step.number}</span>
                  {step.icon}
                  <span>{step.title}</span>
                </span>
                {step.done ? (
                  <Badge tone="emerald">
                    <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                    <span>OK</span>
                  </Badge>
                ) : step.badgeText ? (
                  <Badge tone="neutral">{step.badgeText}</Badge>
                ) : null}
              </div>
              <p className="text-xs text-[var(--ovpt-text-secondary)] leading-relaxed">{step.desc}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant={step.done || step.id === "try" ? "secondary" : "primary"}
                size="sm"
                data-testid={step.testId}
                onClick={step.onClick}
              >
                {step.cta}
              </Button>
              {step.secondaryCta && step.onSecondaryClick ? (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="onboarding-step-sessions"
                  onClick={step.onSecondaryClick}
                >
                  {step.secondaryCta}
                </Button>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}
