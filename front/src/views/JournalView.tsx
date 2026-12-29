import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Download, FileSpreadsheet, FileText, Radio, RefreshCw, Search } from "lucide-react";
import { HumanApiError, HumanSuperseded, type HumanApiClient } from "../human-api.ts";
import { HumanContractError, type HumanContext, type HumanEvent, type ReadReceipt } from "../human-model.ts";
import { can } from "../access-model.ts";
import type { JournalTrends, TrendWindow } from "../journal-trends-model.ts";
import {
  consumePendingJournalScope as takePendingJournalScope,
  JOURNAL_MAX_EVENTS,
  LIVE_RETRY_DELAYS,
  LIVE_STABLE_MS,
} from "../journal-store.ts";
import {
  humanEventKind,
  humanEventSource,
  humanResourceKind,
  humanResourceLabel,
  humanTenantName,
  relativeTimeFormats,
} from "../human-display.ts";
import {
  eventActorLabel,
  eventCoverageLabel,
  formatAuditEventsCsv,
  formatAuditEventsMarkdown,
  journalResourceWindow,
  journalWorkspaces,
} from "../export-format.ts";
import { FILTER_ANNOUNCE_MS } from "../supervision-model.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { DropdownMenu } from "../ui/RadixPrimitives.tsx";
import { TechDetailsButton } from "../ui/TechDetailsDrawer.tsx";
import { InspectionDrawer } from "../ui/InspectionDrawer.tsx";
import { ActivityLatencyChart, type ActivityLatencyPoint } from "../components/charts/ActivityLatencyChart.tsx";
import { useToast } from "../ui/Toast.tsx";
import { cn } from "../ui/cn.ts";

function decisionTone(d: HumanEvent["metadata"]["decision"]): BadgeTone {
  if (d === "allow") return "emerald";
  if (d === "deny") return "rose";
  if (d === "review") return "amber";
  return "neutral";
}

function triggerFileDownload(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type JournalDecisionFilter = "all" | "allow" | "deny" | "review" | "none";
type JournalOrigin = HumanEvent["metadata"]["provenance"];
type JournalKind = HumanEvent["metadata"]["resource"]["kind"];
type JournalLiveStatus =
  | "connecting"
  | "live"
  | "retrying"
  | "suspended"
  | "refused"
  | "exhausted"
  | "unavailable"
  | "off";

type JournalScope = {
  resource: HumanEvent["metadata"]["resource"];
  display_name?: string;
  index: number;
};

function isJournalKind(value: string | null): value is JournalKind {
  return value === "project" || value === "agent" || value === "session" || value === "sandbox";
}

function consumePendingJournalScope(): JournalScope | null {
  const parsed = takePendingJournalScope();
  if (!parsed) return null;
  return {
    resource: parsed.resource,
    ...(parsed.display_name ? { display_name: parsed.display_name } : {}),
    index: 0,
  };
}

function readJournalUrlState(): {
  decision: JournalDecisionFilter;
  origin: JournalOrigin | "all";
  kind: JournalKind | "all";
  workspace: string;
  trendWindow: TrendWindow;
  eventId: string | null;
  scope: JournalScope | null;
} {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return {
      decision: "all",
      origin: "all",
      kind: "all",
      workspace: "all",
      trendWindow: "1h",
      eventId: null,
      scope: consumePendingJournalScope(),
    };
  }
  const params = new URLSearchParams(window.location.search);
  const rawDecision = params.get("decision");
  const decision: JournalDecisionFilter =
    rawDecision === "allow" || rawDecision === "deny" || rawDecision === "review" || rawDecision === "none"
      ? rawDecision
      : "all";
  const rawOrigin = params.get("origin");
  const origin: JournalOrigin | "all" =
    rawOrigin === "observed" || rawOrigin === "declared" || rawOrigin === "inferred" ? rawOrigin : "all";
  const rawKind = params.get("kind");
  const kind: JournalKind | "all" = isJournalKind(rawKind) ? rawKind : "all";
  const rawTw = params.get("tw");
  const trendWindow: TrendWindow =
    rawTw === "1h" || rawTw === "6h" || rawTw === "24h" || rawTw === "7d" ? rawTw : "1h";
  const pathMatch = /^\/audit\/([^/]+)$/.exec(window.location.pathname);
  const eventId = pathMatch ? decodeURIComponent(pathMatch[1]!) : params.get("event") || null;
  const rk = params.get("rk");
  const rid = params.get("rid");
  const urlScope: JournalScope | null =
    isJournalKind(rk) && rid && rid.trim() ? { resource: { kind: rk, resource_id: rid }, index: 0 } : null;
  const scope = consumePendingJournalScope() ?? urlScope;
  return {
    decision,
    origin,
    kind,
    workspace: params.get("workspace") || "all",
    trendWindow,
    eventId,
    scope,
  };
}

function writeJournalUrlState(state: {
  decision: JournalDecisionFilter;
  origin: JournalOrigin | "all";
  kind: JournalKind | "all";
  workspace: string;
  trendWindow: TrendWindow;
  eventId: string | null;
  scope: JournalScope | null;
}): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    // Never leak free-text search queries into shareable URLs or browser history (AUI-1571).
    params.delete("q");
    if (state.decision !== "all") params.set("decision", state.decision);
    else params.delete("decision");
    if (state.origin !== "all") params.set("origin", state.origin);
    else params.delete("origin");
    if (state.kind !== "all") params.set("kind", state.kind);
    else params.delete("kind");
    if (state.workspace !== "all") params.set("workspace", state.workspace);
    else params.delete("workspace");
    if (state.trendWindow !== "1h") params.set("tw", state.trendWindow);
    else params.delete("tw");
    if (state.scope) {
      params.set("rk", state.scope.resource.kind);
      params.set("rid", state.scope.resource.resource_id);
    } else {
      params.delete("rk");
      params.delete("rid");
    }
    params.delete("event");
    let pathname = window.location.pathname;
    if (pathname === "/audit" || pathname.startsWith("/audit/")) {
      pathname = state.eventId ? `/audit/${encodeURIComponent(state.eventId)}` : "/audit";
    } else if (state.eventId) {
      params.set("event", state.eventId);
    }
    const qs = params.toString();
    const nextUrl = `${pathname}${qs ? `?${qs}` : ""}`;
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl !== currentUrl) {
      window.history.replaceState(window.history.state, "", nextUrl);
    }
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

function formatTrendBucketRange(startIso: string, endIso: string, locale: "fr" | "en"): string {
  const start = new Date(startIso);
  const end = new Date(endIso);
  const tag = locale === "fr" ? "fr-FR" : "en-US";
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
}

