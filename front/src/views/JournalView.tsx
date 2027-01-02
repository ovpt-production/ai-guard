import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Download, FileSpreadsheet, FileText, Radio, RefreshCw, Search, ShieldCheck } from "lucide-react";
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
  formatCount,
  humanEventKind,
  humanEventSource,
  humanResourceKind,
  humanResourceLabel,
  humanTenantName,
  isOpaqueMachineId,
  relativeTimeFormats,
  stripBidiControls,
} from "../human-display.ts";
import {
  eventActorLabel,
  eventCoverageLabel,
  formatAuditEventsCsv,
  formatAuditEventsMarkdown,
  journalResourceWindow,
  journalWorkspaces,
} from "../export-format.ts";
import { FILTER_ANNOUNCE_MS, LIVE_BATCH_ANNOUNCE_MS } from "../supervision-model.ts";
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
import { getLocaleDefinition, translateMessage } from "../i18n/locales/index.ts";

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

function clearJournalTraceUrlParam(): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (!params.has("trace")) return;
    params.delete("trace");
    const qs = params.toString();
    const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}`;
    window.history.replaceState(window.history.state, "", nextUrl);
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

function mergeUniqueEventsById(existing: HumanEvent[], incoming: HumanEvent[]): HumanEvent[] {
  const indexById = new Map<string, number>();
  const merged: HumanEvent[] = [];
  for (const item of existing) {
    const id = item.metadata.id;
    if (!indexById.has(id)) {
      indexById.set(id, merged.length);
      merged.push(item);
    }
  }
  for (const item of incoming) {
    const id = item.metadata.id;
    const existingIdx = indexById.get(id);
    if (existingIdx !== undefined) {
      merged[existingIdx] = item;
    } else {
      indexById.set(id, merged.length);
      merged.push(item);
    }
  }
  return merged;
}

function formatTrendBucketRange(startIso: string, endIso: string, locale: "fr" | "en"): string {
  const start = new Date(startIso);
  const end = new Date(endIso);
  const tag = getLocaleDefinition(locale).intlTag;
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
  kindLabel,
  resLabel: precomputedResLabel,
  actorLabel: precomputedActorLabel,
  coverageDisplay,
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
  kindLabel?: string;
  resLabel?: string;
  actorLabel?: string;
  coverageDisplay?: string;
  onLimit: (ev: HumanEvent, resIndex: number) => void;
  onInspect: (ev: HumanEvent, idx: number) => void;
}) {
  const resLabel =
    precomputedResLabel ??
    humanResourceLabel(
      { resource: ev.metadata.resource, display_name: ev.metadata.resource_display_name },
      resIndex,
      locale,
    );
  const actorLabel = precomputedActorLabel ?? eventActorLabel(ev.metadata.actor_display_name, locale);
  const resolvedKindLabel = kindLabel ?? humanEventKind(ev.metadata.kind, locale);
  const resolvedCoverageDisplay = coverageDisplay ?? eventCoverageLabel(ev.metadata.coverage, locale);
  return (
    <tr>
      <td data-label={dateLabel}>
        <RelativeTime formats={rowTimes} iso={ev.metadata.received_at} className="text-xs text-[var(--ink-muted)]" />
      </td>
      <td data-label={eventLabel}>
        <div className="min-w-0 flex-1 max-w-full">
          <div className="flex flex-wrap items-center gap-1.5">
            <p className="font-medium text-[var(--ink)] break-words min-w-0">{resolvedKindLabel}</p>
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
        <Badge data-testid="journal-badge" tone="neutral">{provenanceDisplay}</Badge>
      </td>
      <td data-label={coverageLabel}>
        <Badge data-testid="journal-badge-2" tone={ev.metadata.coverage === "partial" ? "amber" : "neutral"}>
          {resolvedCoverageDisplay}
        </Badge>
      </td>
      <td data-label={decisionColumnLabel}>
        <Badge data-testid="journal-badge-3" tone={decisionTone(ev.metadata.decision)} dot>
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
              {translateMessage(locale, "JournalView.limit_86757f")}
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
  onOpenSimulator,
  onNavigate,
  inboundQuery = null,
}: {
  api: HumanApiClient;
  context: HumanContext;
  refreshSignal: number;
  onOpenSimulator?: (target?: string) => void;
  onNavigate?: (view: string) => void;
  inboundQuery?: string | null;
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

  const [{ events, references, history, trimmed, headEvicted, received }, setList] = useState({
    ...journalRows([]),
    history: false,
    trimmed: false,
    headEvicted: false,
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
  const [search, setSearch] = useState(() => inboundQuery?.trim() ?? "");
  const [serverQ, setServerQ] = useState(() => inboundQuery?.trim() ?? "");
  const [serverTrace, setServerTrace] = useState(() => {
    if (typeof window === "undefined") return "";
    return new URLSearchParams(window.location.search).get("trace")?.trim() ?? "";
  });
  const [serverWs, setServerWs] = useState("");
  const [serverSearchResults, setServerSearchResults] = useState<HumanEvent[] | null>(null);
  const [serverNextCursor, setServerNextCursor] = useState<string | null>(null);
  const [serverSearching, setServerSearching] = useState(false);
  const [serverLoadingMore, setServerLoadingMore] = useState(false);
  const serverSearchSeqRef = useRef(0);
  const serverSearchAbortRef = useRef<AbortController | null>(null);
  const appliedServerQueryRef = useRef<{
    view: "metadata";
    limit: number;
    resource: JournalScope["resource"] | undefined;
    q: string | undefined;
    trace: string | undefined;
    ws: string | undefined;
    decision: Exclude<JournalDecisionFilter, "all"> | undefined;
  } | null>(null);
  const [integrityChecking, setIntegrityChecking] = useState(false);
  const [integrityBanner, setIntegrityBanner] = useState<{ valid: boolean; text: string } | null>(null);
  const [decisionFilter, setDecisionFilter] = useState<JournalDecisionFilter>(initialUrl.decision);
  type Origin = JournalOrigin;
  type Kind = JournalKind;
  const [origin, setOrigin] = useState<Origin | "all">(initialUrl.origin);
  const [kind, setKind] = useState<Kind | "all">(initialUrl.kind);
  const [workspaceFilter, setWorkspaceFilter] = useState<string>(initialUrl.workspace);
  const allWorkspaces = useRef<HTMLButtonElement>(null);
  const scopeBannerRef = useRef<HTMLDivElement>(null);
  const clearScopeRef = useRef<HTMLButtonElement>(null);
  const pendingScopeFocusRef = useRef<"scope" | "clear-pending" | "clear-loading" | null>(null);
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
          t("JournalView.live_streaming_capability_is_17eb04"),
        );
        return;
      }
      if (api.readBudgetStopped) {
        setLiveStatus("refused");
        setLiveReason(
          t("JournalView.durable_read_budget_exhauste_fc83e0"),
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
            (t("JournalView.live_stream_could_not_be_res_f6ad8d", { v0: LIVE_RETRY_DELAYS.length })),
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
                  headEvicted: prev.headEvicted,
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
                  ? t("JournalView.durable_read_budget_exhauste_fc83e0")
                  : reason.retryAction === "close_unused_streams"
                    ? t("JournalView.too_many_open_streams_for_th_edef0a")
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
                  (t("JournalView.live_stream_unavailable_df8ed0")),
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
        headEvicted: false,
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
          t("JournalView.live_streaming_capability_is_17eb04"),
        );
      } else if (api.readBudgetStopped) {
        setLiveStatus("refused");
        setLiveReason(
          t("JournalView.durable_read_budget_exhauste_fc83e0"),
        );
      } else if (page.live_cursor) {
        startStream(page.live_cursor);
      } else {
        setLiveStatus("unavailable");
        setLiveReason(
          t("JournalView.live_cursor_absent_live_stre_62a5fd"),
        );
      }
    } catch (err) {
      if (!controller.signal.aborted && !(err instanceof HumanSuperseded)) {
        // Retire displayed events, details, and stream state immediately on refusal or outage.
        setList((prev) => ({
          ...journalRows([], prev.references),
          history: false,
          trimmed: false,
          headEvicted: false,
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
    } else if (pendingScopeFocusRef.current === "clear-pending" && !scope && loading) {
      pendingScopeFocusRef.current = "clear-loading";
    } else if (pendingScopeFocusRef.current === "clear-loading" && !scope && !loading) {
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
      const existingIds = new Set(eventsRef.current.map((e) => e.metadata.id));
      const addedCount = page.items.filter((e) => !existingIds.has(e.metadata.id)).length;
      setList((prev) => {
        const seen = new Set(prev.events.map((e) => e.metadata.id));
        const older = page.items.filter((e) => !seen.has(e.metadata.id));
        if (!older.length) return prev;
        // A live update may have evicted rows between the displayed tail and this cursor.
        if (prev.trimmed) {
          return {
            ...journalRows(older, prev.references),
            history: true,
            trimmed: false,
            headEvicted: true,
            received: prev.received,
          };
        }
        const rows = [...prev.events, ...older];
        const evicted = rows.length > JOURNAL_MAX_EVENTS;
        return {
          ...journalRows(rows.slice(-JOURNAL_MAX_EVENTS), prev.references),
          received: prev.received,
          history: prev.history || evicted,
          trimmed: false,
          headEvicted: prev.headEvicted || evicted,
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
        t("JournalView.olderLoaded", {
          v0: formatCount(addedCount, locale, {
            fr: ["événement plus ancien chargé", "événements plus anciens chargés"],
            en: ["older event loaded", "older events loaded"],
          }),
        }),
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
  const announcementRef = useRef(announcement);
  announcementRef.current = announcement;
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const prevLiveStatusRef = useRef<JournalLiveStatus>(liveStatus);
  const announcedReceivedRef = useRef(0);
  const receivedRef = useRef(received);
  receivedRef.current = received;
  const liveBatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const announced = useRef("");
  const priorFilters = useRef({ search, decisionFilter, workspaceFilter, origin, kind, locale });
  const hasFiltered = useRef(false);
  const label = t("JournalView.rows_shown_loaded_f8b15f");
  const countText = `${label} ${filtered.length} / ${events.length}`;
  const currentCount = useRef(countText);
  useEffect(() => {
    currentCount.current = countText;
    // A data-only update invalidates an old notice without announcing each batch (skip no-op re-render).
    if (announcementRef.current !== "") setAnnouncement("");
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
                ? t("JournalView.live_stream_stopped_after_mu_fb0d43")
                : liveStatus === "unavailable"
                  ? t("JournalView.live_stream_unavailable_e7827f")
                  : liveStatus === "off"
                    ? t("liveOff")
                    : "";
    if (text) setLiveAnnouncement(text);
  }, [liveStatus, loading, locale, t]);
  useEffect(() => {
    if (received === 0) {
      announcedReceivedRef.current = 0;
      if (liveBatchTimerRef.current !== null) {
        clearTimeout(liveBatchTimerRef.current);
        liveBatchTimerRef.current = null;
      }
      return;
    }
    if (liveStatus !== "live") {
      if (liveBatchTimerRef.current !== null) {
        clearTimeout(liveBatchTimerRef.current);
        liveBatchTimerRef.current = null;
      }
      return;
    }
    const delta = received - announcedReceivedRef.current;
    if (delta <= 0 || liveBatchTimerRef.current !== null) return;
    liveBatchTimerRef.current = setTimeout(() => {
      liveBatchTimerRef.current = null;
      const totalNew = receivedRef.current - announcedReceivedRef.current;
      if (totalNew <= 0) return;
      announcedReceivedRef.current = receivedRef.current;
      setLiveAnnouncement(
        translateMessage(localeRef.current, "JournalView.liveNewReceived", {
          v0: formatCount(totalNew, localeRef.current, {
            fr: ["nouvel événement reçu en direct", "nouveaux événements reçus en direct"],
            en: ["new live event received", "new live events received"],
          }),
        }),
      );
    }, LIVE_BATCH_ANNOUNCE_MS);
  }, [received, liveStatus]);
  useEffect(() => () => {
    if (liveBatchTimerRef.current !== null) {
      clearTimeout(liveBatchTimerRef.current);
      liveBatchTimerRef.current = null;
    }
  }, []);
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
        ? new Intl.DateTimeFormat(getLocaleDefinition(locale).intlTag, {
            day: "2-digit",
            month: "short",
            timeZone: "UTC",
          })
        : new Intl.DateTimeFormat(getLocaleDefinition(locale).intlTag, {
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

  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuOpenRef = useRef(false);
  const handleExportMenuOpenChange = useCallback((nextOpen: boolean) => {
    exportMenuOpenRef.current = nextOpen;
    setExportMenuOpen(nextOpen);
  }, []);
  const handleExportCsv = () => {
    const dateStamp = new Date().toISOString().slice(0, 10);
    const csv = formatAuditEventsCsv(filtered, locale, resourceIndex, workspaceLabel);
    triggerFileDownload(csv, `ai-guard-journal-${dateStamp}.csv`, "text/csv;charset=utf-8");
    toast.success(
      t("JournalView.csv_download_requested_file_38f31e"),
    );
  };

  const isPartialExportWindow = Boolean(nextCursor || trimmed || headEvicted || cursorExpired);
  const workspaceCaption = t("export.format.workspace_1a0a9d");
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
      search.trim() ? `${t("JournalView.search_b275bf")}: ${search.trim()}` : "",
    ].filter(Boolean);
    const md = formatAuditEventsMarkdown(filtered, {
      locale,
      workspaceName: humanTenantName(context, locale),
      exportedAtIso,
      loadedCount: events.length,
      partialWindow: isPartialExportWindow,
      resourceIndex,
      workspaceLabel,
      filterSummary: filterParts.join(" · "),
    });
    triggerFileDownload(md, `ai-guard-journal-${dateStamp}.md`, "text/markdown;charset=utf-8");
    toast.success(
      t("JournalView.markdown_download_requested_84eeef"),
    );
  };

  const handleLimitResource = useCallback((ev: HumanEvent, resIdx: number) => {
    pendingScopeFocusRef.current = "scope";
    setSelectedEvent(null);
    serverSearchSeqRef.current += 1;
    serverSearchAbortRef.current?.abort();
    serverSearchAbortRef.current = null;
    appliedServerQueryRef.current = null;
    setServerSearching(false);
    setServerLoadingMore(false);
    setServerSearchResults(null);
    setServerNextCursor(null);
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
    const coverageLabel = t("JournalView.coverage_a39c68");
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
            <h1 data-view-heading tabIndex={-1} className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)]">{t("journalTitle")}</h1>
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
                            ? t("JournalView.live_off_retries_exhausted_b331ca")
                            : liveStatus === "unavailable"
                              ? t("JournalView.live_unavailable_e50eb1")
                              : t("liveOff")}
                {canStream && !loading && !error && !history ? (
                  <span data-testid="journal-live-counter">
                    {(received === 0 ? t("JournalView.received_0_new_live_events_s_6f9be2") : (received === 1 ? t("JournalView.received_1_new_live_event_si_007bc1") : t("JournalView.received_new_live_events_sin_300944", { v0: received })))}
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
                <span>{t("JournalView.reconnect_now_af5df3")}</span>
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
              <span>{t("JournalView.live_event_list_b15abf")}</span>
              <span>{t("staleWarning")}</span>
              <span className="font-normal">
                {t("JournalView.trends_below_are_evaluated_s_3f6955")}
              </span>
            </div>
          ) : null}
        </div>

        <span data-testid="journal-status" className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="journal-live-announcement">
          {liveAnnouncement}
        </span>
        {/* Clean CSV & Markdown Export Dropdown (formula-injection safe, zero secrets) */}
        <div className="flex flex-col items-start sm:items-end gap-1">
          <DropdownMenu.Root modal={false} open={exportMenuOpen} onOpenChange={handleExportMenuOpenChange}>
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
              <DropdownMenu.Content data-testid="journal-menu-item-export-scope"
                align="end"
                sideOffset={6}
                onCloseAutoFocus={(event) => {
                  if (exportMenuOpenRef.current) {
                    event.preventDefault();
                  }
                }}
                className="z-50 min-w-[240px] max-w-[320px] rounded-xl border border-[var(--border-strong)] bg-[var(--surface-raised)] p-1.5 shadow-[var(--shadow-md)]"
              >
                <p
                  data-testid="journal-export-scope"
                  className="px-3 py-2 text-[11px] leading-snug text-[var(--ovpt-text-secondary)] border-b border-[var(--ovpt-border)] mb-1"
                >
                  {t("JournalView.exportScope", {
                    v0: formatCount(filtered.length, locale, {
                      fr: ["ligne affichée", "lignes affichées"],
                      en: ["shown row", "shown rows"],
                    }),
                    v1: formatCount(events.length, locale, {
                      fr: ["chargée", "chargées"],
                      en: ["loaded", "loaded"],
                    }),
                  })}
                  {isPartialExportWindow
                    ? t("JournalView.partial_window_out_of_window_03495c")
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
                ? t("JournalView.export_available_after_loadi_2ae77e")
                : t("JournalView.no_exportable_rows_in_the_cu_0d8463")}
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
              ? t("JournalView.looking_up_the_event_referen_c1c99d")
              : eventLookup.status === "not_found"
                ? t("JournalView.event_not_found_this_referen_472e37")
                : t("JournalView.event_unavailable_unable_to_6043fe", { v0: eventLookup.detail ? ` (${eventLookup.detail})` : "" })}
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
                {t("JournalView.back_to_journal_964665")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {error ? (
        <div data-testid="journal-alert-loading"
          role={loading ? "status" : "alert"}
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-5 py-4 text-sm text-[var(--rose-ink)]"
        >
          <span>{loading ? t("loading") : error}</span>
          <Button data-testid="journal-btn-retry" ref={retryList} variant="secondary" size="sm" loading={loading} onClick={() => {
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
              t("JournalView.visible_events_in_the_curren_e82795")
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
                    {win.replace("d", t("unit.daySuffix"))}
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
              {t("JournalView.this_chart_covers_the_full_a_7e28e5", { v0: scopeText })}
            </p>
          ) : null}
          {trends?.read_receipt && (trends.window === undefined || trends.window === trendWindow) ? (
            <div className="flex flex-wrap items-center gap-2 px-5 pb-3 text-xs" data-testid="journal-trends-freshness">
              <span>{t("JournalView.trends_evaluated_at_1db9b8")}</span>
              <time dateTime={trends.evaluated_at} data-testid="journal-trends-evaluated-at">
                {new Intl.DateTimeFormat(getLocaleDefinition(locale).intlTag, {
                  dateStyle: "medium",
                  timeStyle: "long",
                }).format(new Date(trends.evaluated_at))}
              </time>
              <span
                data-testid="journal-trends-evaluated-utc"
                className="text-[var(--ovpt-text-secondary)] tabular-nums"
              >
                (
                {new Intl.DateTimeFormat(getLocaleDefinition(locale).intlTag, {
                  dateStyle: "medium",
                  timeStyle: "medium",
                  timeZone: "UTC",
                }).format(new Date(trends.evaluated_at))}{" "}
                UTC)
              </span>
              <span className="text-[var(--ovpt-text-secondary)]">
                ·{" "}
                {t("JournalView.snapshot_independent_of_live_c5f881")}
              </span>
              <TechDetailsButton data-testid="journal-btn-integrity-proof"
                label={t("JournalView.integrity_proof_ac8ca3")}
                entries={[
                  {
                    label: t("JournalView.read_receipt_id_530070"),
                    value: trends.read_receipt.request_id,
                  },
                  {
                    label: t("JournalView.audit_event_id_e96738"),
                    value: trends.read_receipt.audit_event_id,
                  },
                ]}
              />
            </div>
          ) : null}
          <div ref={trendRegionRef} tabIndex={-1} role="group" aria-label={t("activityOnlyTitle")} className="px-5 pb-5">
            {showTrendRetry ? (
              <div data-testid="journal-alert-activity-only-title"
                role={trendsLoading ? "status" : "alert"}
                aria-label={t("activityOnlyTitle")}
                className="flex flex-wrap items-center justify-center gap-3 py-8"
              >
                <span className="text-sm text-[var(--ink-secondary)]">{t(trendsLoading ? "loading" : "unavailable")}</span>
                <Button data-testid="journal-btn-retry-2"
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
                  {t("JournalView.zeroTrendSummary", {
                    v0: trendPoints.length,
                    v1: trendWindow.replace("d", t("unit.daySuffix")),
                  })}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="journal-trends-show-details"
                  onClick={() => setShowZeroTrendChart(true)}
                >
                  {t("JournalView.show_chart_and_time_buckets_f700f6")}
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
                pendingScopeFocusRef.current = "clear-pending";
                setSelectedEvent(null);
                setScope(null);
              }
            }}
          >
            {t("JournalView.clear_limit_fc12a1")}
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink-secondary)]">
          <span>{t("provenance")}</span>
          <select data-testid="journal-select-all"
            value={origin}
            onChange={(e) => setOrigin(e.target.value as Origin | "all")}
            className="ovpt-select h-9 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 py-1 text-xs font-medium leading-tight text-[var(--ovpt-text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            <option value="all">{t("JournalView.all_d3a0c0")}</option>
            {(["observed", "declared", "inferred"] as const).map((value) => (
              <option key={value} value={value}>
                {provenanceText(value)}
              </option>
            ))}
          </select>
        </label>
        <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink-secondary)]">
          <span>{t("resourceColumn")}</span>
          <select data-testid="journal-select-all-2"
            value={kind}
            onChange={(e) => setKind(e.target.value as Kind | "all")}
            className="ovpt-select h-9 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 py-1 text-xs font-medium leading-tight text-[var(--ovpt-text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            <option value="all">{t("JournalView.all_d3a0c0")}</option>
            {(["project", "agent", "session", "sandbox"] as const).map((value) => (
              <option key={value} value={value}>
                {humanResourceKind(value, locale)}
              </option>
            ))}
          </select>
        </label>
        {origin !== "all" || kind !== "all" || decisionFilter !== "all" || search.trim() !== "" ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="journal-reset-filters-btn"
            onClick={() => {
              setOrigin("all");
              setKind("all");
              setDecisionFilter("all");
              setSearch("");
            }}
          >
            {t("resetFilters")}
          </Button>
        ) : null}
      </div>
      {/* Filter Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex-1 min-w-[260px] max-w-xl space-y-1">
          <label
            htmlFor="journal-search-input"
            className="block text-xs font-medium text-[var(--ovpt-text-secondary)]"
          >
            {t("JournalView.filter_loaded_rows_1a9c77")}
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
                t("JournalView.filter_by_type_actor_or_reso_2478ad")
              }
              aria-label={t("JournalView.filter_loaded_rows_1a9c77")}
              className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] pl-9 pr-3 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)]"
            />
          </div>
          <p
            id="journal-search-help"
            data-testid="journal-search-help"
            className="text-[11px] text-[var(--ovpt-text-secondary)]"
          >
            {t("JournalView.scope_loaded_rows_only_type_3e4140")}
            {nextCursor
              ? t("JournalView.load_older_events_to_extend_fae881")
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

      {/* M321 (LEV-21 & LEV-12): Server-side filtered search (parallel to live SSE) + inline integrity verification */}
      <div
        data-testid="m321-journal-server-search"
        className="rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-3.5 space-y-2.5 text-xs"
      >
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            value={serverQ}
            onChange={(e) => setServerQ(e.target.value)}
            placeholder={t("m321.journal.serverSearchPlaceholder")}
            data-testid="m321-journal-server-q"
            className="min-h-[36px] flex-1 min-w-[200px] rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-3 text-xs text-[var(--ovpt-text-primary)]"
          />
          <input
            type="search"
            value={serverTrace}
            onChange={(e) => setServerTrace(e.target.value)}
            placeholder={t("m321.journal.tracePlaceholder")}
            data-testid="m321-journal-server-trace"
            className="min-h-[36px] w-40 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-2.5 text-xs text-[var(--ovpt-text-primary)]"
          />
          <input
            type="search"
            value={serverWs}
            onChange={(e) => setServerWs(e.target.value)}
            placeholder={t("m321.journal.wsPlaceholder")}
            data-testid="m321-journal-server-ws"
            className="min-h-[36px] w-40 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-2.5 text-xs text-[var(--ovpt-text-primary)]"
          />
          <Button
            size="sm"
            variant="secondary"
            loading={serverSearching}
            data-testid="m321-journal-server-submit"
            onClick={async () => {
              if (typeof api.events !== "function") return;
              serverSearchAbortRef.current?.abort();
              const controller = new AbortController();
              serverSearchAbortRef.current = controller;
              const seq = ++serverSearchSeqRef.current;
              setServerLoadingMore(false);
              setServerSearching(true);
              try {
                const trimmedTrace = serverTrace.trim() || undefined;
                if (!trimmedTrace) clearJournalTraceUrlParam();
                const baseQuery = {
                  view: "metadata" as const,
                  limit: 50,
                  resource: scope?.resource,
                  q: serverQ.trim() || undefined,
                  trace: trimmedTrace,
                  ws: serverWs.trim() || undefined,
                  decision: decisionFilter !== "all" ? decisionFilter : undefined,
                };
                appliedServerQueryRef.current = baseQuery;
                let collected: HumanEvent[] = [];
                let cursor: string | null = null;
                let hasMore = false;
                for (let pageIdx = 0; pageIdx < 5; pageIdx += 1) {
                  const page = await api.events(
                    cursor ? { ...baseQuery, cursor } : baseQuery,
                    controller.signal,
                  );
                  if (seq !== serverSearchSeqRef.current || controller.signal.aborted) return;
                  collected = mergeUniqueEventsById(collected, page.items);
                  cursor = page.has_more && page.next_cursor ? page.next_cursor : null;
                  hasMore = Boolean(cursor);
                  if (collected.length > 0 || !hasMore) break;
                }
                if (seq !== serverSearchSeqRef.current || controller.signal.aborted) return;
                setServerSearchResults(collected);
                setServerNextCursor(cursor);
              } catch (err) {
                if (seq !== serverSearchSeqRef.current || controller.signal.aborted || err instanceof HumanSuperseded) return;
                toast.error(err instanceof Error ? err.message : t("unavailable"));
              } finally {
                if (seq === serverSearchSeqRef.current) {
                  setServerSearching(false);
                }
              }
            }}
          >
            <Search className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("m321.journal.applyServerFilter")}</span>
          </Button>
          {serverSearchResults !== null || serverSearching ? (
            <Button data-testid="journal-btn-reset-server-filter"
              size="sm"
              variant="ghost"
              onClick={() => {
                serverSearchSeqRef.current += 1;
                serverSearchAbortRef.current?.abort();
                serverSearchAbortRef.current = null;
                appliedServerQueryRef.current = null;
                clearJournalTraceUrlParam();
                setServerSearching(false);
                setServerLoadingMore(false);
                setServerQ("");
                setServerTrace("");
                setServerWs("");
                setServerSearchResults(null);
                setServerNextCursor(null);
              }}
            >
              {t("m321.journal.resetServerFilter")}
            </Button>
          ) : null}
          {context.mode === "administration" && typeof api.adminIntegrity === "function" ? (
            <Button
              size="sm"
              variant="secondary"
              loading={integrityChecking}
              data-testid="m321-journal-verify-integrity"
              onClick={async () => {
                setIntegrityChecking(true);
                try {
                  const res = await api.adminIntegrity();
                  setIntegrityBanner({
                    valid: res.valid,
                    text: res.valid
                      ? t("m321.journal.integrityValid", {
                          count: String(res.event_count),
                          hash: res.head_hash.slice(0, 12),
                        })
                      : t("m321.journal.integrityInvalid", { error: res.error ?? "unknown" }),
                  });
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : t("unavailable"));
                } finally {
                  setIntegrityChecking(false);
                }
              }}
            >
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("m321.journal.verifyIntegrityInline")}</span>
            </Button>
          ) : null}
        </div>
        {integrityBanner ? (
          <div
            role="status"
            data-testid="m321-journal-integrity-result"
            className={cn(
              "rounded-lg border px-3 py-2 text-xs font-medium",
              integrityBanner.valid
                ? "border-[var(--emerald-border)] bg-[var(--emerald-bg)] text-[var(--emerald-ink)]"
                : "border-[var(--rose-border)] bg-[var(--rose-bg)] text-[var(--rose-ink)]",
            )}
          >
            {integrityBanner.text}
          </div>
        ) : null}
        {serverSearchResults !== null ? (
          <div className="space-y-2 border-t border-[var(--ovpt-border)] pt-2" data-testid="m321-journal-server-results">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Badge data-testid="journal-badge-apply-server-filter" tone="indigo">
                {serverSearchResults.length} · {t("m321.journal.applyServerFilter")}
              </Badge>
              {liveStatus === "live" ? (
                <Badge data-testid="journal-badge-live-stream-preserved" tone="emerald" dot>
                  {t("m321.journal.liveStreamPreserved")}
                </Badge>
              ) : null}
            </div>
            {serverSearchResults.length > 0 ? (
              <ul className="divide-y divide-[var(--ovpt-border)] rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)]">
                {serverSearchResults.map((ev, itemIdx) => (
                  <li key={ev.metadata.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                      <span className="font-semibold text-[var(--ovpt-text-primary)]">
                        {humanEventKind(ev.metadata.kind, locale)}
                      </span>{" "}
                      <span className="text-[11px] text-[var(--ovpt-text-secondary)]">
                        {(() => {
                          const resLabel = humanResourceLabel(
                            { resource: ev.metadata.resource, display_name: ev.metadata.resource_display_name },
                            resourceIndex(ev, itemIdx),
                            locale,
                          );
                          const cleanId = stripBidiControls(ev.metadata.resource.resource_id);
                          return cleanId && !isOpaqueMachineId(cleanId) && cleanId !== resLabel
                            ? `${resLabel} · ${cleanId}`
                            : resLabel;
                        })()}
                      </span>
                    </div>
                    <Button data-testid={`journal-btn-inspect-item-${itemIdx}`}
                      size="sm"
                      variant="ghost"
                      onClick={() => setSelectedEvent({ event: ev, index: resourceIndex(ev, itemIdx) })}
                    >
                      {t("inspect")}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
            {serverNextCursor ? (
              <div className="flex justify-end">
                <Button
                  size="sm"
                  variant="secondary"
                  loading={serverLoadingMore}
                  data-testid="m321-journal-server-more"
                  onClick={async () => {
                    if (typeof api.events !== "function" || !serverNextCursor || serverLoadingMore) return;
                    const appliedQuery = appliedServerQueryRef.current ?? {
                      view: "metadata" as const,
                      limit: 50,
                      resource: scope?.resource,
                      q: serverQ.trim() || undefined,
                      trace: serverTrace.trim() || undefined,
                      ws: serverWs.trim() || undefined,
                      decision: decisionFilter !== "all" ? decisionFilter : undefined,
                    };
                    const seq = serverSearchSeqRef.current;
                    setServerLoadingMore(true);
                    try {
                      const page = await api.events({
                        ...appliedQuery,
                        cursor: serverNextCursor,
                      });
                      if (seq !== serverSearchSeqRef.current) return;
                      setServerSearchResults((prev) => mergeUniqueEventsById(prev ?? [], page.items));
                      setServerNextCursor(page.has_more && page.next_cursor ? page.next_cursor : null);
                    } catch (err) {
                      if (seq !== serverSearchSeqRef.current || err instanceof HumanSuperseded) return;
                      toast.error(err instanceof Error ? err.message : t("unavailable"));
                    } finally {
                      if (seq === serverSearchSeqRef.current) setServerLoadingMore(false);
                    }
                  }}
                >
                  {t("m321.journal.loadMoreServerResults")}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {!loading && !error && recentMatches.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <p>{t("JournalView.latest_matching_rows_c62dac")} ({recentMatches.length})</p>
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
            {workspaceCaption}{t("JournalView.msg_508a55")}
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
            {t("EphemeralSandboxesPanel.all_a2dc89", { v0: events.length })}
          </button>
          {missingWorkspace && (
            <span data-testid="journal-status-no-loaded-rows-for-this" role="status" className="text-xs text-[var(--ink-secondary)]">
              {t("JournalView.no_loaded_rows_for_this_work_35ad94")}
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
        <TableSkeleton data-testid="journal-loading" rows={5} />
      ) : filtered.length === 0 ? (
        <EmptyState data-testid="journal-empty-no-events-title"
          icon={<FileText className="h-6 w-6" />}
          title={t("noEventsTitle")}
          description={
            events.length > 0
              ? nextCursor
                ? t("JournalView.adjust_or_reset_filters_or_l_e74449")
                : history
                  ? t("JournalView.adjust_filters_or_return_to_d5112d")
                  : t("JournalView.no_loaded_rows_match_the_act_e4e491")
              : nextCursor
                ? t("JournalView.no_rows_on_this_page_load_ol_e6cc98")
                : history
                  ? t("JournalView.no_events_in_this_history_sl_34bdc3")
                  : liveStale
                    ? t("JournalView.no_rows_loaded_and_live_upda_1d32fd")
                    : liveStatus === "live"
                      ? t("noEventsDesc")
                      : t("JournalView.no_events_loaded_yet_refresh_cfd9d1")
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
                  {t("resetFilters")}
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
                  <span>{t("JournalView.refresh_journal_c45a22")}</span>
                </Button>
              )}
              {nextCursor ? (
                <Button data-testid="journal-btn-load-older"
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
                  <th>{t("JournalView.coverage_a39c68")}</th>
                  <th>{t("decisionLabel")}</th>
                  <th className="text-right">{t("actions")}</th>
                </tr>
              </thead>
              <tbody>
                {preparedRows.map((row) => (
                  <JournalEventRow
                    key={row.ev.metadata.id}
                    ev={row.ev}
                    idx={row.idx}
                    resIndex={row.resIndex}
                    wsLabel={row.wsLabel}
                    hasScope={row.hasScope}
                    rowTimes={rowTimes}
                    locale={locale}
                    dateLabel={row.dateLabel}
                    eventLabel={row.eventLabel}
                    resourceColumnLabel={row.resourceColumnLabel}
                    provenanceLabel={row.provenanceLabel}
                    coverageLabel={row.coverageLabel}
                    decisionColumnLabel={row.decisionColumnLabel}
                    actionsLabel={row.actionsLabel}
                    inspectLabel={row.inspectLabel}
                    provenanceDisplay={row.provenanceDisplay}
                    decisionDisplay={row.decisionDisplay}
                    kindLabel={row.kindLabel}
                    resLabel={row.resLabel}
                    actorLabel={row.actorLabel}
                    coverageDisplay={row.coverageDisplay}
                    onLimit={handleLimitResource}
                    onInspect={handleInspectEvent}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {(history || cursorExpired) ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-4 py-3 text-xs text-[var(--amber-ink)]">
          <span data-testid="journal-status-page-unavailable-start" role="status" className="font-medium">
            {cursorExpired
              ? t("JournalView.page_unavailable_start_again_d769f1")
              : t("JournalView.history_f11edc")}
            {history && canStream ? (t("JournalView.live_updates_paused_0115f9")) : null}
          </span>
          <Button ref={newestButton} variant="secondary" size="sm" loading={loading} data-testid="journal-newest"
            onClick={() => { if (!readingList.current) void openJournal(); }}>
            {t("JournalView.return_to_newest_9cafb3")}
          </Button>
        </div>
      ) : null}
      {trimmed && !history && !loading && !error ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--indigo-border)] bg-[var(--indigo-bg)] px-4 py-3 text-xs text-[var(--indigo-ink)]">
          <span data-testid="journal-status-partial-window-older-rows" role="status" className="font-medium">
            {t("JournalView.partial_window_older_rows_ha_2d2ffd")}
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
              {t("JournalView.reload_from_newest_6b4315")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {!loading && !error && lastPageReceipt ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>{t("JournalView.last_page_read_914fbd")}</span>
          <time dateTime={lastPageReceipt.received_at}>
            {rowTimes.exact.format(new Date(lastPageReceipt.received_at))}
          </time>
          <TechDetailsButton data-testid="journal-btn-integrity-proof-2"
            label={t("JournalView.integrity_proof_ac8ca3")}
            entries={[
              {
                label: t("JournalView.read_receipt_id_530070"),
                value: lastPageReceipt.request_id,
              },
              {
                label: t("JournalView.audit_event_id_e96738"),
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
                  t("JournalView.reason_not_supplied_in_metad_1984ae", { v0: humanEventSource(selectedEvent.event.metadata.source, locale), v1: provenanceText(selectedEvent.event.metadata.provenance) }),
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
                  label: t("JournalView.event_recorded_and_hash_chai_8fcdcc"),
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
                  label: t("JournalView.event_id_869ef6"),
                  value: selectedEvent.event.metadata.id,
                },
                ...(selectedEvent.event.metadata.data_workspace_id
                  ? [
                      {
                        label: t("ApprovalsView.data_workspace_id_2540da"),
                        value: selectedEvent.event.metadata.data_workspace_slug
                          ? `${selectedEvent.event.metadata.data_workspace_slug} (${selectedEvent.event.metadata.data_workspace_id})`
                          : selectedEvent.event.metadata.data_workspace_id,
                      },
                    ]
                  : []),
                {
                  label: t("JournalView.technical_kind_e46cd0"),
                  value: selectedEvent.event.metadata.kind,
                },
                {
                  label: t("JournalView.technical_source_6225f1"),
                  value: selectedEvent.event.metadata.source,
                },
                {
                  label: t("JournalView.resource_kind_dc0942"),
                  value: selectedEvent.event.metadata.resource.kind,
                },
                {
                  label: t("JournalView.resource_id_1318df"),
                  value: selectedEvent.event.metadata.resource.resource_id,
                },
                {
                  label: t("JournalView.received_at_utc_c70643"),
                  value: selectedEvent.event.metadata.received_at,
                },
              ]
            : []
        }
        rawJson={selectedEvent?.event.content ?? selectedEvent?.event.metadata ?? undefined}
      >
        {selectedEvent ? (
          <div className="space-y-3">
            {/* M321 (LEV-02): Contextual SPA cross-links from Audit Journal inspection drawer */}
            <div className="flex flex-wrap items-center gap-2" data-testid="m321-journal-drawer-bridges">
              {onOpenSimulator ? (
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="m321-journal-drawer-simulator"
                  onClick={() => {
                    const target = selectedEvent.event.metadata.resource.resource_id;
                    setSelectedEvent(null);
                    onOpenSimulator(target);
                  }}
                >
                  {t("m321.bridge.replayInSimulator")}
                </Button>
              ) : null}
              {onNavigate ? (
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="m321-journal-drawer-egress"
                  onClick={() => {
                    setSelectedEvent(null);
                    onNavigate("egress");
                  }}
                >
                  {t("m321.bridge.viewEgressRules")}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                data-testid="m321-journal-drawer-limit"
                onClick={() => {
                  setScope({
                    resource: selectedEvent.event.metadata.resource,
                    ...(selectedEvent.event.metadata.resource_display_name
                      ? { display_name: selectedEvent.event.metadata.resource_display_name }
                      : {}),
                    index: selectedEvent.index,
                  });
                  setSelectedEvent(null);
                }}
              >
                {t("m321.bridge.filterThisResource")}
              </Button>
            </div>
            <section
              aria-label={t("JournalView.source_and_provenance_231927")}
              data-testid="journal-drawer-source-provenance"
              className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-3.5 text-xs space-y-1.5"
            >
              <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                {t("JournalView.source_and_provenance_231927")}
              </h2>
              <p className="text-[var(--ovpt-text-primary)]">
                {humanEventSource(selectedEvent.event.metadata.source, locale)} · {provenanceText(selectedEvent.event.metadata.provenance)} ·{" "}
                {eventCoverageLabel(selectedEvent.event.metadata.coverage, locale)}
              </p>
              <p className="text-[var(--ovpt-text-secondary)]">
                {can(context, "events_read_content")
                  ? t("JournalView.metadata_only_view_no_decisi_42ec8d")
                  : t("JournalView.metadata_only_view_detailed_de5620")}
              </p>
            </section>
          </div>
        ) : null}
      </InspectionDrawer>
    </div>
  );
}
