import { useCallback, useEffect, useRef, useState } from "react";
import { Gauge, Layers } from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanApiError, HumanSuperseded } from "../human-api.ts";
import type { HumanContext } from "../human-model.ts";
import {
  USAGE_PAGE_SIZES,
  type Allocation,
  type HumanQuota,
  type UsagePage,
  type UsagePageSize,
} from "../admin-model.ts";
import { can } from "../access-model.ts";
import {
  formatDurationSeconds,
  formatGibSeconds,
  formatPerSecond,
  humanRuntimeLabel,
  isOpaqueMachineId,
  stripBidiControls,
} from "../human-display.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { TechDetailsButton } from "../ui/TechDetailsDrawer.tsx";
import { QuotaGaugeChart } from "../components/charts/QuotaGaugeChart.tsx";

export interface UsageNavigationState {
  limit: UsagePageSize;
  cursors: readonly (string | null)[];
}

export const INITIAL_USAGE_NAVIGATION: UsageNavigationState = {
  limit: 50,
  cursors: [null],
};

interface LastUsageState {
  page: UsagePage;
  positionKey: string;
  pageNumber: number;
  limit: UsagePageSize;
  stale: boolean;
}

interface StoredUsageHistoryPosition {
  contextKey: string;
  limit: UsagePageSize;
  cursors: (string | null)[];
}

function readTimedOut(error: unknown): boolean {
  if (error instanceof DOMException) return error.name === "TimeoutError";
  return (
    error instanceof HumanApiError &&
    error.code === "request_timeout" &&
    error.retryAction === "retry" &&
    (error.status === 408 || error.status === 504)
  );
}

function isExpiredCursorError(error: unknown): boolean {
  return error instanceof HumanApiError && error.status === 400 && error.code === "invalid_cursor";
}

function navPositionKey(nav: UsageNavigationState): string {
  const currentCursor = nav.cursors[nav.cursors.length - 1] ?? null;
  return `${nav.limit}:${nav.cursors.length}:${currentCursor ?? ""}`;
}

type SortableMeasure = "duration_ns" | "cpu_millicore_nanoseconds" | "memory_byte_nanoseconds";
type UsageSortState = { field: SortableMeasure; descending: boolean } | null;

function formatWorkerRef(workerId: string | undefined): string {
  const clean = stripBidiControls(workerId).trim();
  if (!clean) return "—";
  if (!isOpaqueMachineId(clean)) return clean;
  const compact = clean.replace(/-/g, "");
  return `Worker · ${compact.slice(0, 4)}…${compact.slice(-4)}`;
}

function readInitialUsageUrl(): { limit: UsagePageSize | null; sort: UsageSortState } {
  if (typeof window === "undefined" || window.location?.protocol === "about:") {
    return { limit: null, sort: null };
  }
  const params = new URLSearchParams(window.location.search ?? "");
  const rawLimit = Number(params.get("limit"));
  const limit = USAGE_PAGE_SIZES.includes(rawLimit as UsagePageSize) ? (rawLimit as UsagePageSize) : null;
  const rawSort = params.get("sort");
  let sort: UsageSortState = null;
  if (rawSort) {
    const [field, dir] = rawSort.split(":");
    if (
      field === "duration_ns" ||
      field === "cpu_millicore_nanoseconds" ||
      field === "memory_byte_nanoseconds"
    ) {
      sort = { field, descending: dir === "desc" };
    }
  }
  return { limit, sort };
}

function readUsageHistoryPosition(
  contextKey: string,
  stateOverride?: unknown,
): UsageNavigationState | null {
  if (typeof window === "undefined" || window.location?.protocol === "about:") return null;
  try {
    const candidate = stateOverride !== undefined ? stateOverride : window.history?.state;
    const raw = (candidate as { usagePosition?: StoredUsageHistoryPosition } | null)?.usagePosition;
    if (
      !raw ||
      raw.contextKey !== contextKey ||
      !USAGE_PAGE_SIZES.includes(raw.limit) ||
      !Array.isArray(raw.cursors) ||
      raw.cursors.length === 0 ||
      raw.cursors[0] !== null ||
      !raw.cursors.every((c, idx) => (idx === 0 ? c === null : typeof c === "string" && c.length > 0))
    ) {
      return null;
    }
    return { limit: raw.limit, cursors: [...raw.cursors] };
  } catch {
    return null;
  }
}

