/**
 * OVPT Reference Guided Tour Types & Persistence — Architecture Canonique Phase 2 (M318)
 * - 0 nouvelle dépendance npm (React + TypeScript + APIs Web natives uniquement)
 * - Direction 1 Volt #E2FA66 (Light #F8FAFC / #0F172A CTA · Dark #0B0F14 / #E2FA66)
 * - Non-bloquant E2E (?tour=off, navigator.webdriver === true sauf ?tour=on)
 */

export type TourPlacement = "top" | "bottom" | "left" | "right" | "center";

export type TourReactiveTrigger =
  | { type: "manual" }
  | { type: "click"; selector?: string }
  | { type: "route"; match: string | RegExp }
  | { type: "selector"; selector: string };

export interface OvptTourStep {
  id: string;
  /** CSS selector targeting the highlighted UI element (e.g. '[data-tour="nav-egress"]') */
  target?: string;
  /** Optional fallback selector when primary target is hidden on compact viewports */
  mobileFallbackTarget?: string;
  /** i18n key for step title */
  titleKey: string;
  /** i18n key for step description (self-contained for screen readers) */
  bodyKey: string;
  /** Optional i18n key for reactive action hint */
  hintKey?: string;
  /** Optional preferred popover placement */
  placement?: TourPlacement;
  /** Reactive trigger that auto-advances when the user performs the real UI action */
  reactiveTrigger?: TourReactiveTrigger;
  /** Optional role filter (omit or include 'all' for every user) */
  roles?: readonly string[];
  /** Optional callback invoked when entering this step */
  onEnter?: () => void;
}

export interface OvptGuidedTourProps {
  productKey: string;
  steps: readonly OvptTourStep[];
  activeRole?: string;
  /** Controlled open state (allows header button trigger + external control) */
  isOpen: boolean;
  onClose: () => void;
  onComplete?: () => void;
  /** Translation function from product I18nProvider */
  t: (key: string, params?: Record<string, string | number>) => string;
  /** Optional current pathname/view string to drive route reactive triggers */
  currentRoute?: string;
}

export const TOUR_STORAGE_PREFIX = "ovpt.tour.";
export const TOUR_STORAGE_SUFFIX = ".v1.completed";

export function getTourStorageKey(productKey: string, role?: string): string {
  return role
    ? `${TOUR_STORAGE_PREFIX}${productKey}.${role}${TOUR_STORAGE_SUFFIX}`
    : `${TOUR_STORAGE_PREFIX}${productKey}${TOUR_STORAGE_SUFFIX}`;
}

export function isTourCompleted(
  productKey: string,
  role?: string,
  knownRoles: readonly string[] = ["admin", "personal"],
): boolean {
  try {
    const store = window.localStorage;
    if (role) {
      if (store.getItem(getTourStorageKey(productKey, role)) === "true") {
        return true;
      }
      const anyOtherRoleCompleted = knownRoles.some(
        (other) => other !== role && store.getItem(getTourStorageKey(productKey, other)) === "true",
      );
      if (anyOtherRoleCompleted) {
        return false;
      }
    }
    return store.getItem(getTourStorageKey(productKey)) === "true";
  } catch {
    return false;
  }
}

export function setTourCompleted(productKey: string, completed = true, role?: string): void {
  try {
    const store = window.localStorage;
    const baseKey = getTourStorageKey(productKey);
    const roleKey = role ? getTourStorageKey(productKey, role) : null;
    if (completed) {
      store.setItem(baseKey, "true");
      if (roleKey) store.setItem(roleKey, "true");
    } else {
      store.removeItem(baseKey);
      if (roleKey) store.removeItem(roleKey);
    }
  } catch {
    // Ignore storage errors (private mode / sandboxed iframe)
  }
}

/**
 * Determines whether the guided tour should auto-open on first visit.
 * - Never auto-opens when ?tour=off is set
 * - Always opens when ?tour=on is explicitly passed (useful for E2E & QA verification)
 * - Never auto-opens under Playwright/WebDriver (navigator.webdriver === true) UNLESS ?tour=on is explicitly set
 */
export function shouldAutoStartTour(
  productKey: string,
  hasConflictingModal = false,
  role?: string,
): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  const hashQuery = window.location.hash.includes("?")
    ? new URLSearchParams(window.location.hash.split("?")[1])
    : null;
  const tourParam = params.get("tour") ?? hashQuery?.get("tour");

  if (tourParam === "off") return false;
  if (tourParam === "on") return true;

  if (hasConflictingModal) return false;
  if (typeof navigator !== "undefined" && navigator.webdriver === true) return false;

  return !isTourCompleted(productKey, role);
}
