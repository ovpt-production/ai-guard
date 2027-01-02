import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  Cpu,
  Gauge,
  GlobeLock,
  Layers,
  Play,
  ShieldCheck,
  Users,
} from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanApiError, HumanSuperseded } from "../human-api.ts";
import type { HumanContext } from "../human-model.ts";
import { adminDestinationState, can } from "../access-model.ts";
import { type HumanSummary, type SummaryUnavailable, type SummaryWindow } from "../summary-model.ts";
import type { JournalTrends, TrendWindow } from "../journal-trends-model.ts";
import { isTelemetrySectionObserved, type GuardTelemetry, type GuardTelemetryWindow } from "../guard-telemetry-model.ts";
import {
  formatCount,
  formatGibSeconds,
  formatGroupedInteger,
  formatLatencyThresholdValue,
  formatPerSecond,
  formatVcpuSecondsExact,
  humanAttentionKind,
  humanBrokerState,
  humanRuntimeLabel,
  humanTenantName,
  humanWorkerState,
} from "../human-display.ts";
import type { AttentionTarget } from "./SupervisionView.tsx";
import { overviewVerdicts } from "../overview-verdicts.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card, CardHeader, KpiCard } from "../ui/Card.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { KpiGridSkeleton, Skeleton } from "../ui/Skeleton.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { TechDetailsButton } from "../ui/TechDetailsDrawer.tsx";
import { RadixSelect } from "../ui/RadixPrimitives.tsx";
import { VerdictDistributionChart } from "../components/charts/VerdictDistributionChart.tsx";
import { ActivityLatencyChart, type ActivityLatencyPoint } from "../components/charts/ActivityLatencyChart.tsx";
import { QuotaGaugeChart } from "../components/charts/QuotaGaugeChart.tsx";
import { EgressKillSwitchPanel } from "../components/charts/EgressKillSwitchPanel.tsx";
import { OnboardingGuide, type OnboardingEgressPolicyStatus } from "../components/OnboardingGuide.tsx";
import { readOverviewPref, writeOverviewPref } from "../router.ts";
import { cn } from "../ui/cn.ts";
import { formatNumberForLocale, getLocaleDefinition, pickLocalizedValue, translateMessage } from "../i18n/locales/index.ts";

export type OverviewPeriod = "1h" | "24h" | "7d" | "30d";

const OVERVIEW_LOAD_TIMEOUT_MS = 12_000;
const OVERVIEW_TIMEOUT_SENTINEL = Symbol("overview_timeout");

const ACTIVE_REGISTRY_WORKER_STATES = [
  "reserved",
  "preparing",
  "created",
  "start_issued",
  "running",
  "stopping",
] as const;

function joinLocalizedList(items: readonly string[], locale: "fr" | "en"): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) {
    return translateMessage(locale, "OverviewView.and_f20f04", { v0: items[0] ?? "", v1: items[1] ?? "" });
  }
  const head = items.slice(0, -1).join(", ");
  const tail = items[items.length - 1] ?? "";
  return translateMessage(locale, "OverviewView.and_6721b6", { v0: head, v1: tail });
}

const PERIOD_TO_SUMMARY: Record<OverviewPeriod, SummaryWindow> = {
  "1h": "24h",
  "24h": "24h",
  "7d": "7d",
  "30d": "30d",
};

const PERIOD_TO_TREND: Record<OverviewPeriod, TrendWindow> = {
  "1h": "1h",
  "24h": "24h",
  "7d": "7d",
  "30d": "7d",
};

const PERIOD_TO_GUARD: Record<OverviewPeriod, GuardTelemetryWindow> = {
  "1h": "1h",
  "24h": "24h",
  "7d": "7d",
  "30d": "7d",
};

function formatBucketTick(iso: string, period: OverviewPeriod | TrendWindow, locale: "fr" | "en"): string {
  const d = new Date(iso);
  if (period === "7d" || period === "30d") {
    return new Intl.DateTimeFormat(getLocaleDefinition(locale).intlTag, {
      day: "2-digit",
      month: "short",
      timeZone: "UTC",
    }).format(d);
  }
  return new Intl.DateTimeFormat(getLocaleDefinition(locale).intlTag, {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  }).format(d);
}

function readPeriodFromUrl(contextId?: string): OverviewPeriod {
  if (typeof window !== "undefined" && window.location?.protocol !== "about:") {
    const raw = new URLSearchParams(window.location.search ?? "").get("period");
    if (raw === "1h" || raw === "24h" || raw === "7d" || raw === "30d") return raw;
  }
  if (contextId) {
    const saved = readOverviewPref(`aiguard.overview.period.${contextId}`);
    if (saved === "1h" || saved === "24h" || saved === "7d" || saved === "30d") return saved;
  }
  return "24h";
}

function readCadencePreference(contextId: string): number {
  const saved = readOverviewPref(`aiguard.overview.cadence.${contextId}`);
  if (saved === "0" || saved === "30000" || saved === "120000") return Number(saved);
  return 120000;
}

function writePeriodToUrl(period: OverviewPeriod, contextId?: string): void {
  if (contextId) {
    writeOverviewPref(`aiguard.overview.period.${contextId}`, period);
  }
  if (typeof window === "undefined" || window.location?.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search ?? "");
    if (period !== "24h") params.set("period", period);
    else params.delete("period");
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

function navigateSpa(targetPath: string): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    window.history.pushState({}, "", targetPath);
    window.dispatchEvent(new PopStateEvent("popstate"));
  } catch {
    // Ignore
  }
}