export const JournalEventRow = memo(function JournalEventRow({
  ev,
  idx,
  resIndex,
  wsLabel,
  hasScope,
  rowTimes,
  locale,
  dateLabel,
  eventLabel,
  resourceColumnLabel,
  provenanceLabel,
  coverageLabel,
  decisionColumnLabel,
  actionsLabel,
  inspectLabel,
  provenanceDisplay,
  decisionDisplay,
  onLimit,
  onInspect,
}: {
  ev: HumanEvent;
  idx: number;
  resIndex: number;
  wsLabel: string | null;
  hasScope: boolean;
  rowTimes: ReturnType<typeof relativeTimeFormats>;
  locale: "fr" | "en";
  dateLabel: string;
  eventLabel: string;
  resourceColumnLabel: string;
  provenanceLabel: string;
  coverageLabel: string;
  decisionColumnLabel: string;
  actionsLabel: string;
  inspectLabel: string;
  provenanceDisplay: string;
  decisionDisplay: string;
  onLimit: (ev: HumanEvent, resIndex: number) => void;
  onInspect: (ev: HumanEvent, idx: number) => void;
}) {
  const resLabel = humanResourceLabel(
    { resource: ev.metadata.resource, display_name: ev.metadata.resource_display_name },
    resIndex,
    locale,
  );
  const actorLabel = eventActorLabel(ev.metadata.actor_display_name, locale);
  return (
    <tr>
      <td data-label={dateLabel}>
        <RelativeTime formats={rowTimes} iso={ev.metadata.received_at} className="text-xs text-[var(--ink-muted)]" />
      </td>
      <td data-label={eventLabel}>
        <div className="min-w-0 flex-1 max-w-full">
          <div className="flex flex-wrap items-center gap-1.5">
            <p className="font-medium text-[var(--ink)] break-words min-w-0">{humanEventKind(ev.metadata.kind, locale)}</p>
            {wsLabel ? (
              <Badge tone="indigo" data-testid="journal-workspace-badge">
                {wsLabel}
              </Badge>
            ) : null}
          </div>
          <p
            className="text-xs text-[var(--ink-muted)] break-all [overflow-wrap:anywhere] min-w-0 max-w-full"
            data-testid="journal-row-actor"
          >
            {actorLabel}
          </p>
        </div>
      </td>
      <td data-label={resourceColumnLabel} className="text-sm text-[var(--ink-secondary)] break-words">
        {resLabel}
      </td>
      <td data-label={provenanceLabel}>
        <Badge tone="neutral">{provenanceDisplay}</Badge>
      </td>
      <td data-label={coverageLabel}>
        <Badge tone={ev.metadata.coverage === "partial" ? "amber" : "neutral"}>
          {eventCoverageLabel(ev.metadata.coverage, locale)}
        </Badge>
      </td>
      <td data-label={decisionColumnLabel}>
        <Badge tone={decisionTone(ev.metadata.decision)} dot>
          {decisionDisplay}
        </Badge>
      </td>
      <td data-label={actionsLabel} className="text-right">
        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
          {!hasScope ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="journal-limit-btn"
              onClick={() => onLimit(ev, resIndex)}
            >
              {locale === "fr" ? "Limiter" : "Limit"}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            data-testid="journal-inspect-btn"
            onClick={() => onInspect(ev, resIndex)}
          >
            {inspectLabel}
          </Button>
        </div>
      </td>
    </tr>
  );
});

function journalRows(events: HumanEvent[], previous?: ReturnType<typeof journalResourceWindow>) {
  return { events, references: journalResourceWindow(events, previous) };
}

export function JournalView({
  api,
  context,
  refreshSignal,
}: {
  api: HumanApiClient;
  context: HumanContext;
  refreshSignal: number;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const initialUrl = useMemo(readJournalUrlState, []);
  const pendingEventIdRef = useRef<string | null>(initialUrl.eventId);
  const [requestedEventId, setRequestedEventId] = useState<string | null>(initialUrl.eventId);
  const [eventLookup, setEventLookup] = useState<
    | { status: "idle" }
    | { status: "loading"; eventId: string }
    | { status: "not_found"; eventId: string }
    | { status: "unavailable"; eventId: string; detail?: string }
  >(() => (initialUrl.eventId ? { status: "loading", eventId: initialUrl.eventId } : { status: "idle" }));
  const eventLookupAbortRef = useRef<AbortController | null>(null);
  const readingList = useRef(false);
  const retryList = useRef<HTMLButtonElement>(null);
  const newestButton = useRef<HTMLButtonElement>(null);
  const journal = useRef<HTMLDivElement>(null);
  const canStream = can(context, "events_stream");
  const canTrends = can(context, "journal_trends_read");

  const [{ events, references, history, trimmed, received }, setList] = useState({
    ...journalRows([]),
    history: false,
    trimmed: false,
    received: 0,
  });
  const eventsRef = useRef<HumanEvent[]>(events);
  eventsRef.current = events;
  const referencesRef = useRef(references);
  referencesRef.current = references;
  const [lastPageReceipt, setLastPageReceipt] = useState<ReadReceipt | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [cursorExpired, setCursorExpired] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderButton = useRef<HTMLButtonElement>(null);
  const shownCount = useRef<HTMLSpanElement>(null);
  const [liveStale, setLiveStale] = useState(false);
  const [liveStatus, setLiveStatus] = useState<JournalLiveStatus>(() => (canStream ? "off" : "refused"));
  const [liveReason, setLiveReason] = useState<string | null>(null);
  const livePositionRef = useRef<string | null>(null);
  const startStreamRef = useRef<((fromCursor: string) => void) | null>(null);
  const suspendedByTab = useRef(false);
  const [search, setSearch] = useState("");
  const [decisionFilter, setDecisionFilter] = useState<JournalDecisionFilter>(initialUrl.decision);
  type Origin = JournalOrigin;
  type Kind = JournalKind;
  const [origin, setOrigin] = useState<Origin | "all">(initialUrl.origin);
  const [kind, setKind] = useState<Kind | "all">(initialUrl.kind);
  const [workspaceFilter, setWorkspaceFilter] = useState<string>(initialUrl.workspace);
  const allWorkspaces = useRef<HTMLButtonElement>(null);
  const scopeBannerRef = useRef<HTMLDivElement>(null);
  const clearScopeRef = useRef<HTMLButtonElement>(null);
  const pendingScopeFocusRef = useRef<"scope" | "clear" | null>(null);
  const [scope, setScope] = useState<JournalScope | null>(initialUrl.scope);
  const scopeText = scope ? `${humanResourceKind(scope.resource.kind, locale)} · ${humanResourceLabel(scope, scope.index, locale)}` : "";
  const [selectedEvent, setSelectedEvent] = useState<{ event: HumanEvent; index: number } | null>(null);

  const [trendWindow, setTrendWindow] = useState<TrendWindow>(initialUrl.trendWindow);
  const [showZeroTrendChart, setShowZeroTrendChart] = useState(false);

  const resolveRequestedEvent = useCallback(
    async (
      eventId: string,
      loadedEvents: HumanEvent[],
      currentReferences?: ReturnType<typeof journalResourceWindow>,
    ) => {
      eventLookupAbortRef.current?.abort();
      const idx = loadedEvents.findIndex((ev) => ev.metadata.id === eventId);
      if (idx >= 0) {
        const ev = loadedEvents[idx]!;
        const refs = currentReferences ?? referencesRef.current;
        setSelectedEvent({ event: ev, index: refs.index(ev, idx) });
        setRequestedEventId(null);
        setEventLookup({ status: "idle" });
        return;
      }
      setSelectedEvent(null);
      setRequestedEventId(eventId);
      if (typeof api.event !== "function") {
        setEventLookup({ status: "not_found", eventId });
        return;
      }
      const controller = new AbortController();
      eventLookupAbortRef.current = controller;
      setEventLookup({ status: "loading", eventId });
      try {
        const page = await api.event(eventId, "metadata", controller.signal);
        if (controller.signal.aborted) return;
        const found = page.items[0];
        if (found) {
          setSelectedEvent({ event: found, index: 0 });
          setRequestedEventId(null);
          setEventLookup({ status: "idle" });
        } else {
          setEventLookup({ status: "not_found", eventId });
        }
      } catch (err) {
        if (controller.signal.aborted || err instanceof HumanSuperseded) return;
        if (
          (err instanceof HumanApiError && (err.status === 404 || err.status === 410)) ||
          err instanceof HumanContractError
        ) {
          setEventLookup({ status: "not_found", eventId });
        } else {
          setEventLookup({
            status: "unavailable",
            eventId,
            detail: err instanceof Error ? err.message.trim() : undefined,
          });
        }
      } finally {
        if (eventLookupAbortRef.current === controller) eventLookupAbortRef.current = null;
      }
    },
    [api],
  );

  useEffect(() => {
    writeJournalUrlState({
      decision: decisionFilter,
      origin,
      kind,
      workspace: workspaceFilter,
      trendWindow,
      eventId: selectedEvent?.event.metadata.id ?? requestedEventId ?? null,
      scope,
    });
  }, [decisionFilter, origin, kind, workspaceFilter, trendWindow, selectedEvent, requestedEventId, scope]);

  useEffect(() => {
    if (typeof window === "undefined" || window.location.protocol === "about:" || typeof window.addEventListener !== "function") {
      return;
    }
    const onPopState = () => {
      const next = readJournalUrlState();
      setDecisionFilter(next.decision);
      setOrigin(next.origin);
      setKind(next.kind);
      setWorkspaceFilter(next.workspace);
      setTrendWindow(next.trendWindow);
      setScope(next.scope);
      if (!next.eventId) {
        eventLookupAbortRef.current?.abort();
        pendingEventIdRef.current = null;
        setRequestedEventId(null);
        setEventLookup({ status: "idle" });
        setSelectedEvent(null);
      } else {
        setSelectedEvent((current) => (current?.event.metadata.id === next.eventId ? current : null));
        if (readingList.current) {
          pendingEventIdRef.current = next.eventId;
          setRequestedEventId(next.eventId);
          setEventLookup({ status: "loading", eventId: next.eventId });
        } else {
          pendingEventIdRef.current = null;
          void resolveRequestedEvent(next.eventId, eventsRef.current);
        }
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [resolveRequestedEvent]);
  const [trends, setTrends] = useState<JournalTrends | null>(null);
  const [trendsLoading, setTrendsLoading] = useState(false);
  const [showTrendRetry, setShowTrendRetry] = useState(false);
  const trendRetryRef = useRef<HTMLButtonElement>(null);
  const trendRegionRef = useRef<HTMLDivElement>(null);

  const abortRef = useRef<AbortController | null>(null);
  const olderPending = useRef(false);
  const streamAbortRef = useRef<AbortController | null>(null);
  const trendAbortRef = useRef<AbortController | null>(null);
  const pendingTrend = useRef<TrendWindow | null>(null);
  const trendReqIdRef = useRef(0);
  const lastTrendLoadKeyRef = useRef<string | null>(null);

  const loadTrends = useCallback(
    async (win: TrendWindow) => {
      if (!canTrends) return;
      lastTrendLoadKeyRef.current = `${context.id}:${refreshSignal}:${win}`;
      trendAbortRef.current?.abort();
      const controller = new AbortController();
      trendAbortRef.current = controller;
      const reqId = ++trendReqIdRef.current;
      pendingTrend.current = win;
      setTrends(null);
      setTrendsLoading(true);
      try {
        const res = await api.journalTrends(win, controller.signal);
        if (controller.signal.aborted || reqId !== trendReqIdRef.current) return;
        const retry = trendRetryRef.current;
        if (retry && retry.ownerDocument.activeElement === retry) trendRegionRef.current?.focus();
        setTrends(res);
        setShowTrendRetry(false);
      } catch (err) {
        if (!controller.signal.aborted && reqId === trendReqIdRef.current) {
          setShowTrendRetry(!(err instanceof HumanSuperseded));
        }
      } finally {
        if (!controller.signal.aborted && reqId === trendReqIdRef.current) {
          trendAbortRef.current = null;
          pendingTrend.current = null;
          setTrendsLoading(false);
        }
      }
    },
    [api, canTrends, context.id, refreshSignal],
  );

  const openJournal = useCallback(async () => {
    suspendedByTab.current = false;
    abortRef.current?.abort();
    streamAbortRef.current?.abort();
    livePositionRef.current = null;
    startStreamRef.current = null;
    setLiveReason(null);
    setLiveStatus(canStream ? "off" : "refused");
    const controller = new AbortController();
    abortRef.current = controller;
    olderPending.current = false;
    setLoadingOlder(false);
    setLoading(true);
    setLastPageReceipt(null);
    readingList.current = true;

    const startStream = (initialCursor: string) => {
      if (controller.signal.aborted) return;
      streamAbortRef.current?.abort();
      livePositionRef.current = initialCursor;
      if (!canStream) {
        setLiveStatus("refused");
        setLiveReason(
          locale === "fr"
            ? "La capacité de flux en direct n’est pas accordée à ce contexte."
            : "Live streaming capability is not granted in this context.",
        );
        return;
      }
      if (api.readBudgetStopped) {
        setLiveStatus("refused");
        setLiveReason(
          locale === "fr"
            ? "Budget durable de lecture atteint : le direct est arrêté."
            : "Durable read budget exhausted: live streaming is stopped.",
        );
        return;
      }
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        suspendedByTab.current = true;
        setLiveStatus("suspended");
        setLiveReason(null);
        return;
      }
      const streamCtrl = new AbortController();
      streamAbortRef.current = streamCtrl;
      let position = initialCursor;
      let retries = 0;
      let liveSince: number | null = null;
      let partial = false;
      let interrupted = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      streamCtrl.signal.addEventListener(
        "abort",
        () => {
          if (timer !== null) clearTimeout(timer);
        },
        { once: true },
      );
      const markGap = () => {
        if (partial) interrupted = true;
        setLiveStale(true);
      };
      const exhaustStream = (detail?: string) => {
        streamCtrl.abort();
        setLiveStatus("exhausted");
        setLiveReason(
          detail ||
            (locale === "fr"
              ? `Le direct n’a pas pu être rétabli après ${LIVE_RETRY_DELAYS.length} tentatives. Reprenez manuellement depuis la dernière position.`
              : `Live stream could not be restored after ${LIVE_RETRY_DELAYS.length} attempts. Reconnect manually from the last position.`),
        );
      };
      const connect = () => {
        if (streamCtrl.signal.aborted || api.readBudgetStopped) return;
        void api
          .listen(
            { view: "metadata", cursor: position, limit: 100, ...(scope ? { resource: scope.resource } : {}) },
            streamCtrl.signal,
            (batch, nextPosition) => {
              if (streamCtrl.signal.aborted) return;
              position = nextPosition;
              livePositionRef.current = nextPosition;
              retries = 0;
              if (batch.items.length === 0) return;
              partial = batch.has_more;
              if (!partial) {
                if (!interrupted) setLiveStale(false);
                interrupted = false;
              }
              setList((prev) => {
                if (prev.history) return prev;
                const seen = new Set(prev.events.map((e) => e.metadata.id));
                const fresh = batch.items.filter((event) => {
                  if (seen.has(event.metadata.id)) return false;
                  seen.add(event.metadata.id);
                  return true;
                });
                if (fresh.length === 0) return prev;
                const rows = [...fresh.reverse(), ...prev.events];
                return {
                  ...journalRows(rows.slice(0, JOURNAL_MAX_EVENTS), prev.references),
                  history: false,
                  received: prev.received + fresh.length,
                  trimmed: prev.trimmed || rows.length > JOURNAL_MAX_EVENTS,
                };
              });
            },
            (status) => {
              if (streamCtrl.signal.aborted) return;
              if (status === "live") {
                liveSince = Date.now();
                setLiveReason(null);
                setLiveStatus("live");
                return;
              }
              if (status === "retrying") {
                markGap();
                if (liveSince !== null && Date.now() - liveSince >= LIVE_STABLE_MS) retries = 0;
                liveSince = null;
                retries += 1;
                if (retries > LIVE_RETRY_DELAYS.length) {
                  exhaustStream();
                  return;
                }
                setLiveStatus("retrying");
                return;
              }
              setLiveStatus(status === "closed" ? "off" : status);
            },
          )
          .catch((reason: unknown) => {
            if (streamCtrl.signal.aborted) return;
            if (
              reason instanceof HumanApiError &&
              (reason.status === 403 ||
                reason.code === "audit_read_budget_exhausted" ||
                reason.retryAction === "close_unused_streams")
            ) {
              setLiveStatus("refused");
              setLiveReason(
                reason.code === "audit_read_budget_exhausted"
                  ? locale === "fr"
                    ? "Budget durable de lecture atteint : le direct est arrêté."
                    : "Durable read budget exhausted: live streaming is stopped."
                  : reason.retryAction === "close_unused_streams"
                    ? locale === "fr"
                      ? "Trop de flux ouverts pour ce compte. Fermez les onglets inutilisés."
                      : "Too many open streams for this account. Close unused tabs."
                    : reason.message.trim() || t("liveRefused"),
              );
              return;
            }
            if (
              !(
                reason instanceof HumanApiError &&
                reason.retryAction === "retry" &&
                [502, 503, 504].includes(reason.status)
              )
            ) {
              setLiveStatus("unavailable");
              setLiveReason(
                (reason instanceof Error && reason.message.trim()) ||
                  (locale === "fr" ? "Flux en direct indisponible." : "Live stream unavailable."),
              );
              return;
            }
            markGap();
            if (liveSince !== null && Date.now() - liveSince >= LIVE_STABLE_MS) retries = 0;
            liveSince = null;
            const delay = LIVE_RETRY_DELAYS[retries++];
            if (delay === undefined) {
              exhaustStream();
              return;
            }
            setLiveStatus("retrying");
            timer = setTimeout(connect, delay);
          });
      };
      connect();
    };
    startStreamRef.current = startStream;

    try {
      const page = await api.recentEvents(
        { view: "metadata", limit: 100, ...(scope ? { resource: scope.resource } : {}) },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const button = retryList.current;
      if (button && button.ownerDocument.activeElement === button) journal.current?.focus();
      setError(null);
      setLiveStale(false);
      eventsRef.current = page.items;
      const nextReferences = journalResourceWindow(page.items, referencesRef.current);
      referencesRef.current = nextReferences;
      setList((prev) => ({
        ...journalRows(page.items, prev.references),
        history: false,
        trimmed: false,
        received: 0,
      }));
      if (pendingEventIdRef.current) {
        const targetEventId = pendingEventIdRef.current;
        pendingEventIdRef.current = null;
        void resolveRequestedEvent(targetEventId, page.items, nextReferences);
      }
      setLastPageReceipt(page.read_receipt);
      setNextCursor(page.next_cursor);
      setLoading(false);

      if (!canStream) {
        setLiveStatus("refused");
        setLiveReason(
          locale === "fr"
            ? "La capacité de flux en direct n’est pas accordée à ce contexte."
            : "Live streaming capability is not granted in this context.",
        );
      } else if (api.readBudgetStopped) {
        setLiveStatus("refused");
        setLiveReason(
          locale === "fr"
            ? "Budget durable de lecture atteint : le direct est arrêté."
            : "Durable read budget exhausted: live streaming is stopped.",
        );
      } else if (page.live_cursor) {
        startStream(page.live_cursor);
      } else {
        setLiveStatus("unavailable");
        setLiveReason(
          locale === "fr"
            ? "Position de reprise absente : direct indisponible sur cette lecture."
            : "Live cursor absent: live stream unavailable for this read.",
        );
      }
    } catch (err) {
      if (!controller.signal.aborted && !(err instanceof HumanSuperseded)) {
        // Retire displayed events, details, and stream state immediately on refusal or outage.
        setList((prev) => ({
          ...journalRows([], prev.references),
          history: false,
          trimmed: false,
          received: 0,
        }));
        setNextCursor(null);
        setSelectedEvent(null);
        setLiveStatus("off");
        setError((err instanceof Error && err.message.trim()) || t("unavailable"));
        setLoading(false);
      }
    } finally {
      if (!controller.signal.aborted) {
        setCursorExpired(false);
        readingList.current = false;
        const button = newestButton.current;
        if (button && button.ownerDocument.activeElement === button) journal.current?.focus();
      }
    }
  }, [api, canStream, locale, scope, t]);

  useEffect(() => {
    void openJournal();
    return () => {
      abortRef.current?.abort();
      streamAbortRef.current?.abort();
      eventLookupAbortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [context.id, refreshSignal, scope]);

  useEffect(() => {
    setShowZeroTrendChart(false);
    const loadKey = `${context.id}:${refreshSignal}:${trendWindow}`;
    if (canTrends && lastTrendLoadKeyRef.current !== loadKey) {
      void loadTrends(trendWindow);
    }
  }, [canTrends, context.id, loadTrends, refreshSignal, trendWindow]);

  useEffect(() => () => trendAbortRef.current?.abort(), [context.id]);

  useEffect(() => {
    if (!canStream || history || typeof document === "undefined" ||
        typeof document.addEventListener !== "function") return;
    const visibilityChanged = () => {
      if (document.visibilityState === "hidden") {
        const stream = streamAbortRef.current;
        if (!stream || stream.signal.aborted) return;
        stream.abort();
        suspendedByTab.current = true;
        setLiveStatus("suspended");
      } else if (document.visibilityState === "visible" && suspendedByTab.current) {
        suspendedByTab.current = false;
        if (api.readBudgetStopped) setLiveStatus("off");
        else if (!readingList.current) void openJournal();
      }
    };
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => document.removeEventListener("visibilitychange", visibilityChanged);
  }, [api, canStream, history, openJournal]);

  useEffect(() => {
    if (!history) return;
    suspendedByTab.current = false;
    streamAbortRef.current?.abort();
    setLiveStatus("off");
  }, [history]);

  const focusNewest = useRef(false);
  useEffect(() => {
    if (!cursorExpired || !focusNewest.current) return;
    focusNewest.current = false;
    const target = newestButton.current;
    if (target && target.ownerDocument.activeElement === target.ownerDocument.body) target.focus();
  }, [cursorExpired]);

  useEffect(() => {
    if (!pendingScopeFocusRef.current) return;
    if (pendingScopeFocusRef.current === "scope" && scope) {
      pendingScopeFocusRef.current = null;
      (clearScopeRef.current ?? scopeBannerRef.current)?.focus();
    } else if (pendingScopeFocusRef.current === "clear" && !scope && !loading) {
      pendingScopeFocusRef.current = null;
      (shownCount.current ?? journal.current)?.focus();
    }
  }, [scope, loading]);

  const loadOlder = async () => {
    const signal = abortRef.current?.signal;
    if (!signal || signal.aborted || !nextCursor || olderPending.current) return;
    olderPending.current = true;
    setLoadingOlder(true);
    try {
      const page = await api.recentEvents(
        { view: "metadata", cursor: nextCursor, limit: 100, ...(scope ? { resource: scope.resource } : {}) },
        signal,
      );
      if (signal.aborted) return;
      let addedCount = 0;
      setList((prev) => {
        const seen = new Set(prev.events.map((e) => e.metadata.id));
        const older = page.items.filter((e) => !seen.has(e.metadata.id));
        addedCount = older.length;
        if (!older.length) return prev;
        // A live update may have evicted rows between the displayed tail and this cursor.
        if (prev.trimmed) {
          return {
            ...journalRows(older, prev.references),
            history: true,
            trimmed: false,
            received: prev.received,
          };
        }
        const rows = [...prev.events, ...older];
        return {
          ...journalRows(rows.slice(-JOURNAL_MAX_EVENTS), prev.references),
          received: prev.received,
          history: prev.history || rows.length > JOURNAL_MAX_EVENTS,
          trimmed: false,
        };
      });
      if (requestedEventId) {
        const matchInPage = page.items.find((ev) => ev.metadata.id === requestedEventId);
        if (matchInPage) {
          eventLookupAbortRef.current?.abort();
          setSelectedEvent({ event: matchInPage, index: 0 });
          setRequestedEventId(null);
          setEventLookup({ status: "idle" });
        }
      }
      setLiveAnnouncement(
        locale === "fr"
          ? `${addedCount} événement${addedCount > 1 ? "s" : ""} plus ancien${addedCount > 1 ? "s" : ""} chargé${addedCount > 1 ? "s" : ""}.`
          : `${addedCount} older event${addedCount !== 1 ? "s" : ""} loaded.`,
      );
      const button = olderButton.current;
      if (!page.next_cursor && button && button.ownerDocument.activeElement === button) shownCount.current?.focus();
      setLastPageReceipt(page.read_receipt);
      setNextCursor(page.next_cursor);
    } catch (err) {
      if (!signal.aborted && !(err instanceof HumanSuperseded)) {
        if (err instanceof HumanApiError && err.code === "invalid_cursor") {
          const from = olderButton.current;
          focusNewest.current = !!from && from.ownerDocument.activeElement === from;
          setNextCursor(null);
          setCursorExpired(true);
        }
        toast.error((err instanceof Error && err.message.trim()) || t("unavailable"));
      }
    } finally {
      if (!signal.aborted) {
        olderPending.current = false;
        setLoadingOlder(false);
      }
    }
  };

  const { options: workspaceOptions, label: workspaceLabel } = useMemo(
    () => journalWorkspaces(events, locale),
    [events, locale],
  );

  const missingWorkspace = !loading && !error && workspaceFilter !== "all" &&
    !workspaceOptions.some((option) => option.id === workspaceFilter);

  const resourceIndex = useMemo(() => {
    const indices = references.index;
    return (event: HumanEvent, fallback: number) => {
      const row = event.metadata.resource;
      return scope && row.kind === scope.resource.kind && row.resource_id === scope.resource.resource_id
        ? scope.index
        : indices(event, fallback);
    };
  }, [references, scope]);
  const filtered = useMemo(() => {
    const terms = search.normalize("NFC").toLowerCase().split(/\s+/).filter(Boolean);
    return events.filter((ev) => {
      if (origin !== "all" && ev.metadata.provenance !== origin) return false;
      if (kind !== "all" && ev.metadata.resource.kind !== kind) return false;
      if (workspaceFilter !== "all" && ev.metadata.data_workspace_id !== workspaceFilter) {
        return false;
      }
      const d = ev.metadata.decision;
      if (decisionFilter === "none" && d !== null) return false;
      if (decisionFilter !== "all" && decisionFilter !== "none" && d !== decisionFilter) return false;
      if (!terms.length) return true;
      const kindLabel = humanEventKind(ev.metadata.kind, locale);
      const resource = ev.metadata.resource;
      const readableResource = humanResourceLabel(
        { resource, display_name: ev.metadata.resource_display_name }, resourceIndex(ev, 0), locale,
      );
      const wsLabel = workspaceLabel(ev.metadata) ?? "";
      const hay = `${kindLabel} ${ev.metadata.kind} ${ev.metadata.source} ${ev.metadata.actor_display_name ?? ""} ${ev.metadata.resource_display_name ?? ""} ${readableResource} ${wsLabel}`
        .normalize("NFC")
        .toLowerCase();
      return terms.every((term) => hay.includes(term));
    });
  }, [decisionFilter, events, kind, locale, origin, resourceIndex, search, workspaceFilter, workspaceLabel]);

  const recentMatches = filtered.slice(0, 25);
  const rowTimes = useMemo(() => relativeTimeFormats(locale), [locale]);

  const [announcement, setAnnouncement] = useState("");
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const prevLiveStatusRef = useRef<JournalLiveStatus>(liveStatus);
  const announcedReceivedRef = useRef(0);
  const announced = useRef("");
  const priorFilters = useRef({ search, decisionFilter, workspaceFilter, origin, kind, locale });
  const hasFiltered = useRef(false);
  const label = locale === "fr" ? "Lignes affichées / chargées" : "Rows shown / loaded";
  const countText = `${label} ${filtered.length} / ${events.length}`;
  const currentCount = useRef(countText);
  useEffect(() => {
    currentCount.current = countText;
    // A data-only update invalidates an old notice without announcing each batch.
    setAnnouncement("");
  }, [countText]);
  useEffect(() => {
    const prev = prevLiveStatusRef.current;
    prevLiveStatusRef.current = liveStatus;
    if (loading || prev === liveStatus) return;
    if (liveStatus === "off" && prev === "off") return;
    const text =
      liveStatus === "live"
        ? t("liveConnected")
        : liveStatus === "retrying"
          ? t("liveRetrying")
          : liveStatus === "suspended"
            ? t("liveSuspended")
            : liveStatus === "refused"
              ? t("liveRefused")
              : liveStatus === "exhausted"
                ? locale === "fr"
                  ? "Direct interrompu après plusieurs tentatives."
                  : "Live stream stopped after multiple attempts."
                : liveStatus === "unavailable"
                  ? locale === "fr"
                    ? "Direct indisponible."
                    : "Live stream unavailable."
                  : liveStatus === "off"
                    ? t("liveOff")
                    : "";
    if (text) setLiveAnnouncement(text);
  }, [liveStatus, loading, locale, t]);
  useEffect(() => {
    if (received === 0) {
      announcedReceivedRef.current = 0;
      return;
    }
    if (liveStatus !== "live") return;
    const delta = received - announcedReceivedRef.current;
    if (delta <= 0) return;
    const timer = setTimeout(() => {
      const totalNew = received - announcedReceivedRef.current;
      if (totalNew <= 0) return;
      announcedReceivedRef.current = received;
      setLiveAnnouncement(
        locale === "fr"
          ? totalNew === 1
            ? "1 nouvel événement reçu en direct."
            : `${totalNew} nouveaux événements reçus en direct.`
          : `${totalNew} new live event${totalNew !== 1 ? "s" : ""} received.`,
      );
    }, FILTER_ANNOUNCE_MS);
    return () => clearTimeout(timer);
  }, [received, liveStatus, locale]);
  useEffect(() => {
    const prior = priorFilters.current;
    priorFilters.current = { search, decisionFilter, workspaceFilter, origin, kind, locale };
    if (
      search === prior.search &&
      decisionFilter === prior.decisionFilter &&
      workspaceFilter === prior.workspaceFilter &&
      origin === prior.origin &&
      kind === prior.kind &&
      (!hasFiltered.current || locale === prior.locale)
    ) {
      return;
    }
    hasFiltered.current = true;
    let repeat: ReturnType<typeof setTimeout> | undefined;
    const notice = setTimeout(() => {
      const message = currentCount.current;
      if (message === announced.current) {
        setAnnouncement("");
        repeat = setTimeout(() => {
          announced.current = currentCount.current;
          setAnnouncement(currentCount.current);
        }, 100);
      } else {
        announced.current = message;
        setAnnouncement(message);
      }
    }, FILTER_ANNOUNCE_MS);
    return () => {
      clearTimeout(notice);
      if (repeat !== undefined) clearTimeout(repeat);
    };
  }, [search, decisionFilter, workspaceFilter, origin, kind, locale]);

  const trendPoints = useMemo<ActivityLatencyPoint[]>(() => {
    if (!trends || (trends.window !== undefined && trends.window !== trendWindow)) return [];
    const fmt =
      trendWindow === "7d"
        ? new Intl.DateTimeFormat(locale === "fr" ? "fr-FR" : "en-US", {
            day: "2-digit",
            month: "short",
            timeZone: "UTC",
          })
        : new Intl.DateTimeFormat(locale === "fr" ? "fr-FR" : "en-US", {
            hour: "2-digit",
            minute: "2-digit",
            timeZone: "UTC",
          });
    return trends.buckets.map((b) => ({
      label: fmt.format(new Date(b.start_at)),
      rangeLabel: formatTrendBucketRange(b.start_at, b.end_at, locale),
      allow: b.counts?.allow ?? 0,
      deny: b.counts?.deny ?? 0,
      review: b.counts?.review ?? 0,
      unspecified: b.counts?.unspecified ?? 0,
      indeterminate: b.counts === null,
    }));
  }, [locale, trendWindow, trends]);

  const allTrendBucketsKnownAndZero =
    trendPoints.length > 0 &&
    trendPoints.every(
      (p) => !p.indeterminate && p.allow === 0 && p.deny === 0 && p.review === 0 && (p.unspecified ?? 0) === 0,
    );

  const handleExportCsv = () => {
    const dateStamp = new Date().toISOString().slice(0, 10);
    const csv = formatAuditEventsCsv(filtered, locale, resourceIndex, workspaceLabel);
    triggerFileDownload(csv, `ai-guard-journal-${dateStamp}.csv`, "text/csv;charset=utf-8");
    toast.success(
      locale === "fr"
        ? "Téléchargement CSV demandé (fichier préparé)."
        : "CSV download requested (file prepared).",
    );
  };

  const workspaceCaption = locale === "fr" ? "Espace" : "Workspace";
  const handleExportMarkdown = () => {
    const exportedAtIso = new Date().toISOString();
    const dateStamp = exportedAtIso.slice(0, 10);
    const activeWorkspaceLabel =
      workspaceFilter !== "all"
        ? workspaceOptions.find((opt) => opt.id === workspaceFilter)?.label ?? ""
        : "";
    const filterParts = [
      scopeText ? `${t("resourceColumn")} · ${scopeText}` : "",
      origin === "all" ? "" : `${t("provenance")} · ${provenanceText(origin)}`,
      kind === "all" ? "" : `${t("resourceColumn")} · ${humanResourceKind(kind, locale)}`,
      activeWorkspaceLabel ? `${workspaceCaption}: ${activeWorkspaceLabel}` : "",
      decisionFilter !== "all" ? `${t("decisionLabel")}: ${decisionText(decisionFilter === "none" ? null : decisionFilter)}` : "",
      search.trim() ? `${locale === "fr" ? "Recherche" : "Search"}: ${search.trim()}` : "",
    ].filter(Boolean);
    const md = formatAuditEventsMarkdown(filtered, {
      locale,
      workspaceName: humanTenantName(context, locale),
      exportedAtIso,
      loadedCount: events.length,
      partialWindow: Boolean(nextCursor || trimmed),
      resourceIndex,
      workspaceLabel,
      filterSummary: filterParts.join(" · "),
    });
    triggerFileDownload(md, `ai-guard-journal-${dateStamp}.md`, "text/markdown;charset=utf-8");
    toast.success(
      locale === "fr"
        ? "Téléchargement Markdown demandé (fichier préparé)."
        : "Markdown download requested (file prepared).",
    );
  };

  const handleLimitResource = useCallback((ev: HumanEvent, resIdx: number) => {
    pendingScopeFocusRef.current = "scope";
    setSelectedEvent(null);
    setScope({
      resource: ev.metadata.resource,
      display_name: ev.metadata.resource_display_name,
      index: resIdx,
    });
  }, []);

  const handleInspectEvent = useCallback((ev: HumanEvent, idx: number) => {
    eventLookupAbortRef.current?.abort();
    pendingEventIdRef.current = null;
    setRequestedEventId(null);
    setEventLookup({ status: "idle" });
    setSelectedEvent({ event: ev, index: idx });
  }, []);

  const handleManualReconnect = () => {
    if (readingList.current || api.readBudgetStopped) return;
    if (livePositionRef.current && startStreamRef.current) {
      startStreamRef.current(livePositionRef.current);
    } else {
      void openJournal();
    }
  };

  const decisionText = useCallback(
    (d: HumanEvent["metadata"]["decision"]) =>
      d === "allow"
        ? t("verdictAllowSingle")
        : d === "deny"
          ? t("verdictDenySingle")
          : d === "review"
            ? t("review")
            : t("unspecified"),
    [t],
  );

  const provenanceText = useCallback(
    (p: HumanEvent["metadata"]["provenance"]) =>
      p === "observed" ? t("observed") : p === "declared" ? t("declared") : t("inferred"),
    [t],
  );

  // AUI-1579: Memoize expensive per-row label, index, coverage, and actor resolution so
  // unrelated renders (drawer open/close, live banner, trends) skip recomputing 1 000 rows.
  const preparedRows = useMemo(() => {
    const dateLabel = t("date");
    const eventLabel = t("eventColumn");
    const resourceColumnLabel = t("resourceColumn");
    const provenanceLabel = t("provenance");
    const coverageLabel = locale === "fr" ? "Couverture" : "Coverage";
    const decisionColumnLabel = t("decisionLabel");
    const actionsLabel = t("actions");
    const inspectLabel = t("inspect");
    const hasScope = scope !== null;
    return filtered.map((ev, idx) => {
      const resIndex = resourceIndex(ev, idx);
      return {
        ev,
        idx,
        resIndex,
        hasScope,
        dateLabel,
        eventLabel,
        resourceColumnLabel,
        provenanceLabel,
        coverageLabel,
        decisionColumnLabel,
        actionsLabel,
        inspectLabel,
        wsLabel: workspaceLabel(ev.metadata),
        kindLabel: humanEventKind(ev.metadata.kind, locale),
        resLabel: humanResourceLabel(
          { resource: ev.metadata.resource, display_name: ev.metadata.resource_display_name },
          resIndex,
          locale,
        ),
        actorLabel: eventActorLabel(ev.metadata.actor_display_name, locale),
        provenanceDisplay: provenanceText(ev.metadata.provenance),
        coverageDisplay: eventCoverageLabel(ev.metadata.coverage, locale),
        decisionDisplay: decisionText(ev.metadata.decision),
      };
    });
  }, [
    filtered,
    resourceIndex,
    workspaceLabel,
    scope,
    locale,
    t,
    provenanceText,
    decisionText,
  ]);

  return (
    <div ref={journal} tabIndex={-1} role="region" aria-label={t("journalTitle")} className="space-y-6" data-testid="journal-view">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)]">{t("journalTitle")}</h1>
            <Badge
              tone={
                liveStatus === "live"
                  ? "emerald"
                  : liveStatus === "retrying" || liveStatus === "exhausted" || liveStatus === "unavailable"
                    ? "amber"
                    : liveStatus === "refused"
                      ? "rose"
                      : "neutral"
              }
              dot
              pulse={liveStatus === "live"}
              data-testid="journal-live-badge"
            >
              <Radio className="h-3 w-3" aria-hidden="true" />
              <span>
                {liveStatus === "live"
                  ? t("liveConnected")
                  : liveStatus === "connecting"
                    ? t("liveConnecting")
                    : liveStatus === "retrying"
                      ? t("liveRetrying")
                      : liveStatus === "suspended"
                        ? t("liveSuspended")
                        : liveStatus === "refused"
                          ? t("liveRefused")
                          : liveStatus === "exhausted"
                            ? locale === "fr"
                              ? "Direct interrompu (tentatives épuisées)"
                              : "Live off (retries exhausted)"
                            : liveStatus === "unavailable"
                              ? locale === "fr"
                                ? "Direct indisponible"
                                : "Live unavailable"
                              : t("liveOff")}
                {canStream && !loading && !error && !history ? (
                  <span data-testid="journal-live-counter">
                    {locale === "fr"
                      ? received === 0
                        ? " · 0 nouvel événement en direct depuis l’ouverture"
                        : received === 1
                          ? " · 1 nouvel événement en direct depuis l’ouverture"
                          : ` · ${received} nouveaux événements en direct depuis l’ouverture`
                      : received === 0
                        ? " · received 0 new live events since load"
                        : received === 1
                          ? " · received 1 new live event since load"
                          : ` · received ${received} new live events since load`}
                  </span>
                ) : null}
              </span>
            </Badge>
            {(liveStatus === "exhausted" || liveStatus === "unavailable") && canStream && !history && !api.readBudgetStopped ? (
              <Button
                variant="secondary"
                size="sm"
                data-testid="journal-live-reconnect"
                onClick={handleManualReconnect}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{locale === "fr" ? "Reconnecter maintenant" : "Reconnect now"}</span>
              </Button>
            ) : null}
          </div>
          <p className="mt-1 text-sm text-[var(--ovpt-text-secondary)]">{t("journalSub")}</p>
          {liveReason && !loading && !error && (liveStatus === "refused" || liveStatus === "exhausted" || liveStatus === "unavailable") ? (
            <p
              data-testid="journal-live-reason"
              className="mt-2 inline-flex items-center gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-1.5 text-xs text-[var(--ovpt-text-secondary)]"
            >
              {liveReason}
            </p>
          ) : null}
          {liveStale && !history && !loading && !error ? (
            <div
              role="status"
              data-testid="journal-live-stale-warning"
              className="mt-2 inline-flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3 py-1.5 text-xs font-medium text-[var(--amber-ink)]"
            >
              <span>{locale === "fr" ? "Liste en direct :" : "Live event list:"}</span>
              <span>{t("staleWarning")}</span>
              <span className="font-normal">
                {locale === "fr"
                  ? "(les tendances ci-dessous sont évaluées séparément)."
                  : "(trends below are evaluated separately)."}
              </span>
            </div>
          ) : null}
        </div>

        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="journal-live-announcement">
          {liveAnnouncement}
        </span>
        {/* Clean CSV & Markdown Export Dropdown (formula-injection safe, zero secrets) */}
        <div className="flex flex-col items-start sm:items-end gap-1">
          <DropdownMenu.Root modal={false}>
            <DropdownMenu.Trigger asChild>
              <Button
                variant="secondary"
                size="sm"
                disabled={loading || filtered.length === 0}
                aria-describedby={loading || filtered.length === 0 ? "journal-export-disabled-reason" : undefined}
                data-testid="journal-export-menu"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("exportMenu")}</span>
              </Button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="end"
                sideOffset={6}
                className="z-50 min-w-[240px] max-w-[320px] rounded-xl border border-[var(--border-strong)] bg-[var(--surface-raised)] p-1.5 shadow-[var(--shadow-md)]"
              >
                <p
                  data-testid="journal-export-scope"
                  className="px-3 py-2 text-[11px] leading-snug text-[var(--ovpt-text-secondary)] border-b border-[var(--ovpt-border)] mb-1"
                >
                  {locale === "fr"
                    ? `Limité aux ${filtered.length} ligne${filtered.length > 1 ? "s" : ""} affichée${filtered.length > 1 ? "s" : ""} sur ${events.length} chargée${events.length > 1 ? "s" : ""}.`
                    : `Limited to ${filtered.length} shown row${filtered.length !== 1 ? "s" : ""} of ${events.length} loaded.`}
                  {nextCursor || trimmed
                    ? locale === "fr"
                      ? " Fenêtre partielle : des événements hors fenêtre ne sont pas inclus."
                      : " Partial window: out-of-window events are not included."
                    : ""}
                </p>
                <DropdownMenu.Item
                  onSelect={handleExportCsv}
                  data-testid="journal-export-csv"
                  className="flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-xs text-[var(--ink)] outline-none data-[highlighted]:bg-[var(--surface-hover)]"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5 text-[var(--emerald-solid)]" aria-hidden="true" />
                  <span>{t("exportCsv")}</span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  onSelect={handleExportMarkdown}
                  data-testid="journal-export-md"
                  className="flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-xs text-[var(--ink)] outline-none data-[highlighted]:bg-[var(--surface-hover)]"
                >
                  <FileText className="h-3.5 w-3.5 text-[var(--indigo-solid)]" aria-hidden="true" />
                  <span>{t("exportMarkdown")}</span>
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
          {loading || filtered.length === 0 ? (
            <p
              id="journal-export-disabled-reason"
              data-testid="journal-export-disabled-reason"
              className="text-[11px] text-[var(--ovpt-text-secondary)]"
            >
              {loading
                ? locale === "fr"
                  ? "Export disponible après le chargement."
                  : "Export available after loading."
                : locale === "fr"
                  ? "Aucune ligne exportable dans la sélection courante."
                  : "No exportable rows in the current selection."}
            </p>
          ) : null}
        </div>
      </div>

      {eventLookup.status !== "idle" ? (
        <div
          role={eventLookup.status === "unavailable" ? "alert" : "status"}
          data-testid="journal-event-lookup-notice"
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-5 py-3.5 text-xs",
            eventLookup.status === "unavailable"
              ? "border-[var(--rose-border)] bg-[var(--rose-bg)] text-[var(--rose-ink)]"
              : "border-[var(--amber-border)] bg-[var(--amber-bg)] text-[var(--amber-ink)]",
          )}
        >
          <span>
            {eventLookup.status === "loading"
              ? locale === "fr"
                ? "Recherche de l’événement ciblé par le lien…"
                : "Looking up the event referenced by this link…"
              : eventLookup.status === "not_found"
                ? locale === "fr"
                  ? "Événement introuvable : cette référence ne correspond à aucune fiche accessible dans ce contexte."
                  : "Event not found: this reference does not match any accessible record in this context."
                : locale === "fr"
                  ? `Événement indisponible : impossible de lire cette fiche pour le moment${eventLookup.detail ? ` (${eventLookup.detail})` : ""}.`
                  : `Event unavailable: unable to read this record right now${eventLookup.detail ? ` (${eventLookup.detail})` : ""}.`}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {eventLookup.status === "unavailable" ? (
              <Button
                variant="secondary"
                size="sm"
                data-testid="journal-event-lookup-retry"
                onClick={() => void resolveRequestedEvent(eventLookup.eventId, eventsRef.current)}
              >
                {t("retry")}
              </Button>
            ) : null}
            {eventLookup.status !== "loading" ? (
              <Button
                variant="ghost"
                size="sm"
                data-testid="journal-event-lookup-dismiss"
                onClick={() => {
                  eventLookupAbortRef.current?.abort();
                  pendingEventIdRef.current = null;
                  setRequestedEventId(null);
                  setEventLookup({ status: "idle" });
                }}
              >
                {locale === "fr" ? "Revenir au journal" : "Back to journal"}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {error ? (
        <div
          role={loading ? "status" : "alert"}
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-5 py-4 text-sm text-[var(--rose-ink)]"
        >
          <span>{loading ? t("loading") : error}</span>
          <Button ref={retryList} variant="secondary" size="sm" loading={loading} onClick={() => {
            if (!readingList.current) void openJournal();
          }}>
            {t("retry")}
          </Button>
        </div>
      ) : null}

      {/* Trends Chart Card */}
      {canTrends ? (
        <Card>
          <CardHeader
            title={t("activityOnlyTitle")}
            subtitle={
              locale === "fr"
                ? "Événements visibles dans le périmètre courant, par décision et tranche horaire vérifiée (UTC)"
                : "Visible events in the current scope, by decision and verified time bucket (UTC)"
            }
            icon={<Activity className="h-4 w-4" />}
            action={
              <div className="inline-flex flex-wrap gap-1.5 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] p-1">
                {(["1h", "6h", "24h", "7d"] as const).map((win) => (
                  <button
                    key={win}
                    type="button"
                    aria-pressed={trendWindow === win}
                    data-testid={`journal-trend-${win}`}
                    onClick={() => {
                      if (pendingTrend.current === win) return;
                      if (win !== trendWindow) {
                        setTrendWindow(win);
                        void loadTrends(win);
                      } else if (showTrendRetry) {
                        void loadTrends(win);
                      }
                    }}
                    className={cn(
                      "min-h-11 sm:min-h-8 min-w-[40px] rounded-lg px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors",
                      trendWindow === win
                        ? "bg-[var(--primary)] text-[var(--primary-ink)]"
                        : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                    )}
                  >
                    {win === "7d" && locale === "fr" ? "7j" : win}
                  </button>
                ))}
              </div>
            }
          />
          {scope ? (
            <p
              data-testid="journal-trends-scope-note"
              className="mx-5 mb-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2 text-xs text-[var(--ovpt-text-secondary)]"
            >
              {locale === "fr"
                ? `Ce graphique couvre l’ensemble du contexte autorisé, indépendamment de la limite appliquée à la liste (${scopeText}).`
                : `This chart covers the full authorized context, independent of the resource limit applied to the list (${scopeText}).`}
            </p>
          ) : null}
          {trends?.read_receipt && (trends.window === undefined || trends.window === trendWindow) ? (
            <div className="flex flex-wrap items-center gap-2 px-5 pb-3 text-xs" data-testid="journal-trends-freshness">
              <span>{locale === "fr" ? "Tendances évaluées le " : "Trends evaluated at "}</span>
              <time dateTime={trends.evaluated_at} data-testid="journal-trends-evaluated-at">
                {new Intl.DateTimeFormat(locale === "fr" ? "fr-FR" : "en-US", {
                  dateStyle: "medium",
                  timeStyle: "long",
                }).format(new Date(trends.evaluated_at))}
              </time>
              <span
                data-testid="journal-trends-evaluated-utc"
                className="text-[var(--ovpt-text-secondary)] tabular-nums"
              >
                (
                {new Intl.DateTimeFormat(locale === "fr" ? "fr-FR" : "en-US", {
                  dateStyle: "medium",
                  timeStyle: "medium",
                  timeZone: "UTC",
                }).format(new Date(trends.evaluated_at))}{" "}
                UTC)
              </span>
              <span className="text-[var(--ovpt-text-secondary)]">
                ·{" "}
                {locale === "fr"
                  ? "Relevé indépendant du flux en direct"
                  : "Snapshot independent of live stream"}
              </span>
              <TechDetailsButton
                label={locale === "fr" ? "Reçu des tendances" : "Trends receipt"}
                entries={[
                  {
                    label: locale === "fr" ? "Identifiant de reçu" : "Read receipt ID",
                    value: trends.read_receipt.request_id,
                  },
                  {
                    label: locale === "fr" ? "Identifiant d'événement d'audit" : "Audit event ID",
                    value: trends.read_receipt.audit_event_id,
                  },
                ]}
              />
            </div>
          ) : null}
          <div ref={trendRegionRef} tabIndex={-1} role="group" aria-label={t("activityOnlyTitle")} className="px-5 pb-5">
            {showTrendRetry ? (
              <div
                role={trendsLoading ? "status" : "alert"}
                aria-label={t("activityOnlyTitle")}
                className="flex flex-wrap items-center justify-center gap-3 py-8"
              >
                <span className="text-sm text-[var(--ink-secondary)]">{t(trendsLoading ? "loading" : "unavailable")}</span>
                <Button
                  ref={trendRetryRef}
                  variant="secondary"
                  size="sm"
                  loading={trendsLoading}
                  onClick={() => {
                    if (!trendAbortRef.current) void loadTrends(trendWindow);
                  }}
                >
                  {t("retry")}
                </Button>
              </div>
            ) : trendsLoading ? (
              <p className="text-xs text-[var(--ink-muted)] py-8 text-center">{t("loading")}</p>
            ) : allTrendBucketsKnownAndZero && !showZeroTrendChart ? (
              <div
                data-testid="journal-trends-zero-summary"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-3 text-xs text-[var(--ovpt-text-secondary)]"
              >
                <span>
                  {locale === "fr"
                    ? `Aucune activité sur les ${trendPoints.length} tranches vérifiées (${trendWindow === "7d" ? "7j" : trendWindow}) : tous les compteurs valent 0.`
                    : `No activity across ${trendPoints.length} verified time buckets (${trendWindow}): all counts are 0.`}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="journal-trends-show-details"
                  onClick={() => setShowZeroTrendChart(true)}
                >
                  {locale === "fr" ? "Afficher le graphique et les tranches" : "Show chart and time buckets"}
                </Button>
              </div>
            ) : trendPoints.length > 0 ? (
              <ActivityLatencyChart points={trendPoints} showLatency={false} />
            ) : null}
          </div>
        </Card>
      ) : null}

      {scope ? (
        <div
          ref={scopeBannerRef}
          tabIndex={-1}
          data-testid="journal-scope-banner"
          className="flex flex-wrap items-center gap-2 text-sm"
        >
          <span>{scopeText}</span>
          <Button
            ref={clearScopeRef}
            type="button"
            variant="secondary"
            size="sm"
            loading={loading}
            data-testid="journal-clear-scope-btn"
            onClick={() => {
              if (!readingList.current) {
                pendingScopeFocusRef.current = "clear";
                setSelectedEvent(null);
                setScope(null);
              }
            }}
          >
            {locale === "fr" ? "Retirer la limite" : "Clear limit"}
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink-secondary)]">
          <span>{t("provenance")}</span>
          <select
            value={origin}
            onChange={(e) => setOrigin(e.target.value as Origin | "all")}
            className="h-9 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 py-1 text-xs font-medium leading-tight text-[var(--ovpt-text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--focus-ring)]"
          >
            <option value="all">{locale === "fr" ? "Toutes" : "All"}</option>
            {(["observed", "declared", "inferred"] as const).map((value) => (
              <option key={value} value={value}>
                {provenanceText(value)}
              </option>
            ))}
          </select>
        </label>
        <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink-secondary)]">
          <span>{t("resourceColumn")}</span>
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as Kind | "all")}
            className="h-9 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 py-1 text-xs font-medium leading-tight text-[var(--ovpt-text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--focus-ring)]"
          >
            <option value="all">{locale === "fr" ? "Toutes" : "All"}</option>
            {(["project", "agent", "session", "sandbox"] as const).map((value) => (
              <option key={value} value={value}>
                {humanResourceKind(value, locale)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {/* Filter Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex-1 max-w-md space-y-1">
          <label
            htmlFor="journal-search-input"
            className="block text-xs font-medium text-[var(--ovpt-text-secondary)]"
          >
            {locale === "fr" ? "Filtrer les lignes chargées" : "Filter loaded rows"}
          </label>
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--ink-muted)]"
              aria-hidden="true"
            />
            <input
              id="journal-search-input"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              data-testid="journal-search-input"
              aria-describedby="journal-search-help"
              placeholder={
                locale === "fr"
                  ? "Type, source, acteur, ressource ou espace (lignes chargées)…"
                  : "Type, source, actor, resource, or workspace (loaded rows)…"
              }
              aria-label={locale === "fr" ? "Filtrer les lignes chargées" : "Filter loaded rows"}
              className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] pl-9 pr-3 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)]"
            />
          </div>
          <p
            id="journal-search-help"
            data-testid="journal-search-help"
            className="text-[11px] text-[var(--ovpt-text-secondary)]"
          >
            {locale === "fr"
              ? "Portée : lignes déjà chargées uniquement (type, source, acteur, ressource, espace). Utilisez les filtres dédiés pour décision et provenance."
              : "Scope: loaded rows only (type, source, actor, resource, workspace). Use dedicated controls for decision and provenance."}
            {nextCursor
              ? locale === "fr"
                ? " Chargez les événements plus anciens pour étendre la recherche."
                : " Load older events to extend the search."
              : ""}
          </p>
        </div>

        <div role="group" aria-label={t("verdictDistribution")} className="inline-flex flex-wrap gap-1.5 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] p-1">
          {(
            [
              ["all", t("allCategories")],
              ["allow", t("allow")],
              ["review", t("review")],
              ["deny", t("deny")],
              ["none", t("unspecified")],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={decisionFilter === key}
              data-testid={`journal-filter-${key}`}
              onClick={() => setDecisionFilter(key)}
              className={cn(
                "min-h-11 sm:min-h-8 rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors",
                decisionFilter === key
                  ? "bg-[var(--primary)] text-[var(--primary-ink)]"
                  : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {!loading && !error && recentMatches.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <p>{locale === "fr" ? "Répartition des dernières lignes affichées" : "Latest matching rows"} ({recentMatches.length})</p>
          <dl className="flex flex-wrap gap-3">
            {(["allow", "review", "deny", null] as const).map((outcome) => (
              <div key={outcome ?? "none"} className="flex items-center gap-1">
                <dt>{decisionText(outcome)}</dt>
                <dd className="font-semibold tabular-nums" data-testid={"journal-count-" + (outcome ?? "none")}>
                  {recentMatches.filter((event) => event.metadata.decision === outcome).length}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {workspaceOptions.length > 0 || missingWorkspace ? (
        <div
          className="flex flex-wrap items-center gap-1.5"
          data-testid="journal-workspace-filter-bar"
        >
          <span className="text-xs font-medium text-[var(--ink-secondary)]">
            {workspaceCaption}{locale === "fr" ? " :" : ":"}
          </span>
          <button
            type="button"
            aria-pressed={workspaceFilter === "all"}
            data-testid="journal-ws-filter-all"
            ref={allWorkspaces}
            onClick={() => {
              const button = allWorkspaces.current;
              if (!workspaceOptions.length && button && button.ownerDocument.activeElement === button) shownCount.current?.focus();
              setWorkspaceFilter("all");
            }}
            className={cn(
              "min-h-11 sm:min-h-8 rounded-full border px-3 py-1 text-xs font-medium cursor-pointer transition-colors tabular-nums",
              workspaceFilter === "all"
                ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-ink)]"
                : "border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]",
            )}
          >
            {locale === "fr" ? `Tous (${events.length})` : `All (${events.length})`}
          </button>
          {missingWorkspace && (
            <span role="status" className="text-xs text-[var(--ink-secondary)]">
              {locale === "fr" ? "Aucune ligne chargée pour cet espace." : "No loaded rows for this workspace."}
            </span>
          )}
          {workspaceOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={workspaceFilter === opt.id}
              data-testid={`journal-ws-filter-${opt.slug ?? opt.id}`}
              onClick={() => setWorkspaceFilter(opt.id)}
              className={cn(
                "min-h-11 sm:min-h-8 rounded-full border px-3 py-1 text-xs font-medium cursor-pointer transition-colors tabular-nums",
                workspaceFilter === opt.id
                  ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-ink)]"
                  : "border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]",
              )}
            >
              {opt.label} ({opt.count})
            </button>
          ))}
        </div>
      ) : null}

      {/* Events Table */}
      {error ? null : loading ? (
        <TableSkeleton rows={5} />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<FileText className="h-6 w-6" />}
          title={t("noEventsTitle")}
          description={
            events.length > 0
              ? nextCursor
                ? locale === "fr"
                  ? "Modifiez ou réinitialisez les filtres, ou chargez les événements plus anciens pour poursuivre la recherche."
                  : "Adjust or reset filters, or load older events to continue searching."
                : history
                  ? locale === "fr"
                    ? "Modifiez les filtres ou revenez aux plus récents pour reprendre le direct."
                    : "Adjust filters or return to newest to resume live updates."
                  : locale === "fr"
                    ? "Aucune ligne chargée ne correspond aux filtres. Modifiez ou réinitialisez les filtres pour afficher les lignes déjà chargées."
                    : "No loaded rows match the active filters. Adjust or reset filters to display the already loaded rows."
              : nextCursor
                ? locale === "fr"
                  ? "Aucune ligne sur cette page. Chargez les événements plus anciens ou actualisez le journal."
                  : "No rows on this page. Load older events or refresh the journal."
                : history
                  ? locale === "fr"
                    ? "Aucun événement sur cette tranche d’historique. Revenez aux plus récents pour reprendre le direct."
                    : "No events in this history slice. Return to newest to resume live updates."
                  : liveStale
                    ? locale === "fr"
                      ? "Aucune ligne chargée et le flux en direct est interrompu. Actualisez le journal pour reprendre la lecture."
                      : "No rows loaded and live updates are interrupted. Refresh the journal to read again."
                    : liveStatus === "live"
                      ? t("noEventsDesc")
                      : locale === "fr"
                        ? "Aucun événement chargé pour le moment. Actualisez le journal pour lancer une nouvelle lecture."
                        : "No events loaded yet. Refresh the journal to start a new read."
          }
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {events.length > 0 ? (
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="journal-empty-reset-filters"
                  onClick={() => {
                    setSearch("");
                    setDecisionFilter("all");
                    setOrigin("all");
                    setKind("all");
                    setWorkspaceFilter("all");
                  }}
                >
                  {locale === "fr" ? "Réinitialiser les filtres" : "Reset filters"}
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="journal-empty-refresh-btn"
                  loading={loading}
                  onClick={() => {
                    if (!readingList.current) void openJournal();
                  }}
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{locale === "fr" ? "Actualiser le journal" : "Refresh journal"}</span>
                </Button>
              )}
              {nextCursor ? (
                <Button
                  variant="secondary"
                  size="sm"
                  loading={loadingOlder}
                  onClick={() => void loadOlder()}
                >
                  {t("loadOlder")}
                </Button>
              ) : null}
            </div>
          }
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={t("journalTitle")}>
            <table className="ag-table ag-table-stack">
              <thead>
                <tr>
                  <th>{t("date")}</th>
                  <th>{t("eventColumn")}</th>
                  <th>{t("resourceColumn")}</th>
                  <th>{t("provenance")}</th>
                  <th>{locale === "fr" ? "Couverture" : "Coverage"}</th>
                  <th>{t("decisionLabel")}</th>
                  <th className="text-right">{t("actions")}</th>
                </tr>
              </thead>
              <tbody>
                {preparedRows.map((row) => (
                  <tr key={row.ev.metadata.id}>
                    <td data-label={row.dateLabel}>
                      <RelativeTime formats={rowTimes} iso={row.ev.metadata.received_at} className="text-xs text-[var(--ink-muted)]" />
                    </td>
                    <td data-label={row.eventLabel}>
                      <div className="min-w-0 flex-1 max-w-full">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="font-medium text-[var(--ink)] break-words min-w-0">{row.kindLabel}</p>
                          {row.wsLabel ? (
                            <Badge tone="indigo" data-testid="journal-workspace-badge">
                              {row.wsLabel}
                            </Badge>
                          ) : null}
                        </div>
                        <p
                          className="text-xs text-[var(--ink-muted)] break-all [overflow-wrap:anywhere] min-w-0 max-w-full"
                          data-testid="journal-row-actor"
                        >
                          {row.actorLabel}
                        </p>
                      </div>
                    </td>
                    <td data-label={row.resourceColumnLabel} className="text-sm text-[var(--ink-secondary)] break-words">
                      {row.resLabel}
                    </td>
                    <td data-label={row.provenanceLabel}>
                      <Badge tone="neutral">{row.provenanceDisplay}</Badge>
                    </td>
                    <td data-label={row.coverageLabel}>
                      <Badge tone={row.ev.metadata.coverage === "partial" ? "amber" : "neutral"}>
                        {row.coverageDisplay}
                      </Badge>
                    </td>
                    <td data-label={row.decisionColumnLabel}>
                      <Badge tone={decisionTone(row.ev.metadata.decision)} dot>
                        {row.decisionDisplay}
                      </Badge>
                    </td>
                    <td data-label={row.actionsLabel} className="text-right">
                      <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                        {!row.hasScope ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            data-testid="journal-limit-btn"
                            onClick={() => handleLimitResource(row.ev, row.resIndex)}
                          >
                            {locale === "fr" ? "Limiter" : "Limit"}
                          </Button>
                        ) : null}
                        <Button
                          variant="ghost"
                          size="sm"
                          data-testid="journal-inspect-btn"
                          onClick={() => handleInspectEvent(row.ev, row.resIndex)}
                        >
                          {row.inspectLabel}
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {(history || cursorExpired) ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-4 py-3 text-xs text-[var(--amber-ink)]">
          <span role="status" className="font-medium">
            {cursorExpired
              ? locale === "fr"
                ? "Position perdue. Reprendre depuis les plus récents."
                : "Page unavailable. Start again from the newest entries."
              : locale === "fr"
                ? "Historique"
                : "History"}
            {history && canStream ? (locale === "fr" ? " · Direct suspendu" : " · Live updates paused") : null}
          </span>
          <Button ref={newestButton} variant="secondary" size="sm" loading={loading} data-testid="journal-newest"
            onClick={() => { if (!readingList.current) void openJournal(); }}>
            {locale === "fr" ? "Revenir aux plus récents" : "Return to newest"}
          </Button>
        </div>
      ) : null}
      {trimmed && !history && !loading && !error ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--indigo-border)] bg-[var(--indigo-bg)] px-4 py-3 text-xs text-[var(--indigo-ink)]">
          <span role="status" className="font-medium">
            {locale === "fr"
              ? "Fenêtre partielle · des lignes plus anciennes ont quitté la liste."
              : "Partial window · older rows have left the list."}
          </span>
          {!nextCursor && !cursorExpired ? (
            <Button
              ref={newestButton}
              data-testid="journal-restart-live"
              variant="secondary"
              size="sm"
              onClick={() => {
                if (!readingList.current) void openJournal();
              }}
            >
              {locale === "fr" ? "Relire depuis les plus récents" : "Reload from newest"}
            </Button>
          ) : null}
        </div>
      ) : null}
      {!loading && !error && lastPageReceipt ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>{locale === "fr" ? "Dernière page lue" : "Last page read"}</span>
          <time dateTime={lastPageReceipt.received_at}>
            {rowTimes.exact.format(new Date(lastPageReceipt.received_at))}
          </time>
          <TechDetailsButton
            label={locale === "fr" ? "Reçu de page" : "Page receipt"}
            entries={[
              {
                label: locale === "fr" ? "Identifiant de reçu" : "Read receipt ID",
                value: lastPageReceipt.request_id,
              },
              {
                label: locale === "fr" ? "Identifiant d'événement d'audit" : "Audit event ID",
                value: lastPageReceipt.audit_event_id,
              },
            ]}
          />
        </div>
      ) : null}
      {!loading && !error && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span ref={shownCount} tabIndex={-1} className="text-sm" data-testid="journal-shown-count">
            {label} {filtered.length} / {events.length}
          </span>
          {nextCursor ? (
            <Button ref={olderButton} variant="secondary" size="sm" loading={loadingOlder}
              data-testid="journal-load-older" onClick={() => void loadOlder()}>
              {t("loadOlder")}
            </Button>
          ) : null}
        </div>
      )}

      {/* Structured Inspection Drawer (Who / What / Decision / Reason + Collapsed Crypto Proof) */}
      <InspectionDrawer
        open={selectedEvent !== null}
        onClose={() => setSelectedEvent(null)}
        title={selectedEvent ? humanEventKind(selectedEvent.event.metadata.kind, locale) : t("eventDetailTitle")}
        subtitle={selectedEvent ? humanEventSource(selectedEvent.event.metadata.source, locale) : undefined}
        dataTestId="journal-inspection-drawer"
        summary={
          selectedEvent
            ? {
                who: eventActorLabel(selectedEvent.event.metadata.actor_display_name, locale),
                what: humanResourceLabel(
                  {
                    resource: selectedEvent.event.metadata.resource,
                    display_name: selectedEvent.event.metadata.resource_display_name,
                  },
                  resourceIndex(selectedEvent.event, selectedEvent.index),
                  locale,
                ),
                decisionLabel: decisionText(selectedEvent.event.metadata.decision),
                decisionTone: decisionTone(selectedEvent.event.metadata.decision),
                reason:
                  locale === "fr"
                    ? `Motif non fourni dans les métadonnées · Source et provenance : ${humanEventSource(selectedEvent.event.metadata.source, locale)} (${provenanceText(selectedEvent.event.metadata.provenance)})`
                    : `Reason not supplied in metadata · Source and provenance: ${humanEventSource(selectedEvent.event.metadata.source, locale)} (${provenanceText(selectedEvent.event.metadata.provenance)})`,
                timestampIso: selectedEvent.event.metadata.received_at,
                primaryRefId: selectedEvent.event.metadata.id,
                extraBadges: [
                  { label: provenanceText(selectedEvent.event.metadata.provenance), tone: "neutral" },
                ],
              }
            : { who: "", what: "", decisionLabel: "", decisionTone: "neutral", reason: "" }
        }
        timeline={
          selectedEvent
            ? [
                {
                  label: locale === "fr" ? "Événement enregistré et chaîné dans l’audit" : "Event recorded and hash-chained in audit",
                  at: selectedEvent.event.metadata.received_at,
                  detail: `${humanEventSource(selectedEvent.event.metadata.source, locale)} · ${decisionText(selectedEvent.event.metadata.decision)}`,
                },
              ]
            : undefined
        }
        techEntries={
          selectedEvent
            ? [
                {
                  label: locale === "fr" ? "Identifiant d'événement" : "Event ID",
                  value: selectedEvent.event.metadata.id,
                },
                ...(selectedEvent.event.metadata.data_workspace_id
                  ? [
                      {
                        label: locale === "fr" ? "Identifiant d'espace de données" : "Data Workspace ID",
                        value: selectedEvent.event.metadata.data_workspace_slug
                          ? `${selectedEvent.event.metadata.data_workspace_slug} (${selectedEvent.event.metadata.data_workspace_id})`
                          : selectedEvent.event.metadata.data_workspace_id,
                      },
                    ]
                  : []),
                {
                  label: locale === "fr" ? "Type technique" : "Technical Kind",
                  value: selectedEvent.event.metadata.kind,
                },
                {
                  label: locale === "fr" ? "Source technique" : "Technical Source",
                  value: selectedEvent.event.metadata.source,
                },
                {
                  label: locale === "fr" ? "Type de ressource" : "Resource Kind",
                  value: selectedEvent.event.metadata.resource.kind,
                },
                {
                  label: locale === "fr" ? "Identifiant de ressource" : "Resource ID",
                  value: selectedEvent.event.metadata.resource.resource_id,
                },
                {
                  label: locale === "fr" ? "Reçu à (UTC)" : "Received At (UTC)",
                  value: selectedEvent.event.metadata.received_at,
                },
              ]
            : []
        }
        rawJson={selectedEvent?.event.content ?? selectedEvent?.event.metadata ?? undefined}
      >
        {selectedEvent ? (
          <section
            aria-label={locale === "fr" ? "Source et provenance" : "Source and provenance"}
            data-testid="journal-drawer-source-provenance"
            className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-3.5 text-xs space-y-1.5"
          >
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
              {locale === "fr" ? "Source et provenance" : "Source and provenance"}
            </h2>
            <p className="text-[var(--ovpt-text-primary)]">
              {humanEventSource(selectedEvent.event.metadata.source, locale)} · {provenanceText(selectedEvent.event.metadata.provenance)} ·{" "}
              {eventCoverageLabel(selectedEvent.event.metadata.coverage, locale)}
            </p>
            <p className="text-[var(--ovpt-text-secondary)]">
              {can(context, "events_read_content")
                ? locale === "fr"
                  ? "Vue limitée aux métadonnées : aucune justification de décision n’est incluse dans cette lecture."
                  : "Metadata-only view: no decision justification is included in this read."
                : locale === "fr"
                  ? "Vue limitée aux métadonnées ; la lecture du contenu détaillé n’est pas accordée à ce contexte."
                  : "Metadata-only view; detailed content access is not granted in this context."}
            </p>
          </section>
        ) : null}
      </InspectionDrawer>
    </div>
  );
}
