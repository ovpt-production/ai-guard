import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Box, Cpu, Layers, RefreshCw, Search, Server, ShieldCheck } from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { AUTO_REFRESH_MAX_PAGES, CADENCES, MAX_RESOURCE_PAGES, MAX_WORKER_PAGES, SUPERVISION_PAGE } from "../supervision-store.ts";
import { setPendingJournalScope } from "../journal-store.ts";
import { HumanSuperseded } from "../human-api.ts";
import type { HumanBroker, HumanContext, HumanResource, HumanWorker, Principal, ReadReceipt } from "../human-model.ts";
import { adminDestinationState, can } from "../access-model.ts";
import {
  formatGibibytes,
  humanBrokerLabel,
  humanBrokerState,
  humanPrincipalName,
  humanResourceKind,
  humanResourceLabel,
  humanRuntimeLabel,
  humanAttentionKind,
  humanWorkerLabel,
  humanWorkerNetwork,
  humanWorkerState,
  isPlural,
} from "../human-display.ts";
import { FILTER_ANNOUNCE_MS, heartbeatOfPreviousIncarnation, principalKey, shownOfLoaded } from "../supervision-model.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card } from "../ui/Card.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { Tabs } from "../ui/RadixPrimitives.tsx";
import { InspectionDrawer } from "../ui/InspectionDrawer.tsx";
import { cn } from "../ui/cn.ts";
import { getLocaleDefinition, pickLocalizedValue, translateMessage } from "../i18n/locales/index.ts";

function workerTone(state: HumanWorker["state"]): BadgeTone {
  if (state === "running") return "emerald";
  if (state === "in_doubt") return "amber";
  if (state === "cancelled") return "rose";
  if (state === "terminal") return "neutral";
  return "indigo";
}

function brokerTone(state: HumanBroker["state"]): BadgeTone {
  if (state === "current") return "emerald";
  if (state === "revoked" || state === "expired") return "rose";
  if (state === "stale" || state === "clock_uncertain") return "amber";
  return "neutral";
}

type Page<T> = {
  items: T[];
  next_cursor: string | null;
  has_more?: boolean;
  evaluated_at?: string;
  read_receipt?: ReadReceipt;
  runtime_inventory?: string;
};
type RegistryWindow<T> = Page<T> & {
  pages: number;
  oldest_read_at: string;
  latest_read_at: string;
};
type RegistrySource = "workers" | "brokers" | "resources";

// Keep supplied text distinct from a missing message, even if it matches a translation.
type ReadFailure = { message: string };
function readFailure(reason: unknown): ReadFailure {
  return { message: reason instanceof Error ? reason.message.trim() : "" };
}

async function readWindow<T>(
  read: (cursor: string | null) => Promise<Page<T>>,
  key: (row: T) => string, pages: number, previous?: RegistryWindow<T> | null,
): Promise<RegistryWindow<T>> {
  const rows = new Map((previous?.items ?? []).map(row => [key(row), row]));
  let cursor = previous?.next_cursor ?? null;
  let loaded = previous?.pages ?? 0;
  let lastPage: Page<T> | null = null;
  let oldestReadAt = previous?.oldest_read_at ?? "";
  let latestReadAt = previous?.latest_read_at ?? "";
  do {
    const page = await read(cursor);
    lastPage = page;
    const stamp = page.evaluated_at ?? page.read_receipt?.received_at ?? new Date().toISOString();
    if (!oldestReadAt) oldestReadAt = stamp;
    latestReadAt = stamp;
    for (const row of page.items) rows.set(key(row), row);
    loaded++;
    cursor = page.next_cursor;
  } while (cursor && loaded < pages);
  return {
    items: [...rows.values()],
    next_cursor: cursor,
    has_more: lastPage?.has_more ?? Boolean(cursor),
    ...(lastPage?.evaluated_at ? { evaluated_at: lastPage.evaluated_at } : {}),
    ...(lastPage?.read_receipt ? { read_receipt: lastPage.read_receipt } : {}),
    ...(lastPage?.runtime_inventory ? { runtime_inventory: lastPage.runtime_inventory } : {}),
    pages: loaded,
    oldest_read_at: oldestReadAt || new Date().toISOString(),
    latest_read_at: latestReadAt || new Date().toISOString(),
  };
}

type DetailItem =
  | { kind: "worker"; item: HumanWorker; index: number }
  | { kind: "broker"; item: HumanBroker; index: number }
  | { kind: "resource"; item: HumanResource; index: number };

type DetailUrlRef = { kind: DetailItem["kind"]; id: string };

export type AttentionTarget = { kind: "worker" | "broker"; id: string };

function formatSupervisionVcpu(cpuMillis: number, locale: "fr" | "en"): string {
  const vcpu = cpuMillis / 1000;
  return `${vcpu.toLocaleString(getLocaleDefinition(locale).intlTag, { maximumFractionDigits: 2 })} vCPU`;
}

function readSupervisionUrlState(): { tab: string | null; q: string; hasQ: boolean; detail: DetailUrlRef | null } {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return { tab: null, q: "", hasQ: false, detail: null };
  }
  const params = new URLSearchParams(window.location.search);
  const rawTab = params.get("tab");
  const tab = rawTab === "workers" || rawTab === "brokers" || rawTab === "resources" ? rawTab : null;
  const dk = params.get("dk");
  const di = params.get("di");
  const detail: DetailUrlRef | null =
    (dk === "worker" || dk === "broker" || dk === "resource") && di && di.trim()
      ? { kind: dk, id: di }
      : null;
  return { tab, q: params.get("q") ?? "", hasQ: params.has("q"), detail };
}