function buildUsageUrl(limit: UsagePageSize, sort: UsageSortState): string {
  const params = new URLSearchParams(window.location.search ?? "");
  if (limit !== INITIAL_USAGE_NAVIGATION.limit) params.set("limit", String(limit));
  else params.delete("limit");
  if (sort) params.set("sort", `${sort.field}:${sort.descending ? "desc" : "asc"}`);
  else params.delete("sort");
  const qs = params.toString();
  return `${window.location.pathname}${qs ? `?${qs}` : ""}`;
}

function writeUsageUrl(
  limit: UsagePageSize,
  sort: UsageSortState,
  contextKey: string,
  cursors: readonly (string | null)[],
  push = false,
): void {
  if (typeof window === "undefined" || window.location?.protocol === "about:") return;
  try {
    const method = push ? window.history?.pushState : window.history?.replaceState;
    if (typeof method !== "function") return;
    const prevState =
      window.history.state && typeof window.history.state === "object"
        ? (window.history.state as Record<string, unknown>)
        : {};
    const nextState = {
      ...prevState,
      usagePosition: { contextKey, limit, cursors: [...cursors] } satisfies StoredUsageHistoryPosition,
    };
    method.call(window.history, nextState, "", buildUsageUrl(limit, sort));
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

// HORS-217 / AUI-3390: Exact BigInt vCPU·s formatter preserving full millicore-nanosecond precision.
function formatVcpuSeconds(cpuMillicoreNs: string, locale: "fr" | "en"): string {
  const raw = BigInt(cpuMillicoreNs);
  const unit = 1_000_000_000_000n;
  const whole = (raw / unit).toLocaleString(locale === "fr" ? "fr-FR" : "en-US");
  const fraction = (raw % unit).toString().padStart(12, "0").replace(/0+$/, "");
  return whole + (fraction ? (locale === "fr" ? "," : ".") + fraction : "") + " vCPU·s";
}

export function UsageView({
  api,
  context,
  refreshSignal,
  navigation,
  onNavigationChange,
}: {
  api: HumanApiClient;
  context: HumanContext;
  refreshSignal: number;
  navigation?: UsageNavigationState;
  onNavigationChange?: (next: UsageNavigationState) => void;
}) {
  const { t, locale } = useI18n();
  const canUsage = can(context, "usage_read");
  const contextKey = `${context.id}:${context.authorization_version ?? ""}`;

  const resolveInitialNav = (): UsageNavigationState => {
    const fromHistory = readUsageHistoryPosition(contextKey);
    if (fromHistory) return fromHistory;
    const fromUrl = readInitialUsageUrl();
    if (navigation) {
      const isDefaultUnmodified =
        navigation.cursors.length === 1 &&
        navigation.cursors[0] === null &&
        navigation.limit === INITIAL_USAGE_NAVIGATION.limit;
      if (isDefaultUnmodified || onNavigationChange) {
        if (fromUrl.limit && fromUrl.limit !== navigation.limit) {
          return { limit: fromUrl.limit, cursors: [null] };
        }
      }
      return navigation;
    }
    return fromUrl.limit ? { limit: fromUrl.limit, cursors: [null] } : INITIAL_USAGE_NAVIGATION;
  };

  const [localNav, setLocalNav] = useState<UsageNavigationState>(resolveInitialNav);
  // Returning through history can supersede an earlier page already held by the parent.
  const [usingInitialUrlOverride, setUsingInitialUrlOverride] = useState(
    () => navigation !== undefined && navPositionKey(localNav) !== navPositionKey(navigation),
  );
  const activeNav = usingInitialUrlOverride ? localNav : (navigation ?? localNav);

  const navRef = useRef<UsageNavigationState>(activeNav);
  navRef.current = activeNav;
  const navigationPropRef = useRef<UsageNavigationState | undefined>(navigation);
  navigationPropRef.current = navigation;
  const uncontrolledRef = useRef(navigation === undefined);
  uncontrolledRef.current = navigation === undefined;
  const onNavigationChangeRef = useRef(onNavigationChange);
  onNavigationChangeRef.current = onNavigationChange;

  const [quota, setQuota] = useState<HumanQuota | null>(null);
  const [last, setLast] = useState<LastUsageState | null>(null);
  const [loading, setLoading] = useState(true);
  const [quotaArrived, setQuotaArrived] = useState(false);
  const [pageArrived, setPageArrived] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cursorExpired, setCursorExpired] = useState(false);
  const [failedTargetNav, setFailedTargetNav] = useState<UsageNavigationState | null>(null);

  const retryRef = useRef<HTMLButtonElement>(null);
  const pagesRef = useRef<HTMLElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);
  const prevContextKeyRef = useRef(contextKey);

  const [sort, setSort] = useState<UsageSortState>(() => readInitialUsageUrl().sort);
  const sortRef = useRef<UsageSortState>(sort);
  sortRef.current = sort;

  const load = useCallback(
    async (
      to: UsageNavigationState,
      mode: "refresh" | "navigate",
      force = false,
      pushHistory = mode === "navigate",
    ) => {
      if (!force && abortRef.current && !abortRef.current.signal.aborted) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++loadSeqRef.current;
      const targetCursor = to.cursors[to.cursors.length - 1] ?? null;
      const toKey = navPositionKey(to);
      setRefreshing(mode === "refresh");
      setLoading(true);
      setQuotaArrived(false);
      setPageArrived(false);

      const quotaRead = api.quota(controller.signal);
      const pageRead = canUsage ? api.usage(targetCursor, controller.signal, to.limit) : Promise.resolve(null);
      const current = () => !controller.signal.aborted && seq === loadSeqRef.current;
      const snapshot = (page: UsagePage): LastUsageState => ({
        page,
        positionKey: toKey,
        pageNumber: to.cursors.length,
        limit: to.limit,
        stale: false,
      });
      // An in-place refresh can publish each success independently. Navigation
      // and the joint timeout policy still settle only after both responses.
      if (mode === "refresh") {
        void quotaRead.then(
          (value) => {
            if (!current() || !value) return;
            setQuota(value);
            setQuotaArrived(true);
          },
          () => {},
        );
        void pageRead.then(
          (value) => {
            if (!current() || !value) return;
            setLast(snapshot(value));
            setPageArrived(true);
          },
          () => {},
        );
      }

      const [qRes, uRes] = await Promise.allSettled([quotaRead, pageRead]);
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;

      const describe = (e: unknown) => (e instanceof Error ? e.message.trim() : "");
      let firstErr: string | null = null;
      let expired = false;

      if (qRes.status === "fulfilled") {
        setQuota(qRes.value ?? null);
      } else {
        setQuota(null);
        if (!(qRes.reason instanceof HumanSuperseded)) {
          firstErr = describe(qRes.reason);
        }
      }

      if (!canUsage) {
        setLast(null);
        setFailedTargetNav(null);
      } else if (uRes.status === "fulfilled") {
        const result = uRes.value ?? null;
        if (result) {
          if (onNavigationChangeRef.current) setUsingInitialUrlOverride(false);
          if (mode === "navigate") {
            const changed = navPositionKey(navRef.current) !== toKey;
            navRef.current = to;
            setLocalNav(to);
            onNavigationChangeRef.current?.({ limit: to.limit, cursors: to.cursors });
            if (pushHistory && changed) {
              writeUsageUrl(to.limit, sortRef.current, contextKey, to.cursors, true);
            }
          } else {
            const controlledProp = navigationPropRef.current;
            if (
              uncontrolledRef.current ||
              (controlledProp !== undefined && navPositionKey(to) !== navPositionKey(controlledProp))
            ) {
              onNavigationChangeRef.current?.({ limit: to.limit, cursors: to.cursors });
            }
          }
          setLast(snapshot(result));
        } else {
          setLast(null);
        }
        setFailedTargetNav(null);
      } else {
        expired = isExpiredCursorError(uRes.reason);
        const delayed =
          readTimedOut(uRes.reason) &&
          (qRes.status === "fulfilled" || readTimedOut(qRes.reason));
        setLast((prev) =>
          delayed &&
          mode === "refresh" &&
          prev?.positionKey === toKey &&
          prev.page.items.length > 0
            ? { ...prev, stale: true }
            : null,
        );
        setFailedTargetNav(mode === "navigate" ? to : null);
        if (!(uRes.reason instanceof HumanSuperseded)) {
          const usageError = describe(uRes.reason);
          if (firstErr === null) {
            firstErr = usageError;
          } else if (firstErr && usageError && firstErr !== usageError) {
            firstErr = `Quota · ${firstErr} / Allocations · ${usageError}`;
          } else if (!firstErr && usageError) {
            firstErr = usageError;
          }
        }
      }

      abortRef.current = null;
      const retry = retryRef.current;
      if (firstErr === null && retry && retry.ownerDocument?.activeElement === retry) {
        pagesRef.current?.focus();
      }
      setCursorExpired(expired);
      setError(firstErr);
      setLoading(false);
    },
    [api, canUsage, contextKey],
  );

  // Immediately wipe retained data on context / authorization change, then load both sources.
  useEffect(() => {
    if (prevContextKeyRef.current !== contextKey) {
      prevContextKeyRef.current = contextKey;
      setQuota(null);
      setLast(null);
      setError(null);
      setCursorExpired(false);
      setFailedTargetNav(null);
    }
    setFailedTargetNav(null);
    void load(navRef.current, "refresh", true, false);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [contextKey, load, refreshSignal]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && !api.readBudgetStopped) {
        void load(navRef.current, "refresh", false, false);
      }
    }, 30_000);
    return () => clearInterval(timer);
  }, [api, contextKey, load]);

  useEffect(() => {
    writeUsageUrl(activeNav.limit, sort, contextKey, activeNav.cursors, false);
  }, [activeNav.cursors, activeNav.limit, contextKey, sort]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onPopState = (event: PopStateEvent) => {
      const fromUrl = readInitialUsageUrl();
      const restored =
        readUsageHistoryPosition(contextKey, event?.state) ??
        readUsageHistoryPosition(contextKey);
      const target = restored ?? {
        limit: fromUrl.limit ?? INITIAL_USAGE_NAVIGATION.limit,
        cursors: [null] as (string | null)[],
      };
      const changed = navPositionKey(target) !== navPositionKey(navRef.current);
      if (changed || (navigationPropRef.current !== undefined && navPositionKey(target) !== navPositionKey(navigationPropRef.current))) {
        navRef.current = target;
        setLocalNav(target);
        if (navigationPropRef.current !== undefined) {
          setUsingInitialUrlOverride(true);
        }
        onNavigationChangeRef.current?.({ limit: target.limit, cursors: target.cursors });
      }
      setSort(fromUrl.sort);
      if (changed) {
        void load(target, "navigate", true, false);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("popstate", onPopState);
      }
    };
  }, [contextKey, load]);

  const measureHeader = (field: SortableMeasure, label: string) => {
    const active = sort?.field === field;
    const scopeHint =
      locale === "fr"
        ? `Trier cette page par ${label} (${active ? (sort.descending ? "décroissant" : "croissant") : "non trié"})`
        : `Sort this page by ${label} (${active ? (sort.descending ? "descending" : "ascending") : "unsorted"})`;
    return (
      <th className="ag-measure-sort" aria-sort={active ? (sort.descending ? "descending" : "ascending") : undefined}>
        <button
          type="button"
          title={scopeHint}
          aria-label={scopeHint}
          onClick={() =>
            setSort({
              field,
              descending: active && !sort.descending,
            })
          }
        >
          {label} {active ? (sort.descending ? "↓" : "↑") : "↕"}
        </button>
      </th>
    );
  };

  const currentPosKey = navPositionKey(activeNav);
  const displayedUsage = last && last.positionKey === currentPosKey ? last : null;
  const allocations: Allocation[] | null = displayedUsage ? displayedUsage.page.items : null;
  const displayRows = (allocations ?? []).map((alloc, i) => ({ alloc, i }));
  if (sort) {
    displayRows.sort((left, right) => {
      const a = BigInt(left.alloc[sort.field]);
      const b = BigInt(right.alloc[sort.field]);
      return (a < b ? -1 : a > b ? 1 : 0) * (sort.descending ? -1 : 1);
    });
  }
  const keepQuota = loading && refreshing && !quotaArrived && quota !== null;
  const showQuota = (!loading || quotaArrived || keepQuota) && quota !== null;
  const quotaReading = keepQuota ? t("loading") : undefined;

  const keepPage = loading && refreshing && !pageArrived && displayedUsage !== null;
  const showPage = !loading || pageArrived || keepPage;
  const hasConfirmedViewData = showQuota || (showPage && allocations !== null);
  const reading = displayedUsage?.stale ? t("staleWarning") : keepPage ? t("loading") : undefined;
  const focusInUsage = useRef<HTMLElement | null>(null);
  const focusLostDuringLoad = useRef(false);
  useEffect(() => {
    const target = focusInUsage.current;
    if (!target || (loading && !pageArrived)) return;
    if (!target.isConnected) {
      focusInUsage.current = null;
      focusLostDuringLoad.current = false;
      if (target.ownerDocument.activeElement === target.ownerDocument.body) {
        (retryRef.current ?? pagesRef.current)?.focus();
      }
      return;
    }
    if (!loading && focusLostDuringLoad.current && target.ownerDocument.activeElement === target.ownerDocument.body) {
      focusInUsage.current = null;
      focusLostDuringLoad.current = false;
      target.focus();
    }
  }, [loading, pageArrived, last, quota]);
  const nextCursor = displayedUsage ? displayedUsage.page.next_cursor ?? null : null;
  const currentPageNumber = displayedUsage ? displayedUsage.pageNumber : activeNav.cursors.length;
  const isSingleEmptyFirstPage =
    showPage && allocations !== null && allocations.length === 0 && activeNav.cursors.length === 1 && nextCursor === null;

  const readAt = (at: string, id: string) => (
    <time data-testid={id} dateTime={at}>
      {new Date(at).toLocaleString(locale === "fr" ? "fr-FR" : "en-US", {
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        timeZoneName: "shortOffset",
      })}
    </time>
  );

  const navigateTo = (target: UsageNavigationState) => {
    if (loading) return;
    void load(target, "navigate", false, true);
  };

  const handleRetry = () => {
    if (loading) return;
    const target = failedTargetNav ?? navRef.current;
    void load(target, failedTargetNav ? "navigate" : "refresh", false, Boolean(failedTargetNav));
  };

  const turn = (testId: string, label: string, cursors: readonly (string | null)[] | null) => {
    const unavailable = loading || !cursors;
    return (
      <Button
        variant="secondary"
        size="sm"
        data-testid={testId}
        aria-disabled={unavailable || undefined}
        className={unavailable ? "!cursor-not-allowed opacity-50" : undefined}
        onClick={() => {
          if (!unavailable && cursors) {
            navigateTo({ limit: activeNav.limit, cursors });
          }
        }}
      >
        {label}
      </Button>
    );
  };

  return (
    <div
      className="space-y-6"
      data-testid="usage-view"
      onFocusCapture={(event) => {
        focusInUsage.current = event.target as HTMLElement;
        focusLostDuringLoad.current = false;
      }}
      onBlurCapture={(event) => {
        const nextFocus = event.relatedTarget as Node | null;
        if (nextFocus && event.currentTarget.contains(nextFocus)) return;
        // AUI-4415: Distinguish voluntary blur (outside loading) from DOM replacement during loading.
        if (loading) {
          focusLostDuringLoad.current = true;
        } else {
          focusInUsage.current = null;
          focusLostDuringLoad.current = false;
        }
      }}
    >
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1
            data-view-heading
            tabIndex={-1}
            className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
          >
            {t("usageTitle")}
          </h1>
          <p className="mt-1 text-sm text-[var(--ink-secondary)]">{t("usageSub")}</p>
        </div>
        <div className="flex items-center gap-2">
          {loading && hasConfirmedViewData ? (
            <Badge tone="neutral" data-testid="quota-refresh-status">
              {t("loading")}
            </Badge>
          ) : null}
          <Badge tone="neutral">{t("notBillable")}</Badge>
        </div>
      </div>

      {loading && !hasConfirmedViewData ? <TableSkeleton rows={3} /> : null}

      {error !== null ? (
        <div
          role={loading ? "status" : "alert"}
          data-testid="usage-error-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-5 py-4 text-sm text-[var(--rose-ink)]"
        >
          <div className="space-y-0.5">
            <span>{loading ? t("loading") : error || t("unavailable")}</span>
            {!loading && failedTargetNav ? (
              <p className="text-xs font-medium">
                {t("usageNavFailedNotice")} ({t("usagePageLabel")} {failedTargetNav.cursors.length})
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!loading && cursorExpired ? (
              <Button
                variant="secondary"
                size="sm"
                data-testid="usage-expired-cursor-reset"
                onClick={() => navigateTo({ limit: activeNav.limit, cursors: [null] })}
              >
                {t("usageFirstPage")}
              </Button>
            ) : null}
            <Button
              ref={retryRef}
              variant="secondary"
              size="sm"
              data-testid="usage-allocations-retry"
              loading={loading}
              onClick={handleRetry}
            >
              {t("retry")}
            </Button>
          </div>
        </div>
      ) : null}

      {showQuota && quota ? (
        <Card>
          <CardHeader
            title={t("quotasTitle")}
            subtitle={`${t("maxTimeoutLabel")} : ${formatDurationSeconds(Number(quota.max_timeout_seconds), locale)}`}
            icon={<Gauge className="h-4 w-4" />}
            action={
              <TechDetailsButton
                detached
                subtitle={quotaReading}
                label={t("techDetailsShort")}
                entries={[
                  {
                    label: locale === "fr" ? "Identifiant de reçu" : "Read Receipt ID",
                    value: quota.read_receipt.request_id,
                  },
                  {
                    label: locale === "fr" ? "Identifiant d'événement d'audit" : "Audit Event ID",
                    value: quota.read_receipt.audit_event_id,
                  },
                ]}
              />
            }
          />
          <div className="px-5 pb-5">
            <QuotaGaugeChart quota={quota.quota} />
            {quota.evaluated_at ? (
              <p className="mt-2 text-xs text-[var(--ink-muted)]">
                {keepQuota ? <strong>{t("loading")} </strong> : null}
                {locale === "fr" ? "Quota lu le " : "Quota read on "}
                {readAt(quota.evaluated_at, "quota-read-at")}
              </p>
            ) : null}
          </div>
        </Card>
      ) : null}

      {canUsage ? (
        <div className="space-y-4">
          {showPage && allocations !== null && allocations.length === 0 ? (
            <EmptyState
              icon={<Layers className="h-6 w-6" />}
              title={t("noAllocationsTitle")}
              description={t("noAllocationsDesc")}
            />
          ) : null}

          <nav
            ref={pagesRef}
            tabIndex={-1}
            aria-label={t("usagePaginationNav")}
            data-testid="usage-pagination-nav"
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-xs"
          >
            <label className="inline-flex items-center gap-2 text-[var(--ink-secondary)]">
              <span>{t("usageRowsPerPage")}</span>
              <select
                data-testid="usage-page-size"
                value={activeNav.limit}
                disabled={loading}
                aria-disabled={loading || undefined}
                onChange={(e) => {
                  if (loading) return;
                  const raw =
                    e.target?.value ??
                    (e.currentTarget
                      ? String(USAGE_PAGE_SIZES[e.currentTarget.selectedIndex] ?? "")
                      : "");
                  const nextLimit = Number(raw) as UsagePageSize;
                  if (USAGE_PAGE_SIZES.includes(nextLimit)) {
                    navigateTo({ limit: nextLimit, cursors: [null] });
                  }
                }}
                className="min-h-[44px] h-11 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 text-xs font-medium text-[var(--ovpt-text-primary)] disabled:cursor-not-allowed disabled:opacity-55"
              >
                {USAGE_PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </label>

            {!isSingleEmptyFirstPage ? (
              <div className="flex flex-wrap items-center gap-2">
                {turn("usage-page-first", t("usageFirstPage"), activeNav.cursors.length > 1 ? [null] : null)}
                {turn(
                  "usage-page-prev",
                  t("usagePrevPage"),
                  activeNav.cursors.length > 1 ? activeNav.cursors.slice(0, -1) : null,
                )}
                <span
                  aria-live="polite"
                  data-testid="usage-page-indicator"
                  className="px-2 font-medium tabular-nums text-[var(--ink)]"
                >
                  {t("usagePageLabel")} {currentPageNumber}
                </span>
                {turn(
                  "usage-page-next",
                  t("next"),
                  nextCursor ? [...activeNav.cursors, nextCursor] : null,
                )}
              </div>
            ) : (
              <span
                aria-live="polite"
                data-testid="usage-page-indicator"
                className="px-2 font-medium tabular-nums text-[var(--ink-secondary)]"
              >
                {t("usagePageLabel")} {currentPageNumber}
              </span>
            )}
          </nav>

          {showPage && displayedUsage && (keepPage || displayedUsage.stale || displayedUsage.page.evaluated_at) ? (
            <p
              className="text-sm text-[var(--ink-secondary)]"
              role="status"
              data-testid="usage-allocations-status"
            >
              {keepPage && <strong>{t("loading")} </strong>}
              {displayedUsage.stale && <strong>{t("staleWarning")} </strong>}
              {displayedUsage.page.evaluated_at ? (
                <>
                  {locale === "fr" ? "Allocations lues le " : "Allocations read on "}
                  {readAt(displayedUsage.page.evaluated_at, "allocation-read-at")}
                </>
              ) : null}
            </p>
          ) : null}

          {showPage && displayedUsage?.page.read_receipt ? (
            <TechDetailsButton
              subtitle={reading}
              label={locale === "fr" ? "Reçu de lecture des allocations" : "Allocation read receipt"}
              entries={[
                {
                  label: locale === "fr" ? "Identifiant de reçu" : "Read Receipt ID",
                  value: displayedUsage.page.read_receipt.request_id,
                },
                {
                  label: locale === "fr" ? "Identifiant d'événement d'audit" : "Audit Event ID",
                  value: displayedUsage.page.read_receipt.audit_event_id,
                },
              ]}
            />
          ) : null}

          {showPage && allocations !== null && allocations.length > 0 ? (
              <Card className="overflow-hidden">
                <div
                  data-testid="usage-sort-scope-note"
                  className="border-b border-[var(--border)] bg-[var(--bg-subtle)] px-4 py-2 text-xs text-[var(--ink-secondary)]"
                >
                  {locale === "fr"
                    ? `Tri local sur cette page uniquement (Page ${currentPageNumber}) : Durée, CPU et Mémoire classent les lignes affichées sans modifier les autres pages.`
                    : `Local sort on this page only (Page ${currentPageNumber}): Duration, CPU, and Memory sort displayed rows without reordering other pages.`}
                </div>
                <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={t("usageTitle")}>
                  <table className="ag-table ag-table-stack">
                    <thead className="ag-measure-head">
                      <tr>
                        <th>{locale === "fr" ? "Exécution" : "Run"}</th>
                        <th>{locale === "fr" ? "Moteur" : "Runtime"}</th>
                        {measureHeader("duration_ns", t("durationColumn"))}
                        {measureHeader("cpu_millicore_nanoseconds", t("cpu"))}
                        {measureHeader("memory_byte_nanoseconds", t("memory"))}
                        <th>{t("date")}</th>
                        <th>{locale === "fr" ? "Repère worker" : "Worker ref"}</th>
                        <th className="text-right">{t("actions")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {displayRows.map(({ alloc, i }) => {
                        const rowNumber =
                          ((displayedUsage?.pageNumber ?? 1) - 1) * (displayedUsage?.limit ?? activeNav.limit) + i + 1;
                        const memLabel = formatGibSeconds(alloc.memory_byte_nanoseconds, locale);
                        const humanMemLabel = locale === "fr" ? memLabel.replace("GiB", "Gio") : memLabel;
                        const workerRef = formatWorkerRef(alloc.worker_id);
                        return (
                          <tr key={alloc.attempt_id}>
                            <td
                              data-label={locale === "fr" ? "Exécution" : "Execution"}
                              className="font-medium text-[var(--ovpt-text-primary)]"
                            >
                              {locale === "fr" ? `Exécution #${rowNumber}` : `Run #${rowNumber}`}
                            </td>
                            <td data-label={locale === "fr" ? "Moteur" : "Runtime"}>
                              <Badge tone="neutral">{humanRuntimeLabel(alloc.source.runtime_kind)}</Badge>
                            </td>
                            <td data-label={t("durationColumn")} className="tabular-nums text-xs">
                              {formatPerSecond(alloc.duration_ns, locale)} s
                            </td>
                            <td
                              data-label={t("cpu")}
                              className="tabular-nums text-xs"
                              title={`${formatPerSecond(alloc.cpu_millicore_nanoseconds, locale)} mCPU·s`}
                            >
                              {formatVcpuSeconds(alloc.cpu_millicore_nanoseconds, locale)}
                            </td>
                            <td
                              data-label={t("memory")}
                              className="tabular-nums text-xs"
                              title={memLabel}
                            >
                              {humanMemLabel}
                            </td>
                            <td data-label={t("date")}>
                              {Number.isFinite(Date.parse(alloc.finished_at)) ? (
                                <RelativeTime iso={alloc.finished_at} className="text-xs text-[var(--ovpt-text-secondary)]" />
                              ) : (
                                <span>{alloc.finished_at} · {locale === "fr" ? "UTC du registre" : "Ledger UTC"}</span>
                              )}
                            </td>
                            <td
                              data-label={locale === "fr" ? "Repère worker" : "Worker ref"}
                              data-testid="usage-worker-ref"
                              className="text-xs font-medium text-[var(--ovpt-text-secondary)] whitespace-nowrap"
                            >
                              {workerRef}
                            </td>
                            <td data-label={t("actions")} className="text-right">
                              <TechDetailsButton
                                detached
                                subtitle={reading}
                                label={t("techDetailsShort")}
                                entries={[
                                  { label: locale === "fr" ? "Début" : "Started", value: alloc.started_at },
                                  { label: locale === "fr" ? "Fin" : "Finished", value: alloc.finished_at },
                                  { label: locale === "fr" ? "Durée (ns)" : "Duration (ns)", value: alloc.duration_ns },
                                  { label: "CPU (mCPU·ns)", value: alloc.cpu_millicore_nanoseconds },
                                  { label: locale === "fr" ? "Mémoire (octet·ns)" : "Memory (byte·ns)", value: alloc.memory_byte_nanoseconds },
                                  { label: locale === "fr" ? "Méthode" : "Method", value: String(alloc.method_version) },
                                  { label: t("provenance"), value: t("observed") },
                                  {
                                    label: locale === "fr" ? "Identifiant d’exécution (worker)" : "Worker ID",
                                    value: alloc.worker_id,
                                  },
                                  {
                                    label: locale === "fr" ? "Identifiant de tentative" : "Attempt ID",
                                    value: alloc.attempt_id,
                                  },
                                  { label: locale === "fr" ? "Identifiant de conteneur" : "Container ID", value: alloc.source.container_id },
                                  { label: locale === "fr" ? "Empreinte de spécification (SHA-256)" : "Spec Hash (SHA-256)", value: alloc.source.spec_hash },
                                  { label: locale === "fr" ? "Identifiant d'autorité" : "Authority ID", value: alloc.source.authority_id },
                                ]}
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </Card>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
