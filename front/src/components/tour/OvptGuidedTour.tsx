import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  type OvptGuidedTourProps,
  type OvptTourStep,
  setTourCompleted,
} from "./tour-types.ts";

type ResolvedPlacement = "top" | "bottom" | "left" | "right" | "center";

export function matchesStepRole(step: OvptTourStep, activeRole?: string): boolean {
  if (!step.roles || step.roles.length === 0 || step.roles.includes("all")) {
    return true;
  }
  if (!activeRole) return true;
  return step.roles.includes(activeRole);
}

function getVisibleTarget(selector?: string, fallbackSelector?: string): HTMLElement | null {
  if (typeof document === "undefined") return null;
  for (const candidate of [selector, fallbackSelector]) {
    if (!candidate) continue;
    try {
      const el = document.querySelector<HTMLElement>(candidate);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      return el;
    } catch {
      // Ignore invalid selectors
    }
  }
  return null;
}

export function OvptGuidedTour({
  productKey,
  steps,
  activeRole,
  isOpen,
  onClose,
  onComplete,
  t,
  currentRoute,
}: OvptGuidedTourProps): React.ReactElement | null {
  const activeSteps = useMemo(
    () => steps.filter((s) => matchesStepRole(s, activeRole)),
    [steps, activeRole],
  );

  const [stepState, setStepState] = useState<{ id: string | null; index: number }>(() => ({
    id: activeSteps[0]?.id ?? null,
    index: 0,
  }));
  const [reactiveDone, setReactiveDone] = useState(false);
  const [hasTarget, setHasTarget] = useState(false);
  const [placement, setPlacement] = useState<ResolvedPlacement>("center");

  const activeStepsRef = useRef(activeSteps);
  activeStepsRef.current = activeSteps;
  const prevOpenRef = useRef(isOpen);
  const prevRoleRef = useRef(activeRole);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenForFocusRef = useRef(false);
  const spotlightRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const bodyId = useId();

  const restorePreviousFocus = useCallback(() => {
    const target = previousFocusRef.current;
    previousFocusRef.current = null;
    if (target && target.isConnected && typeof target.focus === "function") {
      target.focus();
    }
  }, []);

  // Capture the triggering control when the tour opens and restore focus on close (WCAG/RGAA).
  useLayoutEffect(() => {
    if (isOpen) {
      if (!wasOpenForFocusRef.current) {
        wasOpenForFocusRef.current = true;
        const active =
          typeof document !== "undefined" &&
          typeof HTMLElement !== "undefined" &&
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        previousFocusRef.current = active && !popoverRef.current?.contains(active) ? active : null;
      }
      return;
    }
    if (wasOpenForFocusRef.current) {
      wasOpenForFocusRef.current = false;
      restorePreviousFocus();
    }
  }, [isOpen, restorePreviousFocus]);

  useEffect(
    () => () => {
      if (wasOpenForFocusRef.current) {
        wasOpenForFocusRef.current = false;
        restorePreviousFocus();
      }
    },
    [restorePreviousFocus],
  );

  const isReopenOrRoleChange =
    isOpen && (!prevOpenRef.current || activeRole !== prevRoleRef.current);
  const matchedIndex =
    !isReopenOrRoleChange && stepState.id !== null
      ? activeSteps.findIndex((s) => s.id === stepState.id)
      : -1;
  const resolvedIndex =
    activeSteps.length === 0 || isReopenOrRoleChange
      ? 0
      : matchedIndex >= 0
        ? matchedIndex
        : Math.min(Math.max(stepState.index, 0), activeSteps.length - 1);
  const currentStep = activeSteps[resolvedIndex];
  const isFirst = resolvedIndex <= 0;
  const isLast = resolvedIndex >= activeSteps.length - 1;

  // Reset step state on close, reopen, or activeRole change; otherwise keep synchronized with dynamic step list.
  useEffect(() => {
    if (!isOpen) {
      prevOpenRef.current = false;
      prevRoleRef.current = activeRole;
      setStepState({ id: null, index: 0 });
      setReactiveDone(false);
      return;
    }
    if (!prevOpenRef.current || prevRoleRef.current !== activeRole) {
      prevOpenRef.current = true;
      prevRoleRef.current = activeRole;
      setStepState({ id: activeStepsRef.current[0]?.id ?? null, index: 0 });
      setReactiveDone(false);
      return;
    }
    if (currentStep && (stepState.id !== currentStep.id || stepState.index !== resolvedIndex)) {
      setStepState({ id: currentStep.id, index: resolvedIndex });
    }
  }, [isOpen, activeRole, currentStep, resolvedIndex, stepState.id, stepState.index]);

  const finishTour = useCallback(() => {
    setTourCompleted(productKey, true, activeRole);
    onComplete?.();
    onClose();
    restorePreviousFocus();
  }, [productKey, activeRole, onComplete, onClose, restorePreviousFocus]);

  const skipTour = useCallback(() => {
    setTourCompleted(productKey, true, activeRole);
    onClose();
    restorePreviousFocus();
  }, [productKey, activeRole, onClose, restorePreviousFocus]);

  const goNext = useCallback(() => {
    setReactiveDone(false);
    if (resolvedIndex >= activeSteps.length - 1) {
      finishTour();
    } else {
      const nextIdx = Math.min(resolvedIndex + 1, activeSteps.length - 1);
      setStepState({ id: activeSteps[nextIdx]?.id ?? null, index: nextIdx });
    }
  }, [resolvedIndex, activeSteps, finishTour]);

  const goPrev = useCallback(() => {
    setReactiveDone(false);
    const prevIdx = Math.max(resolvedIndex - 1, 0);
    setStepState({ id: activeSteps[prevIdx]?.id ?? null, index: prevIdx });
  }, [resolvedIndex, activeSteps]);

  // Optional onEnter hook
  useEffect(() => {
    if (!isOpen || !currentStep) return;
    currentStep.onEnter?.();
  }, [isOpen, currentStep]);

  // Measure and position spotlight & popover using CSS custom properties (zero inline JSX styles)
  const updatePosition = useCallback(() => {
    if (!isOpen || !currentStep) return;
    const targetEl = getVisibleTarget(currentStep.target, currentStep.mobileFallbackTarget);
    const popEl = popoverRef.current;
    const spotEl = spotlightRef.current;

    if (!targetEl) {
      setHasTarget(false);
      setPlacement("center");
      if (popEl) {
        popEl.style.removeProperty("--ovpt-tour-pop-top");
        popEl.style.removeProperty("--ovpt-tour-pop-left");
      }
      return;
    }

    setHasTarget(true);
    const rect = targetEl.getBoundingClientRect();
    const pad = 6;
    const top = Math.max(4, rect.top - pad);
    const left = Math.max(4, rect.left - pad);
    const width = Math.min(window.innerWidth - 8, rect.width + pad * 2);
    const height = Math.min(window.innerHeight - 8, rect.height + pad * 2);

    if (spotEl) {
      spotEl.style.setProperty("--ovpt-tour-spot-top", `${Math.round(top)}px`);
      spotEl.style.setProperty("--ovpt-tour-spot-left", `${Math.round(left)}px`);
      spotEl.style.setProperty("--ovpt-tour-spot-width", `${Math.round(width)}px`);
      spotEl.style.setProperty("--ovpt-tour-spot-height", `${Math.round(height)}px`);
    }

    if (popEl) {
      const popRect = popEl.getBoundingClientRect();
      const popW = popRect.width || 360;
      const popH = popRect.height || 220;
      const gap = 14;
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      const pref = currentStep.placement ?? "bottom";
      const spaceBelow = vh - (top + height);
      const spaceAbove = top;
      const spaceRight = vw - (left + width);
      const spaceLeft = left;

      let chosen: ResolvedPlacement = pref;
      if (pref === "bottom" && spaceBelow < popH + gap) {
        chosen = spaceAbove >= popH + gap ? "top" : spaceRight >= popW + gap ? "right" : "center";
      } else if (pref === "top" && spaceAbove < popH + gap) {
        chosen = spaceBelow >= popH + gap ? "bottom" : "center";
      } else if (pref === "right" && spaceRight < popW + gap) {
        chosen = spaceLeft >= popW + gap ? "left" : spaceBelow >= popH + gap ? "bottom" : "center";
      } else if (pref === "left" && spaceLeft < popW + gap) {
        chosen = spaceRight >= popW + gap ? "right" : spaceBelow >= popH + gap ? "bottom" : "center";
      }

      let popTop = Math.max(12, (vh - popH) / 2);
      let popLeft = Math.max(12, (vw - popW) / 2);

      if (chosen === "bottom") {
        popTop = Math.min(vh - popH - 12, top + height + gap);
        popLeft = Math.max(12, Math.min(vw - popW - 12, left + width / 2 - popW / 2));
      } else if (chosen === "top") {
        popTop = Math.max(12, top - popH - gap);
        popLeft = Math.max(12, Math.min(vw - popW - 12, left + width / 2 - popW / 2));
      } else if (chosen === "right") {
        popTop = Math.max(12, Math.min(vh - popH - 12, top + height / 2 - popH / 2));
        popLeft = Math.min(vw - popW - 12, left + width + gap);
      } else if (chosen === "left") {
        popTop = Math.max(12, Math.min(vh - popH - 12, top + height / 2 - popH / 2));
        popLeft = Math.max(12, left - popW - gap);
      }

      setPlacement(chosen);
      popEl.style.setProperty("--ovpt-tour-pop-top", `${Math.round(popTop)}px`);
      popEl.style.setProperty("--ovpt-tour-pop-left", `${Math.round(popLeft)}px`);
    }
  }, [isOpen, currentStep]);

  // Scroll target into view and observe geometry changes
  useLayoutEffect(() => {
    if (!isOpen || !currentStep) return;
    const targetEl = getVisibleTarget(currentStep.target, currentStep.mobileFallbackTarget);
    if (targetEl && typeof targetEl.scrollIntoView === "function") {
      const reduced =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      targetEl.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "center",
        inline: "nearest",
      });
    }
    updatePosition();

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => updatePosition()) : null;
    if (ro) {
      if (targetEl) ro.observe(targetEl);
      if (popoverRef.current) ro.observe(popoverRef.current);
    }
    window.addEventListener("resize", updatePosition, { passive: true });
    window.addEventListener("scroll", updatePosition, { passive: true, capture: true });

    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [isOpen, currentStep, resolvedIndex, currentRoute, updatePosition]);

  // Keyboard shortcuts (Esc, ArrowLeft, ArrowRight)
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        skipTour();
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "ArrowRight") {
        e.preventDefault();
        goNext();
      } else if (e.key === "ArrowLeft" && !isFirst) {
        e.preventDefault();
        goPrev();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, isFirst, goNext, goPrev, skipTour]);

  // Reactive triggers: click on target or selector appearance
  useEffect(() => {
    if (!isOpen || !currentStep?.reactiveTrigger) return;
    const trigger = currentStep.reactiveTrigger;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let triggered = false;

    const advanceWithFeedback = () => {
      if (triggered) return;
      triggered = true;
      setReactiveDone(true);
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        goNext();
      }, 220);
    };

    if (trigger.type === "click") {
      const sel = trigger.selector ?? currentStep.target;
      if (!sel) return;
      const onDocClick = (e: MouseEvent) => {
        const node = e.target as Element | null;
        if (!node) return;
        if (popoverRef.current?.contains(node)) return;
        if (typeof node.closest === "function" && node.closest(sel)) {
          advanceWithFeedback();
        }
      };
      document.addEventListener("click", onDocClick, true);
      return () => {
        document.removeEventListener("click", onDocClick, true);
        if (timer !== undefined) clearTimeout(timer);
      };
    }

    if (trigger.type === "selector" && typeof MutationObserver !== "undefined") {
      const check = () => {
        if (document.querySelector(trigger.selector)) {
          advanceWithFeedback();
          return true;
        }
        return false;
      };
      if (check()) return () => { if (timer !== undefined) clearTimeout(timer); };
      const mo = new MutationObserver(() => {
        if (check()) mo.disconnect();
      });
      mo.observe(document.body, { childList: true, subtree: true });
      return () => {
        mo.disconnect();
        if (timer !== undefined) clearTimeout(timer);
      };
    }

    return undefined;
  }, [isOpen, currentStep, goNext]);

  // Reactive trigger: route change
  const initialRouteRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!isOpen) {
      initialRouteRef.current = undefined;
      return;
    }
    initialRouteRef.current = currentRoute;
  }, [isOpen, resolvedIndex]);

  useEffect(() => {
    if (!isOpen || !currentStep?.reactiveTrigger || currentStep.reactiveTrigger.type !== "route") return;
    if (!currentRoute || currentRoute === initialRouteRef.current) return;
    const match = currentStep.reactiveTrigger.match;
    const matched = typeof match === "string" ? currentRoute.includes(match) : match.test(currentRoute);
    if (matched) {
      setReactiveDone(true);
      const timer = setTimeout(() => goNext(), 220);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [isOpen, currentStep, currentRoute, goNext]);

  if (!isOpen || !currentStep || typeof document === "undefined") return null;

  const content = (
    <div className="ovpt-tour-layer" data-testid="ovpt-guided-tour">
      {!hasTarget && <div className="ovpt-tour-backdrop" aria-hidden="true" />}
      {hasTarget && (
        <div
          ref={spotlightRef}
          className="ovpt-tour-spotlight"
          data-testid="ovpt-tour-spotlight"
          aria-hidden="true"
        />
      )}
      <div
        ref={popoverRef}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        className={`ovpt-tour-popover ovpt-tour-placement-${placement}`}
        data-testid="ovpt-tour-popover"
        data-step-id={currentStep.id}
      >
        <div className="ovpt-tour-header">
          <span className="ovpt-tour-step-badge" data-testid="ovpt-tour-step-badge">
            {t("tour.stepCounter", { current: resolvedIndex + 1, total: activeSteps.length })}
          </span>
          <button
            type="button"
            className="ovpt-tour-close"
            onClick={skipTour}
            aria-label={t("tour.close")}
            data-testid="ovpt-tour-close"
          >
            ×
          </button>
        </div>

        <h2 id={titleId} className="ovpt-tour-title" data-testid="ovpt-tour-title">
          {t(currentStep.titleKey)}
        </h2>
        <p id={bodyId} className="ovpt-tour-body" data-testid="ovpt-tour-body">
          {t(currentStep.bodyKey)}
        </p>

        {currentStep.hintKey && (
          <p
            className={`ovpt-tour-hint${reactiveDone ? " is-done" : ""}`}
            aria-live="polite"
            data-testid="ovpt-tour-hint"
          >
            {reactiveDone ? t("tour.actionDetected") : t(currentStep.hintKey)}
          </p>
        )}

        <div className="ovpt-tour-footer">
          <button
            type="button"
            className="ovpt-tour-btn ovpt-tour-btn-ghost"
            onClick={skipTour}
            data-testid="ovpt-tour-skip"
          >
            {t("tour.skip")}
          </button>
          <div className="ovpt-tour-nav">
            {!isFirst && (
              <button
                type="button"
                className="ovpt-tour-btn ovpt-tour-btn-secondary"
                onClick={goPrev}
                data-testid="ovpt-tour-prev"
              >
                {t("tour.previous")}
              </button>
            )}
            <button
              type="button"
              className="ovpt-tour-btn ovpt-tour-btn-primary"
              onClick={goNext}
              data-testid="ovpt-tour-next"
            >
              {isLast ? t("tour.finish") : t("tour.next")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