function writeSupervisionUrlState(
  tab: string,
  defaultTab: string,
  detail: DetailItem | null,
  push = false,
  preservePendingDetail = false,
): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (tab && tab !== defaultTab) params.set("tab", tab);
    else params.delete("tab");
    if (detail) {
      const id =
        detail.kind === "worker"
          ? detail.item.worker_id
          : detail.kind === "broker"
            ? detail.item.broker_id
            : `${detail.item.resource.kind}:${detail.item.resource.resource_id}`;
      params.set("dk", detail.kind);
      params.set("di", id);
    } else if (!preservePendingDetail) {
      params.delete("dk");
      params.delete("di");
    }
    const qs = params.toString();
    const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}`;
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl === currentUrl) return;
    if (push) window.history.pushState(window.history.state, "", nextUrl);
    else window.history.replaceState(window.history.state, "", nextUrl);
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

function supervisionSourceLabel(source: RegistrySource, locale: "fr" | "en"): string {
  if (source === "workers") return translateMessage(locale, "workers");
  if (source === "brokers") return translateMessage(locale, "brokers");
  return translateMessage(locale, "resources");
}

export function SupervisionView({
  initialTarget,
  api,
  context,
  principal,
  refreshSignal,
  initialSearch = "",
  onSearchChange,
  onNavigate,
  onBudgetRecovered,
}: {
  api: HumanApiClient;
  context: HumanContext;
  principal: Principal;
  refreshSignal: number;
  initialSearch?: string;
  onSearchChange?: (term: string) => void;
  initialTarget?: AttentionTarget;
  onNavigate?: (view: string) => void;
  onBudgetRecovered?: () => void;
}) {
  const { t, locale } = useI18n();
  const canWorkers = can(context, "workers_read");
  const canBrokers = can(context, "brokers_read");
  const canResources = can(context, "resources_read");
  const canConfiguration = adminDestinationState(context, "configuration") === "view";
  const canJournal = can(context, "events_read_metadata");

  const previousHeartbeat = t("SupervisionView.heartbeat_from_a_previous_in_16a020");
  const defaultTab = canWorkers ? "workers" : canBrokers ? "brokers" : "resources";
  const initialUrl = useMemo(readSupervisionUrlState, []);
  const initialTab =
    initialUrl.tab === "workers" && canWorkers
      ? "workers"
      : initialUrl.tab === "brokers" && canBrokers
        ? "brokers"
        : initialUrl.tab === "resources" && canResources
          ? "resources"
          : defaultTab;
  const [tab, setTab] = useState<string>(initialTab);
  const viewRef = useRef<HTMLDivElement>(null);
  const retryBtnRef = useRef<HTMLButtonElement>(null);
  const workersEnd = useRef<HTMLDivElement>(null);
  const brokersEnd = useRef<HTMLDivElement>(null);
  const resourcesEnd = useRef<HTMLDivElement>(null);
  // AUI-3199: Explicit URL `q` takes priority over remembered cross-view initialSearch.
  const [search, setSearch] = useState(() => (initialUrl.hasQ ? initialUrl.q : initialSearch));
  const onSearchChangeRef = useRef(onSearchChange);
  onSearchChangeRef.current = onSearchChange;
  const onBudgetRecoveredRef = useRef(onBudgetRecovered);
  onBudgetRecoveredRef.current = onBudgetRecovered;
  const prevDefaultTabRef = useRef(defaultTab);
  const [pages, setPages] = useState<{
    workers: RegistryWindow<HumanWorker> | null;
    brokers: RegistryWindow<HumanBroker> | null;
    resources: RegistryWindow<HumanResource> | null;
  }>({ workers: null, brokers: null, resources: null });
  const workers = pages.workers?.items ?? null;
  const brokers = pages.brokers?.items ?? null;
  const resources = pages.resources?.items ?? null;
  const [loading, setLoading] = useState(true);
  const [errorsBySource, setErrorsBySource] = useState<Partial<Record<RegistrySource, ReadFailure>>>({});
  const [retryingError, setRetryingError] = useState(false);
  const [detail, setDetail] = useState<DetailItem | null>(null);
  const [pendingUrlDetail, setPendingUrlDetail] = useState<DetailUrlRef | null>(initialUrl.detail);
  const [urlDetailMissing, setUrlDetailMissing] = useState(false);
  const [pendingTarget, setPendingTarget] = useState(initialTarget);
  const [targetMissing, setTargetMissing] = useState(false);
  const [cadence, setCadence] = useState<number>(0);
  const cadenceRef = useRef(cadence);
  cadenceRef.current = cadence;
  const [docHidden, setDocHidden] = useState(
    () => typeof document !== "undefined" && document.visibilityState === "hidden",
  );
  const [autoPaused, setAutoPaused] = useState<"" | "hidden" | "window" | "budget">("");
  const abortRef = useRef<AbortController | null>(null);
  const fleetCadenceAbortRef = useRef<AbortController | null>(null);
  const windowRef = useRef(pages);
  const manualRefreshPendingRef = useRef(false);
  const prevRefreshSignalRef = useRef(refreshSignal);
  const [manualRefreshEpoch, setManualRefreshEpoch] = useState(0);
  type PageSource = "workers" | "brokers" | "resources";
  type MoreStatus = ReadFailure | true | null;
  const pending = useRef(new Set<PageSource>());
  const moreAbortRefs = useRef<Partial<Record<PageSource, AbortController>>>({});
  const [moreBySource, setMoreBySource] = useState<Partial<Record<PageSource, MoreStatus>>>({});
  const activeStatus = tab === "workers" || tab === "brokers" || tab === "resources" ? moreBySource[tab] : null;
  const readWorkers = useCallback((signal: AbortSignal, append = false) => readWindow(
    cursor => api.workers(cursor, signal, SUPERVISION_PAGE), row => row.worker_id,
    windowRef.current.workers?.pages ?? 1, append ? windowRef.current.workers : null,
  ), [api]);
  const readBrokers = useCallback((signal: AbortSignal, append = false) => readWindow(
    cursor => api.brokers(cursor, signal, SUPERVISION_PAGE), row => row.broker_id,
    windowRef.current.brokers?.pages ?? 1, append ? windowRef.current.brokers : null,
  ), [api]);
  const readResources = useCallback((signal: AbortSignal, append = false) => readWindow(
    cursor => api.resources(cursor, signal, SUPERVISION_PAGE), row => JSON.stringify([row.resource.kind, row.resource.resource_id]),
    windowRef.current.resources?.pages ?? 1, append ? windowRef.current.resources : null,
  ), [api]);

  useEffect(() => {
    if (prevDefaultTabRef.current !== defaultTab) {
      prevDefaultTabRef.current = defaultTab;
      setTab(defaultTab);
    }
  }, [defaultTab]);

  const navigateTab = useCallback((nextTab: string) => {
    setTab(nextTab);
    writeSupervisionUrlState(nextTab, defaultTab, detail, true, pendingUrlDetail !== null);
  }, [defaultTab, detail, pendingUrlDetail]);

  const openDetail = useCallback((next: DetailItem | null) => {
    setDetail(next);
    if (next !== null) {
      setPendingUrlDetail(null);
      setUrlDetailMissing(false);
    }
    writeSupervisionUrlState(tab, defaultTab, next, true, next === null && pendingUrlDetail !== null);
  }, [tab, defaultTab, pendingUrlDetail]);

  const clearPendingUrlDetail = useCallback(() => {
    setPendingUrlDetail(null);
    setUrlDetailMissing(false);
    writeSupervisionUrlState(tab, defaultTab, detail, false, false);
  }, [tab, defaultTab, detail]);

  useEffect(() => {
    if (initialUrl.hasQ && initialUrl.q !== initialSearch) {
      onSearchChangeRef.current?.(initialUrl.q);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || window.location.protocol === "about:" || typeof window.addEventListener !== "function") {
      return;
    }
    const onPopState = () => {
      const next = readSupervisionUrlState();
      if (next.tab === "workers" && canWorkers) setTab("workers");
      else if (next.tab === "brokers" && canBrokers) setTab("brokers");
      else if (next.tab === "resources" && canResources) setTab("resources");
      else setTab(defaultTab);
      setSearch(next.q);
      onSearchChangeRef.current?.(next.q);
      if (!next.detail) {
        setDetail(null);
        setPendingUrlDetail(null);
      } else {
        setDetail(null);
        setUrlDetailMissing(false);
        setPendingUrlDetail(next.detail);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [canBrokers, canResources, canWorkers, defaultTab]);

  const [publishedSources, setPublishedSources] = useState<Partial<Record<RegistrySource, () => Promise<void>>>>({});
  const load: () => Promise<void> = useCallback(async () => {
    abortRef.current?.abort();
    fleetCadenceAbortRef.current?.abort();
    for (const src of ["workers", "brokers", "resources"] as const) {
      moreAbortRefs.current[src]?.abort();
      delete moreAbortRefs.current[src];
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setErrorsBySource({});
    pending.current.clear();
    setMoreBySource({});
    const sourceErrors: Partial<Record<RegistrySource, ReadFailure>> = {};

    const reconcileDetail = (
      kind: DetailItem["kind"],
      nextItems: HumanWorker[] | HumanBroker[] | HumanResource[] | null,
    ) => {
      setDetail((current): DetailItem | null => {
        if (!current || current.kind !== kind) return current;
        if (!nextItems) return null;
        if (current.kind === "worker") {
          const rows = nextItems as HumanWorker[];
          const index = rows.findIndex((item) => item.worker_id === current.item.worker_id);
          return index < 0 ? null : { kind: "worker", item: rows[index]!, index };
        }
        if (current.kind === "broker") {
          const rows = nextItems as HumanBroker[];
          const index = rows.findIndex((item) => item.broker_id === current.item.broker_id);
          return index < 0 ? null : { kind: "broker", item: rows[index]!, index };
        }
        const rows = nextItems as HumanResource[];
        const { kind: rk, resource_id } = current.item.resource;
        const index = rows.findIndex((item) => item.resource.kind === rk && item.resource.resource_id === resource_id);
        return index < 0 ? null : { kind: "resource", item: rows[index]!, index };
      });
    };

    const runSource = async <K extends RegistrySource>(
      source: K,
      enabled: boolean,
      reader: () => Promise<RegistryWindow<K extends "workers" ? HumanWorker : K extends "brokers" ? HumanBroker : HumanResource>>,
    ) => {
      if (!enabled) {
        if (controller.signal.aborted) return;
        windowRef.current = { ...windowRef.current, [source]: null };
        setPages((prev) => ({ ...prev, [source]: null }));
        setPublishedSources((prev) => ({ ...prev, [source]: load }));
        return;
      }
      try {
        const value = await reader();
        if (controller.signal.aborted) return;
        windowRef.current = { ...windowRef.current, [source]: value };
        setPages((prev) => ({ ...prev, [source]: value }));
        setPublishedSources((prev) => ({ ...prev, [source]: load }));
        reconcileDetail(
          source === "workers" ? "worker" : source === "brokers" ? "broker" : "resource",
          value.items as HumanWorker[] | HumanBroker[] | HumanResource[],
        );
      } catch (reason) {
        if (controller.signal.aborted || reason instanceof HumanSuperseded) return;
        const fail = readFailure(reason);
        sourceErrors[source] = fail;
        windowRef.current = { ...windowRef.current, [source]: null };
        setPages((prev) => ({ ...prev, [source]: null }));
        setPublishedSources((prev) => ({ ...prev, [source]: load }));
        reconcileDetail(
          source === "workers" ? "worker" : source === "brokers" ? "broker" : "resource",
          null,
        );
        setErrorsBySource((prev) => ({ ...prev, [source]: fail }));
      }
    };

    await Promise.all([
      runSource("workers", canWorkers, () => readWorkers(controller.signal)),
      runSource("brokers", canBrokers, () => readBrokers(controller.signal)),
      runSource("resources", canResources, () => readResources(controller.signal)),
    ]);

    if (controller.signal.aborted) return;
    setErrorsBySource(sourceErrors);
    setLoading(false);
    setRetryingError(false);
    if (Object.keys(sourceErrors).length === 0) {
      const btn = retryBtnRef.current;
      if (btn && btn.ownerDocument.activeElement === btn) {
        const activePanel = viewRef.current?.querySelector<HTMLElement>('[role="tabpanel"][data-state="active"]');
        (activePanel ?? viewRef.current)?.focus();
      }
    }
    if (manualRefreshPendingRef.current) {
      setManualRefreshEpoch((n) => n + 1);
    }
  }, [canBrokers, canResources, canWorkers, readBrokers, readResources, readWorkers]);

  // AUI-4401: Fleet cadence refresh is isolated on its own AbortController and refreshes only
  // fleet registries (workers & brokers), never re-reading resources or aborting resource pagination.
  const loadFleet = useCallback(async () => {
    if (!canWorkers && !canBrokers) return;
    fleetCadenceAbortRef.current?.abort();
    const controller = new AbortController();
    fleetCadenceAbortRef.current = controller;

    const runFleetSource = async <K extends "workers" | "brokers">(
      source: K,
      enabled: boolean,
      reader: () => Promise<RegistryWindow<K extends "workers" ? HumanWorker : HumanBroker>>,
    ) => {
      if (!enabled || pending.current.has(source)) return;
      try {
        const value = await reader();
        if (controller.signal.aborted) return;
        windowRef.current = { ...windowRef.current, [source]: value };
        setPages((prev) => ({ ...prev, [source]: value }));
        setErrorsBySource((prev) => {
          if (!prev[source]) return prev;
          const next = { ...prev };
          delete next[source];
          return next;
        });
        setDetail((current): DetailItem | null => {
          if (!current) return null;
          if (source === "workers" && current.kind === "worker") {
            const rows = value.items as HumanWorker[];
            const index = rows.findIndex((item) => item.worker_id === current.item.worker_id);
            return index < 0 ? null : { kind: "worker", item: rows[index]!, index };
          }
          if (source === "brokers" && current.kind === "broker") {
            const rows = value.items as HumanBroker[];
            const index = rows.findIndex((item) => item.broker_id === current.item.broker_id);
            return index < 0 ? null : { kind: "broker", item: rows[index]!, index };
          }
          return current;
        });
      } catch (reason) {
        if (controller.signal.aborted || reason instanceof HumanSuperseded) return;
        const fail = readFailure(reason);
        setErrorsBySource((prev) => ({ ...prev, [source]: fail }));
      }
    };

    await Promise.all([
      runFleetSource("workers", canWorkers, () => readWorkers(controller.signal)),
      runFleetSource("brokers", canBrokers, () => readBrokers(controller.signal)),
    ]);
  }, [canBrokers, canWorkers, readBrokers, readWorkers]);
  const loadFleetRef = useRef(loadFleet);
  loadFleetRef.current = loadFleet;

  const resumeAfterBudget = useCallback(async () => {
    abortRef.current?.abort();
    fleetCadenceAbortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setRetryingError(true);
    setErrorsBySource({});
    api.allowReadAfterOperatorAction?.();
    const probeSource: RegistrySource =
      tab === "workers" && canWorkers
        ? "workers"
        : tab === "brokers" && canBrokers
          ? "brokers"
          : tab === "resources" && canResources
            ? "resources"
            : canWorkers
              ? "workers"
              : canBrokers
                ? "brokers"
                : "resources";
    try {
      const probed =
        probeSource === "workers"
          ? await readWorkers(controller.signal)
          : probeSource === "brokers"
            ? await readBrokers(controller.signal)
            : await readResources(controller.signal);
      if (controller.signal.aborted) return;
      windowRef.current = { ...windowRef.current, [probeSource]: probed };
      setPages((prev) => ({ ...prev, [probeSource]: probed }));
      setPublishedSources((prev) => ({ ...prev, [probeSource]: load }));
      if (!api.readBudgetStopped) {
        onBudgetRecoveredRef.current?.();
        await load();
        return;
      }
    } catch (reason) {
      if (!controller.signal.aborted && !(reason instanceof HumanSuperseded)) {
        setErrorsBySource({ [probeSource]: readFailure(reason) });
      }
    }
    if (!controller.signal.aborted) {
      setLoading(false);
      setRetryingError(false);
    }
  }, [api, canBrokers, canResources, canWorkers, load, readBrokers, readResources, readWorkers, tab]);

  const errorEntries = useMemo(
    () =>
      (["workers", "brokers", "resources"] as const)
        .filter((src) => Boolean(errorsBySource[src]))
        .map((src) => ({ source: src, failure: errorsBySource[src]! })),
    [errorsBySource],
  );
  const error = errorEntries[0]?.failure ?? null;

  useEffect(() => {
    if (refreshSignal !== prevRefreshSignalRef.current) {
      prevRefreshSignalRef.current = refreshSignal;
      manualRefreshPendingRef.current = true;
    }
    void load();
    return () => {
      abortRef.current?.abort();
      fleetCadenceAbortRef.current?.abort();
      for (const src of ["workers", "brokers", "resources"] as const) {
        moreAbortRefs.current[src]?.abort();
        delete moreAbortRefs.current[src];
      }
    };
  }, [load, refreshSignal]);

  // AUI-4400: Keep visibilitychange listener mounted independently of pagination page counts
  // so returning from a hidden tab always re-evaluates and resumes cadence cleanly.
  useEffect(() => {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    const onVisibility = () => {
      const hidden = document.visibilityState === "hidden";
      setDocHidden(hidden);
      if (
        !hidden &&
        cadenceRef.current > 0 &&
        !api.readBudgetStopped &&
        (windowRef.current.workers?.pages ?? 1) <= AUTO_REFRESH_MAX_PAGES
      ) {
        void loadFleetRef.current();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [api]);

  useEffect(() => {
    if (cadence === 0) {
      setAutoPaused("");
      return;
    }
    if (api.readBudgetStopped) {
      setAutoPaused("budget");
      return;
    }
    if ((pages.workers?.pages ?? 1) > AUTO_REFRESH_MAX_PAGES) {
      setAutoPaused("window");
      return;
    }
    if (docHidden || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
      setAutoPaused("hidden");
      return;
    }
    setAutoPaused("");
    const timer = setInterval(() => {
      if (api.readBudgetStopped) {
        setAutoPaused("budget");
        return;
      }
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        setDocHidden(true);
        setAutoPaused("hidden");
        return;
      }
      void loadFleet();
    }, cadence);
    return () => {
      clearInterval(timer);
    };
  }, [api, cadence, docHidden, loadFleet, pages.workers?.pages]);

  useEffect(() => {
    if (!pendingUrlDetail || loading) return;
    if (pendingUrlDetail.kind === "worker") {
      if (!canWorkers) {
        setUrlDetailMissing(true);
        return;
      }
      if (!workers) return;
      const index = workers.findIndex((row) => row.worker_id === pendingUrlDetail.id);
      if (index >= 0) {
        setTab("workers");
        setDetail({ kind: "worker", item: workers[index]!, index });
        setPendingUrlDetail(null);
        setUrlDetailMissing(false);
      } else {
        setTab("workers");
        setUrlDetailMissing(true);
      }
    } else if (pendingUrlDetail.kind === "broker") {
      if (!canBrokers) {
        setUrlDetailMissing(true);
        return;
      }
      if (!brokers) return;
      const index = brokers.findIndex((row) => row.broker_id === pendingUrlDetail.id);
      if (index >= 0) {
        setTab("brokers");
        setDetail({ kind: "broker", item: brokers[index]!, index });
        setPendingUrlDetail(null);
        setUrlDetailMissing(false);
      } else {
        setTab("brokers");
        setUrlDetailMissing(true);
      }
    } else if (pendingUrlDetail.kind === "resource") {
      if (!canResources) {
        setUrlDetailMissing(true);
        return;
      }
      if (!resources) return;
      const index = resources.findIndex(
        (row) => `${row.resource.kind}:${row.resource.resource_id}` === pendingUrlDetail.id,
      );
      if (index >= 0) {
        setTab("resources");
        setDetail({ kind: "resource", item: resources[index]!, index });
        setPendingUrlDetail(null);
        setUrlDetailMissing(false);
      } else {
        setTab("resources");
        setUrlDetailMissing(true);
      }
    }
  }, [brokers, canBrokers, canResources, canWorkers, loading, pendingUrlDetail, resources, workers]);

  useEffect(() => {
    if (!pendingTarget || loading) return;
    if (error && (pendingTarget.kind === "worker" ? workers : brokers) === null) return;
    if (detail) {
      setPendingTarget(undefined);
      setTargetMissing(false);
      return;
    }
    if (pendingTarget.kind === "worker") {
      const list = workers ?? [];
      const index = list.findIndex((row) => row.worker_id === pendingTarget.id);
      const item = list[index];
      if (item) {
        setTab("workers");
        setDetail({ kind: "worker", item, index });
      } else {
        setTargetMissing(true);
        return;
      }
    } else {
      const list = brokers ?? [];
      const index = list.findIndex((row) => row.broker_id === pendingTarget.id);
      const item = list[index];
      if (item) {
        setTab("brokers");
        setDetail({ kind: "broker", item, index });
      } else {
        setTargetMissing(true);
        return;
      }
    }
    setTargetMissing(false);
    setPendingTarget(undefined);
  }, [pendingTarget, loading, error, detail, workers, brokers]);

  function continuation(source: PageSource, cap: number) {
    const window = pages[source];
    const moreStatus = moreBySource[source];
    const setMoreStatus = (value: MoreStatus) =>
      setMoreBySource((prev) => ({ ...prev, [source]: value }));
    if (!window?.next_cursor) return null;
    if (window.pages >= cap) {
      return (
        <p className="mt-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-2.5 text-xs text-[var(--ovpt-text-secondary)]">
          {t("SupervisionView.display_limit_reached_3380b1")}
        </p>
      );
    }
    const more = async () => {
      if (pending.current.has(source) || window !== windowRef.current[source]) return;
      moreAbortRefs.current[source]?.abort();
      const moreController = new AbortController();
      moreAbortRefs.current[source] = moreController;
      const signal = moreController.signal;
      pending.current.add(source);
      setMoreStatus(true);
      try {
        const next = source === "workers"
          ? { workers: await readWorkers(signal, true) }
          : source === "brokers"
            ? { brokers: await readBrokers(signal, true) }
            : { resources: await readResources(signal, true) };
        if (signal.aborted) return;
        windowRef.current = { ...windowRef.current, ...next };
        const received = windowRef.current[source];
        if (!received?.next_cursor || received.pages >= cap) {
          const end =
            source === "workers"
              ? workersEnd.current
              : source === "brokers"
                ? brokersEnd.current
                : resourcesEnd.current;
          const active = end?.ownerDocument.activeElement;
          if (active && end?.contains(active)) {
            (end.closest<HTMLElement>('[role="tabpanel"]') ?? viewRef.current)?.focus();
          }
        }
        setPages(windowRef.current);
        // The merge keeps existing positions, but replaces repeated rows with their latest values.
        setDetail(current => {
          if (current?.kind === "worker" && next.workers)
            return { ...current, item: next.workers.items[current.index]! };
          if (current?.kind === "broker" && next.brokers)
            return { ...current, item: next.brokers.items[current.index]! };
          if (current?.kind === "resource" && next.resources)
            return { ...current, item: next.resources.items[current.index]! };
          return current;
        });
        setMoreStatus(null);
      } catch (reason) {
        if (!signal.aborted) setMoreStatus(reason instanceof HumanSuperseded ? null :
          readFailure(reason));
      } finally {
        if (moreAbortRefs.current[source] === moreController) delete moreAbortRefs.current[source];
        if (!signal.aborted) pending.current.delete(source);
      }
    };
    const label = t("egressLoadMore");
    const isBusy = loading || moreStatus === true;
    return (
      <Button
        data-testid={`supervision-more-${source}`}
        loading={moreStatus === true}
        aria-disabled={isBusy}
        className={isBusy ? "mt-4 !cursor-not-allowed" : "mt-4"}
        onClick={loading ? undefined : more}
      >
        {label}
      </Button>
    );
  }

  const term = search.trim().toLowerCase();
  const terms = useMemo(
    () => term.normalize("NFC").split(/\s+/).filter(Boolean),
    [term],
  );
  const matches = useCallback((fields: string) => {
    const haystack = fields.toLowerCase().normalize("NFC");
    return terms.every((part) => haystack.includes(part));
  }, [terms]);

  const filteredWorkers = useMemo(
    () =>
      (workers ?? [])
        .map((item, index) => ({
          item,
          index,
          label: humanWorkerLabel(item, index, locale),
          stateLabel: humanWorkerState(item.state, locale),
          allocation: item.allocation_inconsistent ? humanAttentionKind("worker_allocation_inconsistent", locale) : "",
          memory: item.last_observation?.oom_killed === true ? humanAttentionKind("worker_oom_killed", locale) : "",
        }))
        .filter(
          ({ item, label, stateLabel, allocation, memory }) =>
            matches(`${label} ${item.state} ${stateLabel} ${item.runtime_kind} ${allocation} ${memory}`),
        ),
    [locale, matches, workers],
  );

  const filteredBrokers = useMemo(
    () =>
      (brokers ?? [])
        .map((item, index) => ({
          item,
          index,
          label: humanBrokerLabel(item, index, locale),
          stateLabel: humanBrokerState(item.state, locale),
          prevHb: heartbeatOfPreviousIncarnation(item) ? previousHeartbeat : "",
        }))
        .filter(
          ({ item, label, stateLabel, prevHb }) =>
            matches(
              `${label} ${item.state} ${stateLabel} ${item.authorities.map((a) => `${a.runtime_kind} ${humanRuntimeLabel(a.runtime_kind)}`).join(" ")} ${prevHb}`,
            ),
        ),
    [brokers, locale, matches, previousHeartbeat],
  );

  const filteredResources = useMemo(
    () =>
      (resources ?? [])
        .map((item, index) => ({
          item,
          index,
          label: humanResourceLabel(item, index, locale),
          kindLabel: humanResourceKind(item.resource.kind, locale),
          ownerName: humanPrincipalName(item.owner, {
            displayName: item.owner_display_name,
            isSelf: principalKey(item.owner) === principalKey(principal),
            locale,
          }),
          permText: [
            item.permissions.metadata ? t("permMetadata") : "",
            item.permissions.content ? t("permContent") : "",
            item.permissions.export ? t("permExport") : "",
          ]
            .filter(Boolean)
            .join(" "),
        }))
        .filter(
          ({ item, label, kindLabel, ownerName, permText }) =>
            matches(`${label} ${item.resource.kind} ${kindLabel} ${ownerName} ${permText}`),
        ),
    [locale, principal, resources, matches, t],
  );

  // Keep each published table while its own reader refreshes it, without waiting for slower sources.
  const showSource = (source: RegistrySource) => publishedSources[source] === load;
  const count = (shown: number, loaded: number | undefined, source: RegistrySource) => {
    if (loaded === undefined) return "—";
    if (!term) return loaded;
    const isMany = isPlural(loaded, locale);
    const key =
      source === "resources"
        ? isMany
          ? "SupervisionView.shownLoadedFemMany"
          : "SupervisionView.shownLoadedFemOne"
        : isMany
          ? "SupervisionView.shownLoadedMascMany"
          : "SupervisionView.shownLoadedMascOne";
    return t(key, { v0: shown, v1: loaded });
  };
  const noun = tab === "workers" ? "workers" : tab === "brokers" ? "brokers" : "resources";
  const loaded = (noun === "workers" ? workers : noun === "brokers" ? brokers : resources)?.length;
  const shown = (noun === "workers" ? filteredWorkers : noun === "brokers" ? filteredBrokers : filteredResources).length;
  const page = pages[noun]?.pages;
  const missingLabel = t("SupervisionView.the_selected_item_is_not_in_597b00");
  const resultLabel = loaded === undefined
    ? ""
    : pickLocalizedValue(locale, {
        fr: shownOfLoaded(noun, shown, loaded),
        en: t("SupervisionView.resultLabelPair", {
          v0: t(noun),
          v1: t("SupervisionView.shownLoadedMascMany", { v0: shown, v1: loaded }),
        }),
      });
  const [announcement, setAnnouncement] = useState("");
  const focusList = useRef({ tab, search, due: 0, missing: false, announceTarget: false });
  const published = useRef({ message: "", page: undefined as number | undefined, pending: false });
  useEffect(() => {
    const list = focusList.current;
    if (list.tab !== tab || list.search !== search) {
      list.tab = tab;
      list.search = search;
      list.due = Date.now() + FILTER_ANNOUNCE_MS;
      list.announceTarget = false;
      published.current.pending = true;
    }
    if (manualRefreshPendingRef.current && !loading) {
      manualRefreshPendingRef.current = false;
      list.due = 0;
      published.current.pending = true;
    }
    if (list.missing !== targetMissing) {
      list.missing = targetMissing;
      list.announceTarget = targetMissing;
    }
    if (loading) return;
    const message = list.announceTarget ? missingLabel : resultLabel;
    if (!message) {
      published.current = { message, page, pending: false };
      setAnnouncement("");
      return;
    }
    const last = published.current;
    if (!last.pending && last.message === message && last.page === page) return;
    let repeat: ReturnType<typeof setTimeout> | undefined;
    const publish = () => {
      published.current = { message, page, pending: false };
      setAnnouncement(message);
    };
    const timer = setTimeout(() => {
      if (last.message === message) {
        setAnnouncement("");
        last.message = "";
        repeat = setTimeout(publish, 100);
      } else publish();
    }, Math.max(0, list.due - Date.now()));
    return () => { clearTimeout(timer); clearTimeout(repeat); };
  }, [loading, manualRefreshEpoch, missingLabel, resultLabel, page, search, tab, targetMissing]);

  const noMatch = t("SupervisionView.no_match_among_the_loaded_ro_9d6dab");

  const renderFreshnessBar = (source: RegistrySource) => {
    const win = pages[source];
    if (!win) return null;
    const readStamp = win.evaluated_at ?? win.read_receipt?.received_at ?? win.latest_read_at;
    const partial = Boolean(win.has_more || win.next_cursor);
    const fmt = new Intl.DateTimeFormat(getLocaleDefinition(locale).intlTag, {
      dateStyle: "short",
      timeStyle: "medium",
    });
    return (
      <p
        data-testid={`supervision-freshness-${source}`}
        className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ovpt-text-secondary)]"
      >
        <span>
          {t("SupervisionView.last_confirmed_read_b70db7")}
          <time dateTime={readStamp}>{fmt.format(new Date(readStamp))}</time>
        </span>
        {win.pages > 1 && win.oldest_read_at !== win.latest_read_at ? (
          <span>
            · {t("SupervisionView.oldest_page_6df579")}
            <time dateTime={win.oldest_read_at}>{fmt.format(new Date(win.oldest_read_at))}</time>
          </span>
        ) : null}
        <span>
          ·{" "}
          {partial
            ? t("SupervisionView.partial_scope_more_pages_ava_fd503a")
            : t("SupervisionView.end_of_registry_at_this_read_b821ac")}
        </span>
        {source === "workers" && win.runtime_inventory === "unknown" ? (
          <span>
            ·{" "}
            {t("SupervisionView.runtime_inventory_unknown_sn_c3e671")}
          </span>
        ) : null}
      </p>
    );
  };

  const availableRegistryLabels = useMemo(() => {
    const labels: string[] = [];
    if (canWorkers) labels.push(supervisionSourceLabel("workers", locale));
    if (canBrokers) labels.push(supervisionSourceLabel("brokers", locale));
    if (canResources) labels.push(supervisionSourceLabel("resources", locale));
    return labels;
  }, [canBrokers, canResources, canWorkers, locale]);

  const searchAccessibleLabel =
    t("SupervisionView.filter_loaded_fleet_rows_d9055d", { v0: availableRegistryLabels.join(", ") });

  const searchScopeText =
    (availableRegistryLabels.length > 1 ? t("SupervisionView.filters_all_loaded_registrie_d0f1bc", { v0: availableRegistryLabels.length, v1: availableRegistryLabels.join(", ") }) : t("SupervisionView.filters_loaded_rows_9d9be1", { v0: availableRegistryLabels[0] ?? "" }));

  return (
    <div ref={viewRef} tabIndex={-1} className="space-y-6" data-testid="supervision-view">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 data-view-heading tabIndex={-1} className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]">
            {t("supervisionTitle")}
          </h1>
          <p className="mt-1 text-sm text-[var(--ink-secondary)]">{t("supervisionSub")}</p>
          <span data-testid="supervision-status" className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t("SupervisionView.fleet_refresh_cadence_b89bfd")}
            data-testid="supervision-cadence-group"
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] p-1"
          >
            {CADENCES.map((ms) => {
              const labelText =
                ms === 0
                  ? t("manual")
                  : ms === 30000
                    ? "30 s"
                    : "2 min";
              return (
                <button
                  key={ms}
                  type="button"
                  aria-pressed={cadence === ms}
                  data-testid={`supervision-cadence-${ms}`}
                  onClick={() => setCadence(ms)}
                  className={cn(
                    "min-h-8 rounded-lg px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors",
                    cadence === ms
                      ? "bg-[var(--primary)] text-[var(--primary-ink)]"
                      : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                  )}
                >
                  {labelText}
                </button>
              );
            })}
          </div>

          <Button
            variant="secondary"
            size="sm"
            loading={loading && manualRefreshPendingRef.current}
            data-testid="supervision-manual-refresh"
            onClick={() => {
              manualRefreshPendingRef.current = true;
              void load();
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("refresh")}</span>
          </Button>

          <div className="w-full sm:w-72 xl:w-80 space-y-1">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--ink-muted)]"
                aria-hidden="true"
              />
              <input
                type="search"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  onSearchChange?.(e.target.value);
                }}
                data-testid="supervision-search-input"
                aria-describedby="supervision-search-scope"
                placeholder={
                  t("SupervisionView.filter_loaded_fleet_rows_8de23b")
                }
                aria-label={searchAccessibleLabel}
                className="h-9 w-full rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] pl-9 pr-3 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)]"
              />
            </div>
            <p
              id="supervision-search-scope"
              data-testid="supervision-search-scope"
              className="text-[11px] text-[var(--ovpt-text-secondary)]"
            >
              {searchScopeText}
            </p>
          </div>

          {search.trim().length > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              data-testid="supervision-reset-filters-btn"
              onClick={() => {
                setSearch("");
                onSearchChange?.("");
                if (typeof window !== "undefined" && window.location.protocol !== "about:") {
                  try {
                    const params = new URLSearchParams(window.location.search);
                    if (params.has("q")) {
                      params.delete("q");
                      const qs = params.toString();
                      window.history.replaceState(
                        window.history.state,
                        "",
                        `${window.location.pathname}${qs ? `?${qs}` : ""}`,
                      );
                    }
                  } catch {
                    // Ignore in opaque-origin test harnesses
                  }
                }
              }}
            >
              {t("resetFilters")}
            </Button>
          ) : null}
        </div>
      </div>

      {autoPaused ? (
        <p
          data-testid="supervision-cadence-paused"
          className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-2 text-xs text-[var(--ovpt-text-secondary)]"
        >
          {autoPaused === "budget"
            ? t("SupervisionView.automatic_refresh_stopped_du_d89a7e")
            : autoPaused === "window"
              ? t("SupervisionView.automatic_refresh_paused_bey_08a34b")
              : t("SupervisionView.automatic_refresh_paused_whi_f5decf")}
        </p>
      ) : null}

      {urlDetailMissing && pendingUrlDetail ? (
        <div
          role="status"
          data-testid="supervision-url-detail-missing"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-4 py-3 text-xs font-medium text-[var(--amber-ink)]"
        >
          <span>
            {t("SupervisionView.item_outside_current_page_or_40a248")}
            {(pendingUrlDetail.kind === "worker"
              ? pages.workers?.has_more || pages.workers?.next_cursor
              : pendingUrlDetail.kind === "broker"
                ? pages.brokers?.has_more || pages.brokers?.next_cursor
                : pages.resources?.has_more || pages.resources?.next_cursor)
              ? t("SupervisionView.load_more_pages_to_locate_it_b0a322")
              : ""}
          </span>
          <Button
            variant="secondary"
            size="sm"
            data-testid="supervision-url-detail-clear"
            onClick={clearPendingUrlDetail}
          >
            {t("SupervisionView.clear_reference_07322d")}
          </Button>
        </div>
      ) : null}

      {targetMissing ? (
        <p className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-4 py-3 text-xs font-medium text-[var(--amber-ink)]">
          {missingLabel}
          {(pendingTarget?.kind === "broker" ? pages.brokers?.has_more || pages.brokers?.next_cursor : pages.workers?.has_more || pages.workers?.next_cursor)
            ? t("SupervisionView.more_pages_exist_in_the_cont_71cfe9")
            : ""}
        </p>
      ) : null}

      {api.readBudgetStopped ? (
        <div
          role="alert"
          data-testid="supervision-budget-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-5 py-4 text-sm text-[var(--amber-ink)]"
        >
          <span>
            {t("SupervisionView.reads_suspended_durable_read_783b04")}
          </span>
          <Button
            variant="secondary"
            size="sm"
            loading={loading}
            data-testid="supervision-budget-resume"
            onClick={() => void resumeAfterBudget()}
          >
            {t("SupervisionView.resume_after_operator_action_c5e735")}
          </Button>
        </div>
      ) : (errorEntries.length > 0 || retryingError) ? (
        <div data-testid="supervision-alert-loading"
          role={loading ? "group" : "alert"}
          aria-busy={loading}
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-5 py-4 text-sm text-[var(--rose-ink)]"
        >
          <span>
            {loading
              ? t("loading")
              : errorEntries.length === 1
                ? errorEntries[0]!.failure.message || t("unavailable")
                : errorEntries
                    .map(({ source, failure }) => `${supervisionSourceLabel(source, locale)} : ${failure.message || t("unavailable")}`)
                    .join(" · ")}
          </span>
          <Button
            ref={retryBtnRef}
            variant="secondary"
            size="sm"
            loading={loading}
            data-testid="supervision-retry-btn"
            onClick={() => {
              setRetryingError(true);
              void load();
            }}
          >
            {t("retry")}
          </Button>
        </div>
      ) : null}

      {activeStatus && activeStatus !== true ? (
        <p data-testid="supervision-alert-unavailable"
          role="alert"
          className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-4 py-3 text-xs font-medium text-[var(--rose-ink)]"
        >
          {activeStatus.message || t("unavailable")}
        </p>
      ) : null}
      <Tabs.Root value={tab} onValueChange={navigateTab} className="space-y-4">
        <Tabs.List
          aria-label={t("SupervisionView.supervision_registries_dd340c")}
          className="inline-flex flex-wrap gap-1 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-1 shadow-[var(--shadow-xs)]"
        >
          {canWorkers ? (
            <Tabs.Trigger
              value="workers"
              data-testid="supervision-tab-workers"
              className="inline-flex min-h-[44px] sm:min-h-9 items-center gap-2 rounded-lg px-3.5 py-2 sm:py-1.5 text-xs font-medium text-[var(--ovpt-text-secondary)] cursor-pointer data-[state=active]:bg-[var(--primary)] data-[state=active]:text-[var(--primary-ink)]"
            >
              <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("workers")}</span>
              <span className="text-[11px] tabular-nums">{count(filteredWorkers.length, workers?.length, "workers")}</span>
            </Tabs.Trigger>
          ) : null}
          {canBrokers ? (
            <Tabs.Trigger
              value="brokers"
              data-testid="supervision-tab-brokers"
              className="inline-flex min-h-[44px] sm:min-h-9 items-center gap-2 rounded-lg px-3.5 py-2 sm:py-1.5 text-xs font-medium text-[var(--ovpt-text-secondary)] cursor-pointer data-[state=active]:bg-[var(--primary)] data-[state=active]:text-[var(--primary-ink)]"
            >
              <Server className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("brokers")}</span>
              <span className="text-[11px] tabular-nums">{count(filteredBrokers.length, brokers?.length, "brokers")}</span>
            </Tabs.Trigger>
          ) : null}
          {canResources ? (
            <Tabs.Trigger
              value="resources"
              data-testid="supervision-tab-resources"
              className="inline-flex min-h-[44px] sm:min-h-9 items-center gap-2 rounded-lg px-3.5 py-2 sm:py-1.5 text-xs font-medium text-[var(--ovpt-text-secondary)] cursor-pointer data-[state=active]:bg-[var(--primary)] data-[state=active]:text-[var(--primary-ink)]"
            >
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("resources")}</span>
              <span className="text-[11px] tabular-nums">{count(filteredResources.length, resources?.length, "resources")}</span>
            </Tabs.Trigger>
          ) : null}
        </Tabs.List>

        {/* Workers Tab */}
        {canWorkers ? (
          <Tabs.Content data-testid="supervision-tabpanel-workers" aria-busy={loading} value="workers">
            {!showSource("workers") ? (
              <TableSkeleton data-testid="supervision-loading" rows={4} />
            ) : workers === null ? (
              <p className="rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-5 py-6 text-center text-sm text-[var(--ovpt-text-secondary)]">
                {t("unavailable")}
              </p>
            ) : term && filteredWorkers.length === 0 ? (
              <p className="rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-5 py-6 text-center text-sm text-[var(--ovpt-text-secondary)]">
                {noMatch}
              </p>
            ) : filteredWorkers.length === 0 && pages.workers?.next_cursor ? null : filteredWorkers.length === 0 ? (
              <div className="space-y-4">
                <EmptyState data-testid="supervision-empty-no-workers-title"
                  icon={<Cpu className="h-6 w-6" />}
                  title={t("noWorkersTitle")}
                  description={t("noWorkersDesc")}
                  action={
                    !term && onNavigate ? (
                      <Button
                        variant="primary"
                        size="sm"
                        data-testid="supervision-goto-sessions"
                        onClick={() => onNavigate("/workspaces?tab=sessions")}
                      >
                        <span>{t("SupervisionView.open_sessions_workers_a29205")}</span>
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    ) : undefined
                  }
                />
                {!term ? (
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-3" data-testid="supervision-posture-guide">
                    {[
                      {
                        title: t("SupervisionView.1_container_isolation_026f62"),
                        desc:
                          t("SupervisionView.each_worker_starts_unprivile_2bf223"),
                      },
                      {
                        title: t("SupervisionView.2_cpu_ram_pid_limits_fa6acd"),
                        desc:
                          t("SupervisionView.configured_ceilings_are_enfo_55a4d8"),
                      },
                      {
                        title: t("SupervisionView.3_guaranteed_emergency_stop_9b236a"),
                        desc:
                          t("SupervisionView.an_operator_revocation_immed_f1f9bf"),
                      },
                    ].map((card) => (
                      <Card key={card.title} className="p-4 space-y-1.5">
                        <div className="flex items-center gap-2 text-xs font-semibold text-[var(--ink)]">
                          <ShieldCheck className="h-3.5 w-3.5 text-[var(--emerald-solid)] shrink-0" aria-hidden="true" />
                          <span>{card.title}</span>
                        </div>
                        <p className="text-xs leading-relaxed text-[var(--ink-muted)]">{card.desc}</p>
                      </Card>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <Card className="overflow-hidden">
                <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={t("workers")}>
                  <table className="ag-table ag-table-stack">
                    <thead>
                      <tr>
                        <th>{t("SessionsView.worker_7be8c8")}</th>
                        <th>{t("status")}</th>
                        <th>{t("SupervisionView.runtime_e7f3b8")}</th>
                        <th title={t("SupervisionView.configured_limits_cd72e9")}>CPU / RAM</th>
                        <th>{t("date")}</th>
                        <th className="text-right">{t("actions")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredWorkers.map(({ item, index, label, stateLabel, allocation, memory }) => (
                        <tr key={item.worker_id}>
                          <td data-label={t("SessionsView.worker_7be8c8")} className="font-medium text-[var(--ovpt-text-primary)]">
                            {label}
                          </td>
                          <td data-label={t("status")}>
                            <Badge data-testid={`supervision-badge-item-${item.worker_id}`} tone={workerTone(item.state)} dot>
                              {stateLabel}
                            </Badge>
                            {allocation && <Badge data-testid={`supervision-badge-item-2-${item.worker_id}`} tone="amber">{allocation}</Badge>}
                            {memory && <Badge data-testid={`supervision-badge-item-3-${item.worker_id}`} tone="rose">{memory}</Badge>}
                          </td>
                          <td data-label={t("SupervisionView.runtime_e7f3b8")}>{humanRuntimeLabel(item.runtime_kind)}</td>
                          <td
                            data-label="CPU / RAM"
                            title={`${item.cpu_millis.toLocaleString(getLocaleDefinition(locale).intlTag)} mCPU`}
                            className="tabular-nums text-xs text-[var(--ovpt-text-secondary)]"
                          >
                            {formatSupervisionVcpu(item.cpu_millis, locale)} · {formatGibibytes(item.memory_bytes, locale)}
                          </td>
                          <td data-label={t("date")}>
                            <RelativeTime iso={item.last_observation?.observed_at ?? null} className="text-xs text-[var(--ink-muted)]" />
                          </td>
                          <td data-label={t("actions")} className="text-right">
                            <Button data-testid={`supervision-btn-inspect-item-${item.worker_id}`} variant="ghost" size="sm" onClick={() => openDetail({ kind: "worker", item, index })}>
                              {t("inspect")}
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            )}
            {showSource("workers") ? renderFreshnessBar("workers") : null}
            <div className="contents" ref={workersEnd}>{showSource("workers") ? continuation("workers", MAX_WORKER_PAGES) : null}</div>
          </Tabs.Content>
        ) : null}

        {/* Brokers Tab */}
        {canBrokers ? (
          <Tabs.Content data-testid="supervision-tabpanel-brokers" aria-busy={loading} value="brokers">
            {!showSource("brokers") ? (
              <TableSkeleton data-testid="supervision-loading-2" rows={4} />
            ) : brokers === null ? (
              <p className="rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-5 py-6 text-center text-sm text-[var(--ovpt-text-secondary)]">
                {t("unavailable")}
              </p>
            ) : term && filteredBrokers.length === 0 ? (
              <p className="rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-5 py-6 text-center text-sm text-[var(--ovpt-text-secondary)]">
                {noMatch}
              </p>
            ) : filteredBrokers.length === 0 ? (
              <EmptyState data-testid="supervision-empty-no-brokers-title"
                icon={<Server className="h-6 w-6" />}
                title={t("noBrokersTitle")}
                description={
                  canConfiguration
                    ? t("noBrokersDesc")
                    : `${t("noBrokersDesc")} ${
                        t("SupervisionView.configuration_access_is_not_d7dbca")
                      }`
                }
                action={
                  !term && onNavigate && canConfiguration ? (
                    <Button data-testid="supervision-btn-view-configuration" variant="secondary" size="sm" onClick={() => onNavigate("configuration")}>
                      <span>{t("SupervisionView.view_configuration_aa0e26")}</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <Card className="overflow-hidden">
                <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={t("brokers")}>
                  <table className="ag-table ag-table-stack">
                    <thead>
                      <tr>
                        <th>{t("SupervisionView.broker_8155a1")}</th>
                        <th>{t("status")}</th>
                        <th>{t("SupervisionView.runtimes_682ce3")}</th>
                        <th>{t("SupervisionView.heartbeat_7db3c7")}</th>
                        <th>{t("expiresAt")}</th>
                        <th className="text-right">{t("actions")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredBrokers.map(({ item, index, label, stateLabel }) => (
                        <tr key={item.broker_id}>
                          <td data-label={t("SupervisionView.broker_8155a1")} className="font-medium text-[var(--ovpt-text-primary)]">
                            {label}
                          </td>
                          <td data-label={t("status")}>
                            <Badge data-testid={`supervision-badge-item-4-${item.broker_id}`} tone={brokerTone(item.state)} dot>
                              {stateLabel}
                            </Badge>
                          </td>
                          <td data-label={t("SupervisionView.runtimes_682ce3")}>
                            <div className="flex flex-wrap gap-1">
                              {item.authorities.map((a, i) => (
                                <Badge data-testid={`supervision-badge-item-5-${i}`} key={i} tone="neutral">
                                  {humanRuntimeLabel(a.runtime_kind)}
                                </Badge>
                              ))}
                            </div>
                          </td>
                          <td data-label={t("SupervisionView.heartbeat_7db3c7")}>
                            {heartbeatOfPreviousIncarnation(item) ? <span>{previousHeartbeat} · </span> : null}
                            <RelativeTime iso={item.last_heartbeat?.received_at} className="text-xs text-[var(--ovpt-text-secondary)]" />
                          </td>
                          <td data-label={t("expiresAt")}>
                            <RelativeTime iso={item.not_after} className="text-xs text-[var(--ink-muted)]" />
                          </td>
                          <td data-label={t("actions")} className="text-right">
                            <Button data-testid={`supervision-btn-inspect-item-2-${item.broker_id}`} variant="ghost" size="sm" onClick={() => openDetail({ kind: "broker", item, index })}>
                              {t("inspect")}
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            )}
            {showSource("brokers") && (pages.brokers?.has_more || pages.brokers?.next_cursor) ? (
              <p
                data-testid="supervision-brokers-partial"
                className="mt-3 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-4 py-2.5 text-xs font-medium text-[var(--amber-ink)]"
              >
                {t("SupervisionView.window_limited_to_loaded_bro_8a2aa8", { v0: brokers?.length ?? 0 })}
              </p>
            ) : null}
            {showSource("brokers") ? renderFreshnessBar("brokers") : null}
            <div className="contents" ref={brokersEnd}>{showSource("brokers") ? continuation("brokers", MAX_WORKER_PAGES) : null}</div>
          </Tabs.Content>
        ) : null}

        {/* Resources Tab */}
        {canResources ? (
          <Tabs.Content data-testid="supervision-tabpanel-resources" aria-busy={loading} value="resources">
            {!showSource("resources") ? (
              <TableSkeleton data-testid="supervision-loading-3" rows={4} />
            ) : resources === null ? (
              <p className="rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-5 py-6 text-center text-sm text-[var(--ovpt-text-secondary)]">
                {t("unavailable")}
              </p>
            ) : term && filteredResources.length === 0 ? (
              <p className="rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-5 py-6 text-center text-sm text-[var(--ovpt-text-secondary)]">
                {noMatch}
              </p>
            ) : filteredResources.length === 0 && pages.resources?.next_cursor ? null : filteredResources.length === 0 ? (
              <EmptyState data-testid="supervision-empty-no-resources-title" icon={<Box className="h-6 w-6" />} title={t("noResourcesTitle")} description={t("noResourcesDesc")} />
            ) : (
              <Card className="overflow-hidden">
                <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={t("resources")}>
                  <table className="ag-table ag-table-stack">
                    <thead>
                      <tr>
                        <th>{t("resourceColumn")}</th>
                        <th>Type</th>
                        <th>{t("ownerColumn")}</th>
                        <th>{t("permissionsColumn")}</th>
                        <th className="text-right">{t("actions")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredResources.map(({ item, index, label, kindLabel, ownerName }, itemIdx) => (
                        <tr key={`${item.resource.kind}:${item.resource.resource_id}`}>
                          <td data-label={t("resourceColumn")} className="font-medium text-[var(--ink)]">
                            {label}
                          </td>
                          <td data-label="Type">
                            <Badge data-testid={`supervision-badge-item-6-${itemIdx}`} tone="neutral">{kindLabel}</Badge>
                          </td>
                          <td data-label={t("ownerColumn")}>{ownerName}</td>
                          <td data-label={t("permissionsColumn")}>
                            <div className="flex flex-wrap gap-1">
                              {item.permissions.metadata ? <Badge data-testid={`supervision-badge-perm-metadata-item-${itemIdx}`} tone="emerald">{t("permMetadata")}</Badge> : null}
                              {item.permissions.content ? <Badge data-testid={`supervision-badge-perm-content-item-${itemIdx}`} tone="indigo">{t("permContent")}</Badge> : null}
                              {item.permissions.export ? <Badge data-testid={`supervision-badge-perm-export-item-${itemIdx}`} tone="neutral">{t("permExport")}</Badge> : null}
                            </div>
                          </td>
                          <td data-label={t("actions")} className="text-right">
                            <Button data-testid={`supervision-btn-inspect-item-3-${itemIdx}`} variant="ghost" size="sm" onClick={() => openDetail({ kind: "resource", item, index })}>
                              {t("inspect")}
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            )}
            {showSource("resources") ? renderFreshnessBar("resources") : null}
            <div className="contents" ref={resourcesEnd}>{showSource("resources") ? continuation("resources", MAX_RESOURCE_PAGES) : null}</div>
          </Tabs.Content>
        ) : null}
      </Tabs.Root>

      {/* Structured Inspection Drawer (Zero raw UUID / JSON on facade) */}
      <InspectionDrawer
        open={detail !== null}
        onClose={() => openDetail(null)}
        dataTestId="supervision-inspection-drawer"
        title={
          detail?.kind === "worker"
            ? humanWorkerLabel(detail.item, detail.index, locale)
            : detail?.kind === "broker"
              ? humanBrokerLabel(detail.item, detail.index, locale)
              : detail?.kind === "resource"
                ? humanResourceLabel(detail.item, detail.index, locale)
                : ""
        }
        summary={
          detail?.kind === "worker"
            ? {
                whoLabel: t("SupervisionView.runtime_064e14"),
                whatLabel: t("SupervisionView.configured_limits_3a4074"),
                reasonLabel: t("SupervisionView.network_setting_d6eaf9"),
                who:
                  t("SupervisionView.runtime_initiator_not_suppli_7d3c0c", { v0: humanRuntimeLabel(detail.item.runtime_kind) }),
                what:
                  t("SupervisionView.configured_limits_d4c4db", { v0: formatSupervisionVcpu(detail.item.cpu_millis, locale), v1: formatGibibytes(detail.item.memory_bytes, locale) }),
                decisionLabel: humanWorkerState(detail.item.state, locale),
                decisionTone: workerTone(detail.item.state),
                reason: `${t("networkLabel")} : ${humanWorkerNetwork(detail.item.network, locale)} (${
                  t("SupervisionView.runtime_setting_no_decision_29d19f")
                })`,
                timestampIso: detail.item.last_observation?.observed_at ?? null,
                primaryRefId: detail.item.worker_id,
              }
            : detail?.kind === "broker"
              ? {
                  whoLabel: t("SupervisionView.broker_8155a1"),
                  whatLabel: t("SupervisionView.authorities_c166b6"),
                  reasonLabel: t("SupervisionView.expiration_3ae94c"),
                  who:
                    t("SupervisionView.broker_1c702b", { v0: humanBrokerLabel(detail.item, detail.index, locale) }),
                  what: detail.item.authorities.map((a) => humanRuntimeLabel(a.runtime_kind)).join(", ") || (t("SupervisionView.broker_8155a1")),
                  decisionLabel: humanBrokerState(detail.item.state, locale),
                  decisionTone: brokerTone(detail.item.state),
                  reason: [
                    heartbeatOfPreviousIncarnation(detail.item) ? previousHeartbeat : null,
                    `${t("expiresAt")}: ${detail.item.not_after}`,
                  ].filter(Boolean).join(" · "),
                  timestampIso: detail.item.last_heartbeat?.received_at ?? null,
                  primaryRefId: detail.item.broker_id,
                }
              : detail?.kind === "resource"
                ? {
                    whoLabel: t("ownerColumn"),
                    whatLabel: t("SupervisionView.resource_type_a98bf7"),
                    reasonLabel: t("permissionsColumn"),
                    who: `${t("ownerColumn")} : ${humanPrincipalName(detail.item.owner, {
                      displayName: detail.item.owner_display_name,
                      isSelf: principalKey(detail.item.owner) === principalKey(principal),
                      locale,
                    })}`,
                    what: humanResourceKind(detail.item.resource.kind, locale),
                    decisionLabel: `${t("revisionLabel")} ${detail.item.revision}`,
                    decisionTone: "neutral",
                    reason: `${t("permissionsColumn")} : ${
                      [
                        detail.item.permissions.metadata ? t("permMetadata") : "",
                        detail.item.permissions.content ? t("permContent") : "",
                        detail.item.permissions.export ? t("permExport") : "",
                      ]
                        .filter(Boolean)
                        .join(" · ") || (t("SupervisionView.none_36f476"))
                    }`,
                    primaryRefId: detail.item.resource.resource_id,
                  }
                : { who: "", what: "", decisionLabel: "", decisionTone: "neutral", reason: "" }
        }
        techEntries={
          detail?.kind === "worker"
            ? [
                {
                  label: t("EgressView.worker_id_6f520e"),
                  value: detail.item.worker_id,
                },
                {
                  label: t("EgressView.session_id_918d36"),
                  value: detail.item.session_id,
                },
                {
                  label: t("integrityRequestId"),
                  value: detail.item.request_id,
                },
                {
                  label: t("EgressView.attempt_id_806f31"),
                  value: detail.item.attempt_id,
                },
                {
                  label: t("revisionLabel"),
                  value: detail.item.revision,
                },
                {
                  label: "CPU (mCPU)",
                  value: String(detail.item.cpu_millis),
                },
              ]
            : detail?.kind === "broker"
              ? [
                  {
                    label: t("SupervisionView.broker_id_a35628"),
                    value: detail.item.broker_id,
                  },
                  {
                    label: t("SupervisionView.incarnation_id_206c5e"),
                    value: detail.item.incarnation_id,
                  },
                  {
                    label: t("SupervisionView.grant_revision_5a0ac8"),
                    value: detail.item.grant_revision,
                  },
                  {
                    label: t("SupervisionView.heartbeat_revision_28baf9"),
                    value: detail.item.heartbeat_revision,
                  },
                ]
              : detail?.kind === "resource"
                ? [
                    {
                      label: t("JournalView.resource_id_1318df"),
                      value: detail.item.resource.resource_id,
                    },
                    {
                      label: t("SupervisionView.owner_principal_79f57d"),
                      value:
                        detail.item.owner.kind === "human_oidc"
                          ? `${detail.item.owner.issuer} :: ${detail.item.owner.subject}`
                          : `${detail.item.owner.installation_id} :: ${detail.item.owner.account_id}`,
                    },
                  ]
                : []
        }
        rawJson={detail?.item ?? undefined}
      >
        {detail ? (
          <dl
            data-testid="supervision-drawer-entity-fields"
            className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-4 text-xs"
          >
            {detail.kind === "broker" ? (
              <>
                <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
                  <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                    {t("SupervisionView.broker_8155a1")}
                  </dt>
                  <dd className="mt-1 font-semibold text-[var(--ovpt-text-primary)] break-words">
                    {humanBrokerLabel(detail.item, detail.index, locale)}
                  </dd>
                </div>
                <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
                  <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                    {t("SupervisionView.expiration_3ae94c")}
                  </dt>
                  <dd className="mt-1 font-semibold text-[var(--ovpt-text-primary)] break-words">
                    {detail.item.not_after}
                  </dd>
                </div>
              </>
            ) : detail.kind === "resource" ? (
              <>
                <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
                  <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                    {t("ownerColumn")}
                  </dt>
                  <dd className="mt-1 font-semibold text-[var(--ovpt-text-primary)] break-words">
                    {humanPrincipalName(detail.item.owner, {
                      displayName: detail.item.owner_display_name,
                      isSelf: principalKey(detail.item.owner) === principalKey(principal),
                      locale,
                    })}
                  </dd>
                </div>
                <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
                  <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                    {t("permissionsColumn")}
                  </dt>
                  <dd className="mt-1 font-semibold text-[var(--ovpt-text-primary)] break-words">
                    {[
                      detail.item.permissions.metadata ? t("permMetadata") : "",
                      detail.item.permissions.content ? t("permContent") : "",
                      detail.item.permissions.export ? t("permExport") : "",
                    ]
                      .filter(Boolean)
                      .join(" · ") || (t("SupervisionView.none_36f476"))}
                  </dd>
                </div>
              </>
            ) : (
              <>
                <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
                  <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                    {t("SupervisionView.runtime_e7f3b8")}
                  </dt>
                  <dd className="mt-1 font-semibold text-[var(--ovpt-text-primary)] break-words">
                    {humanRuntimeLabel(detail.item.runtime_kind)}
                  </dd>
                </div>
                <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
                  <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                    {t("networkLabel")}
                  </dt>
                  <dd className="mt-1 font-semibold text-[var(--ovpt-text-primary)] break-words">
                    {humanWorkerNetwork(detail.item.network, locale)}
                  </dd>
                </div>
              </>
            )}
          </dl>
        ) : null}
        {detail?.kind === "worker" && canJournal && onNavigate ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-4 py-3 text-xs">
            <span className="text-[var(--ovpt-text-secondary)]">
              {t("SupervisionView.inspect_audit_events_associa_2ef6c9")}
            </span>
            <Button
              variant="secondary"
              size="sm"
              data-testid="supervision-worker-open-journal"
              onClick={() => {
                setPendingJournalScope({
                  resource: { kind: "session", resource_id: detail.item.session_id },
                });
                onNavigate("journal");
              }}
            >
              <span>{t("SupervisionView.open_this_session_s_journal_4b2411")}</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </div>
        ) : null}
        {detail && onNavigate ? (
          <div className="flex flex-wrap items-center gap-2" data-testid="m321-supervision-drawer-bridges">
            {detail.kind !== "worker" && canJournal ? (
              <Button
                variant="secondary"
                size="sm"
                data-testid="m321-supervision-open-journal"
                onClick={() => {
                  setDetail(null);
                  onNavigate("journal");
                }}
              >
                <span>{t("m321.bridge.openInJournal")}</span>
              </Button>
            ) : null}
            {canConfiguration ? (
              <Button
                variant="ghost"
                size="sm"
                data-testid="m321-supervision-open-config"
                onClick={() => {
                  setDetail(null);
                  onNavigate("configuration");
                }}
              >
                <span>{t("m321.bridge.openInConfig")}</span>
              </Button>
            ) : null}
          </div>
        ) : null}
      </InspectionDrawer>
    </div>
  );
}
