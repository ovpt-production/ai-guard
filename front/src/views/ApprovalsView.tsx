import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Clock, ExternalLink, Eye, GlobeLock, Inbox, RefreshCw, Search, ShieldAlert, ShieldCheck, User, XCircle } from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanApiError, HumanSuperseded } from "../human-api.ts";
import type { HumanContext } from "../human-model.ts";
import { can } from "../access-model.ts";
import type { PendingApprovalItem } from "../guard-telemetry-model.ts";
import type { EgressAttemptItemV1 } from "../egress-model.ts";
import type { SuiteApprovalsFeedResponseV1, SuitePendingItemV1 } from "../m321-suite-model.ts";
import { buildSuiteDeepLink, resolveOvptSuiteContext } from "../components/suite/ovptSuiteContext.ts";
import {
  collectDataWorkspaceOptions,
  formatDataWorkspaceLabel,
} from "../data-workspace-display.ts";
import {
  formatCount,
  humanApprovalActionLabel,
  humanApprovalStatus,
  humanApprovalSummary,
  humanGuardScopeLabel,
  isPlural,
  stripBidiControls,
} from "../human-display.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card } from "../ui/Card.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { InspectionDrawer } from "../ui/InspectionDrawer.tsx";
import { useToast } from "../ui/Toast.tsx";
import { getLocaleDefinition, translateMessage } from "../i18n/locales/index.ts";

const EGRESS_READ_OPERATIONS = [
  "egress_policies_read",
  "egress_attempts_read",
  "egress_grants_read",
  "egress_coverage_read",
  "egress_summary_read",
] as const;

function decisionIntentKey(approvalId: string, decision: "approve" | "deny", rawReason: string): string {
  return JSON.stringify([approvalId, decision, rawReason.trim()]);
}

function isDefinitiveDecisionError(err: unknown): boolean {
  return (
    err instanceof HumanApiError &&
    (err.status === 400 ||
      err.status === 401 ||
      err.status === 403 ||
      err.status === 404 ||
      err.status === 409 ||
      err.status === 410)
  );
}

function formatMalformedNotice(count: number, locale: "fr" | "en"): string {
  const formatted = count.toLocaleString(getLocaleDefinition(locale).intlTag);
  return translateMessage(
    locale,
    isPlural(count, locale) ? "ApprovalsView.malformedMany" : "ApprovalsView.malformedOne",
    { v0: formatted },
  );
}

function statusTone(status: PendingApprovalItem["status"]): BadgeTone {
  if (status === "approved") return "emerald";
  if (status === "approved_remote") return "amber";
  if (status === "denied") return "rose";
  if (status === "pending") return "amber";
  return "neutral";
}

type ApprovalsUnifiedTab = "critical" | "egress" | "suite";

function readApprovalsUrlParams(): { workspace: string; inspectId: string | null; tab: ApprovalsUnifiedTab } {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return { workspace: "all", inspectId: null, tab: "critical" };
  }
  const params = new URLSearchParams(window.location.search);
  const rawTab = params.get("tab");
  const tab: ApprovalsUnifiedTab =
    rawTab === "egress" || rawTab === "suite" ? rawTab : "critical";
  return {
    workspace: params.get("workspace") || "all",
    inspectId: params.get("inspect") || null,
    tab,
  };
}

function writeApprovalsUrlParams(workspace: string, inspectId: string | null, tab: ApprovalsUnifiedTab): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (workspace && workspace !== "all") params.set("workspace", workspace);
    else params.delete("workspace");
    if (inspectId) params.set("inspect", inspectId);
    else params.delete("inspect");
    if (tab !== "critical") params.set("tab", tab);
    else params.delete("tab");
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  } catch {
    // Ignore in opaque-origin harnesses
  }
}