export function OverviewView({
  api,
  context,
  refreshSignal,
  versionsMatched = false,
  hasSimulatedAction = false,
  hasOpenedWorkspaceOrSession = false,
  onboardingDismissed = false,
  hideBudgetBanner = false,
  loadTimeoutMs = OVERVIEW_LOAD_TIMEOUT_MS,
  onDismissOnboarding,
  onOpenSimulator,
  onOpenHealth,
  onOpenEgressWizard,
  onOpenEmergencyContain,
  onStartTour,
  onNavigate,
  onAccessDoubt,
  onPendingApprovalsCount,
  onPendingApprovalsState,
  onBudgetRecovered,
}: {
  api: HumanApiClient;
  context: HumanContext;
  refreshSignal: number;
  versionsMatched?: boolean;
  hasSimulatedAction?: boolean;
  hasOpenedWorkspaceOrSession?: boolean;
  onboardingDismissed?: boolean;
  hideBudgetBanner?: boolean;
  loadTimeoutMs?: number;
  onDismissOnboarding?: () => void;
  onOpenSimulator?: () => void;
  onOpenHealth?: () => void;
  onOpenEgressWizard?: () => void;
  onOpenEmergencyContain?: () => void;
  onStartTour?: () => void;
  onNavigate: (view: string, target?: AttentionTarget) => void;
  onAccessDoubt: () => void;
  onPendingApprovalsCount?: (count: number | null) => void;
  onPendingApprovalsState?: (state: { count: number | null; malformedCount: number; error?: boolean }) => void;
  onBudgetRecovered?: () => void;
}) {
  const { t, locale } = useI18n();
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const [telemetryUnavailable, setTelemetryUnavailable] = useState(false);
  const [period, setPeriodState] = useState<OverviewPeriod>(() => readPeriodFromUrl(context.id));
  const setPeriod = useCallback(
    (next: OverviewPeriod) => {
      setPeriodState(next);
      writePeriodToUrl(next, context.id);
    },
    [context.id],
  );
  const [cadenceMs, setCadenceMsState] = useState<number>(() => readCadencePreference(context.id));
  const setCadenceMs = useCallback(
    (next: number) => {
      setCadenceMsState(next);
      writeOverviewPref(`aiguard.overview.cadence.${context.id}`, String(next));
    },
    [context.id],
  );
  const [summary, setSummary] = useState<HumanSummary | null>(null);
  const [trends, setTrends] = useState<JournalTrends | null>(null);
  const [telemetry, setTelemetry] = useState<GuardTelemetry | null>(null);
  const [egressPolicyStatus, setEgressPolicyStatus] = useState<OnboardingEgressPolicyStatus>("unknown");
  const [showAllFacts, setShowAllFacts] = useState(false);
  const [showFleetGroups, setShowFleetGroups] = useState(false);
  const [freshnessExpanded, setFreshnessExpanded] = useState(false);
  const [pendingCount, setPendingCount] = useState<number | null>(null);
  const [pendingMalformedCount, setPendingMalformedCount] = useState<number>(0);
  const [loading, setLoading] = useState(true);
  const [operatorRetrying, setOperatorRetrying] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [transientServiceUnavailable, setTransientServiceUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const policiesAbortRef = useRef<AbortController | null>(null);
  const reading = useRef(false);
  const hasLoadedRef = useRef(false);
  const lastGoodSummaryRef = useRef<HumanSummary | null>(null);
  const onAccessDoubtRef = useRef(onAccessDoubt);
  onAccessDoubtRef.current = onAccessDoubt;
  const onBudgetRecoveredRef = useRef(onBudgetRecovered);
  onBudgetRecoveredRef.current = onBudgetRecovered;
  const onPendingApprovalsCountRef = useRef(onPendingApprovalsCount);
  onPendingApprovalsCountRef.current = onPendingApprovalsCount;
  const onPendingApprovalsStateRef = useRef(onPendingApprovalsState);
  onPendingApprovalsStateRef.current = onPendingApprovalsState;

  const canSummary = can(context, "summary_read");
  const canTrends = can(context, "journal_trends_read");
  const canApprovals = can(context, "launch_approve");
  const canJournal = can(context, "events_read_metadata");
  const canSupervision = can(context, "brokers_read") || can(context, "workers_read");
  const canMemberships = adminDestinationState(context, "memberships") === "view";
  const canEgressRead = can(context, "egress_policies_read");
  const isAdmin = context.mode === "administration";

  useEffect(() => {
    hasLoadedRef.current = false;
    lastGoodSummaryRef.current = null;
    setTimedOut(false);
    setTransientServiceUnavailable(false);
    setFreshnessExpanded(false);
  }, [context.id]);

  // AUI-1699: Sync period on browser Back/Forward when URL ?period= changes.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onPopState = () => {
      const fromUrl = readPeriodFromUrl(context.id);
      setPeriodState(fromUrl);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [context.id]);

  const applySecondaryResponses = useCallback(
    (
      trendsRes: PromiseSettledResult<JournalTrends | null>,
      telemetryRes: PromiseSettledResult<GuardTelemetry | null>,
      approvalsRes: PromiseSettledResult<Awaited<ReturnType<HumanApiClient["pendingApprovals"]>> | null>,
      applyApprovals = true,
    ) => {
      if (trendsRes.status === "fulfilled") {
        setTrends(trendsRes.value);
      } else if (!(trendsRes.reason instanceof HumanSuperseded)) {
        setTrends(null);
      }

      if (telemetryRes.status === "fulfilled") {
        setTelemetryUnavailable(false);
        setTelemetry(telemetryRes.value);
      } else if (!(telemetryRes.reason instanceof HumanSuperseded)) {
        setTelemetryUnavailable(true);
        setTelemetry(null);
      }

      if (!applyApprovals) return;
      if (approvalsRes.status === "fulfilled") {
        if (approvalsRes.value) {
          const pending = approvalsRes.value.items.filter((i) => i.status === "pending").length;
          const malformed = approvalsRes.value.malformed_count ?? 0;
          setPendingCount(pending);
          setPendingMalformedCount(malformed);
          onPendingApprovalsCountRef.current?.(pending);
          onPendingApprovalsStateRef.current?.({ count: pending, malformedCount: malformed });
        } else {
          setPendingCount(null);
          setPendingMalformedCount(0);
          if (canApprovals) {
            onPendingApprovalsCountRef.current?.(null);
            onPendingApprovalsStateRef.current?.({ count: null, malformedCount: 0, error: true });
          }
        }
      } else if (!(approvalsRes.reason instanceof HumanSuperseded)) {
        setPendingCount(null);
        setPendingMalformedCount(0);
        if (canApprovals) {
          onPendingApprovalsCountRef.current?.(null);
          onPendingApprovalsStateRef.current?.({ count: null, malformedCount: 0, error: true });
        }
      }
    },
    [canApprovals],
  );

  // AUI-4429: Keep onboarding egress-policy lookup strictly independent from general overview reads
  // so dismissing the onboarding guide NEVER cancels or re-fetches summary/trends/telemetry/approvals.
  useEffect(() => {
    if (onboardingDismissed || !canEgressRead || typeof api.egressPolicies !== "function") {
      policiesAbortRef.current?.abort();
      policiesAbortRef.current = null;
      return;
    }
    policiesAbortRef.current?.abort();
    const controller = new AbortController();
    policiesAbortRef.current = controller;
    void api
      .egressPolicies(controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        const hasActivePolicy = res.items.some((item) => item.status === "active");
        setEgressPolicyStatus(hasActivePolicy ? "configured" : "none");
      })
      .catch((err) => {
        if (controller.signal.aborted || err instanceof HumanSuperseded) return;
        setEgressPolicyStatus("unknown");
      });
    return () => controller.abort();
  }, [api, canEgressRead, context.id, onboardingDismissed, refreshSignal]);

  const isServiceUnavailableError = (cause: unknown): boolean => {
    if (cause instanceof HumanApiError && cause.status === 503) return true;
    if (typeof cause === "object" && cause !== null && "status" in cause && (cause as { status?: unknown }).status === 503) {
      return true;
    }
    return cause instanceof Error && /\b503\b/.test(cause.message);
  };

  const loadData = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    reading.current = true;
    setOperatorRetrying(false);
    if (!hasLoadedRef.current) {
      setError(null);
      setTimedOut(false);
      setTransientServiceUnavailable(false);
      setLoading(true);
    }

    // R2-VIS-B-002: Enforce 12s timeout combined with view AbortController so /overview never locks on skeletons.
    let didTimeout = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const clearLoadTimeout = () => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
    };
    const timeoutPromise = new Promise<typeof OVERVIEW_TIMEOUT_SENTINEL>((resolve) => {
      timeoutHandle = setTimeout(() => {
        didTimeout = true;
        controller.abort(new DOMException("Overview load timed out", "TimeoutError"));
        resolve(OVERVIEW_TIMEOUT_SENTINEL);
      }, loadTimeoutMs);
    });
    controller.signal.addEventListener("abort", clearLoadTimeout, { once: true });

    // Parallel fetches — eliminates request waterfalls (react-best-practices: async-parallel)
    const batchPromise = Promise.allSettled([
      canSummary ? api.summary(PERIOD_TO_SUMMARY[period], controller.signal) : Promise.resolve(null),
      canTrends ? api.journalTrends(PERIOD_TO_TREND[period], controller.signal) : Promise.resolve(null),
      canSummary ? api.guardTelemetry(PERIOD_TO_GUARD[period], controller.signal) : Promise.resolve(null),
      canApprovals ? api.pendingApprovals(controller.signal) : Promise.resolve(null),
    ]);

    const raceResult = await Promise.race([batchPromise, timeoutPromise]);
    clearLoadTimeout();

    if (raceResult === OVERVIEW_TIMEOUT_SENTINEL || didTimeout) {
      if (abortRef.current !== controller) return;
      reading.current = false;
      setTimedOut(true);
      setTransientServiceUnavailable(false);
      setError(
        translateMessage(localeRef.current, "OverviewView.overview_loading_exceeded_th_29c87a"),
      );
      if (lastGoodSummaryRef.current) {
        setSummary(lastGoodSummaryRef.current);
      }
      setLoading(false);
      return;
    }

    if (controller.signal.aborted) return;
    reading.current = false;

    const [summaryRes, trendsRes, telemetryRes, approvalsRes] = raceResult;

    if (summaryRes.status === "fulfilled") {
      setError(null);
      setTimedOut(false);
      setTransientServiceUnavailable(false);
      setSummary(summaryRes.value);
      if (summaryRes.value) {
        hasLoadedRef.current = true;
        lastGoodSummaryRef.current = summaryRes.value;
      }
    } else if (summaryRes.reason instanceof HumanSuperseded) {
      // Never remain trapped on skeletons when an earlier request is superseded without a loaded snapshot.
      if (!lastGoodSummaryRef.current && abortRef.current === controller) {
        setError(t("unavailable"));
      }
    } else {
      if (summaryRes.reason instanceof HumanApiError && summaryRes.reason.status === 403) {
        hasLoadedRef.current = false;
        lastGoodSummaryRef.current = null;
        setSummary(null);
        setTrends(null);
        setTelemetry(null);
        setPendingCount(null);
        setPendingMalformedCount(0);
        setTimedOut(false);
        setTransientServiceUnavailable(false);
        if (canApprovals) {
          onPendingApprovalsCountRef.current?.(null);
          onPendingApprovalsStateRef.current?.({ count: null, malformedCount: 0, error: true });
        }
        onAccessDoubtRef.current();
        setLoading(false);
        return;
      }
      const is503 = isServiceUnavailableError(summaryRes.reason);
      const isTimeoutErr = summaryRes.reason instanceof DOMException && summaryRes.reason.name === "TimeoutError";
      setTimedOut(isTimeoutErr);
      setTransientServiceUnavailable(is503);
      if (lastGoodSummaryRef.current) {
        setSummary(lastGoodSummaryRef.current);
      }
      setError((summaryRes.reason instanceof Error && summaryRes.reason.message.trim()) || t("unavailable"));
    }

    applySecondaryResponses(trendsRes, telemetryRes, approvalsRes);
    setLoading(false);
  }, [
    api,
    applySecondaryResponses,
    canApprovals,
    canSummary,
    canTrends,
    loadTimeoutMs,
    period,
    t,
  ]);

  // AUI-1723 / R2-VIS-B-002: Operator recovery / manual retry authorizes ONE single probe read first
  // (with 12s timeout guard) before refreshing secondary sources.
  const handleOperatorRetry = useCallback(async () => {
    if (operatorRetrying || reading.current) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    reading.current = true;
    setOperatorRetrying(true);
    if (!lastGoodSummaryRef.current) {
      setError(null);
      setTimedOut(false);
      setTransientServiceUnavailable(false);
      setLoading(true);
    }
    api.allowReadAfterOperatorAction?.();

    let didTimeout = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const clearRetryTimeout = () => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
    };
    const timeoutPromise = new Promise<typeof OVERVIEW_TIMEOUT_SENTINEL>((resolve) => {
      timeoutHandle = setTimeout(() => {
        didTimeout = true;
        controller.abort(new DOMException("Overview load timed out", "TimeoutError"));
        resolve(OVERVIEW_TIMEOUT_SENTINEL);
      }, loadTimeoutMs);
    });
    controller.signal.addEventListener("abort", clearRetryTimeout, { once: true });

    try {
      const probePromise = (async () => {
        if (canSummary) {
          const probeSummary = await api.summary(PERIOD_TO_SUMMARY[period], controller.signal);
          if (controller.signal.aborted) return;
          setError(null);
          setTimedOut(false);
          setTransientServiceUnavailable(false);
          setSummary(probeSummary);
          if (probeSummary) {
            hasLoadedRef.current = true;
            lastGoodSummaryRef.current = probeSummary;
          }
        } else if (canTrends) {
          const probeTrends = await api.journalTrends(PERIOD_TO_TREND[period], controller.signal);
          if (controller.signal.aborted) return;
          setError(null);
          setTimedOut(false);
          setTransientServiceUnavailable(false);
          setTrends(probeTrends);
        } else if (canApprovals) {
          const probeApprovals = await api.pendingApprovals(controller.signal);
          if (controller.signal.aborted) return;
          setError(null);
          setTimedOut(false);
          setTransientServiceUnavailable(false);
          const pending = probeApprovals.items.filter((i) => i.status === "pending").length;
          const malformed = probeApprovals.malformed_count ?? 0;
          setPendingCount(pending);
          setPendingMalformedCount(malformed);
          onPendingApprovalsCountRef.current?.(pending);
          onPendingApprovalsStateRef.current?.({ count: pending, malformedCount: malformed });
        }
      })();
      const probeResult = await Promise.race([probePromise, timeoutPromise]);
      if (probeResult === OVERVIEW_TIMEOUT_SENTINEL || didTimeout) {
        clearRetryTimeout();
        if (abortRef.current !== controller) return;
        reading.current = false;
        setOperatorRetrying(false);
        setTimedOut(true);
        setError(
          translateMessage(localeRef.current, "OverviewView.overview_loading_exceeded_th_29c87a"),
        );
        if (lastGoodSummaryRef.current) setSummary(lastGoodSummaryRef.current);
        setLoading(false);
        return;
      }
      if (controller.signal.aborted) return;
      onBudgetRecoveredRef.current?.();
    } catch (err) {
      clearRetryTimeout();
      if (controller.signal.aborted && !didTimeout) return;
      reading.current = false;
      setOperatorRetrying(false);
      if (!(err instanceof HumanSuperseded)) {
        if (err instanceof HumanApiError && err.status === 403) {
          lastGoodSummaryRef.current = null;
          onAccessDoubtRef.current();
        } else {
          setTimedOut(didTimeout || (err instanceof DOMException && err.name === "TimeoutError"));
          setTransientServiceUnavailable(isServiceUnavailableError(err));
          if (lastGoodSummaryRef.current) setSummary(lastGoodSummaryRef.current);
          setError((err instanceof Error && err.message.trim()) || t("unavailable"));
        }
      }
      setLoading(false);
      return;
    }

    const secondaryResult = await Promise.race([
      Promise.allSettled([
        canTrends && canSummary ? api.journalTrends(PERIOD_TO_TREND[period], controller.signal) : Promise.resolve(null),
        canSummary ? api.guardTelemetry(PERIOD_TO_GUARD[period], controller.signal) : Promise.resolve(null),
        canApprovals && (canSummary || canTrends) ? api.pendingApprovals(controller.signal) : Promise.resolve(null),
      ]),
      timeoutPromise,
    ]);
    clearRetryTimeout();
    if (secondaryResult === OVERVIEW_TIMEOUT_SENTINEL || didTimeout) {
      if (abortRef.current !== controller) return;
      reading.current = false;
      if (canSummary) {
        setTelemetryUnavailable(true);
        setTelemetry(null);
      }
      if (canTrends && canSummary) {
        setTrends(null);
      }
      setOperatorRetrying(false);
      setLoading(false);
      return;
    }
    if (controller.signal.aborted) return;
    reading.current = false;
    const [trendsRes, telemetryRes, approvalsRes] = secondaryResult;
    applySecondaryResponses(trendsRes, telemetryRes, approvalsRes, canApprovals && (canSummary || canTrends));
    setOperatorRetrying(false);
    setLoading(false);
  }, [
    api,
    applySecondaryResponses,
    canApprovals,
    canSummary,
    canTrends,
    loadTimeoutMs,
    operatorRetrying,
    period,
    t,
  ]);

  useEffect(() => {
    void loadData();
    return () => {
      const prev = abortRef.current;
      abortRef.current = null;
      prev?.abort();
    };
  }, [context.id, loadData, refreshSignal]);

  const latestLoad = useRef(loadData);
  useEffect(() => {
    latestLoad.current = loadData;
  }, [loadData]);

  useEffect(() => {
    if (cadenceMs <= 0 || api.readBudgetStopped) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && !reading.current) void latestLoad.current();
    }, cadenceMs);
    return () => clearInterval(timer);
  }, [cadenceMs, api.readBudgetStopped, context.id, period]);

  const verdictsObserved = isTelemetrySectionObserved(telemetry, "verdicts");
  const egressObserved = isTelemetrySectionObserved(telemetry, "egress");
  const egressGrantsObserved = egressObserved && isTelemetrySectionObserved(telemetry, "egress_grants");
  const killSwitchesObserved = isTelemetrySectionObserved(telemetry, "kill_switches");
  const egressOrKillSwitchesObserved = Boolean(telemetry && (egressObserved || killSwitchesObserved));
  const verdictsFromTelemetry = Boolean(telemetry && telemetry.window === period && verdictsObserved);
  // R2-V1-AUI-1691: Surface verdictsTruncated whenever the rendered telemetry verdicts series is capped,
  // including when a 30d selection renders the 7d telemetry window.
  const verdictsTruncated = Boolean(telemetry && verdictsObserved && telemetry.coverage?.verdicts?.truncated);
  const verdictDistributionTruncated = Boolean(verdictsFromTelemetry && verdictsTruncated);
  const verdictsSampleLimit = telemetry?.coverage?.verdicts?.sample_limit ?? 4096;
  const egressDecisionsTruncated = Boolean(egressObserved && telemetry?.coverage?.egress?.truncated);
  const egressDecisionsSampleLimit = telemetry?.coverage?.egress?.sample_limit ?? 2000;
  const egressGrantsTruncated = Boolean(
    egressGrantsObserved && telemetry?.coverage?.egress_grants?.truncated,
  );
  const egressGrantsSampleLimit = telemetry?.coverage?.egress_grants?.sample_limit ?? 4096;
  const missingTelemetryCategories: string[] = [];
  if (telemetry !== null) {
    if (!verdictsObserved) {
      missingTelemetryCategories.push(
        t("OverviewView.telemetry_decisions_and_late_f012c7"),
      );
    }
    if (!egressObserved) {
      missingTelemetryCategories.push(
        t("OverviewView.network_egress_and_temporary_dc2eb6"),
      );
    } else if (!egressGrantsObserved) {
      missingTelemetryCategories.push(
        t("OverviewView.temporary_network_grants_d07968"),
      );
    }
    if (!killSwitchesObserved) {
      missingTelemetryCategories.push(
        t("OverviewView.emergency_stops_b28fff"),
      );
    }
  }
  const telemetrySectionsUnavailable = missingTelemetryCategories.length > 0;

  const verdictData = overviewVerdicts(period, summary, telemetry);
  const totalVerdicts = verdictData
    ? verdictData.allow + verdictData.deny + verdictData.requireApproval + (verdictData.review ?? 0)
    : null;
  const verdictSource =
    verdictsFromTelemetry ? t("verdictSourceTelemetry") : t("navJournal");

  const activityTelemetry =
    telemetry && verdictsObserved && telemetry.buckets.length ? telemetry : null;
  const activityWindow = activityTelemetry?.window ?? trends?.window;
  const activitySubtitle = !activityTelemetry
    ? t("activityOnlySub")
    : activityTelemetry.buckets.some((b) => b.p50_ms != null || b.p95_ms != null)
      ? t("activityLatencySub")
      : t("OverviewView.no_latency_measurements_in_t_5c0be8");
  const windowLabel = (win: string) => win.replace("d", t("unit.daySuffix"));

  // Build trend points for Recharts ComposedChart
  const activityPoints = useMemo<ActivityLatencyPoint[]>(() => {
    const tag = getLocaleDefinition(locale).intlTag;
    const formatBucketRange = (startIso: string, endIso: string): string => {
      const start = new Date(startIso);
      const end = new Date(endIso);
      const sameUtcDay =
        start.getUTCFullYear() === end.getUTCFullYear() &&
        start.getUTCMonth() === end.getUTCMonth() &&
        start.getUTCDate() === end.getUTCDate();
      const hasSubSecond = start.getUTCMilliseconds() !== 0 || end.getUTCMilliseconds() !== 0;
      const hasSeconds = start.getUTCSeconds() !== 0 || end.getUTCSeconds() !== 0 || hasSubSecond;
      if (sameUtcDay && !hasSeconds) {
        const dayFmt = new Intl.DateTimeFormat(tag, {
          timeZone: "UTC",
          year: "numeric",
          month: "short",
          day: "2-digit",
        });
        const hmFmt = new Intl.DateTimeFormat(tag, {
          timeZone: "UTC",
          hour: "2-digit",
          minute: "2-digit",
        });
        return `${dayFmt.format(start)} · ${hmFmt.format(start)} – ${hmFmt.format(end)} UTC`;
      }
      const detail = new Intl.DateTimeFormat(tag, {
        timeZone: "UTC",
        year: "numeric",
        month: "short",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        ...(hasSubSecond ? { fractionalSecondDigits: 3 } : {}),
      });
      return `${detail.format(start)} – ${detail.format(end)} UTC`;
    };
    if (activityTelemetry) {
      return activityTelemetry.buckets.map((b) => ({
        label: formatBucketTick(b.start_at, activityWindow ?? period, locale),
        rangeLabel: formatBucketRange(b.start_at, b.end_at),
        allow: b.allow,
        deny: b.deny,
        review: b.require_approval,
        p50Ms: b.p50_ms,
        p95Ms: b.p95_ms,
      }));
    }
    if (trends && trends.buckets.length > 0) {
      return trends.buckets.map((b) => ({
        label: formatBucketTick(b.start_at, activityWindow ?? period, locale),
        rangeLabel: formatBucketRange(b.start_at, b.end_at),
        allow: b.counts?.allow ?? 0,
        deny: b.counts?.deny ?? 0,
        review: b.counts?.review ?? 0,
        unspecified: b.counts?.unspecified ?? 0,
        indeterminate: b.counts === null,
      }));
    }
    return [];
  }, [activityTelemetry, activityWindow, locale, period, trends]);

  // Authorized summary sections only — zero gray "Non accordé" overload!
  const workersSec = summary?.sections.workers.status === "ready" ? summary.sections.workers.data : null;
  const brokersSec = summary?.sections.brokers.status === "ready" ? summary.sections.brokers.data : null;
  const usage = summary?.period.window === period ? summary.sections.usage : undefined;
  const quotaSec = summary?.sections.quota.status === "ready" ? summary.sections.quota.data : null;
  const measuredScope = telemetry?.buckets.reduce((n, b) => n + b.count, 0) ?? 0;
  const latencyCoverage =
    telemetry && telemetry.latency_ms.samples > 0 && telemetry.latency_ms.samples < measuredScope
      ? `${telemetry.latency_ms.samples}/${measuredScope}${t("OverviewView.measured_durations_79a07e")}`
      : null;
  const resourcesSec = summary?.sections.resources.status === "ready" ? summary.sections.resources.data : null;
  const membershipsSec = summary?.sections.memberships.status === "ready" ? summary.sections.memberships.data : null;
  const attentionSec = summary?.sections.attention.status === "ready" ? summary.sections.attention.data : null;

  // AUI-1698: Distinguish unavailable sections (with reason + retry) from not_granted (stay hidden).
  const unavailableSections = useMemo(() => {
    if (!summary) return [] as { key: string; label: string; code: SummaryUnavailable }[];
    const entries: { key: keyof HumanSummary["sections"]; labelFr: string; labelEn: string }[] = [
      { key: "decisions", labelFr: "Décisions du journal", labelEn: "Journal decisions" },
      { key: "workers", labelFr: "Agents d’exécution", labelEn: "Workers" },
      { key: "brokers", labelFr: "Brokers", labelEn: "Brokers" },
      { key: "quota", labelFr: "Quotas", labelEn: "Quotas" },
      { key: "usage", labelFr: "Usage observé", labelEn: "Observed usage" },
      { key: "resources", labelFr: "Sessions et ressources", labelEn: "Sessions & resources" },
      { key: "memberships", labelFr: "Utilisateurs et droits", labelEn: "Users & roles" },
      { key: "attention", labelFr: "Points d’attention", labelEn: "Attention items" },
    ];
    const out: { key: string; label: string; code: SummaryUnavailable }[] = [];
    for (const entry of entries) {
      const sec = summary.sections[entry.key];
      if (sec.status === "unavailable") {
        out.push({
          key: entry.key,
          label: pickLocalizedValue(locale, { fr: entry.labelFr, en: entry.labelEn }),
          code: sec.code,
        });
      }
    }
    return out;
  }, [locale, summary]);
  // The registry limits the list to its latest items but reports counts for every kind.
  const attentionTotal = attentionSec
    ? Object.values(attentionSec.by_kind).reduce((sum, count) => sum + BigInt(count), 0n)
    : 0n;

  // One subject can account for several facts in this response.
  const subjectNumbers = useMemo(() => {
    const ordinals = new Map<string, number>();
    return attentionSec?.items.map((item) => {
      const key = `${item.subject_kind}:${item.subject_id}`;
      if (!ordinals.has(key)) ordinals.set(key, ordinals.size + 1);
      return ordinals.get(key);
    });
  }, [attentionSec]);

  const totalResources = useMemo(() => {
    if (!resourcesSec) return null;
    return Object.values(resourcesSec.by_kind).reduce((acc, v) => acc + BigInt(v), 0n);
  }, [resourcesSec]);

  const renderWorkerCounts = (states: Readonly<Record<string, string>>, held: string) =>
    [
      ...Object.entries(states).map(([state, n]) => `${humanWorkerState(state, locale)} ${formatGroupedInteger(n, locale)}`),
      `${t("OverviewView.reservations_909d0e")}${formatGroupedInteger(held, locale)}`,
    ].join(" · ");

  const activeWorkersCount = useMemo(() => {
    if (!workersSec) return null;
    return ACTIVE_REGISTRY_WORKER_STATES.reduce(
      (acc, k) => acc + BigInt(workersSec.by_state[k] ?? "0"),
      0n,
    );
  }, [workersSec]);

  const activeBrokersCount = useMemo(() => {
    if (!brokersSec) return null;
    return BigInt(brokersSec.by_state.current ?? "0");
  }, [brokersSec]);

  const hasObservedWorkspaceOrSession = Boolean(
    hasOpenedWorkspaceOrSession ||
      (totalResources !== null && totalResources > 0n) ||
      (activeWorkersCount !== null && activeWorkersCount > 0n) ||
      (workersSec && Object.values(workersSec.by_state).some((v) => BigInt(v) > 0n)),
  );

  const partialSummary =
    !verdictData &&
    summary?.period.window === period &&
    summary.sections.decisions.status === "ready" &&
    !summary.sections.decisions.data.complete
      ? summary.sections.decisions.data
      : null;
  const tenantLabel = humanTenantName(context, locale);
  const cadenceOptions = [
    { value: "30000", label: `${t("autoRefresh")} · ${t("every30s")}` },
    { value: "120000", label: `${t("autoRefresh")} · ${t("every2m")}` },
    { value: "0", label: t("manual") },
  ];
  const cadenceLabel = cadenceOptions.find((item) => item.value === String(cadenceMs))?.label;
  const partialTelemetryDetail = useMemo(() => {
    if (!telemetrySectionsUnavailable) return "";
    const missingList = joinLocalizedList(missingTelemetryCategories, locale);
    const hasJournalDecisionsFallback = !verdictsObserved && verdictData !== null;
    const hasJournalTrendsFallback = !verdictsObserved && Boolean(trends && trends.buckets.length > 0);
    const fallbackNote =
      hasJournalDecisionsFallback && hasJournalTrendsFallback
        ? t("OverviewView.active_fallback_source_the_v_351893")
        : hasJournalDecisionsFallback
          ? t("OverviewView.active_fallback_source_the_v_4d1cb1")
          : hasJournalTrendsFallback
            ? t("OverviewView.active_fallback_source_journ_a7a902")
            : "";
    return t("OverviewView.partial_telemetry_coverage_c_00e5c2", { v0: missingList, v1: fallbackNote });
  }, [locale, missingTelemetryCategories, telemetrySectionsUnavailable, trends, verdictData, verdictsObserved]);

  return (
    <div data-testid="overview-view" className="space-y-6">
      {/* Page Header with merged compact collapsible Freshness + Telemetry pill (R2-VIS-B-009) */}
      <div className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1
                data-view-heading=""
                tabIndex={-1}
                className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
              >
                {isAdmin ? t("overviewAdminTitle") : t("overviewPersonalTitle")}
              </h1>
              <Badge data-testid="overview-badge" tone={isAdmin ? "accent" : "neutral"}>{tenantLabel}</Badge>
              {summary ? (
                <div data-testid="overview-freshness-strip" className="inline-flex items-center">
                  <button
                    type="button"
                    data-testid="overview-freshness-toggle"
                    aria-expanded={freshnessExpanded}
                    onClick={() => setFreshnessExpanded((prev) => !prev)}
                    className="inline-flex flex-wrap items-center gap-1.5 rounded-full border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-2.5 py-1 text-xs text-[var(--ovpt-text-secondary)] hover:border-[var(--ovpt-control-border-hover)] hover:text-[var(--ovpt-text-primary)] cursor-pointer transition-colors"
                  >
                    <Badge data-testid="overview-badge-stale-warning" tone={error || unavailableSections.length > 0 ? "amber" : "emerald"} dot>
                      {error
                        ? t("staleWarning")
                        : unavailableSections.length > 0
                          ? t("OverviewView.partial_snapshot_3a4a5f")
                          : t("snapshotVerified")}
                    </Badge>
                    {telemetrySectionsUnavailable ? (
                      <span className="rounded-full border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--ovpt-warn-ink)]">
                        {t("OverviewView.partial_telemetry_1dcc83")}
                      </span>
                    ) : null}
                    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                      <span className="inline-flex items-center gap-1 text-[var(--ink-muted)]">
                        <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <RelativeTime iso={summary.evaluated_at} />
                      </span>
                      <ChevronDown
                        className={cn("h-3.5 w-3.5 shrink-0 transition-transform", freshnessExpanded && "rotate-180")}
                        aria-hidden="true"
                      />
                    </span>
                  </button>
                </div>
              ) : null}
            </div>
            <p className="mt-1 text-sm text-[var(--ink-secondary)]">
              {isAdmin ? t("overviewAdminSub") : t("overviewPersonalSub")}
            </p>
          </div>

          {/* Single unified toolbar: 1-Click Action Simulator CTA + Period pills + Auto-refresh cadence */}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {!isAdmin ? (
              <Button
                variant="primary"
                size="sm"
                data-testid="overview-open-workspaces-btn"
                onClick={() => navigateSpa("/workspaces")}
              >
                <span>{t("OverviewView.open_my_unleash_workspace_f065be")}</span>
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            ) : null}
            {isAdmin && onOpenSimulator ? (
              <Button
                variant="primary"
                size="sm"
                onClick={onOpenSimulator}
                data-testid="open-action-simulator"
                data-tour="open-action-simulator"
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("simulateActionCta")}</span>
              </Button>
            ) : null}

            <div
              role="group"
              aria-label={t("periodLabel")}
              className="inline-flex rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] p-1 shadow-[var(--shadow-xs)]"
            >
              {(["1h", "24h", "7d", "30d"] as const).map((win) => (
                <button
                  key={win}
                  type="button"
                  aria-pressed={period === win}
                  data-testid={`overview-period-${win}`}
                  onClick={() => {
                    if (period === win) return;
                    setLoading(true);
                    setPeriod(win);
                  }}
                  className={cn(
                    "min-h-[26px] min-w-[32px] rounded-lg px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
                    period === win
                      ? "bg-[var(--primary)] text-[var(--primary-ink)]"
                      : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                  )}
                >
                  {windowLabel(win)}
                </button>
              ))}
            </div>

            <RadixSelect dataTestId="overview-select-refresh-interval"
              value={String(cadenceMs)}
              onValueChange={(v) => setCadenceMs(Number(v))}
              ariaLabel={`${t("OverviewView.refresh_interval_e0e182")} · ${cadenceLabel ?? t("autoRefresh")}`}
              placeholder={t("autoRefresh")}
              className="h-9 text-xs"
              options={cadenceOptions}
            />
          </div>
        </div>

        {/* Collapsible Freshness / Partial Telemetry / Audit Proof Details */}
        {summary ? (
          <div
            hidden={!freshnessExpanded}
            data-testid="overview-freshness-details"
            className={cn(
              "rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-4 py-3 text-xs space-y-2.5",
              !freshnessExpanded && "hidden",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-[var(--ovpt-text-secondary)]">
                <span>
                  {t("OverviewView.last_verified_snapshot_local_bcdeec")}{" "}
                  <RelativeTime iso={summary.evaluated_at} />
                </span>
                {workersSec?.runtime_inventory === "unknown" ? (
                  <>
                    <span aria-hidden="true" className="hidden sm:inline">·</span>
                    <span data-testid="overview-runtime-inventory-unknown">{t("runtimeInventoryUnknown")}</span>
                  </>
                ) : null}
              </div>
              <TechDetailsButton data-testid="overview-btn-tech-details-short"
                label={t("techDetailsShort")}
                entries={[
                  { label: t("ContextsView.tenant_id_b534ed"), value: context.tenant_id },
                  { label: t("ContextsView.organization_scope_f2a22f"), value: context.organization_scope },
                  { label: t("OverviewView.read_receipt_request_id_d7eb32"), value: summary.read_receipt.request_id },
                  { label: t("OverviewView.audit_event_id_3d3526"), value: summary.read_receipt.audit_event_id },
                  { label: t("ContextsView.authorization_version_69e542"), value: summary.authorization_version },
                  ...(telemetry
                    ? [{ label: t("OverviewView.telemetry_receipt_id_d8f84c"), value: telemetry.read_receipt.request_id }]
                    : []),
                ]}
              />
            </div>
            {telemetrySectionsUnavailable ? (
              <p
                role="status"
                data-testid="overview-telemetry-partial"
                className="rounded-lg border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-3.5 py-2 text-xs text-[var(--ovpt-warn-ink)]"
              >
                {partialTelemetryDetail}
              </p>
            ) : null}
            {telemetryUnavailable && !telemetry && trends ? (
              <p data-testid="overview-status-telemetry-unavailable-the" role="status" className="text-xs text-[var(--ovpt-warn-ink)]">
                {t("OverviewView.telemetry_unavailable_the_ch_a3a4c6")}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {api.readBudgetStopped && !hideBudgetBanner ? (
        <div
          role="status"
          data-testid="overview-budget-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-5 py-3 text-xs text-[var(--amber-ink)]"
        >
          <span>{t("budgetStopped")}</span>
          <Button
            variant="secondary"
            size="sm"
            loading={operatorRetrying}
            data-testid="overview-operator-retry-btn"
            onClick={() => void handleOperatorRetry()}
          >
            {t("operatorRetry")}
          </Button>
        </div>
      ) : null}

      {/* R2-VIS-B-002: Discreet stale-snapshot banner when a transient 503/error occurs while last good snapshot is preserved */}
      {(error || timedOut) && summary ? (
        <div
          role="alert"
          data-testid="overview-stale-fallback-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-4 py-2.5 text-xs text-[var(--ovpt-warn-ink)]"
        >
          <span className="flex flex-wrap items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="font-medium">
              {transientServiceUnavailable
                ? t("OverviewView.showing_last_successful_read_24c1b4")
                : t("OverviewView.showing_last_successful_read_b7ee94")}
            </span>
            {error && !transientServiceUnavailable ? (
              <>
                <span aria-hidden="true" className="hidden sm:inline">·</span>
                <span>{error}</span>
              </>
            ) : null}
          </span>
          <Button
            variant="secondary"
            size="sm"
            loading={operatorRetrying}
            data-testid="overview-stale-retry-btn"
            onClick={() => void handleOperatorRetry()}
          >
            {t("retry")}
          </Button>
        </div>
      ) : null}

      {/* R2-VIS-B-002: Explicit Direction 1 fallback card when initial load fails or times out (never trapped on skeletons) */}
      {(error || timedOut) && !summary ? (
        <Card
          data-testid="overview-error-fallback"
          className="border-[var(--ovpt-danger-border)] bg-[var(--ovpt-surface)] p-6"
        >
          <div data-testid="overview-load-timed-out-alert" role="alert" className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-start gap-3 min-w-0">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] text-[var(--ovpt-danger-ink)]">
                <AlertTriangle className="h-5 w-5" aria-hidden="true" />
              </span>
              <div className="space-y-1 min-w-0">
                <h2 className="text-base font-semibold text-[var(--ovpt-text-primary)]">
                  {timedOut
                    ? t("OverviewView.overview_load_timed_out_f5e23f")
                    : t("OverviewView.overview_temporarily_unavail_2e9c00")}
                </h2>
                <p className="text-sm text-[var(--ovpt-text-secondary)]">
                  {error || t("unavailable")}
                </p>
              </div>
            </div>
            <Button
              variant="primary"
              size="sm"
              loading={operatorRetrying}
              data-testid="overview-error-retry-btn"
              onClick={() => void handleOperatorRetry()}
            >
              {t("retry")}
            </Button>
          </div>
        </Card>
      ) : null}

      {/* R2-VIS-B-009: Smart KPI Row placed IMMEDIATELY below the page header for above-the-fold clarity */}
      {loading && !summary && !error && !timedOut ? (
        <KpiGridSkeleton data-testid="overview-loading" count={4} />
      ) : !summary && (error || timedOut) ? null : (
        (() => {
            const numTag = getLocaleDefinition(locale).intlTag;
            const cards: ReactNode[] = [];
            if (verdictData && totalVerdicts !== null) {
              const breakdownParts: string[] = [];
              if (verdictData.allow > 0 || totalVerdicts === 0) {
                breakdownParts.push(
                  formatCount(verdictData.allow, locale, { fr: ["autorisé", "autorisés"], en: ["allowed", "allowed"] }),
                );
              }
              if (verdictData.requireApproval > 0) {
                breakdownParts.push(
                  formatCount(verdictData.requireApproval, locale, {
                    fr: ["validation requise", "validations requises"],
                    en: ["approval required", "approvals required"],
                  }),
                );
              }
              if ((verdictData.review ?? 0) > 0) {
                breakdownParts.push(
                  formatCount(verdictData.review ?? 0, locale, {
                    fr: ["à examiner", "à examiner"],
                    en: ["for review", "for review"],
                  }),
                );
              }
              if (verdictData.deny > 0) {
                breakdownParts.push(
                  formatCount(verdictData.deny, locale, { fr: ["refusé", "refusés"], en: ["denied", "denied"] }),
                );
              }
              if (verdictDistributionTruncated) {
                breakdownParts.push(
                  t("OverviewView.max_sample_9d9470", { v0: formatNumberForLocale(verdictsSampleLimit, locale) }),
                );
              }
              cards.push(
                <KpiCard data-testid="overview-btn-decisions-total"
                  key="decisions"
                  label={t("decisionsTotal")}
                  value={
                    verdictDistributionTruncated
                      ? `${totalVerdicts.toLocaleString(numTag)}+`
                      : totalVerdicts.toLocaleString(numTag)
                  }
                  sublabel={breakdownParts.join(" · ")}
                  icon={<ShieldCheck className="h-4 w-4" />}
                  tone={verdictData.deny > 0 || verdictDistributionTruncated ? "amber" : "emerald"}
                  onClick={canJournal ? () => onNavigate("journal") : undefined}
                />,
              );
            }
            if (verdictsObserved && telemetry?.latency_ms.p95 != null) {
              const p95 = telemetry.latency_ms.p95;
              const samplesText = formatCount(telemetry.latency_ms.samples, locale, {
                fr: ["mesure", "mesures"],
                en: ["sample", "samples"],
              });
              // AUI-4663 / AUI-5163: State the 250 ms threshold comparison explicitly in text (not color-only),
              // with inclusive wording at equality and adaptive precision near the 250 ms boundary.
              const thresholdText =
                p95 > 250
                  ? t("OverviewView.above_250_ms_threshold_805fc2")
                  : p95 === 250
                    ? t("OverviewView.at_250_ms_threshold_250_ms_abba4b")
                    : t("OverviewView.within_250_ms_threshold_250_00ddc2");
              const p50Part =
                telemetry.latency_ms.p50 != null
                  ? `p50 ${telemetry.latency_ms.p50.toLocaleString(numTag, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} ms · `
                  : "";
              cards.push(
                <KpiCard data-testid="overview-btn-latency-p95"
                  key="latency"
                  label={`${t("latencyP95")} · ${windowLabel(telemetry.window)}`}
                  value={formatLatencyThresholdValue(p95, locale)}
                  sublabel={`${thresholdText} · ${p50Part}${samplesText}`}
                  icon={<Gauge className="h-4 w-4" />}
                  tone={p95 > 250 ? "amber" : "emerald"}
                  onClick={canJournal ? () => onNavigate("journal") : undefined}
                />,
              );
            }
            if (canApprovals && pendingCount !== null) {
              const hasMalformed = pendingMalformedCount > 0;
              cards.push(
                <KpiCard data-testid="overview-btn-pending-approvals"
                  key="approvals"
                  label={t("pendingApprovals")}
                  value={hasMalformed ? `${pendingCount.toLocaleString(numTag)}+` : pendingCount.toLocaleString(numTag)}
                  sublabel={
                    hasMalformed
                      ? `${formatCount(pendingCount, locale, {
                          fr: ["lisible", "lisibles"],
                          en: ["readable", "readable"],
                        })} · ${formatCount(pendingMalformedCount, locale, {
                          fr: ["entrée illisible écartée", "entrées illisibles écartées"],
                          en: ["unreadable entry skipped", "unreadable entries skipped"],
                        })}`
                      : pendingCount > 0
                        ? t("requireApproval")
                        : t("noApprovalsTitle")
                  }
                  icon={<AlertTriangle className="h-4 w-4" />}
                  tone={pendingCount > 0 || hasMalformed ? "amber" : "emerald"}
                  onClick={() => onNavigate("approvals")}
                />,
              );
            }
            if (telemetry && egressObserved) {
              const egressSubParts: string[] = [];
              if (killSwitchesObserved) {
                egressSubParts.push(
                  formatCount(telemetry.kill_switches.active_count, locale, {
                    fr: ["arrêt d’urgence actif", "arrêts d’urgence actifs"],
                    en: ["active emergency stop", "active emergency stops"],
                  }),
                );
              }
              if (telemetry.window !== period) {
                egressSubParts.push(
                  t("OverviewView.max_window_18014d", { v0: windowLabel(telemetry.window) }),
                );
              }
              if (egressDecisionsTruncated) {
                egressSubParts.push(
                  t("OverviewView.decisions_capped_at_8392d8", { v0: formatNumberForLocale(egressDecisionsSampleLimit, locale) }),
                );
              }
              cards.push(
                <KpiCard data-testid="overview-btn-egress-blocked"
                  key="egress"
                  label={`${t("egressBlocked")} · ${windowLabel(telemetry.window)}`}
                  value={
                    egressDecisionsTruncated
                      ? `${telemetry.egress.blocked_count.toLocaleString(numTag)}+`
                      : telemetry.egress.blocked_count.toLocaleString(numTag)
                  }
                  sublabel={egressSubParts.join(" · ") || undefined}
                  icon={<GlobeLock className="h-4 w-4" />}
                  tone={
                    telemetry.egress.blocked_count > 0 ||
                    (killSwitchesObserved && telemetry.kill_switches.active_count > 0)
                      ? "rose"
                      : egressDecisionsTruncated
                        ? "amber"
                        : "neutral"
                  }
                  onClick={canEgressRead ? () => onNavigate("egress") : undefined}
                />,
              );
            }
            if (cards.length < 4 && workersSec && activeWorkersCount !== null) {
              const workerSub =
                activeBrokersCount !== null
                  ? formatCount(activeBrokersCount, locale, {
                      fr: ["broker actif", "brokers actifs"],
                      en: ["active broker", "active brokers"],
                    })
                  : formatCount(BigInt(workersSec.quota_held), locale, {
                      fr: ["réservation de quota", "réservations de quota"],
                      en: ["quota reservation", "quota reservations"],
                    });
              const includedStatesLabel = ACTIVE_REGISTRY_WORKER_STATES.map((state) =>
                humanWorkerState(state, locale),
              ).join(", ");
              cards.push(
                <div key="workers" className="flex flex-col gap-1">
                  <KpiCard data-testid="overview-btn-registry-workers"
                    key="workers-kpi"
                    label={t("OverviewView.registry_workers_095cc4")}
                    value={formatGroupedInteger(activeWorkersCount.toString(), locale)}
                    sublabel={workerSub}
                    icon={<Cpu className="h-4 w-4" />}
                    onClick={canSupervision ? () => onNavigate("supervision") : undefined}
                  />
                  <details
                    data-testid="overview-workers-scope-details"
                    className="px-2 text-[11px] text-[var(--ovpt-text-secondary)]"
                  >
                    <summary data-testid="overview-disclosure-registry-scope-details" className="cursor-pointer font-medium hover:text-[var(--ovpt-text-primary)]">
                      {t("OverviewView.registry_scope_details_478174")}
                    </summary>
                    <p className="mt-1 leading-relaxed">
                      {t(
                        workersSec.runtime_inventory === "unknown"
                          ? "OverviewView.workersScopeUnknown"
                          : "OverviewView.workersScopeKnown",
                        { v0: includedStatesLabel },
                      )}
                    </p>
                  </details>
                </div>,
              );
            }
            if (cards.length < 4 && membershipsSec) {
              // Disabled accounts are included in active memberships, not in inactive ones.
              const disabled = BigInt(membershipsSec.inactive_accounts);
              const activeUsers = BigInt(membershipsSec.by_state.active ?? "0") - disabled;
              const inactiveUsers = BigInt(membershipsSec.by_state.inactive ?? "0") + disabled;
              cards.push(
                <KpiCard data-testid="overview-btn-users-active"
                  key="users"
                  label={t("usersActive")}
                  value={formatGroupedInteger(activeUsers.toString(), locale)}
                  sublabel={formatCount(inactiveUsers, locale, {
                    fr: ["inactif", "inactifs"],
                    en: ["inactive", "inactive"],
                  })}
                  icon={<Users className="h-4 w-4" />}
                  onClick={canMemberships ? () => onNavigate("memberships") : undefined}
                />,
              );
            }
            if (cards.length < 4 && resourcesSec && totalResources !== null) {
              const canOpenTarget = context.mode === "personal" || canSupervision;
              cards.push(
                <KpiCard data-testid="overview-btn-sessions-and-resources"
                  key="resources"
                  label={t("sessionsAndResources")}
                  value={formatGroupedInteger(totalResources.toString(), locale)}
                  sublabel={`${formatCount(BigInt(resourcesSec.by_kind.session ?? "0"), locale, {
                    fr: ["session", "sessions"],
                    en: ["session", "sessions"],
                  })} · ${formatCount(BigInt(resourcesSec.by_kind.agent ?? "0"), locale, {
                    fr: ["agent", "agents"],
                    en: ["agent", "agents"],
                  })}`}
                  icon={<Layers className="h-4 w-4" />}
                  onClick={
                    canOpenTarget
                      ? () => onNavigate(context.mode === "personal" ? "sessions" : "supervision")
                      : undefined
                  }
                />,
              );
            }
            const visibleCards = cards.slice(0, 4);
            const kpiGridCols =
              visibleCards.length === 1
                ? "grid-cols-1"
                : visibleCards.length === 2
                  ? "grid-cols-1 sm:grid-cols-2"
                  : visibleCards.length === 3
                    ? "grid-cols-1 sm:grid-cols-2 xl:grid-cols-3"
                    : "grid-cols-1 sm:grid-cols-2 xl:grid-cols-4";
            return (
              <div data-testid="overview-kpi-grid" data-tour="overview-kpi-grid" className={cn("grid gap-4", kpiGridCols)}>
                {visibleCards}
              </div>
            );
          })()
      )}

      {verdictsTruncated ? (
        <p
          role="status"
          data-testid="overview-verdicts-truncated"
          className="rounded-xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-4 py-2.5 text-xs text-[var(--ovpt-warn-ink)]"
        >
          {t("OverviewView.sample_capped_at_the_most_re_d2fcfa", { v0: formatNumberForLocale(verdictsSampleLimit, locale), v1: windowLabel(telemetry!.window) })}
        </p>
      ) : null}

      {unavailableSections.length > 0 ? (
        <div
          role="status"
          data-testid="overview-unavailable-sections"
          className="flex flex-wrap items-start justify-between gap-3 rounded-2xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-5 py-3.5 text-xs text-[var(--ovpt-warn-ink)]"
        >
          <div className="space-y-1">
            <p className="font-semibold">
              {t("OverviewView.some_overview_sections_are_t_ade6c6")}
            </p>
            <ul className="list-disc pl-4 space-y-0.5">
              {unavailableSections.map((sec) => (
                <li key={sec.key}>
                  <span className="font-medium">{sec.label}</span> —{" "}
                  {sec.code === "capacity_exceeded"
                    ? t("OverviewView.capacity_exceeded_bcaddf")
                    : t("OverviewView.read_profile_unavailable_86bf58")}
                </li>
              ))}
            </ul>
          </div>
          <Button data-testid="overview-btn-retry" variant="secondary" size="sm" onClick={() => void handleOperatorRetry()}>
            {t("retry")}
          </Button>
        </div>
      ) : null}

      {/* First-Run Onboarding Guide (placed below above-the-fold KPIs; collapses automatically once >=1 step done) */}
      {!onboardingDismissed && !loading && verdictData !== null && totalVerdicts === 0 && onDismissOnboarding && onOpenHealth && onOpenSimulator && onOpenEgressWizard ? (
        <OnboardingGuide
          versionsMatched={versionsMatched}
          egressPolicyStatus={egressPolicyStatus}
          canManageEgress={can(context, "egress_grant_approve")}
          hasSimulatedAction={hasSimulatedAction}
          hasOpenedWorkspaceOrSession={hasObservedWorkspaceOrSession}
          onOpenHealth={onOpenHealth}
          onOpenEgressWizard={onOpenEgressWizard}
          onOpenSimulator={onOpenSimulator}
          onOpenSessions={() => onNavigate("sessions")}
          onOpenProviders={isAdmin ? () => onNavigate("providers") : undefined}
          onStartTour={onStartTour}
          onDismiss={onDismissOnboarding}
        />
      ) : null}

      {workersSec ? (
        <Card className="overflow-hidden">
          <button
            type="button"
            onClick={() => setShowFleetGroups((v) => !v)}
            aria-expanded={showFleetGroups}
            data-testid="overview-fleet-toggle"
            className="flex w-full min-h-12 items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-[var(--ovpt-surface-elevated)] cursor-pointer"
          >
            <div className="flex flex-wrap items-center gap-2.5 min-w-0">
              <Cpu className="h-4 w-4 text-[var(--ovpt-text-secondary)] shrink-0" aria-hidden="true" />
              <span className="text-sm font-semibold text-[var(--ovpt-text-primary)]">
                {t("OverviewView.fleet_by_launch_group_681c0e")}
              </span>
              <Badge data-testid="overview-badge-2" tone="neutral">
                {formatCount(workersSec.groups.length, locale, {
                  fr: ["groupe", "groupes"],
                  en: ["group", "groups"],
                })}
              </Badge>
            </div>
            <ChevronDown
              className={cn(
                "h-4 w-4 shrink-0 text-[var(--ovpt-text-secondary)] transition-transform",
                showFleetGroups && "rotate-180",
              )}
              aria-hidden="true"
            />
          </button>
          <div
            hidden={!showFleetGroups}
            className={cn(
              "border-t border-[var(--ovpt-border)] px-5 py-4 space-y-3 text-sm",
              !showFleetGroups && "hidden",
            )}
          >
            <p className="text-xs font-medium text-[var(--ovpt-text-secondary)]">
              {renderWorkerCounts(workersSec.by_state, workersSec.quota_held)}
            </p>
            {!workersSec.groups_complete ? (
              <p data-testid="overview-status-partial-list-of-groups"
                role="status"
                className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2 text-xs text-[var(--amber-ink)]"
              >
                {t("OverviewView.partial_list_of_groups_count_04bb74")}
              </p>
            ) : null}
            {workersSec.groups.length === 0 ? (
              <p
                role="status"
                data-testid="overview-fleet-empty-groups"
                className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5 text-xs text-[var(--ovpt-text-secondary)]"
              >
                {workersSec.groups_complete
                  ? t("OverviewView.no_launch_groups_are_registe_ef9e6a")
                  : t("OverviewView.no_launch_groups_returned_in_a9203b")}
              </p>
            ) : (
            <ul className="divide-y divide-[var(--ovpt-border)] rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)]">
              {workersSec.groups.map((group, i) => (
                <li key={i} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
                  <span className="font-semibold text-[var(--ovpt-text-primary)]">
                    {humanRuntimeLabel(group.runtime_kind)} #{i + 1} ·{" "}
                    <span className="font-normal text-[var(--ovpt-text-secondary)]">
                      {group.broker
                        ? humanBrokerState(group.broker.state, locale)
                        : group.association === "unregistered"
                          ? t("OverviewView.unregistered_authority_96e83b")
                          : t("OverviewView.association_unknown_dc7aab")}
                    </span>
                  </span>
                  <span className="text-[var(--ovpt-text-secondary)]">
                    {renderWorkerCounts(group.by_state, group.quota_held)}
                  </span>
                </li>
              ))}
            </ul>
            )}
          </div>
        </Card>
      ) : null}

      {usage?.status === "ready" || usage?.status === "unavailable" ? (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-3 p-5 text-sm" data-testid="overview-usage">
            <div className="space-y-1">
              <h2 className="font-semibold text-[var(--ovpt-text-primary)]">
                {t("OverviewView.observed_usage_4af8b9")} · {windowLabel(period)}
              </h2>
              {usage.status === "ready" ? (
                <div className="space-y-1">
                  <p className="text-xs text-[var(--ovpt-text-secondary)] tabular-nums">
                    {usage.data.allocations !== "0" ? (
                      <>
                        {formatCount(BigInt(usage.data.allocations), locale, {
                          fr: ["allocation", "allocations"],
                          en: ["allocation", "allocations"],
                        })}{" "}
                        · {t("durationColumn")} {formatPerSecond(usage.data.duration_ns, locale)} s ·{" "}
                        {formatVcpuSecondsExact(usage.data.cpu_millicore_nanoseconds, locale)} ·{" "}
                        {formatGibSeconds(usage.data.memory_byte_nanoseconds, locale)}
                      </>
                    ) : (
                      <>
                        <span>{t("noAllocationsTitle")}</span>
                        {" — "}
                        <span>{t("noAllocationsDesc")}</span>
                      </>
                    )}
                  </p>
                  {usage.data.method_version != null ? (
                    <details className="text-[11px] text-[var(--ovpt-text-secondary)]">
                      <summary
                        data-testid="overview-usage-method-toggle"
                        className="inline-flex min-h-[24px] cursor-pointer items-center font-medium hover:text-[var(--ovpt-text-primary)]"
                      >
                        {t("OverviewView.calculation_method_details_72713b")}
                      </summary>
                      <p className="mt-0.5 text-[11px] text-[var(--ovpt-text-secondary)]">
                        {t("OverviewView.aggregation_method_v_sum_of_6e3221", { v0: usage.data.method_version })}
                      </p>
                    </details>
                  ) : null}
                </div>
              ) : (
                <p className="text-xs text-[var(--ovpt-text-secondary)]">
                  {t("unavailable")} ·{" "}
                  {usage.code === "capacity_exceeded"
                    ? t("OverviewView.capacity_exceeded_bcaddf")
                    : t("OverviewView.profile_unavailable_9164b2")}
                </p>
              )}
            </div>
            {can(context, "usage_read") ? (
              <Button data-testid="overview-btn-quotas-allocations-details" variant="ghost" size="sm" onClick={() => onNavigate("usage")}>
                <span>{t("OverviewView.quotas_allocations_details_79aa17")}</span>
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </Card>
      ) : null}

      {/* Charts Row: Verdict Distribution + Activity & Latency Trend */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <Card className="lg:col-span-5 flex flex-col">
          <CardHeader
            title={t("verdictDistribution")}
            subtitle={
              verdictData
                ? `${t("verdictDistributionSub")} · ${verdictSource}${verdictDistributionTruncated ? (t("OverviewView.capped_at_d53965", { v0: formatNumberForLocale(verdictsSampleLimit, locale) })) : ""}`
                : undefined
            }
            icon={<ShieldCheck className="h-4 w-4" />}
            action={
              canJournal ? (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="overview-open-journal-btn"
                  onClick={() => onNavigate("journal")}
                >
                  <span>{t("OverviewView.view_details_in_journal_59a2f9")}</span>
                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              ) : undefined
            }
          />
          <div className="px-5 pb-5 flex-1 flex items-center">
            {loading && !verdictData ? (
              summary ? (
                <p data-testid="overview-status-loading" role="status" className="py-8 text-center text-sm">{t("loading")}</p>
              ) : (
                <Skeleton className="h-44 w-full" />
              )
            ) : (
              <div className="w-full">
                {verdictData ? (
                  <VerdictDistributionChart data={verdictData} />
                ) : partialSummary ? (
                  <div data-testid="overview-status-partial-journal-counts" className="p-3 text-sm" role="status">
                    <p>{t("OverviewView.partial_journal_counts_a7c93f")}</p>
                    {partialSummary.oldest_counted_at ? (
                      <p>
                        {t("OverviewView.oldest_counted_receipt_4fc811")}
                        <time dateTime={partialSummary.oldest_counted_at}>
                          {new Intl.DateTimeFormat(getLocaleDefinition(locale).intlTag, {
                            dateStyle: "medium",
                            timeStyle: "long",
                          }).format(new Date(partialSummary.oldest_counted_at))}
                        </time>
                      </p>
                    ) : null}
                    <ul>
                      {(["allow", "deny", "review"] as const).map((key) => (
                        <li key={key}>
                          {t(key)} · {formatGroupedInteger(partialSummary.by_outcome[key] ?? "0", locale)}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="py-8 text-center text-sm text-[var(--ink-muted)]">{t("unavailable")}</p>
                )}
              </div>
            )}
          </div>
        </Card>

        <Card className="lg:col-span-7 flex flex-col">
          <CardHeader
            title={activityTelemetry ? t("activityLatencyTitle") : t("activityOnlyTitle")}
            subtitle={
              activityWindow
                ? `${activitySubtitle} · ${windowLabel(activityWindow)}${activityTelemetry && verdictsTruncated ? (t("OverviewView.max_sample_acb89d", { v0: formatNumberForLocale(verdictsSampleLimit, locale) })) : ""}`
                : undefined
            }
            icon={<Activity className="h-4 w-4" />}
          />
          {!activityTelemetry && trends?.read_receipt ? (
            <div className="flex flex-wrap items-center gap-2 px-5 pb-3 text-xs">
              <span>{t("JournalView.trends_evaluated_at_1db9b8")}</span>
              <time dateTime={trends.evaluated_at}>
                {new Intl.DateTimeFormat(getLocaleDefinition(locale).intlTag, {
                  dateStyle: "medium",
                  timeStyle: "long",
                }).format(new Date(trends.evaluated_at))}
              </time>
              <TechDetailsButton data-testid="overview-btn-integrity-proof"
                label={t("JournalView.integrity_proof_ac8ca3")}
                entries={[
                  {
                    label: t("OverviewView.read_receipt_id_85f875"),
                    value: trends.read_receipt.request_id,
                  },
                  {
                    label: t("OverviewView.audit_event_id_faad1f"),
                    value: trends.read_receipt.audit_event_id,
                  },
                ]}
              />
            </div>
          ) : null}
          <div className="px-5 pb-5 flex-1">
            {loading && activityPoints.length === 0 ? (
              <Skeleton className="h-56 w-full" />
            ) : activityPoints.length > 0 ? (
              <>
                {latencyCoverage ? (
                  <p data-testid="overview-status" className="pb-2 text-xs text-[var(--ink-muted)]" role="status">{latencyCoverage}</p>
                ) : null}
                <ActivityLatencyChart points={activityPoints} showLatency={activityTelemetry !== null} />
              </>
            ) : (
              <div className="flex h-56 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] text-center px-4">
                <Activity className="h-6 w-6 text-[var(--ink-muted)]" aria-hidden="true" />
                <p className="mt-2 text-xs text-[var(--ink-muted)]">{t(telemetry && totalVerdicts === 0 ? "noEventsTitle" : "unavailable")}</p>
              </div>
            )}
          </div>
        </Card>
      </div>

      {/* Conditional Secondary Dataviz Row: Quotas Gauges + Egress/Kill-Switch + Attention */}
      {quotaSec || (telemetry && egressOrKillSwitchesObserved) || attentionSec ? (
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {quotaSec ? (
          <Card className={cn(egressOrKillSwitchesObserved ? "lg:col-span-6" : attentionSec ? "lg:col-span-7" : "lg:col-span-12")}>
            <CardHeader
              title={t("quotasTitle")}
              subtitle={t("quotasSub")}
              icon={<Gauge className="h-4 w-4" />}
              action={<Badge data-testid="overview-badge-not-billable" tone="neutral">{t("notBillable")}</Badge>}
            />
            <div className="px-5 pb-5">
              <QuotaGaugeChart quota={quotaSec} />
            </div>
          </Card>
        ) : null}

        {telemetry && egressOrKillSwitchesObserved ? (
          <Card className={cn(quotaSec ? "lg:col-span-6" : attentionSec ? "lg:col-span-7" : "lg:col-span-12")}>
            <CardHeader
              title={t("egressKillSwitchTitle")}
              subtitle={`${t("egressKillSwitchSub")} · ${windowLabel(telemetry.window)}${
                telemetry.window !== period
                  ? t("OverviewView.max_network_window_for_selec_acf73c", { v0: windowLabel(telemetry.window), v1: windowLabel(period) })
                  : ""
              }`}
              icon={<GlobeLock className="h-4 w-4" />}
              action={
                canEgressRead ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="overview-open-egress-btn"
                    onClick={() => onNavigate("egress")}
                  >
                    <span>{t("OverviewView.view_network_access_details_ca659f")}</span>
                    <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                ) : undefined
              }
            />
            <div className="px-5 pb-5 space-y-3">
              {egressDecisionsTruncated ? (
                <p
                  role="status"
                  data-testid="overview-egress-truncated"
                  className="rounded-xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-3.5 py-2 text-xs text-[var(--ovpt-warn-ink)]"
                >
                  {t("OverviewView.network_decisions_capped_at_337d80", { v0: formatNumberForLocale(egressDecisionsSampleLimit, locale), v1: windowLabel(telemetry.window) })}
                </p>
              ) : null}
              {egressGrantsTruncated ? (
                <p
                  role="status"
                  data-testid="overview-egress-grants-truncated"
                  className="rounded-xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-3.5 py-2 text-xs text-[var(--ovpt-warn-ink)]"
                >
                  {t("OverviewView.temporary_grant_history_capp_a1bedf", { v0: formatNumberForLocale(egressGrantsSampleLimit, locale) })}
                </p>
              ) : null}
              <EgressKillSwitchPanel
                telemetry={telemetry}
                onOpenEmergencyContain={isAdmin ? onOpenEmergencyContain : undefined}
              />
            </div>
          </Card>
        ) : null}

        {attentionSec ? (
          <Card className={cn(quotaSec && egressOrKillSwitchesObserved ? "lg:col-span-12" : quotaSec || egressOrKillSwitchesObserved ? "lg:col-span-5" : "lg:col-span-12")}>
            <CardHeader
              title={t("attentionTitle")}
              icon={<AlertTriangle className="h-4 w-4" />}
              action={
                <Badge data-testid="overview-badge-3" tone={attentionTotal > 0n ? "amber" : "emerald"}>
                  {formatGroupedInteger(attentionTotal.toString(), locale)}
                </Badge>
              }
            />
            <div className="px-5 pb-5 space-y-3">
              {attentionSec.has_more || attentionTotal > BigInt(attentionSec.items.length) ? (
                <div
                  role="status"
                  data-testid="overview-attention-has-more"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-3.5 py-2 text-xs text-[var(--ovpt-warn-ink)]"
                >
                  <span>
                    {t("OverviewView.partial_selection_received_i_3e268c", { v0: formatNumberForLocale(attentionSec.items.length, locale), v1: formatGroupedInteger(attentionTotal.toString(), locale) })}
                  </span>
                  {canSupervision ? (
                    <Button data-testid="overview-btn-nav-supervision" variant="ghost" size="sm" onClick={() => onNavigate("supervision")}>
                      <span>{t("navSupervision")}</span>
                      <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {attentionSec.items.length > 6 ? (
                <Button data-testid="overview-btn-button"
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-expanded={showAllFacts}
                  onClick={() => setShowAllFacts((previous) => !previous)}
                >
                  {showAllFacts
                    ? t("OverviewView.collapse_attention_items_818f8a")
                    : t("OverviewView.view_received_items_f28fa4", { v0: attentionSec.items.length })}
                </Button>
              ) : null}
              {attentionSec.items.length === 0 ? (
                <div className="flex items-center gap-3 rounded-xl border border-[var(--emerald-border)] bg-[var(--emerald-bg)] px-4 py-3 text-xs text-[var(--emerald-ink)]">
                  <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t("attentionEmpty")}</span>
                </div>
              ) : (
                <ul className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)]">
                  {(showAllFacts ? attentionSec.items : attentionSec.items.slice(0, 6)).map((item, i) => (
                    <li
                      key={`${item.kind}-${item.subject_id}-${i}`}
                      className="flex items-center justify-between gap-3 px-4 py-3 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-[var(--ink)]">{humanAttentionKind(item.kind, locale)}</p>
                        <p className="text-[var(--ink-muted)]">
                          {item.subject_kind === "worker" ? "Worker" : "Broker"} #{subjectNumbers?.[i]}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <RelativeTime iso={item.at} className="text-[var(--ink-muted)]" />
                        <Button data-testid={`overview-btn-inspect-item-${i}`}
                          variant="ghost"
                          size="sm"
                          onClick={() => onNavigate("supervision", { kind: item.subject_kind, id: item.subject_id })}
                        >
                          {t("inspect")}
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Card>
        ) : null}
      </div>
      ) : null}
    </div>
  );
}
