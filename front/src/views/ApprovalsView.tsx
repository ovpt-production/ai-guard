import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Clock, Eye, RefreshCw, ShieldAlert, ShieldCheck, User, XCircle } from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanApiError, HumanSuperseded } from "../human-api.ts";
import type { HumanContext } from "../human-model.ts";
import { can } from "../access-model.ts";
import type { PendingApprovalItem } from "../guard-telemetry-model.ts";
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
  const formatted = count.toLocaleString(locale === "fr" ? "fr-FR" : "en-US");
  if (locale === "fr") {
    return count <= 1
      ? `${formatted} demande d’approbation au format non conforme a été isolée sans bloquer le reste de la liste.`
      : `${formatted} demandes d’approbation au format non conforme ont été isolées sans bloquer le reste de la liste.`;
  }
  return count === 1
    ? `${formatted} malformed approval entry was isolated without blocking the rest of the list.`
    : `${formatted} malformed approval entries were isolated without blocking the rest of the list.`;
}

function statusTone(status: PendingApprovalItem["status"]): BadgeTone {
  if (status === "approved") return "emerald";
  if (status === "approved_remote") return "amber";
  if (status === "denied") return "rose";
  if (status === "pending") return "amber";
  return "neutral";
}

function readApprovalsUrlParams(): { workspace: string; inspectId: string | null } {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return { workspace: "all", inspectId: null };
  }
  const params = new URLSearchParams(window.location.search);
  return {
    workspace: params.get("workspace") || "all",
    inspectId: params.get("inspect") || null,
  };
}