export function ApprovalsView({
  api,
  context,
  refreshSignal,
  onCountChange,
  onApprovalsStateChange,
  onOpenSimulator,
  onNavigate,
  onSuiteResolved,
}: {
  api: HumanApiClient;
  context?: HumanContext | null;
  refreshSignal: number;
  onCountChange?: (count: number | null) => void;
  onApprovalsStateChange?: (state: { count: number | null; malformedCount: number; error?: boolean }) => void;
  onOpenSimulator?: () => void;
  onNavigate?: (view: string) => void;
  onSuiteResolved?: (reason: string, ref?: string) => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const initialUrl = useMemo(readApprovalsUrlParams, []);
  const [requestedInspectId, setRequestedInspectId] = useState<string | null>(initialUrl.inspectId);
  const requestedInspectIdRef = useRef<string | null>(initialUrl.inspectId);
  requestedInspectIdRef.current = requestedInspectId;
  const [inspectLookupState, setInspectLookupState] = useState<"idle" | "loading" | "found" | "missing" | "error">(
    initialUrl.inspectId ? "loading" : "idle",
  );
  const [nextPageCursor, setNextPageCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [items, setItems] = useState<PendingApprovalItem[]>([]);
  const itemsRef = useRef<PendingApprovalItem[]>(items);
  itemsRef.current = items;
  const [malformedCount, setMalformedCount] = useState(0);
  const malformedCountRef = useRef(malformedCount);
  malformedCountRef.current = malformedCount;
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [endpointPending, setEndpointPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ item: PendingApprovalItem; decision: "approve" | "deny" } | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [decisionUncertain, setDecisionUncertain] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [reconcileOutcome, setReconcileOutcome] = useState<{
    approvalId: string;
    generation: number;
    status: "still_pending" | "missing" | "failed";
    checkedAt: string;
    detail?: string;
  } | null>(null);
  const [decidedAtById, setDecidedAtById] = useState<Record<string, string>>({});
  const [expandedSummaries, setExpandedSummaries] = useState<Record<string, boolean>>({});
  const [inspectItem, setInspectItem] = useState<PendingApprovalItem | null>(null);
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const dialogGenerationRef = useRef(0);
  const activeDialogRef = useRef<{ approvalId: string; generation: number } | null>(null);
  const pendingDecisionOpRef = useRef<{ approvalId: string; key: string; operationId: string } | null>(null);
  const loadingInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;
  const onApprovalsStateChangeRef = useRef(onApprovalsStateChange);
  onApprovalsStateChangeRef.current = onApprovalsStateChange;
  const [workspaceFilter, setWorkspaceFilter] = useState<string>(initialUrl.workspace);
  const [activeTab, setActiveTab] = useState<ApprovalsUnifiedTab>(initialUrl.tab);
  const [searchQuery, setSearchQuery] = useState("");
  const [urgentOnly, setUrgentOnly] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchReason, setBatchReason] = useState("");
  const [batchTtlMinutes, setBatchTtlMinutes] = useState<number>(60);
  const [batchBusy, setBatchBusy] = useState(false);
  const [egressPending, setEgressPending] = useState<EgressAttemptItemV1[]>([]);
  const [egressLoading, setEgressLoading] = useState(false);
  const [egressError, setEgressError] = useState<string | null>(null);
  const [egressLoadedAt, setEgressLoadedAt] = useState<string | null>(null);
  const egressLoadSeqRef = useRef(0);
  const knownEgressIdsRef = useRef<Set<string>>(new Set());
  const skipNextUrlWriteRef = useRef(false);
  const [suiteFeed, setSuiteFeed] = useState<SuiteApprovalsFeedResponseV1 | null>(null);
  const [suiteLoading, setSuiteLoading] = useState(false);
  const [suiteError, setSuiteError] = useState<string | null>(null);
  const [suiteLoadedAt, setSuiteLoadedAt] = useState<string | null>(null);
  const suiteLoadSeqRef = useRef(0);
  const [suiteActiveIdx, setSuiteActiveIdx] = useState(0);
  const [suiteBusyId, setSuiteBusyId] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const reconcileAbortRef = useRef<AbortController | null>(null);

  const effectiveContext = context ?? (typeof api.context === "object" ? api.context : null);
  const canConfigureEgress = effectiveContext
    ? can(effectiveContext, "egress_grant_approve") || can(effectiveContext, "egress_grant_revoke")
    : false;
  const canReadEgress = effectiveContext
    ? canConfigureEgress || EGRESS_READ_OPERATIONS.some((op) => can(effectiveContext, op))
    : false;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reconcileAbortRef.current?.abort();
    };
  }, []);

  const urlInspectId =
    inspectItem?.approval_id ??
    (inspectLookupState === "loading" || inspectLookupState === "missing" || inspectLookupState === "error"
      ? requestedInspectId
      : null);
  const urlSyncStateRef = useRef({
    workspace: workspaceFilter,
    inspectId: urlInspectId,
    tab: activeTab,
  });
  urlSyncStateRef.current = {
    workspace: workspaceFilter,
    inspectId: urlInspectId,
    tab: activeTab,
  };

  useEffect(() => {
    if (skipNextUrlWriteRef.current) {
      skipNextUrlWriteRef.current = false;
      return;
    }
    writeApprovalsUrlParams(workspaceFilter, urlInspectId, activeTab);
  }, [workspaceFilter, urlInspectId, activeTab]);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      window.location.protocol === "about:" ||
      typeof window.addEventListener !== "function"
    ) {
      return;
    }
    const onPopState = () => {
      const next = readApprovalsUrlParams();
      const prev = urlSyncStateRef.current;
      const tabChanged = next.tab !== prev.tab;
      const workspaceChanged = next.workspace !== prev.workspace;
      const inspectChanged = next.inspectId !== prev.inspectId;
      if (!tabChanged && !workspaceChanged && !inspectChanged) return;
      skipNextUrlWriteRef.current = true;
      if (tabChanged) setActiveTab(next.tab);
      if (workspaceChanged) setWorkspaceFilter(next.workspace);
      if (inspectChanged) {
        if (!next.inspectId) {
          setInspectItem(null);
          setRequestedInspectId(null);
          setInspectLookupState("idle");
        } else {
          const matched = itemsRef.current.find((i) => i.approval_id === next.inspectId);
          if (matched) {
            setInspectItem(matched);
            setRequestedInspectId(null);
            setInspectLookupState("found");
          } else {
            setInspectItem(null);
            setRequestedInspectId(next.inspectId);
            setInspectLookupState("loading");
          }
        }
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // M321 (LEV-04): Load pending egress requests & consolidated Suite Approvals Feed in parallel when permitted.
  const loadUnifiedQueues = useCallback(async () => {
    const tasks: Promise<void>[] = [];
    if (canReadEgress && typeof api.egressAttempts === "function") {
      tasks.push(
        (async () => {
          const seq = ++egressLoadSeqRef.current;
          setEgressLoading(true);
          try {
            const res = await api.egressAttempts({ outcome: "review", limit: 50 });
            if (mountedRef.current && seq === egressLoadSeqRef.current) {
              const prevEgressIds = knownEgressIdsRef.current;
              const nextEgressIds = new Set(res.items.map((entry) => entry.attempt_id));
              knownEgressIdsRef.current = nextEgressIds;
              setEgressPending(res.items);
              setEgressError(null);
              setEgressLoadedAt(new Date().toISOString());
              setSelectedIds((prev) => {
                if (prev.size === 0) return prev;
                const next = new Set<string>();
                for (const id of prev) {
                  if (nextEgressIds.has(id) || !prevEgressIds.has(id)) next.add(id);
                }
                return next.size === prev.size ? prev : next;
              });
            }
          } catch (err) {
            if (mountedRef.current && seq === egressLoadSeqRef.current && !(err instanceof HumanSuperseded)) {
              setEgressError(err instanceof Error && err.message.trim() ? err.message : "");
            }
          } finally {
            if (mountedRef.current && seq === egressLoadSeqRef.current) setEgressLoading(false);
          }
        })(),
      );
    }
    if (typeof api.suiteApprovalsFeed === "function") {
      tasks.push(
        (async () => {
          const seq = ++suiteLoadSeqRef.current;
          setSuiteLoading(true);
          try {
            const feed = await api.suiteApprovalsFeed();
            if (mountedRef.current && seq === suiteLoadSeqRef.current) {
              setSuiteFeed(feed);
              setSuiteError(null);
              setSuiteLoadedAt(new Date().toISOString());
            }
          } catch (err) {
            if (mountedRef.current && seq === suiteLoadSeqRef.current && !(err instanceof HumanSuperseded)) {
              setSuiteError(err instanceof Error && err.message.trim() ? err.message : "");
            }
          } finally {
            if (mountedRef.current && seq === suiteLoadSeqRef.current) setSuiteLoading(false);
          }
        })(),
      );
    }
    await Promise.all(tasks);
  }, [api, canReadEgress]);

  useEffect(() => {
    void loadUnifiedQueues();
  }, [loadUnifiedQueues, refreshSignal]);

  const toggleSelection = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < 50) next.add(id);
      return next;
    });
  }, []);

  const loadRef = useRef<(force?: boolean) => Promise<void>>(async () => {});

  const handleBatchDecide = useCallback(
    async (decision: "approve" | "reject", explicitIds?: string[], explicitReason?: string, explicitTtl?: number) => {
      const ids = explicitIds ?? Array.from(selectedIds);
      const cleanReason = (explicitReason ?? batchReason).trim();
      if (ids.length === 0) return;
      if (cleanReason.length < 3) {
        toast.error(t("m321.approvals.batchReasonTooShort"));
        return;
      }
      setBatchBusy(true);
      try {
        const itemKinds: Record<string, string> = {};
        for (const id of ids) {
          if (egressPending.some((e) => e.attempt_id === id)) {
            itemKinds[id] = "egress_request";
          }
        }
        const res = await api.approvalsBatchDecide({
          ids,
          decision,
          reason: cleanReason,
          ttl_minutes: explicitTtl ?? (Object.keys(itemKinds).length > 0 ? batchTtlMinutes : undefined),
          item_kinds: Object.keys(itemKinds).length > 0 ? itemKinds : undefined,
        });
        const requestedIds = new Set(ids);
        const confirmedSucceeded = res.succeeded.filter((entry) => requestedIds.has(entry.id));
        if (confirmedSucceeded.length === 0) {
          const failureReason = res.failed.map((entry) => entry.error).find((msg) => Boolean(msg));
          toast.error(failureReason ?? t("unavailable"));
          await Promise.all([loadRef.current(true), loadUnifiedQueues()]);
          return;
        }
        toast.success(
          t("m321.approvals.batchSuccess", {
            ok: String(confirmedSucceeded.length),
            failed: String(res.failed.length),
            auditId: res.batch_audit_event_id,
          }),
        );
        const succeededIds = new Set(confirmedSucceeded.map((entry) => entry.id));
        setSelectedIds((prev) => {
          const next = new Set<string>();
          for (const id of prev) {
            if (!succeededIds.has(id)) next.add(id);
          }
          return next;
        });
        if (!explicitReason && res.failed.length === 0) setBatchReason("");
        onSuiteResolved?.("approval_batch_decided", res.batch_id);
        await Promise.all([loadRef.current(true), loadUnifiedQueues()]);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("unavailable"));
      } finally {
        setBatchBusy(false);
      }
    },
    [api, batchReason, batchTtlMinutes, egressPending, loadUnifiedQueues, onSuiteResolved, selectedIds, t, toast],
  );

  const handleQuickTempAllowEgress = useCallback(
    async (attempt: EgressAttemptItemV1, ttlMinutes: number) => {
      if (batchBusy) return;
      setBatchBusy(true);
      try {
        const res = await api.approvalsBatchDecide({
          ids: [attempt.attempt_id],
          decision: "approve",
          reason: `Quick temporary grant (${ttlMinutes}m) for ${attempt.destination}`,
          ttl_minutes: ttlMinutes,
          item_kinds: { [attempt.attempt_id]: "egress_request" },
        });
        if (!res.succeeded.some((entry) => entry.id === attempt.attempt_id)) {
          const failureReason = res.failed.map((entry) => entry.error).find((msg) => Boolean(msg));
          toast.error(failureReason ?? t("unavailable"));
          await loadUnifiedQueues();
          return;
        }
        toast.success(
          t("m321.approvals.quickTempSuccess", {
            host: attempt.destination,
            ttl: `${ttlMinutes}m`,
            auditId: res.batch_audit_event_id,
          }),
        );
        onSuiteResolved?.("egress_allowed", attempt.attempt_id);
        await loadUnifiedQueues();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("unavailable"));
      } finally {
        setBatchBusy(false);
      }
    },
    [api, batchBusy, loadUnifiedQueues, onSuiteResolved, t, toast],
  );

  const handleQuickKeepDenied = useCallback(
    async (attempt: EgressAttemptItemV1) => {
      if (batchBusy || typeof api.keepEgressAttemptDenied !== "function") return;
      setBatchBusy(true);
      try {
        await api.keepEgressAttemptDenied(attempt.attempt_id, crypto.randomUUID(), "Kept blocked from unified approvals queue");
        await loadUnifiedQueues();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("unavailable"));
      } finally {
        setBatchBusy(false);
      }
    },
    [api, batchBusy, loadUnifiedQueues, toast],
  );

  const handleSuiteDecideAndNext = useCallback(
    async (item: SuitePendingItemV1, decision: "approve" | "reject") => {
      if (suiteBusyId) return;
      setSuiteBusyId(item.id);
      try {
        const res = await api.approvalsBatchDecide({
          ids: [item.id],
          decision,
          reason: `Suite Inbox ${decision} (${item.kind})`,
          ttl_minutes: item.kind.includes("egress") ? 60 : undefined,
          item_kinds: { [item.id]: item.kind },
        });
        if (!res.succeeded.some((entry) => entry.id === item.id)) {
          const failureReason = res.failed.map((entry) => entry.error).find((msg) => Boolean(msg));
          toast.error(failureReason ?? t("unavailable"));
          await Promise.all([loadRef.current(true), loadUnifiedQueues()]);
          return;
        }
        toast.success(t("approvalRecorded"));
        onSuiteResolved?.("suite_approval_decided", item.id);
        await Promise.all([loadRef.current(true), loadUnifiedQueues()]);
        setSuiteActiveIdx((idx) => Math.max(0, idx));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("unavailable"));
      } finally {
        setSuiteBusyId(null);
      }
    },
    [api, loadUnifiedQueues, onSuiteResolved, suiteBusyId, t, toast],
  );

  const openDecisionDialog = useCallback((item: PendingApprovalItem, decision: "approve" | "deny") => {
    const nextGen = ++dialogGenerationRef.current;
    activeDialogRef.current = { approvalId: item.approval_id, generation: nextGen };
    setReason("");
    setDialogError(null);
    setDecisionUncertain(false);
    setReconcileOutcome(null);
    setReconciling(false);
    setDialog({ item, decision });
  }, []);

  const closeDecisionDialog = useCallback(() => {
    dialogGenerationRef.current += 1;
    activeDialogRef.current = null;
    pendingDecisionOpRef.current = null;
    setDialogError(null);
    setDecisionUncertain(false);
    setReconcileOutcome(null);
    setReconciling(false);
    setDialog(null);
  }, []);

  const resolveTargetedInspect = useCallback(
    async (
      targetId: string,
      loadedItems: PendingApprovalItem[],
      initialNextCursor: string | null,
      signal: AbortSignal,
    ): Promise<{ item: PendingApprovalItem | null; mergedItems: PendingApprovalItem[]; nextCursor: string | null }> => {
      const direct = loadedItems.find((i) => i.approval_id === targetId) ?? null;
      if (direct) return { item: direct, mergedItems: loadedItems, nextCursor: initialNextCursor };

      // R2-V1-AUI-1726: Attempt targeted lookup by approval ID when exposed by the API client.
      const extendedApi = api as HumanApiClient & {
        pendingApprovalById?: (id: string, sig?: AbortSignal) => Promise<PendingApprovalItem | null>;
        approvalById?: (id: string, sig?: AbortSignal) => Promise<PendingApprovalItem | null>;
        pendingApprovals: (
          sig?: AbortSignal,
          opts?: { cursor?: string; approvalId?: string },
        ) => Promise<{
          items: PendingApprovalItem[];
          malformed_count: number;
          next_cursor?: string | null;
          has_more?: boolean;
        }>;
      };
      const lookupFn = extendedApi.pendingApprovalById ?? extendedApi.approvalById;
      if (typeof lookupFn === "function") {
        const found = await lookupFn.call(api, targetId, signal);
        if (signal.aborted) return { item: null, mergedItems: loadedItems, nextCursor: initialNextCursor };
        if (found) {
          const merged = loadedItems.some((i) => i.approval_id === found.approval_id)
            ? loadedItems
            : [...loadedItems, found];
          return { item: found, mergedItems: merged, nextCursor: initialNextCursor };
        }
      }

      // R2-V1-AUI-1726: If the server returns a pagination cursor, scan up to 4 additional pages boundedly.
      let cursor = initialNextCursor;
      let merged = loadedItems;
      const seenCursors = new Set<string>();
      for (let pageIdx = 0; pageIdx < 4 && cursor && !seenCursors.has(cursor); pageIdx += 1) {
        seenCursors.add(cursor);
        if (extendedApi.pendingApprovals.length < 2) break;
        const nextPage = await extendedApi.pendingApprovals(signal, { cursor });
        if (signal.aborted) return { item: null, mergedItems: merged, nextCursor: cursor };
        const existingIds = new Set(merged.map((i) => i.approval_id));
        const additions = nextPage.items.filter((i) => !existingIds.has(i.approval_id));
        if (additions.length > 0) merged = [...merged, ...additions];
        cursor = typeof nextPage.next_cursor === "string" && nextPage.next_cursor ? nextPage.next_cursor : null;
        const hit = merged.find((i) => i.approval_id === targetId) ?? null;
        if (hit) return { item: hit, mergedItems: merged, nextCursor: cursor };
      }

      return { item: null, mergedItems: merged, nextCursor: cursor };
    },
    [api],
  );

  const load = useCallback(
    async (force = false) => {
      if (!force && loadingInFlightRef.current) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      loadingInFlightRef.current = true;
      setLoading(true);
      setError(null);
      setEndpointPending(false);
      if (requestedInspectIdRef.current) {
        setInspectLookupState("loading");
      }
      try {
        const page = (await api.pendingApprovals(controller.signal)) as Awaited<
          ReturnType<HumanApiClient["pendingApprovals"]>
        > & { next_cursor?: string | null; has_more?: boolean };
        if (controller.signal.aborted || !mountedRef.current) return;
        let resolvedItems = page.items;
        let resolvedNextCursor =
          typeof page.next_cursor === "string" && page.next_cursor ? page.next_cursor : null;
        if (requestedInspectIdRef.current) {
          const targetId = requestedInspectIdRef.current;
          const resolution = await resolveTargetedInspect(
            targetId,
            resolvedItems,
            resolvedNextCursor,
            controller.signal,
          );
          if (controller.signal.aborted || !mountedRef.current) return;
          resolvedItems = resolution.mergedItems;
          resolvedNextCursor = resolution.nextCursor;
          if (resolution.item) {
            setInspectItem(resolution.item);
            setRequestedInspectId(null);
            setInspectLookupState("found");
          } else {
            setInspectLookupState("missing");
          }
        }
        const prevCriticalIds = new Set(itemsRef.current.map((i) => i.approval_id));
        itemsRef.current = resolvedItems;
        malformedCountRef.current = page.malformed_count;
        setItems(resolvedItems);
        setSelectedIds((prev) => {
          if (prev.size === 0) return prev;
          const pendingIds = new Set(
            resolvedItems.filter((i) => i.status === "pending").map((i) => i.approval_id),
          );
          const next = new Set<string>();
          for (const id of prev) {
            if (pendingIds.has(id) || (!prevCriticalIds.has(id) && knownEgressIdsRef.current.has(id))) {
              next.add(id);
            }
          }
          return next.size === prev.size ? prev : next;
        });
        setInspectItem((prev) => {
          if (!prev) return null;
          return resolvedItems.find((i) => i.approval_id === prev.approval_id) ?? null;
        });
        setMalformedCount(page.malformed_count);
        setNextPageCursor(resolvedNextCursor);
        setHasLoaded(true);
        const pendingCount = resolvedItems.filter((i) => i.status === "pending").length;
        onCountChangeRef.current?.(pendingCount);
        onApprovalsStateChangeRef.current?.({
          count: pendingCount,
          malformedCount: page.malformed_count,
        });
      } catch (err) {
        if (controller.signal.aborted || !mountedRef.current || err instanceof HumanSuperseded) return;
        // Clear any previously displayed items/dialogs on error or 403 refusal (AGENTS.md invariant).
        // R2-V1-AUI-1558: Preserve pendingDecisionOpRef across transient load() errors so retries keep idempotency.
        itemsRef.current = [];
        malformedCountRef.current = 0;
        setItems([]);
        setMalformedCount(0);
        setNextPageCursor(null);
        setHasLoaded(false);
        dialogGenerationRef.current += 1;
        activeDialogRef.current = null;
        setDialog(null);
        setDialogError(null);
        setDecisionUncertain(false);
        setReconcileOutcome(null);
        setReconciling(false);
        setInspectItem(null);
        setReason("");
        if (requestedInspectIdRef.current) {
          setInspectLookupState("error");
        }
        // R2-V1-AUI-1560: Propagate explicit unavailable/error state (never 0) to parent badge.
        onCountChangeRef.current?.(null);
        onApprovalsStateChangeRef.current?.({ count: null, malformedCount: 0, error: true });
        if (err instanceof HumanApiError && err.status === 404) {
          setEndpointPending(true);
        } else {
          setError(err instanceof Error ? err.message : t("unavailable"));
        }
      } finally {
        if (abortRef.current === controller) loadingInFlightRef.current = false;
        if (!controller.signal.aborted && mountedRef.current) setLoading(false);
      }
    },
    [api, resolveTargetedInspect, t],
  );
  loadRef.current = load;

  const loadMoreApprovals = useCallback(async () => {
    if (!nextPageCursor || loadingMore || loading) return;
    const extendedApi = api as HumanApiClient & {
      pendingApprovals: (
        sig?: AbortSignal,
        opts?: { cursor?: string },
      ) => Promise<{ items: PendingApprovalItem[]; malformed_count: number; next_cursor?: string | null }>;
    };
    setLoadingMore(true);
    try {
      const nextPage = await extendedApi.pendingApprovals(undefined, { cursor: nextPageCursor });
      if (!mountedRef.current) return;
      const existingIds = new Set(itemsRef.current.map((i) => i.approval_id));
      const merged = [
        ...itemsRef.current,
        ...nextPage.items.filter((i) => !existingIds.has(i.approval_id)),
      ];
      itemsRef.current = merged;
      setItems(merged);
      const nextCursor =
        typeof nextPage.next_cursor === "string" && nextPage.next_cursor ? nextPage.next_cursor : null;
      setNextPageCursor(nextCursor);
      if (requestedInspectIdRef.current) {
        const hit = merged.find((i) => i.approval_id === requestedInspectIdRef.current) ?? null;
        if (hit) {
          setInspectItem(hit);
          setRequestedInspectId(null);
          setInspectLookupState("found");
        }
      }
      const pendingCount = merged.filter((i) => i.status === "pending").length;
      onCountChangeRef.current?.(pendingCount);
      onApprovalsStateChangeRef.current?.({
        count: pendingCount,
        malformedCount: malformedCountRef.current + (nextPage.malformed_count ?? 0),
      });
    } catch (err) {
      if (!(err instanceof HumanSuperseded)) {
        toast.error(err instanceof Error ? err.message : t("unavailable"));
      }
    } finally {
      if (mountedRef.current) setLoadingMore(false);
    }
  }, [api, loading, loadingMore, nextPageCursor, t, toast]);

  useEffect(() => {
    void load(true);
    return () => abortRef.current?.abort();
  }, [load, refreshSignal]);

  const reconcileDecision = useCallback(
    async (targetApprovalId: string, targetGeneration: number) => {
      reconcileAbortRef.current?.abort();
      const controller = new AbortController();
      reconcileAbortRef.current = controller;
      const isSameDialog = () =>
        activeDialogRef.current?.approvalId === targetApprovalId &&
        activeDialogRef.current?.generation === targetGeneration;
      if (isSameDialog()) setReconciling(true);
      try {
        const page = await api.pendingApprovals(controller.signal);
        if (controller.signal.aborted || !mountedRef.current) return;
        itemsRef.current = page.items;
        malformedCountRef.current = page.malformed_count;
        setItems(page.items);
        setMalformedCount(page.malformed_count);
        setHasLoaded(true);
        const pendingCount = page.items.filter((i) => i.status === "pending").length;
        onCountChangeRef.current?.(pendingCount);
        onApprovalsStateChangeRef.current?.({
          count: pendingCount,
          malformedCount: page.malformed_count,
        });
        const checkedAt = page.evaluated_at || page.read_receipt?.received_at || new Date().toISOString();
        const matched = page.items.find((i) => i.approval_id === targetApprovalId);
        if (matched && matched.status !== "pending") {
          if (pendingDecisionOpRef.current?.approvalId === targetApprovalId) {
            pendingDecisionOpRef.current = null;
          }
          if (isSameDialog()) {
            closeDecisionDialog();
            setReason("");
          }
          toast.info(
            t("ApprovalsView.reconciled_this_request_is_n_9f6450", { v0: humanApprovalStatus(matched.status, locale) }),
          );
        } else if (isSameDialog()) {
          setReconcileOutcome({
            approvalId: targetApprovalId,
            generation: targetGeneration,
            status: matched ? "still_pending" : "missing",
            checkedAt,
          });
        }
      } catch (err) {
        if (controller.signal.aborted || !mountedRef.current || err instanceof HumanSuperseded) return;
        // Keep the open dialog, uncertain status, and preserved operation_id so the operator can retry safely.
        if (isSameDialog()) {
          setReconcileOutcome({
            approvalId: targetApprovalId,
            generation: targetGeneration,
            status: "failed",
            checkedAt: new Date().toISOString(),
            detail: err instanceof Error ? err.message.trim() : undefined,
          });
        }
      } finally {
        if (reconcileAbortRef.current === controller) reconcileAbortRef.current = null;
        if (!controller.signal.aborted && mountedRef.current && isSameDialog()) setReconciling(false);
      }
    },
    [api, closeDecisionDialog, locale, toast],
  );

  const handleConfirmDecision = async () => {
    if (!dialog || submitting || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setDialogError(null);
    setReconcileOutcome(null);
    const targetId = dialog.item.approval_id;
    const targetDecision = dialog.decision;
    const targetGeneration = activeDialogRef.current?.generation ?? dialogGenerationRef.current;
    const trimmedReason = reason.trim();
    const key = decisionIntentKey(targetId, targetDecision, trimmedReason);
    const operationId =
      pendingDecisionOpRef.current?.key === key
        ? pendingDecisionOpRef.current.operationId
        : crypto.randomUUID();
    pendingDecisionOpRef.current = { approvalId: targetId, key, operationId };
    try {
      const receipt = await api.decideApproval(targetId, {
        operation_id: operationId,
        decision: targetDecision,
        reason: trimmedReason || undefined,
      });
      pendingDecisionOpRef.current = null;
      setDecisionUncertain(false);
      if (receipt?.decided_at) {
        setDecidedAtById((prev) => ({ ...prev, [targetId]: receipt.decided_at }));
      }
      const nextStatus: PendingApprovalItem["status"] =
        targetDecision === "approve" ? "approved" : "denied";
      const nextItems = itemsRef.current.map((item) =>
        item.approval_id === targetId ? { ...item, status: nextStatus, can_decide: false } : item,
      );
      itemsRef.current = nextItems;
      setItems(nextItems);
      // AUI-4470: Synchronize parent shell badge immediately with local list count before background reload completes.
      const nextPendingCount = nextItems.filter((i) => i.status === "pending").length;
      onCountChangeRef.current?.(nextPendingCount);
      onApprovalsStateChangeRef.current?.({
        count: nextPendingCount,
        malformedCount: malformedCountRef.current,
      });
      toast.success(t("approvalRecorded"));
      onSuiteResolved?.("approval_decided", targetId);
      closeDecisionDialog();
      setReason("");
      await load(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("unavailable");
      const sameDialog =
        activeDialogRef.current?.approvalId === targetId &&
        activeDialogRef.current?.generation === targetGeneration;
      if (sameDialog) setDialogError(msg);
      toast.error(msg);
      if (isDefinitiveDecisionError(err)) {
        if (pendingDecisionOpRef.current?.approvalId === targetId) {
          pendingDecisionOpRef.current = null;
        }
        if (sameDialog) setDecisionUncertain(false);
        if (err instanceof HumanApiError && (err.status === 409 || err.status === 410)) {
          if (sameDialog) {
            closeDecisionDialog();
            setReason("");
          }
          await load(true);
        }
      } else {
        if (sameDialog) setDecisionUncertain(true);
        void reconcileDecision(targetId, targetGeneration);
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const workspaceOptions = useMemo(() => collectDataWorkspaceOptions(items, locale), [items, locale]);
  const workspaceFilterExists =
    workspaceFilter === "all" || workspaceOptions.some((opt) => opt.id === workspaceFilter);
  const effectiveWorkspaceFilter = workspaceFilterExists ? workspaceFilter : "all";

  useEffect(() => {
    if (!loading && hasLoaded && !error && !endpointPending && workspaceFilter !== "all" && !workspaceFilterExists) {
      setWorkspaceFilter("all");
    }
  }, [endpointPending, error, hasLoaded, loading, workspaceFilter, workspaceFilterExists]);

  const visibleItems = useMemo(() => {
    let base =
      effectiveWorkspaceFilter === "all"
        ? items
        : items.filter((i) => i.data_workspace_id === effectiveWorkspaceFilter);
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      base = base.filter(
        (i) =>
          i.action_label.toLowerCase().includes(q) ||
          i.action_summary.toLowerCase().includes(q) ||
          i.requester_display_name.toLowerCase().includes(q) ||
          i.target_scope_label.toLowerCase().includes(q) ||
          (i.data_workspace_slug ?? "").toLowerCase().includes(q),
      );
    }
    return base;
  }, [items, effectiveWorkspaceFilter, searchQuery]);
  const nowMs = Date.now();
  const allPendingItems = visibleItems.filter((i) => i.status === "pending");
  const urgentPendingCount = allPendingItems.filter(
    (i) => i.expires_at && Date.parse(i.expires_at) - nowMs <= 30 * 60 * 1000,
  ).length;
  const pendingItems = urgentOnly
    ? allPendingItems.filter((i) => i.expires_at && Date.parse(i.expires_at) - nowMs <= 30 * 60 * 1000)
    : allPendingItems;
  const historyItems = visibleItems.filter((i) => i.status !== "pending");
  const filteredEgressPending = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return egressPending;
    return egressPending.filter(
      (a) =>
        a.destination.toLowerCase().includes(q) ||
        a.session_label.toLowerCase().includes(q) ||
        a.reason.toLowerCase().includes(q),
    );
  }, [egressPending, searchQuery]);
  const suiteCtx = useMemo(() => resolveOvptSuiteContext({ currentApp: "ai-guard" }), []);

  const badgeTone: BadgeTone =
    loading && !hasLoaded
      ? "neutral"
      : error
        ? "rose"
        : endpointPending
          ? "neutral"
          : malformedCount > 0 || pendingItems.length > 0
            ? "amber"
            : "emerald";

  const badgeLabel =
    loading && !hasLoaded
      ? t("ApprovalsView.loading_80f6c0")
      : error || endpointPending
        ? t("ApprovalsView.count_unavailable_051709")
        : malformedCount > 0
          ? pendingItems.length > 0
            ? `${formatCount(pendingItems.length, locale, {
                fr: ["validation en attente", "validations en attente"],
                en: ["pending approval", "pending approvals"],
              })} · ${t("ApprovalsView.partial_coverage_11b160")}`
            : t("ApprovalsView.partial_coverage_unreadable_91c43c")
          : formatCount(pendingItems.length, locale, {
              fr: ["validation en attente", "validations en attente"],
              en: ["pending approval", "pending approvals"],
            });

  const historyDateHeader = t("ApprovalsView.requested_at_b72ef8");
  const pageTitle = t("navApprovals");
  const pendingQueueHeading = t("ApprovalsView.pending_queue_723e0d");
  const blockingLoad = loading && !hasLoaded;

  return (
    <div className="space-y-6" data-testid="approvals-view">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1
            data-view-heading
            tabIndex={-1}
            className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
          >
            {pageTitle}
          </h1>
          <p className="mt-1 text-sm text-[var(--ink-secondary)]">{t("approvalsSub")}</p>
        </div>
        <Badge tone={badgeTone} dot data-testid="approvals-pending-badge">
          {badgeLabel}
        </Badge>
      </div>

      {/* M321 (LEV-04): Unified Approvals Tabs — Critical Actions · Network Requests · Suite Inbox */}
      <div className="flex flex-wrap items-center justify-between gap-3" data-testid="m321-approvals-tabs">
        <div data-testid="approvals-tab-critical" role="tablist" className="inline-flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-1">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "critical"}
            data-testid="m321-approvals-tab-critical"
            onClick={() => setActiveTab("critical")}
            className={`min-h-[36px] rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
              activeTab === "critical"
                ? "bg-[var(--ovpt-volt)] text-[var(--ovpt-volt-ink)]"
                : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]"
            }`}
          >
            {t("m321.approvals.tabCritical", { count: String(allPendingItems.length) })}
          </button>
          {canReadEgress ? (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "egress"}
              data-testid="m321-approvals-tab-egress"
              onClick={() => setActiveTab("egress")}
              className={`min-h-[36px] inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
                activeTab === "egress"
                  ? "bg-[var(--ovpt-volt)] text-[var(--ovpt-volt-ink)]"
                  : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]"
              }`}
            >
              <GlobeLock className="h-3.5 w-3.5" aria-hidden="true" />
              {t("m321.approvals.tabEgress", { count: String(egressPending.length) })}
            </button>
          ) : null}
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "suite"}
            data-testid="m321-approvals-tab-suite"
            onClick={() => setActiveTab("suite")}
            className={`min-h-[36px] inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer transition-colors ${
              activeTab === "suite"
                ? "bg-[var(--ovpt-volt)] text-[var(--ovpt-volt-ink)]"
                : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]"
            }`}
          >
            <Inbox className="h-3.5 w-3.5" aria-hidden="true" />
            {t("m321.approvals.tabSuite", { count: String(suiteFeed?.total_pending ?? allPendingItems.length + egressPending.length) })}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ovpt-text-secondary)]" aria-hidden="true" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("m321.approvals.searchPlaceholder")}
              data-testid="m321-approvals-search"
              className="min-h-[38px] w-60 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] pl-8 pr-3 text-xs text-[var(--ovpt-text-primary)]"
            />
          </div>
          {activeTab === "critical" ? (
            <button
              type="button"
              aria-pressed={urgentOnly}
              data-testid="m321-approvals-urgent-filter"
              onClick={() => setUrgentOnly((v) => !v)}
              className={`min-h-[38px] rounded-lg border px-3 text-xs font-medium cursor-pointer transition-colors ${
                urgentOnly
                  ? "border-[var(--amber-border)] bg-[var(--amber-bg)] text-[var(--amber-ink)]"
                  : "border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)]"
              }`}
            >
              {t("m321.approvals.filterUrgent", { count: String(urgentPendingCount) })}
            </button>
          ) : null}
        </div>
      </div>

      {/* M321 (LEV-04): Audited Batch Decision Bar (when >= 1 item selected) */}
      {selectedIds.size > 0 ? (
        <Card
          data-testid="m321-approvals-batch-bar"
          className="border-[var(--ovpt-volt-deep)] bg-[var(--ovpt-surface-elevated)] p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Badge data-testid="approvals-badge-selected-count" tone="accent">
              {t("m321.approvals.selectedCount", { count: String(selectedIds.size) })}
            </Badge>
            <Button data-testid="approvals-btn-clear-selection" variant="ghost" size="sm" onClick={() => setSelectedIds(new Set())}>
              {t("m321.approvals.clearSelection")}
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
            <input
              type="text"
              value={batchReason}
              onChange={(e) => setBatchReason(e.target.value)}
              placeholder={t("m321.approvals.batchReasonPlaceholder")}
              aria-label={t("m321.approvals.batchReasonLabel")}
              data-testid="m321-approvals-batch-reason"
              className="sm:col-span-6 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 text-xs text-[var(--ovpt-text-primary)]"
            />
            <select
              value={batchTtlMinutes}
              onChange={(e) => setBatchTtlMinutes(Number(e.target.value))}
              aria-label={t("m321.approvals.batchTtlLabel")}
              data-testid="m321-approvals-batch-ttl"
              className="sm:col-span-2 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 py-2 text-xs text-[var(--ovpt-text-primary)]"
            >
              <option value={15}>15 min</option>
              <option value={60}>1 h</option>
              <option value={240}>4 h</option>
              <option value={1440}>24 h</option>
            </select>
            <div className="sm:col-span-4 flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="danger"
                size="sm"
                loading={batchBusy}
                disabled={batchReason.trim().length < 3}
                data-testid="m321-approvals-batch-reject"
                onClick={() => void handleBatchDecide("reject")}
              >
                {t("m321.approvals.batchReject", { count: String(selectedIds.size) })}
              </Button>
              <Button
                variant="accent"
                size="sm"
                loading={batchBusy}
                disabled={batchReason.trim().length < 3}
                data-testid="m321-approvals-batch-approve"
                onClick={() => void handleBatchDecide("approve")}
              >
                {t("m321.approvals.batchApprove", { count: String(selectedIds.size) })}
              </Button>
            </div>
          </div>
        </Card>
      ) : null}

      {/* M321 (LEV-04): Tab 2 — Network Requests with 1-click temporary TTL authorization */}
      {activeTab === "egress" ? (
        <section className="space-y-3" data-testid="m321-approvals-egress-panel">
          {egressError !== null ? (
            <div
              role="alert"
              data-testid="approvals-egress-error-alert"
              className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-4 py-3 text-xs text-[var(--rose-ink)] flex flex-wrap items-center justify-between gap-2"
            >
              <div>
                <span>{egressError || t("unavailable")}</span>
                {egressLoadedAt ? (
                  <>
                    {" · "}
                    <RelativeTime iso={egressLoadedAt} />
                  </>
                ) : null}
              </div>
              <Button
                data-testid="approvals-btn-egress-retry"
                size="sm"
                variant="secondary"
                loading={egressLoading}
                onClick={() => void loadUnifiedQueues()}
              >
                {t("retry")}
              </Button>
            </div>
          ) : null}
          {egressLoading && egressPending.length === 0 ? (
            <TableSkeleton data-testid="approvals-loading" rows={3} />
          ) : egressError !== null && filteredEgressPending.length === 0 ? null : egressPending.length === 0 ? (
            <EmptyState data-testid="approvals-empty-tab-egress"
              icon={<GlobeLock className="h-6 w-6 text-[var(--emerald-solid)]" />}
              title={t("m321.approvals.tabEgress", { count: "0" })}
              description={t("noApprovalsDesc")}
            />
          ) : filteredEgressPending.length === 0 ? (
            <EmptyState data-testid="approvals-empty-egress-no-match"
              icon={<Search className="h-6 w-6 text-[var(--ink-muted)]" />}
              title={t("ApprovalsView.no_matching_requests")}
              description={t("ApprovalsView.no_matching_requests_desc", { count: String(egressPending.length) })}
              action={
                <Button
                  data-testid="approvals-btn-clear-egress-search"
                  size="sm"
                  variant="secondary"
                  onClick={() => setSearchQuery("")}
                >
                  {t("ApprovalsView.clear_search_filter")}
                </Button>
              }
            />
          ) : (
            <div className="space-y-3">
              {filteredEgressPending.map((attempt) => (
                <Card key={attempt.attempt_id} data-testid="m321-egress-request-card" className="p-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <input data-testid={`approvals-input-checkbox-item-${attempt.attempt_id}`}
                      type="checkbox"
                      checked={selectedIds.has(attempt.attempt_id)}
                      onChange={() => toggleSelection(attempt.attempt_id)}
                      className="mt-1 h-4 w-4 rounded"
                    />
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-[var(--ink)]">{attempt.destination}</span>
                        <Badge data-testid={`approvals-badge-item-${attempt.attempt_id}`} tone="neutral">{attempt.protocol.toUpperCase()}</Badge>
                        <Badge data-testid={`approvals-badge-item-2-${attempt.attempt_id}`} tone="amber">{attempt.reason}</Badge>
                      </div>
                      <div className="text-xs text-[var(--ink-secondary)]">
                        {attempt.session_label} · <RelativeTime iso={attempt.observed_at} />
                      </div>
                    </div>
                  </div>
                  {canConfigureEgress ? (
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <Button
                        size="sm"
                        variant="accent"
                        disabled={batchBusy}
                        data-testid={`m321-egress-quick-allow-15m-${attempt.attempt_id}`}
                        onClick={() => void handleQuickTempAllowEgress(attempt, 15)}
                      >
                        {t("m321.approvals.quickTempAllow", { ttl: "15m" })}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={batchBusy}
                        data-testid={`m321-egress-quick-allow-1h-${attempt.attempt_id}`}
                        onClick={() => void handleQuickTempAllowEgress(attempt, 60)}
                      >
                        {t("m321.approvals.quickTempAllow", { ttl: "1h" })}
                      </Button>
                      <Button data-testid={`approvals-btn-quick-temp-allow-item-${attempt.attempt_id}`}
                        size="sm"
                        variant="secondary"
                        disabled={batchBusy}
                        onClick={() => void handleQuickTempAllowEgress(attempt, 240)}
                      >
                        {t("m321.approvals.quickTempAllow", { ttl: "4h" })}
                      </Button>
                      <Button data-testid={`approvals-btn-quick-keep-denied-item-${attempt.attempt_id}`}
                        size="sm"
                        variant="ghost"
                        disabled={batchBusy}
                        onClick={() => void handleQuickKeepDenied(attempt)}
                      >
                        {t("m321.approvals.quickKeepDenied")}
                      </Button>
                    </div>
                  ) : null}
                </Card>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {/* M321 (LEV-04): Tab 3 — Consolidated OVPT Suite Approvals Inbox with "Approve & next" chaining */}
      {activeTab === "suite" ? (
        <section className="space-y-4" data-testid="m321-suite-inbox-panel">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-4">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-[var(--ink)]">{t("m321.approvals.suiteTitle")}</h2>
              <p className="text-xs text-[var(--ink-secondary)]">{t("m321.approvals.suiteSubtitle")}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {suiteFeed?.sources.map((src, itemIdx) => (
                <Badge data-testid={`approvals-badge-suite-source-ok-item-${itemIdx}`}
                  key={src.app}
                  tone={src.status === "ok" ? "emerald" : src.status === "airgap_isolated" ? "neutral" : "amber"}
                >
                  {src.app}: {src.status === "ok" ? `${src.total_pending} · ${t("m321.approvals.suiteSourceOk")}` : src.status === "airgap_isolated" ? t("m321.approvals.suiteSourceAirgap") : t("m321.approvals.suiteSourceDegraded")}
                </Badge>
              ))}
              <Button data-testid="approvals-btn-suite-refresh" size="sm" variant="secondary" loading={suiteLoading} onClick={() => void loadUnifiedQueues()}>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                {t("m321.approvals.suiteRefresh")}
              </Button>
            </div>
          </div>

          {suiteError !== null ? (
            <div
              role="alert"
              data-testid="approvals-suite-error-alert"
              className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-4 py-3 text-xs text-[var(--rose-ink)] flex flex-wrap items-center justify-between gap-2"
            >
              <div>
                <span>{suiteError || t("unavailable")}</span>
                {suiteLoadedAt ? (
                  <>
                    {" · "}
                    <RelativeTime iso={suiteLoadedAt} />
                  </>
                ) : null}
              </div>
              <Button
                data-testid="approvals-btn-suite-retry"
                size="sm"
                variant="secondary"
                loading={suiteLoading}
                onClick={() => void loadUnifiedQueues()}
              >
                {t("retry")}
              </Button>
            </div>
          ) : null}

          {suiteLoading && !suiteFeed ? (
            <TableSkeleton data-testid="approvals-loading-2" rows={3} />
          ) : (() => {
            const suiteItems = suiteFeed?.items ?? [];
            const suiteNeedle = searchQuery.trim().toLowerCase();
            const filteredSuiteItems = suiteItems.filter((sItem) => {
              if (!suiteNeedle) return true;
              const hay = `${sItem.title} ${sItem.actor ?? ""} ${sItem.workspace ?? ""} ${sItem.app ?? ""} ${sItem.kind ?? ""}`.toLowerCase();
              return hay.includes(suiteNeedle);
            });
            if (suiteError !== null && filteredSuiteItems.length === 0) {
              return null;
            }
            if (!suiteFeed || suiteItems.length === 0) {
              return (
                <EmptyState data-testid="approvals-empty-suite-empty"
                  icon={<Inbox className="h-6 w-6 text-[var(--emerald-solid)]" />}
                  title={t("m321.approvals.suiteEmpty")}
                  description={t("noApprovalsDesc")}
                />
              );
            }
            if (filteredSuiteItems.length === 0) {
              return (
                <EmptyState data-testid="approvals-empty-suite-no-match"
                  icon={<Search className="h-6 w-6 text-[var(--ink-muted)]" />}
                  title={t("ApprovalsView.no_matching_requests")}
                  description={t("ApprovalsView.no_matching_requests_desc", { count: String(suiteItems.length) })}
                  action={
                    <Button
                      data-testid="approvals-btn-clear-suite-search"
                      size="sm"
                      variant="secondary"
                      onClick={() => setSearchQuery("")}
                    >
                      {t("ApprovalsView.clear_search_filter")}
                    </Button>
                  }
                />
              );
            }
            return (
            <div className="space-y-3">
              {filteredSuiteItems.map((sItem, idx) => {
                const isLocal = !sItem.app || sItem.app === "ai-guard";
                const appId = sItem.app === "hector" || sItem.app === "unleash" ? sItem.app : null;
                const peerHref = appId
                  ? buildSuiteDeepLink(suiteCtx, appId, sItem.target_path || "/", {
                      from: "ai-guard",
                      inspect: sItem.id,
                      ws: sItem.workspace,
                      return: typeof window !== "undefined" ? window.location.href : undefined,
                    })
                  : null;
                const isFocused = idx === Math.min(suiteActiveIdx, filteredSuiteItems.length - 1);
                return (
                  <Card
                    key={`${sItem.app ?? "ai-guard"}-${sItem.id}`}
                    data-testid={`m321-suite-inbox-item-${sItem.id}`}
                    className={`p-4 flex flex-wrap items-center justify-between gap-3 ${
                      isFocused ? "border-[var(--ovpt-volt-deep)] ring-1 ring-[var(--ovpt-volt-ring)]" : ""
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge data-testid={`approvals-badge-suite-priority-high-item-${idx}`} tone={sItem.priority === "high" ? "rose" : sItem.priority === "normal" ? "amber" : "neutral"}>
                          {sItem.priority === "high"
                            ? t("m321.approvals.suitePriorityHigh")
                            : sItem.priority === "normal"
                              ? t("m321.approvals.suitePriorityNormal")
                              : t("m321.approvals.suitePriorityLow")}
                        </Badge>
                        <Badge data-testid={`approvals-badge-item-3-${idx}`} tone="indigo">{(sItem.app ?? "ai-guard").toUpperCase()}</Badge>
                        {sItem.workspace ? <Badge data-testid={`approvals-badge-item-4-${idx}`} tone="neutral">{sItem.workspace}</Badge> : null}
                        <span className="text-sm font-semibold text-[var(--ink)]">{sItem.title}</span>
                      </div>
                      <div className="text-xs text-[var(--ink-secondary)]">
                        {sItem.actor ? `${sItem.actor} · ` : ""}
                        <RelativeTime iso={sItem.created_at} />
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {isLocal ? (
                        <>
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={suiteBusyId === sItem.id}
                            data-testid={`m321-suite-reject-next-${sItem.id}`}
                            onClick={() => void handleSuiteDecideAndNext(sItem, "reject")}
                          >
                            {t("m321.approvals.suiteRejectAndNext")}
                          </Button>
                          <Button
                            size="sm"
                            variant="accent"
                            loading={suiteBusyId === sItem.id}
                            data-testid={`m321-suite-approve-next-${sItem.id}`}
                            onClick={() => void handleSuiteDecideAndNext(sItem, "approve")}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                            {t("m321.approvals.suiteApproveAndNext")}
                          </Button>
                        </>
                      ) : peerHref ? (
                        <a data-testid={`approvals-link-suite-open-in-app-item-${idx}`}
                          href={peerHref}
                          className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 text-xs font-semibold text-[var(--ovpt-text-primary)] hover:bg-[var(--ovpt-surface-elevated)]"
                        >
                          <span>{t("m321.approvals.suiteOpenInApp", { app: sItem.app ?? "OVPT" })}</span>
                          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                        </a>
                      ) : null}
                    </div>
                  </Card>
                );
              })}
            </div>
            );
          })()}
        </section>
      ) : null}

      {requestedInspectId && inspectLookupState !== "idle" && inspectLookupState !== "found" ? (
        <div
          role={inspectLookupState === "error" ? "alert" : "status"}
          data-testid="approval-inspect-lookup-notice"
          data-target-approval-id={requestedInspectId}
          className={`rounded-2xl border px-5 py-3.5 text-xs flex flex-wrap items-center justify-between gap-3 ${
            inspectLookupState === "error"
              ? "border-[var(--rose-border)] bg-[var(--rose-bg)] text-[var(--rose-ink)]"
              : "border-[var(--amber-border)] bg-[var(--amber-bg)] text-[var(--amber-ink)]"
          }`}
        >
          <span>
            {inspectLookupState === "loading"
              ? t("ApprovalsView.resolving_targeted_approval_0760bb", { v0: stripBidiControls(requestedInspectId) })
              : inspectLookupState === "missing"
                ? t(nextPageCursor ? "ApprovalsView.targetedMissingMore" : "ApprovalsView.targetedMissingEnd", {
                    v0: stripBidiControls(requestedInspectId),
                    v1: items.length,
                  })
                : t("ApprovalsView.unable_to_resolve_the_target_a3c9d2", { v0: stripBidiControls(requestedInspectId) })}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {inspectLookupState === "missing" && nextPageCursor ? (
              <Button
                variant="primary"
                size="sm"
                loading={loadingMore}
                disabled={loading || loadingMore}
                data-testid="approval-inspect-load-more"
                onClick={() => void loadMoreApprovals()}
              >
                {t("ApprovalsView.load_next_page_4cd805")}
              </Button>
            ) : null}
            {inspectLookupState === "error" || inspectLookupState === "missing" ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={loading || loadingMore}
                data-testid="approval-inspect-retry"
                onClick={() => void load(true)}
              >
                {t("retry")}
              </Button>
            ) : null}
            {inspectLookupState !== "loading" ? (
              <Button
                variant="ghost"
                size="sm"
                data-testid="approval-inspect-dismiss"
                onClick={() => {
                  setRequestedInspectId(null);
                  setInspectLookupState("idle");
                }}
              >
                {t("ApprovalsView.back_to_queue_0a9f24")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {blockingLoad ? <TableSkeleton data-testid="approvals-loading-3" rows={3} /> : null}

      {!blockingLoad && endpointPending ? (
        <EmptyState data-testid="approvals-title-empty"
          icon={<ShieldAlert className="h-6 w-6" />}
          title={t("approvalsTitle")}
          description={t("approvalsEndpointPending")}
          action={
            <Button data-testid="approvals-btn-retry" variant="secondary" size="sm" disabled={loading} onClick={() => void load(false)}>
              {t("retry")}
            </Button>
          }
        />
      ) : null}

      {!blockingLoad && error ? (
        <div data-testid="approvals-alert-retry"
          role="alert"
          className="rounded-2xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-5 py-4 text-sm text-[var(--rose-ink)] flex items-center justify-between gap-3"
        >
          <span>{error}</span>
          <Button data-testid="approvals-btn-retry-2" variant="secondary" size="sm" disabled={loading} onClick={() => void load(false)}>
            {t("retry")}
          </Button>
        </div>
      ) : null}

      {!blockingLoad && malformedCount > 0 ? (
        <div
          role="status"
          data-testid="approvals-malformed-warning"
          className="rounded-2xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-5 py-3 text-xs text-[var(--amber-ink)]"
        >
          {formatMalformedNotice(malformedCount, locale)}
        </div>
      ) : null}

      {!blockingLoad && hasLoaded && !endpointPending && !error && items.length === 0 && malformedCount > 0 ? (
        <div data-testid="approvals-unreadable-state">
          <EmptyState data-testid="approvals-empty-no-readable-approval"
            icon={<ShieldAlert className="h-6 w-6 text-[var(--amber-solid)]" />}
            title={t("ApprovalsView.no_readable_approval_entries_36809d")}
            description={
              t("ApprovalsView.all_returned_entries_were_ma_b5b916")
            }
            action={
              <Button data-testid="approvals-btn-retry-3" variant="secondary" size="sm" disabled={loading} onClick={() => void load(false)}>
                {t("retry")}
              </Button>
            }
          />
        </div>
      ) : null}

      {activeTab === "critical" && !blockingLoad && hasLoaded && !endpointPending && !error && items.length === 0 && malformedCount === 0 ? (
        <div className="space-y-6">
          <EmptyState data-testid="approvals-empty-no-approvals-title"
            icon={<ShieldCheck className="h-6 w-6 text-[var(--emerald-solid)]" />}
            title={t("noApprovalsTitle")}
            description={t("noApprovalsDesc")}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                {onOpenSimulator ? (
                  <Button variant="primary" size="sm" onClick={onOpenSimulator} data-testid="approvals-empty-sim-btn">
                    {t("ApprovalsView.simulate_a_sensitive_action_795bfd")}
                  </Button>
                ) : null}
                {onNavigate && canReadEgress ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="approvals-empty-egress-btn"
                    onClick={() => onNavigate("egress")}
                  >
                    {canConfigureEgress
                      ? t("OnboardingGuide.configure_network_access_470087")
                      : t("ApprovalsView.view_network_access_9900fb")}
                  </Button>
                ) : null}
              </div>
            }
          />

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {[
              {
                step: "01",
                title: t("ApprovalsView.pre_effect_interception_177559"),
                body:
                  t("ApprovalsView.any_critical_command_unliste_301011"),
              },
              {
                step: "02",
                title: t("ApprovalsView.audited_human_decision_54b2fd"),
                body:
                  t("ApprovalsView.an_authorized_operator_revie_9e80b8"),
              },
              {
                step: "03",
                title: t("ApprovalsView.single_use_resume_traceabili_5fcfc6"),
                body:
                  t("ApprovalsView.every_approval_is_cryptograp_2f4cfe"),
              },
            ].map((card) => (
              <Card key={card.step} className="p-5 space-y-2">
                <div className="flex items-center gap-2">
                  <span className="inline-flex h-6 w-6 items-center justify-center rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-accent-subtle)] text-[11px] font-bold text-[var(--ovpt-accent-subtle-ink)]">
                    {card.step}
                  </span>
                  <h2 className="text-sm font-semibold text-[var(--ink)]">{card.title}</h2>
                </div>
                <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">{card.body}</p>
              </Card>
            ))}
          </div>
        </div>
      ) : null}

      {!blockingLoad && (workspaceOptions.length > 0 || effectiveWorkspaceFilter !== "all") ? (
        <div
          className="flex flex-wrap items-center gap-2"
          data-testid="approvals-workspace-filter-bar"
        >
          <span className="text-xs font-medium text-[var(--ovpt-text-secondary)]">
            {t("EphemeralSandboxesPanel.workspace_483400")}
          </span>
          <span
            data-testid="approvals-filter-scope-note"
            className="text-[11px] text-[var(--ovpt-text-secondary)]"
          >
            {t("ApprovalsView.all_requests_queue_and_histo_37a3ff")}
          </span>
          <button
            type="button"
            aria-pressed={effectiveWorkspaceFilter === "all"}
            data-testid="approvals-ws-filter-all"
            onClick={() => setWorkspaceFilter("all")}
            className={`min-h-[44px] sm:min-h-9 rounded-full border px-3.5 py-2 sm:py-1.5 text-xs font-medium cursor-pointer transition-colors tabular-nums ${
              effectiveWorkspaceFilter === "all"
                ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-ink)]"
                : "border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]"
            }`}
          >
            {t("EphemeralSandboxesPanel.all_a2dc89", { v0: items.length })}
          </button>
          {workspaceOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={effectiveWorkspaceFilter === opt.id}
              data-testid={`approvals-ws-filter-${opt.slug ?? opt.id}`}
              onClick={() => setWorkspaceFilter(opt.id)}
              className={`min-h-[44px] sm:min-h-9 rounded-full border px-3.5 py-2 sm:py-1.5 text-xs font-medium cursor-pointer transition-colors tabular-nums ${
                effectiveWorkspaceFilter === opt.id
                  ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-ink)]"
                  : "border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]"
              }`}
            >
              {opt.label} ({opt.count})
            </button>
          ))}
        </div>
      ) : null}

      {!blockingLoad && hasLoaded && !endpointPending && !error && items.length > 0 && visibleItems.length === 0 ? (
        <div data-testid="approvals-filter-empty-state">
          <EmptyState data-testid="approvals-empty-no-requests-in-this"
            icon={<ShieldCheck className="h-6 w-6 text-[var(--ink-muted)]" />}
            title={t("ApprovalsView.no_requests_in_this_workspac_41d8a2")}
            description={
              t("ApprovalsView.other_requests_exist_outside_b71fc9")
            }
            action={
              <Button data-testid="approvals-btn-show-all-workspaces" variant="secondary" size="sm" onClick={() => setWorkspaceFilter("all")}>
                {t("ApprovalsView.show_all_workspaces_58c18f")}
              </Button>
            }
          />
        </div>
      ) : null}

      {activeTab === "critical" && !blockingLoad && pendingItems.length > 0 ? (
        <section className="space-y-3" aria-label={pendingQueueHeading}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[var(--ink-secondary)]" data-testid="approvals-pending-heading">
              {pendingQueueHeading}
            </h2>
            {pendingItems.some((i) => i.can_decide) ? (
              <Button
                size="sm"
                variant="ghost"
                data-testid="m321-approvals-select-all"
                onClick={() => {
                  const decidable = pendingItems.filter((i) => i.can_decide).slice(0, 50);
                  const allChecked = decidable.every((i) => selectedIds.has(i.approval_id));
                  setSelectedIds(allChecked ? new Set() : new Set(decidable.map((i) => i.approval_id)));
                }}
              >
                {t("m321.approvals.selectAll", { count: String(Math.min(50, pendingItems.filter((i) => i.can_decide).length)) })}
              </Button>
            ) : null}
          </div>
          <div className="space-y-4">
          {pendingItems.map((item) => {
            const actionLabel = humanApprovalActionLabel(item.action_label, locale);
            const requesterLabel = humanGuardScopeLabel(item.requester_display_name, locale);
            const scopeLabel = humanGuardScopeLabel(item.target_scope_label, locale);
            const workspaceLabel = formatDataWorkspaceLabel(
              item.data_workspace_slug,
              item.data_workspace_id,
              locale,
            );
            const pendingInspectAria =
              t("ApprovalsView.msg_904856", { v0: t("inspect"), v1: actionLabel, v2: workspaceLabel ? ` (${workspaceLabel})` : "", v3: humanApprovalStatus(item.status, locale), v4: requesterLabel });
            return (
              <Card key={item.approval_id} data-testid="approval-pending-card" className="p-5 space-y-4">
                <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-2 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      {item.can_decide ? (
                        <input
                          type="checkbox"
                          checked={selectedIds.has(item.approval_id)}
                          onChange={() => toggleSelection(item.approval_id)}
                          aria-label={actionLabel}
                          data-testid="m321-approval-select-checkbox"
                          className="h-4 w-4 rounded"
                        />
                      ) : null}
                      <Badge data-testid={`approvals-badge-item-5-${item.approval_id}`} tone="amber" dot>
                        {humanApprovalStatus(item.status, locale)}
                      </Badge>
                      {workspaceLabel ? (
                        <Badge tone="indigo" data-testid="approval-workspace-badge">
                          {workspaceLabel}
                        </Badge>
                      ) : null}
                      <h3 className="text-base font-semibold text-[var(--ink)]">{actionLabel}</h3>
                    </div>
                    <p data-audit-user-text="true" className="text-sm text-[var(--ink-secondary)] leading-relaxed">
                      {humanApprovalSummary(item.action_summary, locale)}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--ink-muted)]">
                      <span className="inline-flex items-center gap-1.5">
                        <User className="h-3.5 w-3.5" aria-hidden="true" />
                        <strong className="text-[var(--ink-secondary)] font-medium">{requesterLabel}</strong>
                      </span>
                      {scopeLabel !== requesterLabel ? (
                        <span>
                          {t("scope")}: {scopeLabel}
                        </span>
                      ) : null}
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                        <RelativeTime iso={item.requested_at} />
                      </span>
                      {item.expires_at ? (
                        <span>
                          {t("expiresAt")}: <RelativeTime iso={item.expires_at} />
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {/* Server-side RBAC gated action buttons + Structured Inspection */}
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="approval-inspect-btn"
                      aria-label={pendingInspectAria}
                      onClick={() => {
                        setRequestedInspectId(null);
                        setInspectLookupState("idle");
                        setInspectItem(item);
                      }}
                    >
                      <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("inspect")}</span>
                    </Button>
                    {item.can_decide ? (
                      <>
                        <Button
                          variant="secondary"
                          size="sm"
                          data-testid="approval-deny-btn"
                          onClick={() => openDecisionDialog(item, "deny")}
                        >
                          <XCircle className="h-4 w-4 text-[var(--rose-solid)]" aria-hidden="true" />
                          <span>{t("denyAction")}</span>
                        </Button>
                        <Button
                          variant="primary"
                          size="sm"
                          data-testid="approval-approve-btn"
                          onClick={() => openDecisionDialog(item, "approve")}
                        >
                          <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                          <span>{t("approve")}</span>
                        </Button>
                      </>
                    ) : (
                      <Badge data-testid={`approvals-badge-read-only-approval-item-${item.approval_id}`} tone="neutral">{t("readOnlyApproval")}</Badge>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
          </div>
        </section>
      ) : null}

      {activeTab === "critical" && !blockingLoad && historyItems.length > 0 ? (
        <section className="space-y-3" aria-label={t("decisionHistory")}>
          <h2 className="text-sm font-semibold text-[var(--ink-secondary)]">{t("decisionHistory")}</h2>
          <Card className="overflow-hidden">
            <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={t("decisionHistory")}>
              <table className="ag-table ag-table-stack">
                <thead>
                  <tr>
                    <th>{t("actions")}</th>
                    <th>{t("requester")}</th>
                    <th>{t("status")}</th>
                    <th>{historyDateHeader}</th>
                    <th className="text-right">{t("detailsColumn")}</th>
                  </tr>
                </thead>
                <tbody>
                  {historyItems.map((item) => {
                    const actionLabel = humanApprovalActionLabel(item.action_label, locale);
                    const requesterLabel = humanGuardScopeLabel(item.requester_display_name, locale);
                    const historyWorkspaceLabel = formatDataWorkspaceLabel(
                      item.data_workspace_slug,
                      item.data_workspace_id,
                      locale,
                    );
                    const recordedDecidedAt = decidedAtById[item.approval_id];
                    const cleanSummary = stripBidiControls(item.action_summary);
                    const isLongSummary = cleanSummary.length > 140;
                    const isExpanded = Boolean(expandedSummaries[item.approval_id]);
                    const historyStatusLabel = humanApprovalStatus(item.status, locale);
                    const historyInspectAria =
                      t("ApprovalsView.msg_904856", { v0: t("inspect"), v1: actionLabel, v2: historyWorkspaceLabel ? ` (${historyWorkspaceLabel})` : "", v3: historyStatusLabel, v4: requesterLabel });
                    return (
                      <tr key={item.approval_id}>
                        <td data-label={t("actions")}>
                          <div className="min-w-0 flex-1 space-y-1 text-left">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <p className="font-medium text-[var(--ink)] break-words">{actionLabel}</p>
                              {historyWorkspaceLabel ? (
                                <Badge tone="indigo" data-testid="approval-history-workspace-badge">
                                  {historyWorkspaceLabel}
                                </Badge>
                              ) : null}
                            </div>
                            <p
                              data-audit-user-text="true"
                              title={cleanSummary}
                              className={`text-xs text-[var(--ovpt-text-secondary)] w-full max-w-none lg:max-w-md break-words whitespace-normal ${
                                isLongSummary && !isExpanded ? "line-clamp-2" : ""
                              }`}
                            >
                              {cleanSummary}
                            </p>
                            {isLongSummary ? (
                              <button
                                type="button"
                                data-testid="approval-history-expand-summary"
                                aria-expanded={isExpanded}
                                onClick={() =>
                                  setExpandedSummaries((prev) => ({
                                    ...prev,
                                    [item.approval_id]: !prev[item.approval_id],
                                  }))
                                }
                                className="text-[11px] font-medium text-[var(--ovpt-accent-subtle-ink)] underline underline-offset-2 cursor-pointer"
                              >
                                {isExpanded
                                  ? t("ApprovalsView.show_less_b1f96b")
                                  : t("ApprovalsView.read_full_summary_cf3a14")}
                              </button>
                            ) : null}
                          </div>
                        </td>
                        <td data-label={t("requester")}>{requesterLabel}</td>
                        <td data-label={t("status")}>
                          <Badge data-testid={`approvals-badge-item-6-${item.approval_id}`} tone={statusTone(item.status)}>
                            {historyStatusLabel}
                          </Badge>
                        </td>
                        <td data-label={historyDateHeader}>
                          <div className="space-y-0.5">
                            <RelativeTime iso={item.requested_at} className="text-xs text-[var(--ink-muted)]" />
                            {recordedDecidedAt ? (
                              <div className="text-[11px] text-[var(--ink-secondary)]">
                                {t("ApprovalsView.decided_e1b8df")}
                                <RelativeTime iso={recordedDecidedAt} />
                              </div>
                            ) : null}
                          </div>
                        </td>
                        <td data-label={t("detailsColumn")} className="text-right">
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid="approval-history-inspect-btn"
                            aria-label={historyInspectAria}
                            onClick={() => {
                              setRequestedInspectId(null);
                              setInspectLookupState("idle");
                              setInspectItem(item);
                            }}
                          >
                            {t("inspect")}
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        </section>
      ) : null}

      {/* Structured Inspection Drawer (Zero raw JSON / UUID on facade) */}
      <InspectionDrawer
        open={inspectItem !== null}
        onClose={() => setInspectItem(null)}
        title={inspectItem ? humanApprovalActionLabel(inspectItem.action_label, locale) : t("approvalsTitle")}
        subtitle={inspectItem ? humanGuardScopeLabel(inspectItem.target_scope_label, locale) : undefined}
        dataTestId="approval-inspection-drawer"
        summary={
          inspectItem
            ? {
                who: humanGuardScopeLabel(inspectItem.requester_display_name, locale),
                what: inspectItem.action_summary,
                decisionLabel: humanApprovalStatus(inspectItem.status, locale),
                decisionTone: statusTone(inspectItem.status),
                reason: inspectItem.reason_message,
                timestampIso: inspectItem.requested_at,
                primaryRefId: inspectItem.approval_id,
                extraBadges: [
                  {
                    label: humanGuardScopeLabel(inspectItem.target_scope_label, locale),
                    tone: "neutral",
                  },
                ],
              }
            : { who: "", what: "", decisionLabel: "", decisionTone: "neutral", reason: "" }
        }
        timeline={
          inspectItem
            ? [
                {
                  label: t("ApprovalsView.request_submitted_to_control_34ab88"),
                  at: inspectItem.requested_at,
                  detail: inspectItem.action_summary,
                },
                ...(decidedAtById[inspectItem.approval_id]
                  ? [
                      {
                        label: t("ApprovalsView.decision_recorded_in_this_se_b8ec7d"),
                        at: decidedAtById[inspectItem.approval_id],
                      },
                    ]
                  : []),
                ...(inspectItem.expires_at
                  ? [
                      {
                        label: t("ApprovalsView.approval_deadline_2f9da4"),
                        at: inspectItem.expires_at,
                      },
                    ]
                  : []),
              ]
            : undefined
        }
        techEntries={
          inspectItem
            ? [
                {
                  label: t("ApprovalsView.approval_id_5e07fc"),
                  value: inspectItem.approval_id,
                },
                {
                  label: t("ApprovalsView.evaluation_id_eb93a0"),
                  value: inspectItem.evaluation_id,
                },
                ...(inspectItem.data_workspace_id
                  ? [
                      {
                        label: t("ApprovalsView.data_workspace_id_2540da"),
                        value: inspectItem.data_workspace_slug
                          ? `${inspectItem.data_workspace_slug} (${inspectItem.data_workspace_id})`
                          : inspectItem.data_workspace_id,
                      },
                    ]
                  : []),
                {
                  label: t("ApprovalsView.policy_version_b87a64"),
                  value: inspectItem.policy_version,
                },
                {
                  label: t("egress.EgressSimulatorCard.reason_code_8bb2cb"),
                  value: inspectItem.reason_code,
                },
                {
                  label: t("ApprovalsView.intent_digest_4f4cbe"),
                  value: inspectItem.intent_digest,
                },
                {
                  label: t("ApprovalsView.audit_hash_sha_256_7085f6"),
                  value: inspectItem.audit_hash,
                },
              ]
            : []
        }
        rawJson={inspectItem ?? undefined}
      >
        {inspectItem && onNavigate ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              data-testid="m321-approval-open-journal"
              onClick={() => {
                setInspectItem(null);
                onNavigate("journal");
              }}
            >
              {t("m321.bridge.openInJournal")}
            </Button>
          </div>
        ) : null}
      </InspectionDrawer>

      <ConfirmDialog
        open={dialog !== null}
        onClose={() => {
          if (submitting) return;
          closeDecisionDialog();
        }}
        onConfirm={() => void handleConfirmDecision()}
        loading={submitting}
        dataTestId="approval-confirm-dialog"
        title={dialog?.decision === "approve" ? t("confirmApproveTitle") : t("confirmDenyTitle")}
        body={dialog?.decision === "approve" ? t("confirmApproveBody") : t("confirmDenyBody")}
        confirmLabel={dialog?.decision === "approve" ? t("approve") : t("denyAction")}
        confirmVariant={dialog?.decision === "approve" ? "primary" : "danger"}
      >
        <div className="space-y-3">
          {dialog ? (
            <dl
              data-testid="approval-confirm-recap"
              className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3 space-y-2 text-xs"
            >
              <div>
                <dt className="font-semibold uppercase tracking-wider text-[10px] text-[var(--ovpt-text-secondary)]">
                  {t("actions")}
                </dt>
                <dd className="mt-0.5 font-semibold text-[var(--ovpt-text-primary)] break-words">
                  {humanApprovalActionLabel(dialog.item.action_label, locale)}
                </dd>
                <dd data-audit-user-text="true" className="mt-0.5 text-[var(--ovpt-text-secondary)] break-words">
                  {humanApprovalSummary(dialog.item.action_summary, locale)}
                </dd>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 border-t border-[var(--ovpt-border)] pt-2">
                <div>
                  <dt className="font-semibold uppercase tracking-wider text-[10px] text-[var(--ovpt-text-secondary)]">
                    {t("requester")}
                  </dt>
                  <dd className="mt-0.5 font-medium text-[var(--ovpt-text-primary)] break-words">
                    {humanGuardScopeLabel(dialog.item.requester_display_name, locale)}
                  </dd>
                </div>
                <div>
                  <dt className="font-semibold uppercase tracking-wider text-[10px] text-[var(--ovpt-text-secondary)]">
                    {t("scope")}
                  </dt>
                  <dd className="mt-0.5 font-medium text-[var(--ovpt-text-primary)] break-words">
                    {humanGuardScopeLabel(dialog.item.target_scope_label, locale)}
                  </dd>
                </div>
                {formatDataWorkspaceLabel(dialog.item.data_workspace_slug, dialog.item.data_workspace_id, locale) ? (
                  <div>
                    <dt className="font-semibold uppercase tracking-wider text-[10px] text-[var(--ovpt-text-secondary)]">
                      {t("data.workspace.display.workspace_63064b")}
                    </dt>
                    <dd className="mt-0.5 font-medium text-[var(--ovpt-text-primary)] break-words">
                      {formatDataWorkspaceLabel(dialog.item.data_workspace_slug, dialog.item.data_workspace_id, locale)}
                    </dd>
                  </div>
                ) : null}
                <div>
                  <dt className="font-semibold uppercase tracking-wider text-[10px] text-[var(--ovpt-text-secondary)]">
                    {t("expiresAt")}
                  </dt>
                  <dd className="mt-0.5 font-medium text-[var(--ovpt-text-primary)]">
                    {dialog.item.expires_at ? (
                      <RelativeTime iso={dialog.item.expires_at} />
                    ) : t("ApprovalsView.no_expiration_specified_ccb9f3")}
                  </dd>
                </div>
              </div>
            </dl>
          ) : null}
          {decisionUncertain && dialog ? (
            <div
              role="status"
              data-testid="approval-uncertain-notice"
              className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)] space-y-2"
            >
              <p>
                {t("ApprovalsView.uncertain_outcome_unable_to_98a680")}
              </p>
              <Button
                variant="secondary"
                size="sm"
                data-testid="approval-reconcile-btn"
                loading={reconciling}
                disabled={submitting || reconciling}
                onClick={() =>
                  void reconcileDecision(
                    dialog.item.approval_id,
                    activeDialogRef.current?.generation ?? dialogGenerationRef.current,
                  )
                }
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("ApprovalsView.check_status_b8255f")}</span>
              </Button>
              {reconcileOutcome && reconcileOutcome.approvalId === dialog.item.approval_id ? (
                <div
                  role="status"
                  data-testid="approval-reconcile-status"
                  className="pt-1 border-t border-[var(--amber-border)] text-[11px] leading-relaxed"
                >
                  {reconcileOutcome.status === "still_pending" ? (
                    <>
                      {t("ApprovalsView.last_check_this_request_is_s_52c18d")}
                      <RelativeTime iso={reconcileOutcome.checkedAt} />
                      {")"}
                    </>
                  ) : reconcileOutcome.status === "missing" ? (
                    <>
                      {t("ApprovalsView.last_check_this_request_is_n_432326")}
                      <RelativeTime iso={reconcileOutcome.checkedAt} />
                      {")"}
                    </>
                  ) : (
                    <>
                      {t("ApprovalsView.last_check_unable_to_read_qu_df4112", { v0: reconcileOutcome.detail ? ` (${reconcileOutcome.detail})` : "" })}
                      <RelativeTime iso={reconcileOutcome.checkedAt} />
                      {")"}
                    </>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}
          {dialogError ? (
            <div
              role="alert"
              data-testid="approval-dialog-error"
              className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)]"
            >
              {dialogError}
            </div>
          ) : null}
          <div className="space-y-1.5">
            <label htmlFor="approval-reason" className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
              {t("decisionReasonLabel")}
            </label>
            <input
              id="approval-reason"
              type="text"
              maxLength={512}
              value={reason}
              disabled={submitting}
              onChange={(e) => {
                setReason(e.target.value);
                if (dialogError) setDialogError(null);
              }}
              data-testid="approval-reason-input"
              placeholder={t("decisionReasonPlaceholder")}
              className="h-9 w-full rounded-xl border border-[var(--ovpt-control-border)] bg-[var(--ovpt-surface)] px-3 text-sm text-[var(--ovpt-text-primary)] disabled:opacity-60"
            />
          </div>
        </div>
      </ConfirmDialog>
    </div>
  );
}
