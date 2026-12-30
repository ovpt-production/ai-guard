import type { OvptTourStep } from "./tour-types.ts";

export const AI_GUARD_TOUR_PRODUCT_KEY = "ai-guard";

export interface AiGuardTourOptions {
  /** True when personal user has access to the "My AI sessions" tab (avoids targeting absent DOM nodes on T0 accounts). */
  hasPersonalSessionsAccess?: boolean;
}

/**
 * Canonical 8-step reactive guided tour for OVPT AI-Guard (M318 Phase 2):
 * - Administration role: 6 governance steps + final "In the OVPT Suite" step (7 steps)
 * - Personal role: confined Unleash studio + optional "My AI sessions" tab + final "In the OVPT Suite" step (2–3 steps)
 * - Mobile (< lg) automatically falls back to `[data-tour="mobile-menu-open"]` when desktop nav items are collapsed.
 */
export function buildAiGuardTourSteps(options: AiGuardTourOptions = {}): OvptTourStep[] {
  const steps: OvptTourStep[] = [
    {
      id: "admin-overview-posture",
      roles: ["admin"],
      target: '[data-tour="overview-kpi-grid"]',
      titleKey: "tour.steps.adminOverviewPosture.title",
      bodyKey: "tour.steps.adminOverviewPosture.body",
      hintKey: "tour.steps.adminOverviewPosture.hint",
      placement: "bottom",
      reactiveTrigger: { type: "route", match: "/overview" },
    },
    {
      id: "admin-simulator",
      roles: ["admin"],
      target: '[data-tour="open-action-simulator"]',
      titleKey: "tour.steps.adminSimulator.title",
      bodyKey: "tour.steps.adminSimulator.body",
      hintKey: "tour.steps.adminSimulator.hint",
      placement: "bottom",
      reactiveTrigger: { type: "click" },
    },
    {
      id: "admin-egress-rules",
      roles: ["admin"],
      target: '[data-tour="nav-egress"]',
      mobileFallbackTarget: '[data-tour="mobile-menu-open"]',
      titleKey: "tour.steps.adminEgressRules.title",
      bodyKey: "tour.steps.adminEgressRules.body",
      hintKey: "tour.steps.adminEgressRules.hint",
      placement: "bottom",
      reactiveTrigger: { type: "route", match: "/egress" },
    },
    {
      id: "admin-approvals-queue",
      roles: ["admin"],
      target: '[data-tour="nav-approvals"]',
      mobileFallbackTarget: '[data-tour="mobile-menu-open"]',
      titleKey: "tour.steps.adminApprovalsQueue.title",
      bodyKey: "tour.steps.adminApprovalsQueue.body",
      hintKey: "tour.steps.adminApprovalsQueue.hint",
      placement: "bottom",
      reactiveTrigger: { type: "route", match: "/approvals" },
    },
    {
      id: "admin-journal-audit",
      roles: ["admin"],
      target: '[data-tour="nav-journal"]',
      mobileFallbackTarget: '[data-tour="mobile-menu-open"]',
      titleKey: "tour.steps.adminJournalAudit.title",
      bodyKey: "tour.steps.adminJournalAudit.body",
      hintKey: "tour.steps.adminJournalAudit.hint",
      placement: "bottom",
      reactiveTrigger: { type: "route", match: "/audit" },
    },
    {
      id: "admin-workspaces-unleash",
      roles: ["admin"],
      target: '[data-tour="nav-sessions"]',
      mobileFallbackTarget: '[data-tour="mobile-menu-open"]',
      titleKey: "tour.steps.adminWorkspacesUnleash.title",
      bodyKey: "tour.steps.adminWorkspacesUnleash.body",
      hintKey: "tour.steps.adminWorkspacesUnleash.hint",
      placement: "bottom",
      reactiveTrigger: { type: "route", match: "/workspaces" },
    },
    {
      id: "personal-unleash-atelier",
      roles: ["personal"],
      target: '[data-tour="personal-atelier-card"]',
      titleKey: "tour.steps.personalUnleashAtelier.title",
      bodyKey: "tour.steps.personalUnleashAtelier.body",
      hintKey: "tour.steps.personalUnleashAtelier.hint",
      placement: "bottom",
      reactiveTrigger: { type: "click" },
    },
  ];

  if (options.hasPersonalSessionsAccess) {
    steps.push({
      id: "personal-sessions-tab",
      roles: ["personal"],
      target: '[data-tour="personal-tab-sessions"]',
      titleKey: "tour.steps.personalSessionsTab.title",
      bodyKey: "tour.steps.personalSessionsTab.body",
      hintKey: "tour.steps.personalSessionsTab.hint",
      placement: "bottom",
      reactiveTrigger: { type: "click" },
    });
  }

  steps.push({
    id: "shared-suite-ovpt",
    roles: ["all"],
    target: '[data-tour="header-identity-trigger"]',
    titleKey: "tour.steps.sharedSuiteOvpt.title",
    bodyKey: "tour.steps.sharedSuiteOvpt.body",
    hintKey: "tour.steps.sharedSuiteOvpt.hint",
    placement: "bottom",
    reactiveTrigger: { type: "manual" },
  });

  return steps;
}