function writeApprovalsUrlParams(workspace: string, inspectId: string | null): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (workspace && workspace !== "all") params.set("workspace", workspace);
    else params.delete("workspace");
    if (inspectId) params.set("inspect", inspectId);
    else params.delete("inspect");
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
}: {
  api: HumanApiClient;
  context?: HumanContext | null;
  refreshSignal: number;
  onCountChange?: (count: number | null) => void;
  onApprovalsStateChange?: (state: { count: number | null; malformedCount: number; error?: boolean }) => void;
  onOpenSimulator?: () => void;
  onNavigate?: (view: string) => void;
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

  useEffect(() => {
    const urlInspectId =
      inspectItem?.approval_id ??
      (inspectLookupState === "loading" || inspectLookupState === "missing" || inspectLookupState === "error"
        ? requestedInspectId
        : null);
    writeApprovalsUrlParams(workspaceFilter, urlInspectId);
  }, [workspaceFilter, inspectItem, inspectLookupState, requestedInspectId]);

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
        itemsRef.current = resolvedItems;
        malformedCountRef.current = page.malformed_count;
        setItems(resolvedItems);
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
            locale === "fr"
              ? `Réconciliation effectuée : cette demande est désormais « ${humanApprovalStatus(matched.status, locale)} ».`
              : `Reconciled: this request is now "${humanApprovalStatus(matched.status, locale)}".`,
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

  const visibleItems = useMemo(
    () =>
      effectiveWorkspaceFilter === "all"
        ? items
        : items.filter((i) => i.data_workspace_id === effectiveWorkspaceFilter),
    [items, effectiveWorkspaceFilter],
  );
  const pendingItems = visibleItems.filter((i) => i.status === "pending");
  const historyItems = visibleItems.filter((i) => i.status !== "pending");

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
      ? locale === "fr"
        ? "Lecture en cours…"
        : "Loading…"
      : error || endpointPending
        ? locale === "fr"
          ? "Compteur indisponible"
          : "Count unavailable"
        : malformedCount > 0
          ? pendingItems.length > 0
            ? `${formatCount(pendingItems.length, locale, {
                fr: ["validation en attente", "validations en attente"],
                en: ["pending approval", "pending approvals"],
              })} · ${locale === "fr" ? "couverture partielle" : "partial coverage"}`
            : locale === "fr"
              ? "Couverture partielle · entrées illisibles"
              : "Partial coverage · unreadable entries"
          : formatCount(pendingItems.length, locale, {
              fr: ["validation en attente", "validations en attente"],
              en: ["pending approval", "pending approvals"],
            });

  const historyDateHeader = locale === "fr" ? "Demandé le" : "Requested at";
  const pageTitle = locale === "fr" ? "Validations" : "Approvals";
  const pendingQueueHeading = locale === "fr" ? "File en attente" : "Pending queue";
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
              ? locale === "fr"
                ? `Résolution de la demande de validation ciblée (${stripBidiControls(requestedInspectId)})…`
                : `Resolving targeted approval request (${stripBidiControls(requestedInspectId)})…`
              : inspectLookupState === "missing"
                ? locale === "fr"
                  ? `La demande de validation ciblée (${stripBidiControls(requestedInspectId)}) est introuvable dans le lot chargé (${items.length} chargées)${nextPageCursor ? " — chargez la suite pour poursuivre la recherche." : " ou n’est plus présente dans la file actuelle."}`
                  : `The targeted approval request (${stripBidiControls(requestedInspectId)}) was not found in the loaded batch (${items.length} loaded)${nextPageCursor ? " — load the next page to continue searching." : " or is no longer present in the current queue."}`
                : locale === "fr"
                  ? `Impossible de vérifier la demande ciblée (${stripBidiControls(requestedInspectId)}) tant que la lecture de la file échoue.`
                  : `Unable to resolve the targeted approval request (${stripBidiControls(requestedInspectId)}) while reading the queue fails.`}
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
                {locale === "fr" ? "Charger la suite" : "Load next page"}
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
                {locale === "fr" ? "Revenir à la file" : "Back to queue"}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {blockingLoad ? <TableSkeleton rows={3} /> : null}

      {!blockingLoad && endpointPending ? (
        <EmptyState
          icon={<ShieldAlert className="h-6 w-6" />}
          title={t("approvalsTitle")}
          description={t("approvalsEndpointPending")}
          action={
            <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load(false)}>
              {t("retry")}
            </Button>
          }
        />
      ) : null}

      {!blockingLoad && error ? (
        <div
          role="alert"
          className="rounded-2xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-5 py-4 text-sm text-[var(--rose-ink)] flex items-center justify-between gap-3"
        >
          <span>{error}</span>
          <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load(false)}>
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
          <EmptyState
            icon={<ShieldAlert className="h-6 w-6 text-[var(--amber-solid)]" />}
            title={locale === "fr" ? "Aucune demande exploitable" : "No readable approval entries"}
            description={
              locale === "fr"
                ? "Toutes les demandes retournées présentaient un format non conforme et ont été isolées. L’état complet de la file ne peut pas être confirmé."
                : "All returned entries were malformed and isolated. The approval queue cannot be confirmed as empty."
            }
            action={
              <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load(false)}>
                {t("retry")}
              </Button>
            }
          />
        </div>
      ) : null}

      {!blockingLoad && hasLoaded && !endpointPending && !error && items.length === 0 && malformedCount === 0 ? (
        <div className="space-y-6">
          <EmptyState
            icon={<ShieldCheck className="h-6 w-6 text-[var(--emerald-solid)]" />}
            title={t("noApprovalsTitle")}
            description={t("noApprovalsDesc")}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                {onOpenSimulator ? (
                  <Button variant="primary" size="sm" onClick={onOpenSimulator} data-testid="approvals-empty-sim-btn">
                    {locale === "fr" ? "Tester une action sensible" : "Simulate a sensitive action"}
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
                      ? locale === "fr"
                        ? "Configurer l’accès réseau"
                        : "Configure network access"
                      : locale === "fr"
                        ? "Consulter l’accès réseau"
                        : "View network access"}
                  </Button>
                ) : null}
              </div>
            }
          />

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {[
              {
                step: "01",
                title: locale === "fr" ? "Interception avant effet" : "Pre-effect interception",
                body:
                  locale === "fr"
                    ? "Toute commande critique, sortie réseau non listée ou action jugée sensible par le moteur de décision met la session en pause."
                    : "Any critical command, unlisted network egress, or sensitive action flagged by the decision engine pauses execution cleanly.",
              },
              {
                step: "02",
                title: locale === "fr" ? "Décision nominative auditée" : "Audited human decision",
                body:
                  locale === "fr"
                    ? "Un opérateur autorisé relit le contexte sans JSON brut, saisit un motif explicite et valide ou refuse avant tout effet."
                    : "An authorized operator reviews the structured context without raw JSON, records a reason, and approves or denies before effect.",
              },
              {
                step: "03",
                title: locale === "fr" ? "Consommation unique & traçabilité" : "Single-use resume & traceability",
                body:
                  locale === "fr"
                    ? "Chaque approbation est liée à son empreinte canonique, valable une seule fois et immédiatement annulable en cas d’arrêt d’urgence."
                    : "Every approval is bound to its canonical digest, single-use only, and immediately invalidated on emergency stop.",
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
            {locale === "fr" ? "Espace :" : "Workspace:"}
          </span>
          <span
            data-testid="approvals-filter-scope-note"
            className="text-[11px] text-[var(--ovpt-text-secondary)]"
          >
            {locale === "fr" ? "(toutes demandes : file et historique)" : "(all requests: queue and history)"}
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
            {locale === "fr" ? `Tous (${items.length})` : `All (${items.length})`}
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
          <EmptyState
            icon={<ShieldCheck className="h-6 w-6 text-[var(--ink-muted)]" />}
            title={locale === "fr" ? "Aucune demande dans cet espace" : "No requests in this workspace"}
            description={
              locale === "fr"
                ? "D’autres demandes existent en dehors de l’espace sélectionné."
                : "Other requests exist outside the currently selected workspace."
            }
            action={
              <Button variant="secondary" size="sm" onClick={() => setWorkspaceFilter("all")}>
                {locale === "fr" ? "Afficher tous les espaces" : "Show all workspaces"}
              </Button>
            }
          />
        </div>
      ) : null}

      {!blockingLoad && pendingItems.length > 0 ? (
        <section className="space-y-3" aria-label={pendingQueueHeading}>
          <h2 className="text-sm font-semibold text-[var(--ink-secondary)]" data-testid="approvals-pending-heading">
            {pendingQueueHeading}
          </h2>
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
              locale === "fr"
                ? `${t("inspect")} : ${actionLabel}${workspaceLabel ? ` (${workspaceLabel})` : ""} · ${humanApprovalStatus(item.status, locale)} · ${requesterLabel}`
                : `${t("inspect")}: ${actionLabel}${workspaceLabel ? ` (${workspaceLabel})` : ""} · ${humanApprovalStatus(item.status, locale)} · ${requesterLabel}`;
            return (
              <Card key={item.approval_id} data-testid="approval-pending-card" className="p-5 space-y-4">
                <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-2 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="amber" dot>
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
                      <Badge tone="neutral">{t("readOnlyApproval")}</Badge>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
          </div>
        </section>
      ) : null}

      {!blockingLoad && historyItems.length > 0 ? (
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
                      locale === "fr"
                        ? `${t("inspect")} : ${actionLabel}${historyWorkspaceLabel ? ` (${historyWorkspaceLabel})` : ""} · ${historyStatusLabel} · ${requesterLabel}`
                        : `${t("inspect")}: ${actionLabel}${historyWorkspaceLabel ? ` (${historyWorkspaceLabel})` : ""} · ${historyStatusLabel} · ${requesterLabel}`;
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
                                  ? locale === "fr"
                                    ? "Réduire le résumé"
                                    : "Show less"
                                  : locale === "fr"
                                    ? "Lire tout le résumé"
                                    : "Read full summary"}
                              </button>
                            ) : null}
                          </div>
                        </td>
                        <td data-label={t("requester")}>{requesterLabel}</td>
                        <td data-label={t("status")}>
                          <Badge tone={statusTone(item.status)}>
                            {historyStatusLabel}
                          </Badge>
                        </td>
                        <td data-label={historyDateHeader}>
                          <div className="space-y-0.5">
                            <RelativeTime iso={item.requested_at} className="text-xs text-[var(--ink-muted)]" />
                            {recordedDecidedAt ? (
                              <p className="text-[11px] text-[var(--ink-secondary)]">
                                {locale === "fr" ? "Décidé : " : "Decided: "}
                                <RelativeTime iso={recordedDecidedAt} />
                              </p>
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
                  label: locale === "fr" ? "Demande soumise au contrôle" : "Request submitted to control plane",
                  at: inspectItem.requested_at,
                  detail: inspectItem.action_summary,
                },
                ...(decidedAtById[inspectItem.approval_id]
                  ? [
                      {
                        label: locale === "fr" ? "Décision enregistrée dans cette session" : "Decision recorded in this session",
                        at: decidedAtById[inspectItem.approval_id],
                      },
                    ]
                  : []),
                ...(inspectItem.expires_at
                  ? [
                      {
                        label: locale === "fr" ? "Échéance de validation" : "Approval deadline",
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
                  label: locale === "fr" ? "Identifiant d'approbation" : "Approval ID",
                  value: inspectItem.approval_id,
                },
                {
                  label: locale === "fr" ? "Identifiant d'évaluation" : "Evaluation ID",
                  value: inspectItem.evaluation_id,
                },
                ...(inspectItem.data_workspace_id
                  ? [
                      {
                        label: locale === "fr" ? "Identifiant d'espace de données" : "Data Workspace ID",
                        value: inspectItem.data_workspace_slug
                          ? `${inspectItem.data_workspace_slug} (${inspectItem.data_workspace_id})`
                          : inspectItem.data_workspace_id,
                      },
                    ]
                  : []),
                {
                  label: locale === "fr" ? "Version de politique" : "Policy Version",
                  value: inspectItem.policy_version,
                },
                {
                  label: locale === "fr" ? "Code motif" : "Reason Code",
                  value: inspectItem.reason_code,
                },
                {
                  label: locale === "fr" ? "Empreinte d'intention" : "Intent Digest",
                  value: inspectItem.intent_digest,
                },
                {
                  label: locale === "fr" ? "Empreinte d'audit (SHA-256)" : "Audit Hash (SHA-256)",
                  value: inspectItem.audit_hash,
                },
              ]
            : []
        }
        rawJson={inspectItem ?? undefined}
      />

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
                      {locale === "fr" ? "Espace métier" : "Workspace"}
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
                    ) : locale === "fr" ? (
                      "Aucune échéance annoncée"
                    ) : (
                      "No expiration specified"
                    )}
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
                {locale === "fr"
                  ? "Résultat incertain : impossible de confirmer si la décision précédente a été enregistrée. Un nouvel essai avec le même motif réutilise le même identifiant d’opération."
                  : "Uncertain outcome: unable to confirm whether the previous decision was recorded. Retrying with the same reason reuses the same operation identifier."}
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
                <span>{locale === "fr" ? "Vérifier l’état" : "Check status"}</span>
              </Button>
              {reconcileOutcome && reconcileOutcome.approvalId === dialog.item.approval_id ? (
                <div
                  role="status"
                  data-testid="approval-reconcile-status"
                  className="pt-1 border-t border-[var(--amber-border)] text-[11px] leading-relaxed"
                >
                  {reconcileOutcome.status === "still_pending" ? (
                    <>
                      {locale === "fr"
                        ? "Dernière vérification : la demande est toujours en attente. La référence d’opération est conservée pour réessayer. ("
                        : "Last check: this request is still pending. The operation identifier is preserved for retry. ("}
                      <RelativeTime iso={reconcileOutcome.checkedAt} />
                      {")"}
                    </>
                  ) : reconcileOutcome.status === "missing" ? (
                    <>
                      {locale === "fr"
                        ? "Dernière vérification : la demande ne figure plus dans la file retournée ; son issue reste non confirmée et la référence d’opération est conservée. ("
                        : "Last check: this request is no longer in the returned queue; its outcome remains unconfirmed and the operation identifier is preserved. ("}
                      <RelativeTime iso={reconcileOutcome.checkedAt} />
                      {")"}
                    </>
                  ) : (
                    <>
                      {locale === "fr"
                        ? `Dernière vérification : lecture impossible${reconcileOutcome.detail ? ` (${reconcileOutcome.detail})` : ""}. La référence d’opération est conservée. (`
                        : `Last check: unable to read queue${reconcileOutcome.detail ? ` (${reconcileOutcome.detail})` : ""}. The operation identifier is preserved. (`}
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
