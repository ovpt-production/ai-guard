import { useId, useState } from "react";
import { CheckCircle2, ChevronDown, ChevronUp, Compass, GlobeLock, Play, ShieldCheck, Sparkles, X } from "lucide-react";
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
  onOpenProviders,
  onStartTour,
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
  onOpenProviders?: () => void;
  onStartTour?: () => void;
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
        t("OnboardingGuide.verify_that_the_gateway_and_678928"),
      cta: t("OnboardingGuide.check_services_51a34f"),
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
            ? t("OnboardingGuide.not_verified_028d8c")
            : null,
      icon: <GlobeLock className="h-4 w-4" aria-hidden="true" />,
      title: t("OnboardingGuide.network_policy_af4abb"),
      desc:
        resolvedEgressStatus === "unknown"
          ? t("OnboardingGuide.network_policy_status_could_7a82ca")
          : resolvedEgressStatus === "none"
            ? canManageEgress
              ? t("OnboardingGuide.default_deny_is_active_with_11e40f")
              : t("OnboardingGuide.default_deny_is_active_with_d66fa1")
            : t("OnboardingGuide.at_least_one_explicit_networ_cbde61"),
      cta: canManageEgress
        ? t("OnboardingGuide.configure_network_access_470087")
        : t("OnboardingGuide.view_network_rules_6cc898"),
      testId: "onboarding-step-egress",
      onClick: onOpenEgressWizard,
    },
    {
      id: "try",
      number: "03",
      done: tryDone,
      badgeText: tryDone ? "OK" : null,
      icon: <Play className="h-4 w-4" aria-hidden="true" />,
      title: t("OnboardingGuide.test_or_launch_7b26da"),
      desc:
        t("OnboardingGuide.open_the_simulator_to_test_a_74a96f"),
      cta: t("OnboardingGuide.open_simulator_3e79af"),
      secondaryCta: t("OnboardingGuide.open_workspaces_31fcc0"),
      testId: "onboarding-step-simulate",
      onClick: onOpenSimulator,
      onSecondaryClick: onOpenSessions,
    },
  ];

  const completedCount = steps.filter((step) => step.done).length;
  const nextPendingStep = steps.find((step) => !step.done) ?? null;
  // M321 (LEV-21 / UC-AIG-048): Keep J0 onboarding checklist accessible until all 3 steps are completed.
  const collapsedByDefault = completedCount >= steps.length;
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
              {nextPendingStep
                ? t("m321.onboarding.nextStepCue", { step: `${nextPendingStep.number} · ${nextPendingStep.title}` })
                : t("OnboardingGuide.quick_guided_checklist_to_ve_c8526c")}
            </p>
          </div>
        </div>
        <div className="w-full md:w-auto flex flex-wrap items-center gap-2 shrink-0">
          {onOpenProviders ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={onOpenProviders}
              data-testid="m321-onboarding-providers-btn"
              className="min-h-[44px] md:min-h-0"
            >
              <span>{t("m321.onboarding.openProviders")}</span>
            </Button>
          ) : null}
          {onStartTour ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={onStartTour}
              data-testid="onboarding-start-tour"
              className="min-h-[44px] md:min-h-0"
            >
              <Compass className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("guidedTour")}</span>
            </Button>
          ) : null}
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
                <span>{t("OnboardingGuide.collapse_steps_dfdc79")}</span>
              </>
            ) : (
              <>
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("OnboardingGuide.show_3_steps_628ffd")}</span>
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
                  <Badge data-testid={`onboarding-guide-badge-item-${step.id}`} tone="emerald">
                    <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                    <span>OK</span>
                  </Badge>
                ) : step.badgeText ? (
                  <Badge data-testid={`onboarding-guide-badge-item-2-${step.id}`} tone="neutral">{step.badgeText}</Badge>
                ) : null}
              </div>
              <p className="text-xs text-[var(--ovpt-text-secondary)] leading-relaxed">{step.desc}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant={step.id === "network" && !step.done ? "primary" : "secondary"}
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
