import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  FileCheck2,
  FolderKanban,
  GlobeLock,
  HardDrive,
  Info,
  Layers,
  Lock,
  OctagonX,
  Pause,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanSuperseded } from "../human-api.ts";
import type { HumanContext, Principal } from "../human-model.ts";
import type { HumanCapabilitiesV1 } from "../capabilities-model.ts";
import {
  canStartPersistentWorkspace,
  canSyncPersistentWorkspaceSkills,
  classifySkillsSyncStatus,
  formatWorkspaceResourcesSummary,
  formatWorkspaceStorageCapacity,
  isPersistentWorkspaceExpired,
  personalSessionCapabilities,
  type PersistentWorkspaceRecordV1,
  type PersistentWorkspaceStateV1,
  type SkillsSyncReceiptKind,
} from "../persistent-workspaces-model.ts";
import { workspaceStopAvailable } from "../delegation-model.ts";
import { formatBytesShort, formatCount, stripBidiControls } from "../human-display.ts";
import { formatControlErrorForLocale } from "../human-messages.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card } from "../ui/Card.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { InspectionDrawer } from "../ui/InspectionDrawer.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { useToast } from "../ui/Toast.tsx";
import { cn } from "../ui/cn.ts";
import { formatNumberForLocale, getLocaleDefinition, translateMessage } from "../i18n/locales/index.ts";
import { PersonalBlocksPanel } from "../components/PersonalBlocksPanel.tsx";
import { buildSuiteDeepLink, resolveOvptSuiteContext } from "../components/suite/ovptSuiteContext.ts";

const LazySessionsView = lazy(() =>
  import("./SessionsView.tsx").then((m) => ({ default: m.SessionsView })),
);

export const WORKSPACES_PAGE_SIZE = 20;
export const PERSONAL_OTHER_WORKSPACES_PAGE_SIZE = 6;

type WorkspaceWithStorageMib = PersistentWorkspaceRecordV1 & { storage_mib?: number };
type WorkspaceBusyAction = "pause" | "sync" | "kill";

function busyActionNotice(action: WorkspaceBusyAction, locale: "fr" | "en"): string {
  if (action === "sync") {
    return translateMessage(locale, "WorkspacesView.aifm_skills_sync_in_progress_bf9b94");
  }
  if (action === "kill") {
    return translateMessage(locale, "WorkspacesView.emergency_stop_in_progress_8acba8");
  }
  return translateMessage(locale, "WorkspacesView.putting_workspace_to_sleep_6a5ef9");
}

interface SyncReceiptEntry {
  kind: SkillsSyncReceiptKind;
  rawStatus: string;
  requestedAt: string;
}

function stateBadge(
  state: PersistentWorkspaceStateV1,
  locale: "fr" | "en",
  expired = false,
): { label: string; tone: BadgeTone; dot: boolean; pulse: boolean } {
  if (expired && state !== "KILLED") {
    return { label: translateMessage(locale, "expired"), tone: "rose", dot: false, pulse: false };
  }
  switch (state) {
    case "RUNNING":
      return { label: translateMessage(locale, "active"), tone: "emerald", dot: true, pulse: false };
    case "PROVISIONING":
      return { label: translateMessage(locale, "PoliciesAdminView.starting_42cb32"), tone: "indigo", dot: true, pulse: true };
    case "PAUSED":
      return { label: translateMessage(locale, "PoliciesAdminView.sleeping_7f2e24"), tone: "amber", dot: true, pulse: false };
    case "STOPPED":
      return { label: translateMessage(locale, "PoliciesAdminView.stopped_dccd5a"), tone: "neutral", dot: false, pulse: false };
    case "KILLED":
      return { label: translateMessage(locale, "human.display.closed_77eb4a"), tone: "rose", dot: false, pulse: false };
    case "ERROR":
      return { label: translateMessage(locale, "PoliciesAdminView.needs_attention_6ee860"), tone: "rose", dot: true, pulse: false };
  }
}

function formatPvcCapacity(ws: WorkspaceWithStorageMib, locale: "fr" | "en"): string {
  return formatWorkspaceStorageCapacity(ws.resources, locale, ws.storage_mib);
}

function formatUsedBytes(bytes: number, locale: "fr" | "en"): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return translateMessage(locale, "WorkspacesView.0_mib_7c2665");
  }
  if (bytes < 1024 * 1024) {
    return formatBytesShort(bytes, locale);
  }
  const mib = bytes / (1024 * 1024);
  if (mib < 1024) {
    return `${Math.max(1, Math.round(mib))} ${translateMessage(locale, "PersistentSessionWizardModal.mib_d9e091")}`;
  }
  const gib = (mib / 1024).toLocaleString(getLocaleDefinition(locale).intlTag, {
    maximumFractionDigits: 1,
  });
  return `${gib} ${translateMessage(locale, "persistent.workspaces.model.gib_ca0ce6")}`;
}

function readRouteSnapshot(routeQuery?: Record<string, string>): {
  tab: "primary" | "sessions" | "blocks";
  q: string;
  key: string;
} {
  if (routeQuery !== undefined) {
    const entries = Object.entries(routeQuery).sort(([a], [b]) => a.localeCompare(b));
    return {
      tab:
        routeQuery.tab === "sessions"
          ? "sessions"
          : routeQuery.tab === "blocks"
            ? "blocks"
            : "primary",
      q: routeQuery.q ?? "",
      key: new URLSearchParams(entries).toString(),
    };
  }
  if (typeof window === "undefined") {
    return { tab: "primary", q: "", key: "" };
  }
  const rawSearch = window.location.search ?? "";
  const params = new URLSearchParams(rawSearch);
  const rawTab = params.get("tab");
  return {
    tab: rawTab === "sessions" ? "sessions" : rawTab === "blocks" ? "blocks" : "primary",
    q: params.get("q") ?? "",
    key: rawSearch,
  };
}

function describeSkillsReceipt(
  receipt: SyncReceiptEntry | undefined,
  locale: "fr" | "en",
): { badgeLabel: string; badgeTone: BadgeTone; detailLabel: string } {
  if (!receipt) {
    return {
      badgeLabel: translateMessage(locale, "WorkspacesView.aifm_skills_unverified_be7939"),
      badgeTone: "neutral",
      detailLabel:
        translateMessage(locale, "WorkspacesView.last_sync_not_observed_statu_d5f201"),
    };
  }
  switch (receipt.kind) {
    case "scheduled_for_running_workspace":
      return {
        badgeLabel:
          translateMessage(locale, "WorkspacesView.aifm_sync_scheduled_active_s_9150f4"),
        badgeTone: "indigo",
        detailLabel:
          translateMessage(locale, "WorkspacesView.scheduled_on_active_workspac_278bde"),
      };
    case "queued_for_next_start":
      return {
        badgeLabel:
          translateMessage(locale, "WorkspacesView.aifm_sync_queued_next_start_911485"),
        badgeTone: "amber",
        detailLabel:
          translateMessage(locale, "WorkspacesView.queued_for_next_start_reques_a75e4a"),
      };
    case "request_recorded":
      return {
        badgeLabel:
          translateMessage(locale, "WorkspacesView.aifm_sync_request_recorded_a30649"),
        badgeTone: "neutral",
        detailLabel:
          translateMessage(locale, "WorkspacesView.request_recorded_completion_b64d96", { v0: receipt.rawStatus }),
      };
  }
}

function describeOpenAction(
  ws: WorkspaceWithStorageMib,
  opts: {
    isAdmin: boolean;
    canStart: boolean;
    busyAction?: WorkspaceBusyAction;
    locale: "fr" | "en";
    variant: "personal" | "detail" | "compact";
  },
): {
  label: string;
  ariaLabel: string;
  disabled: boolean;
  expired: boolean;
  needsWake: boolean;
  blockedByReadOnlyAdmin: boolean;
  disabledReason: string | null;
} {
  const { isAdmin, canStart, busyAction, locale, variant } = opts;
  const busy = Boolean(busyAction);
  const safeName = stripBidiControls(ws.label) || ws.workspace_id;
  const killed = ws.state === "KILLED";
  const expired = !killed && isPersistentWorkspaceExpired(ws);
  const needsWake = !killed && !expired && ws.state !== "RUNNING";
  const blockedByReadOnlyAdmin = isAdmin && needsWake && !canStart;
  const disabled = killed || expired || busy || blockedByReadOnlyAdmin;

  let label: string;
  if (expired) {
    label = translateMessage(locale, "WorkspacesView.workspace_expired_714ed6");
  } else if (killed) {
    label = translateMessage(locale, "human.display.closed_77eb4a");
  } else if (needsWake) {
    if (variant === "personal") {
      label =
        translateMessage(locale, "WorkspacesView.wake_and_open_my_unleash_spa_95c26f");
    } else if (variant === "detail") {
      label = translateMessage(locale, "WorkspacesView.wake_and_open_space_41ae3f");
    } else {
      label = translateMessage(locale, "WorkspacesView.wake_open_f01949");
    }
  } else {
    if (variant === "personal") {
      label = translateMessage(locale, "WorkspacesView.open_my_unleash_space_515d21");
    } else if (variant === "detail") {
      label = translateMessage(locale, "WorkspacesView.open_space_7bda1f");
    } else {
      label = translateMessage(locale, "SessionsView.open_7cb767");
    }
  }

  let disabledReason: string | null = null;
  if (expired) {
    disabledReason =
      translateMessage(locale, "WorkspacesView.this_workspace_has_passed_it_ed714f");
  } else if (killed) {
    disabledReason =
      translateMessage(locale, "WorkspacesView.this_workspace_is_permanentl_5ebe09");
  } else if (blockedByReadOnlyAdmin) {
    disabledReason =
      translateMessage(locale, "WorkspacesView.wake_blocked_in_read_only_mo_191d45");
  } else if (busyAction) {
    disabledReason = busyActionNotice(busyAction, locale);
  }

  // AUI-5189 (WCAG 2.5.3 Label in Name): Accessible name starts with the exact visible button label.
  return {
    label,
    ariaLabel: `${label} — ${safeName}`,
    disabled,
    expired,
    needsWake,
    blockedByReadOnlyAdmin,
    disabledReason,
  };
}

export function WorkspacesView({
  api,
  context,
  capabilities,
  principal,
  refreshSignal,
  selectedWorkspaceId,
  autoOpenWizard,
  aifmMode2Enabled,
  routeQuery,
  onClearAutoOpenWizard,
  onSwitchContexts,
  onOpenWorkspaceLaunch,
  onOpenWorkspaceDetail,
  onBackToWorkspaces,
  onNavigate,
  onOpenProvisionWizard,
  inboundInspect = null,
}: {
  api: HumanApiClient;
  context: HumanContext;
  capabilities: HumanCapabilitiesV1 | null;
  principal: Principal;
  refreshSignal: number;
  selectedWorkspaceId?: string;
  autoOpenWizard?: boolean;
  aifmMode2Enabled?: boolean;
  routeQuery?: Record<string, string>;
  onClearAutoOpenWizard?: () => void;
  onSwitchContexts?: () => void;
  onOpenWorkspaceLaunch: (workspaceId: string) => void;
  onOpenWorkspaceDetail: (workspaceId: string) => void;
  onBackToWorkspaces: () => void;
  onNavigate?: (view: string) => void;
  onOpenProvisionWizard?: () => void;
  inboundInspect?: string | null;
}) {
  const { locale, t } = useI18n();
  const toast = useToast();
  const isAdmin = context.mode === "administration";
  const canPause = workspaceStopAvailable(context);
  const personalSessions = useMemo(() => personalSessionCapabilities(context), [context]);
  const effectiveAifmMode2Enabled = aifmMode2Enabled ?? capabilities?.features.aifm_mode2_enabled;
  const canUseSessionsTab = isAdmin || personalSessions.hasAnySessionAccess;

  const routeSnapshot = readRouteSnapshot(routeQuery);
  const lastSyncedUrlKeyRef = useRef<string>(routeSnapshot.key);

  const [activeTab, setActiveTab] = useState<"primary" | "sessions" | "blocks">(() => {
    if (autoOpenWizard && (isAdmin || personalSessions.canLaunch)) return "sessions";
    if (routeSnapshot.tab === "sessions" && canUseSessionsTab) return "sessions";
    if (routeSnapshot.tab === "blocks" && !isAdmin) return "blocks";
    return "primary";
  });
  const [search, setSearch] = useState<string>(routeSnapshot.q);
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "paused" | "other">("all");
  const [selectedWsIds, setSelectedWsIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const suiteCtx = useMemo(() => resolveOvptSuiteContext({ currentApp: "ai-guard" }), []);
  const [fleetPage, setFleetPage] = useState<number>(1);
  const [otherVisibleCount, setOtherVisibleCount] = useState<number>(
    PERSONAL_OTHER_WORKSPACES_PAGE_SIZE,
  );
  const [workspaces, setWorkspaces] = useState<WorkspaceWithStorageMib[]>([]);
  const [serverPermissions, setServerPermissions] = useState<{
    canSyncSkills?: boolean;
    canStart?: boolean;
  }>({});
  const canSyncSkills = canSyncPersistentWorkspaceSkills(context, serverPermissions.canSyncSkills);
  const canStart = canStartPersistentWorkspace(context, serverPermissions.canStart);
  const [hasLoaded, setHasLoaded] = useState<boolean>(false);
  const [lastLoadedAt, setLastLoadedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ raw: string | null } | null>(null);
  const [busyActionById, setBusyActionById] = useState<Record<string, WorkspaceBusyAction>>({});
  const busyActionByIdRef = useRef<Record<string, WorkspaceBusyAction>>({});
  const [, setExpiryTick] = useState(0);
  const [syncReceiptById, setSyncReceiptById] = useState<Record<string, SyncReceiptEntry>>({});
  const [pauseTarget, setPauseTarget] = useState<WorkspaceWithStorageMib | null>(null);
  const [inspectTargetId, setInspectTargetId] = useState<string | null>(null);
  const inspectTarget = useMemo(
    () => (inspectTargetId ? (workspaces.find((w) => w.workspace_id === inspectTargetId) ?? null) : null),
    [workspaces, inspectTargetId],
  );
  const setInspectTarget = useCallback((ws: WorkspaceWithStorageMib | null) => {
    setInspectTargetId(ws ? ws.workspace_id : null);
  }, []);
  const [killTarget, setKillTarget] = useState<WorkspaceWithStorageMib | null>(null);
  const [killReason, setKillReason] = useState("");
  const [killRemoveVolume, setKillRemoveVolume] = useState(false);
  const [creatingPersonal, setCreatingPersonal] = useState(false);
  const creatingPersonalRef = useRef(false);
  const mountedRef = useRef(true);
  const listMutationEpochRef = useRef(0);
  const [otherLoadMoreActivated, setOtherLoadMoreActivated] = useState(false);
  const otherCardRefs = useRef<Array<HTMLDivElement | null>>([]);
  const pendingFocusOtherIndexRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resolveAccessibleTab = useCallback(
    (tab: "primary" | "sessions" | "blocks"): "primary" | "sessions" | "blocks" => {
      if (tab === "sessions" && canUseSessionsTab) return "sessions";
      if (tab === "blocks" && !isAdmin) return "blocks";
      return "primary";
    },
    [canUseSessionsTab, isAdmin],
  );

  // AUI-3214: Switch to sessions tab when autoOpenWizard is requested in either admin or authorized personal mode.
  useEffect(() => {
    if (autoOpenWizard && (isAdmin || personalSessions.canLaunch)) {
      setActiveTab("sessions");
    }
  }, [autoOpenWizard, isAdmin, personalSessions.canLaunch]);

  // AUI-3221: Re-synchronize tab & search whenever routeQuery / URL query string changes.
  useEffect(() => {
    if (routeSnapshot.key === lastSyncedUrlKeyRef.current) return;
    lastSyncedUrlKeyRef.current = routeSnapshot.key;
    setActiveTab(resolveAccessibleTab(routeSnapshot.tab));
    setSearch(routeSnapshot.q);
    setFleetPage(1);
  }, [routeSnapshot.key, routeSnapshot.tab, routeSnapshot.q, resolveAccessibleTab]);

  // AUI-3221: Sync tab & search on browser Back/Forward (`popstate`) when reading window.location.search.
  useEffect(() => {
    if (routeQuery !== undefined || typeof window === "undefined") return;
    const onPopState = () => {
      const next = readRouteSnapshot();
      lastSyncedUrlKeyRef.current = next.key;
      setActiveTab(resolveAccessibleTab(next.tab));
      setSearch(next.q);
      setFleetPage(1);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [routeQuery, resolveAccessibleTab]);

  const updateUrlParam = useCallback((key: string, value: string | null) => {
    if (typeof window === "undefined" || !window.history?.replaceState) return;
    try {
      const params = new URLSearchParams(window.location.search);
      if (value) params.set(key, value);
      else params.delete(key);
      const qs = params.toString();
      const nextSearch = qs ? `?${qs}` : "";
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${nextSearch}`,
      );
      lastSyncedUrlKeyRef.current = nextSearch;
    } catch {
      // Ignore history restrictions
    }
  }, []);

  const loadWorkspaces = useCallback(async (): Promise<WorkspaceWithStorageMib[] | null> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const startEpoch = listMutationEpochRef.current;
    setLoading(true);
    setLoadError(null);
    let loadedList: WorkspaceWithStorageMib[] | null = null;
    try {
      const list = await api.listPersistentWorkspaces(controller.signal);
      if (!controller.signal.aborted && mountedRef.current && startEpoch === listMutationEpochRef.current) {
        loadedList = list;
        setWorkspaces(list);
        setServerPermissions({
          ...(typeof list.can_sync_skills === "boolean" ? { canSyncSkills: list.can_sync_skills } : {}),
          ...(typeof list.can_start === "boolean" ? { canStart: list.can_start } : {}),
        });
        setHasLoaded(true);
        setLastLoadedAt(new Date().toISOString());
      }
    } catch (err) {
      if (!controller.signal.aborted && mountedRef.current && startEpoch === listMutationEpochRef.current && !(err instanceof HumanSuperseded)) {
        setLoadError({ raw: err instanceof Error && err.message.trim() ? err.message : null });
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        if (mountedRef.current) setLoading(false);
      }
    }
    return loadedList;
  }, [api]);

  useEffect(() => {
    void loadWorkspaces();
    return () => abortRef.current?.abort();
  }, [loadWorkspaces, refreshSignal]);

  const setBusyAction = (id: string, action: WorkspaceBusyAction | null) => {
    if (action === null) {
      if (id in busyActionByIdRef.current) {
        const { [id]: _removed, ...rest } = busyActionByIdRef.current;
        busyActionByIdRef.current = rest;
      }
    } else {
      busyActionByIdRef.current = { ...busyActionByIdRef.current, [id]: action };
    }
    setBusyActionById((prev) => {
      if (action === null) {
        if (!(id in prev)) return prev;
        const { [id]: _removed, ...rest } = prev;
        return rest;
      }
      return { ...prev, [id]: action };
    });
  };

  const handlePause = async (ws: WorkspaceWithStorageMib) => {
    if (busyActionByIdRef.current[ws.workspace_id]) return;
    setBusyAction(ws.workspace_id, "pause");
    try {
      const updated = await api.pausePersistentWorkspace(ws.workspace_id, "dashboard_pause");
      listMutationEpochRef.current += 1;
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      if (!mountedRef.current) return;
      setLoading(false);
      setWorkspaces((prev) =>
        prev.map((item) =>
          item.workspace_id === updated.workspace_id ? { ...item, ...updated } : item,
        ),
      );
      if (updated.state === "PAUSED") {
        toast.success(
          t("WorkspacesView.workspace_put_to_sleep_3ce32b"),
          t("WorkspacesView.your_files_in_workspace_work_3b23ae"),
        );
      } else {
        toast.info(
          t("WorkspacesView.pause_pending_title"),
          t("WorkspacesView.pause_pending_body"),
        );
        void loadWorkspaces();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("unavailable"));
      void loadWorkspaces();
    } finally {
      setBusyAction(ws.workspace_id, null);
      setPauseTarget((prev) => (prev?.workspace_id === ws.workspace_id ? null : prev));
    }
  };

  // AUI-3225: Inspect res.status honestly; never claim completion or date a "successful update".
  const handleSyncSkills = async (ws: WorkspaceWithStorageMib) => {
    if (busyActionByIdRef.current[ws.workspace_id]) return;
    setBusyAction(ws.workspace_id, "sync");
    try {
      const res = await api.syncPersistentWorkspaceSkills(ws.workspace_id);
      const kind = classifySkillsSyncStatus(res.status);
      setSyncReceiptById((prev) => ({
        ...prev,
        [ws.workspace_id]: {
          kind,
          rawStatus: res.status,
          requestedAt: res.synced_at,
        },
      }));
      if (kind === "scheduled_for_running_workspace") {
        toast.success(
          t("WorkspacesView.aifm_sync_scheduled_2aeaa4"),
          t("WorkspacesView.request_recorded_in_durable_0b45d7"),
        );
      } else if (kind === "queued_for_next_start") {
        toast.success(
          t("WorkspacesView.aifm_sync_queued_for_next_st_608f62"),
          t("WorkspacesView.request_recorded_in_durable_e1a7f0"),
        );
      } else {
        toast.success(
          t("WorkspacesView.sync_request_recorded_b8c2e9"),
          t("WorkspacesView.request_recorded_in_durable_481d98", { v0: res.status }),
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("unavailable"));
    } finally {
      setBusyAction(ws.workspace_id, null);
    }
  };

  const errorMessage = loadError ? (loadError.raw ?? t("unavailable")) : null;
  const initialLoadError = !hasLoaded && errorMessage !== null;
  const staleAfterError = hasLoaded && errorMessage !== null;

  const selectedWorkspace = useMemo(
    () =>
      selectedWorkspaceId
        ? (workspaces.find((w) => w.workspace_id === selectedWorkspaceId) ?? null)
        : null,
    [workspaces, selectedWorkspaceId],
  );

  // AUI-3215: Explicitly distinguish a requested workspace ID absent from the loaded list.
  const selectedWorkspaceMissing =
    Boolean(selectedWorkspaceId) && hasLoaded && selectedWorkspace === null;

  useEffect(() => {
    const nowMs = Date.now();
    let nextDelayMs: number | null = null;
    for (const w of workspaces) {
      if (typeof w.expires_at === "number" && Number.isFinite(w.expires_at) && w.expires_at > 0) {
        const delay = w.expires_at * 1000 - nowMs;
        if (delay > 0 && (nextDelayMs === null || delay < nextDelayMs)) {
          nextDelayMs = delay;
        }
      }
    }
    if (nextDelayMs === null || nextDelayMs > 2_147_483_647) return;
    const timer = setTimeout(() => {
      if (mountedRef.current) setExpiryTick((n) => n + 1);
    }, Math.max(10, Math.ceil(nextDelayMs)));
    return () => clearTimeout(timer);
  }, [workspaces]);

  const renderNowMs = Date.now();
  const expirySignature = workspaces
    .map((w) => (isPersistentWorkspaceExpired(w, renderNowMs) ? "1" : "0"))
    .join("");

  const isWorkspaceActive = (w: WorkspaceWithStorageMib): boolean =>
    (w.state === "RUNNING" || w.state === "PROVISIONING") && !isPersistentWorkspaceExpired(w, renderNowMs);
  const isWorkspacePaused = (w: WorkspaceWithStorageMib): boolean =>
    w.state === "PAUSED" && !isPersistentWorkspaceExpired(w, renderNowMs);
  const isWorkspaceOther = (w: WorkspaceWithStorageMib): boolean =>
    isPersistentWorkspaceExpired(w, renderNowMs) || w.state === "STOPPED" || w.state === "KILLED" || w.state === "ERROR";

  const filteredWorkspaces = useMemo(() => {
    const term = search.trim().toLowerCase();
    return workspaces.filter((ws) => {
      if (statusFilter === "active" && !isWorkspaceActive(ws)) return false;
      if (statusFilter === "paused" && !isWorkspacePaused(ws)) return false;
      if (statusFilter === "other" && !isWorkspaceOther(ws)) {
        return false;
      }
      if (!term) return true;
      return `${ws.label} ${ws.owner_display_name} ${ws.state} ${ws.data_workspace_slug ?? ""}`
        .toLowerCase()
        .includes(term);
    });
  }, [workspaces, search, statusFilter, expirySignature]);

  const wsStatusCounts = useMemo(
    () => ({
      all: workspaces.length,
      active: workspaces.filter(isWorkspaceActive).length,
      paused: workspaces.filter(isWorkspacePaused).length,
      other: workspaces.filter(isWorkspaceOther).length,
    }),
    [workspaces, expirySignature],
  );

  // M321 (LEV-09) / M338-AIG-D002: Consume inbound `?inspect=` deep-link and re-arm once cleared.
  const inboundInspectConsumedRef = useRef<string | null>(null);
  useEffect(() => {
    const target = inboundInspect?.trim() ?? "";
    if (!target) {
      inboundInspectConsumedRef.current = null;
      return;
    }
    if (!hasLoaded || inboundInspectConsumedRef.current === target) return;
    const hit = workspaces.find(
      (w) => w.workspace_id === target || w.data_workspace_slug === target || w.label === target,
    );
    if (hit) {
      inboundInspectConsumedRef.current = target;
      setInspectTargetId(hit.workspace_id);
    }
  }, [hasLoaded, inboundInspect, workspaces]);

  const handleBulkAction = async (kind: "sync" | "pause") => {
    if (bulkBusy || selectedWsIds.size === 0) return;
    setBulkBusy(true);
    let ok = 0;
    let failed = 0;
    const processedIds = new Set<string>();
    const pendingPauseIds = new Set<string>();
    const reservedIds: string[] = [];
    const chosen = workspaces.filter((w) => selectedWsIds.has(w.workspace_id));
    const eligible: WorkspaceWithStorageMib[] = [];
    const actionNowMs = Date.now();
    for (const ws of chosen) {
      const expired = isPersistentWorkspaceExpired(ws, actionNowMs);
      if (kind === "sync") {
        if (ws.state === "KILLED" || expired) continue;
      } else if (ws.state !== "RUNNING" || expired) {
        continue;
      }
      if (busyActionByIdRef.current[ws.workspace_id]) continue;
      setBusyAction(ws.workspace_id, kind);
      reservedIds.push(ws.workspace_id);
      eligible.push(ws);
    }
    try {
      for (const ws of eligible) {
        if (kind === "sync") {
          try {
            await api.syncPersistentWorkspaceSkills(ws.workspace_id, "bulk_aifm_sync");
            ok += 1;
            processedIds.add(ws.workspace_id);
          } catch {
            failed += 1;
          }
        } else {
          try {
            const updated = await api.pausePersistentWorkspace(ws.workspace_id, "bulk_pause");
            if (updated.state === "PAUSED") {
              ok += 1;
              processedIds.add(ws.workspace_id);
            } else {
              pendingPauseIds.add(ws.workspace_id);
            }
          } catch {
            failed += 1;
          }
        }
      }
      listMutationEpochRef.current += 1;
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      if (mountedRef.current) setLoading(false);
      const reloaded = await loadWorkspaces();
      if (kind === "pause" && pendingPauseIds.size > 0 && reloaded) {
        for (const id of Array.from(pendingPauseIds)) {
          if (reloaded.find((w) => w.workspace_id === id)?.state === "PAUSED") {
            pendingPauseIds.delete(id);
            ok += 1;
            processedIds.add(id);
          }
        }
      }
      if (mountedRef.current) {
        setSelectedWsIds((prev) => {
          const remaining = new Set<string>();
          for (const id of prev) {
            if (!processedIds.has(id)) remaining.add(id);
          }
          return remaining;
        });
        if (pendingPauseIds.size > 0) {
          toast.info(
            t("WorkspacesView.bulk_pause_pending", {
              ok: String(ok),
              pending: String(pendingPauseIds.size),
              failed: String(failed),
            }),
          );
        } else if (ok === 0 && failed > 0) {
          toast.error(t("m321.gov.bulkDone", { ok: String(ok), failed: String(failed) }));
        } else {
          toast.success(t("m321.gov.bulkDone", { ok: String(ok), failed: String(failed) }));
        }
      }
    } finally {
      for (const id of reservedIds) {
        setBusyAction(id, null);
      }
      if (mountedRef.current) setBulkBusy(false);
    }
  };

  const totalFleetPages = Math.max(1, Math.ceil(filteredWorkspaces.length / WORKSPACES_PAGE_SIZE));
  const safeFleetPage = Math.min(fleetPage, totalFleetPages);
  // AUI-5188: Synchronize stored page when fleet shrinks so Previous/Next operate on the actual visible page.
  useEffect(() => {
    if (fleetPage > totalFleetPages) {
      setFleetPage(totalFleetPages);
    }
  }, [fleetPage, totalFleetPages]);
  // AUI-5191: Transfer focus to the first newly added personal workspace card after "Show more" expands.
  useEffect(() => {
    const targetIdx = pendingFocusOtherIndexRef.current;
    if (targetIdx === null) return;
    const targetEl = otherCardRefs.current[targetIdx];
    if (targetEl) {
      pendingFocusOtherIndexRef.current = null;
      targetEl.focus();
    }
  }, [otherVisibleCount, workspaces.length]);
  const fleetSliceStart = (safeFleetPage - 1) * WORKSPACES_PAGE_SIZE;
  const paginatedFleetWorkspaces = useMemo(
    () => filteredWorkspaces.slice(fleetSliceStart, fleetSliceStart + WORKSPACES_PAGE_SIZE),
    [filteredWorkspaces, fleetSliceStart],
  );

  const handleCreateAndOpenUnleash = useCallback(async () => {
    if (creatingPersonalRef.current) return;
    creatingPersonalRef.current = true;
    setCreatingPersonal(true);
    try {
      const ws = await api.ensurePersonalWorkspace();
      listMutationEpochRef.current += 1;
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      if (!mountedRef.current) return;
      setLoading(false);
      setWorkspaces((prev) =>
        prev.some((item) => item.workspace_id === ws.workspace_id)
          ? prev.map((item) => (item.workspace_id === ws.workspace_id ? { ...item, ...ws } : item))
          : [ws, ...prev],
      );
      setHasLoaded(true);
      onOpenWorkspaceLaunch(ws.workspace_id);
    } catch (err) {
      if (mountedRef.current && !(err instanceof HumanSuperseded)) {
        toast.error(formatControlErrorForLocale(err, locale, t("unavailable")));
        void loadWorkspaces();
      }
    } finally {
      creatingPersonalRef.current = false;
      if (mountedRef.current) setCreatingPersonal(false);
    }
  }, [api, loadWorkspaces, locale, onOpenWorkspaceLaunch, t, toast]);

  const clearSearchFilter = useCallback(() => {
    setSearch("");
    setFleetPage(1);
    updateUrlParam("q", null);
  }, [updateUrlParam]);

  const handleKillConfirm = async () => {
    if (!killTarget || busyActionByIdRef.current[killTarget.workspace_id]) return;
    if (typeof api.killPersistentWorkspace !== "function") {
      toast.error(t("unavailable"));
      setKillTarget(null);
      return;
    }
    const target = killTarget;
    const requestedReason = killReason.trim();
    const requestedRemoveVolume = killRemoveVolume;
    setBusyAction(target.workspace_id, "kill");
    try {
      const resp = await api.killPersistentWorkspace(
        target.workspace_id,
        requestedReason || "dashboard_kill_switch",
        requestedRemoveVolume,
      );
      const volumeNote =
        requestedRemoveVolume && !resp.volume_removed
          ? t("WorkspacesView.volume_retained_by_storage_p_a42e62")
          : "";
      toast.success(
        (t("WorkspacesView.emergency_stop_activated_on_1f20c0", { v0: stripBidiControls(target.label) })) + volumeNote,
      );
      setKillTarget(null);
      setKillReason("");
      setKillRemoveVolume(false);
      await loadWorkspaces();
    } catch (err) {
      if (!(err instanceof HumanSuperseded)) {
        toast.error(err instanceof Error ? err.message : t("unavailable"));
        void loadWorkspaces();
      }
    } finally {
      setBusyAction(target.workspace_id, null);
    }
  };

  const pauseConfirmDialog = (
    <>
      <ConfirmDialog
        open={pauseTarget !== null}
        onClose={() => setPauseTarget(null)}
        onConfirm={() => {
          if (pauseTarget) void handlePause(pauseTarget);
        }}
        loading={pauseTarget !== null && Boolean(busyActionById[pauseTarget.workspace_id])}
        dataTestId="ws-pause-dialog"
        title={
          t("WorkspacesView.put_workspace_to_sleep_8ccdec", { v0: stripBidiControls(pauseTarget?.label ?? "") })
        }
        body={
          pauseTarget
            ? t("WorkspacesView.stops_the_active_workload_fo_061350", { v0: stripBidiControls(pauseTarget.label), v1: stripBidiControls(pauseTarget.owner_display_name) })
            : ""
        }
        confirmLabel={t("WorkspacesView.confirm_sleep_4a6c2d")}
        confirmVariant="primary"
      />
      <ConfirmDialog
        open={killTarget !== null}
        onClose={() => {
          if (killTarget && busyActionById[killTarget.workspace_id] === "kill") return;
          setKillTarget(null);
        }}
        onConfirm={() => void handleKillConfirm()}
        loading={killTarget !== null && busyActionById[killTarget.workspace_id] === "kill"}
        dataTestId="ws-kill-dialog"
        title={
          t("SessionsView.emergency_stop_e5c095", { v0: stripBidiControls(killTarget?.label ?? "") })
        }
        body={
          t("WorkspacesView.immediately_revokes_all_acti_08ac33")
        }
        confirmLabel={t("emergencyStopAction")}
        confirmVariant="danger"
      >
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="ws-kill-reason" className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
              {t("decisionReasonLabel")}
            </label>
            <input
              id="ws-kill-reason"
              type="text"
              maxLength={256}
              disabled={killTarget !== null && busyActionById[killTarget.workspace_id] === "kill"}
              value={killReason}
              onChange={(e) => setKillReason(e.target.value)}
              data-testid="ws-kill-reason-input"
              placeholder={
                t("EphemeralSandboxesPanel.emergency_stop_reason_dd2800")
              }
              className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 text-sm text-[var(--ovpt-text-primary)] disabled:opacity-60"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-[var(--ovpt-text-secondary)] cursor-pointer">
            <input
              type="checkbox"
              disabled={killTarget !== null && busyActionById[killTarget.workspace_id] === "kill"}
              checked={killRemoveVolume}
              onChange={(e) => setKillRemoveVolume(e.target.checked)}
              data-testid="ws-kill-remove-volume"
            />
            {t("WorkspacesView.permanently_delete_the_persi_77cceb")}
          </label>
        </div>
      </ConfirmDialog>
      <InspectionDrawer
        open={inspectTarget !== null}
        onClose={() => setInspectTarget(null)}
        title={
          inspectTarget
            ? stripBidiControls(inspectTarget.label) || inspectTarget.workspace_id
            : t("SessionsView.workspace_details_98002d")
        }
        subtitle={
          inspectTarget ? formatWorkspaceResourcesSummary(inspectTarget.resources, locale) : undefined
        }
        dataTestId="workspace-inspection-drawer"
        summary={
          inspectTarget
            ? (() => {
                const st = stateBadge(
                  inspectTarget.state,
                  locale,
                  inspectTarget.state !== "KILLED" && isPersistentWorkspaceExpired(inspectTarget),
                );
                return {
                  who: stripBidiControls(inspectTarget.owner_display_name),
                  what: `${stripBidiControls(inspectTarget.label) || inspectTarget.workspace_id} · ${inspectTarget.runtime_kind === "kubernetes" ? "Kubernetes" : "Docker"}`,
                  decisionLabel: st.label,
                  decisionTone: st.tone,
                  reason:
                    t("SessionsView.generation_zero_secret_6a64c3", { v0: inspectTarget.generation, v1: formatWorkspaceResourcesSummary(inspectTarget.resources, locale) }),
                  timestampIso: new Date(inspectTarget.updated_at * 1000).toISOString(),
                  primaryRefId: inspectTarget.workspace_id,
                };
              })()
            : { who: "", what: "", decisionLabel: "", decisionTone: "neutral", reason: "" }
        }
        techEntries={
          inspectTarget
            ? [
                {
                  label: t("WorkspacesView.workspace_id_f64c89"),
                  value: inspectTarget.workspace_id,
                },
                ...(inspectTarget.data_workspace_id
                  ? [
                      {
                        label: t("EphemeralSandboxesPanel.data_workspace_id_007cde"),
                        value: inspectTarget.data_workspace_slug
                          ? `${inspectTarget.data_workspace_slug} (${inspectTarget.data_workspace_id})`
                          : inspectTarget.data_workspace_id,
                      },
                    ]
                  : []),
                {
                  label: t("SessionsView.ui_proxy_path_287880"),
                  value: inspectTarget.ui_base_path,
                },
                {
                  label: t("SessionsView.volume_name_7c1a91"),
                  value: inspectTarget.volume_name,
                },
                {
                  label: t("SessionsView.workload_name_4256eb"),
                  value: inspectTarget.workload_name,
                },
                ...(inspectTarget.latest_checkpoint_sha256
                  ? [
                      {
                        label:
                          t("SessionsView.latest_checkpoint_sha_256_e55efe"),
                        value: inspectTarget.latest_checkpoint_sha256,
                      },
                    ]
                  : []),
              ]
            : []
        }
        rawJson={inspectTarget ?? undefined}
      >
        {inspectTarget ? (
          <div className="flex flex-wrap items-center gap-2">
            {(() => {
              const unleashHref = buildSuiteDeepLink(suiteCtx, "unleash", "/", {
                from: "ai-guard",
                ws: inspectTarget.data_workspace_slug ?? inspectTarget.workspace_id,
                return: typeof window !== "undefined" ? window.location.href : undefined,
              });
              return unleashHref ? (
                <a
                  href={unleashHref}
                  data-testid="m321-ws-drawer-open-unleash"
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-[var(--ovpt-volt-deep)] bg-[var(--ovpt-volt)] px-3 text-xs font-semibold text-[var(--ovpt-volt-ink)] hover:bg-[var(--ovpt-volt-hover)]"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("m321.bridge.openUnleashStudio")}</span>
                </a>
              ) : null;
            })()}
          </div>
        ) : null}
      </InspectionDrawer>
    </>
  );

  const notFoundBanner = selectedWorkspaceMissing ? (
    <Card
      className="border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] p-5"
      data-testid="workspace-not-found-banner"
    >
      <div data-testid="workspaces-alert-workspace-not-found" className="flex flex-wrap items-start justify-between gap-4" role="alert">
        <div className="flex items-start gap-3 min-w-0">
          <AlertTriangle
            className="h-5 w-5 shrink-0 text-[var(--ovpt-danger-ink)] mt-0.5"
            aria-hidden="true"
          />
          <div className="space-y-1 min-w-0">
            <h2 className="text-sm font-semibold text-[var(--ovpt-danger-ink)]">
              {t("WorkspacesView.workspace_not_found_e5a6b3")}
            </h2>
            <p className="text-xs text-[var(--ovpt-danger-ink)] leading-relaxed break-words">
              {t("WorkspacesView.the_requested_workspace_is_n_02a520", { v0: stripBidiControls(selectedWorkspaceId ?? "") })}
            </p>
          </div>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={onBackToWorkspaces}
          data-testid="workspace-not-found-back-btn"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {isAdmin
              ? t("WorkspacesView.back_to_workspaces_fleet_4e6c1d")
              : t("WorkspacesView.back_to_my_spaces_3ae8c6")}
          </span>
        </Button>
      </div>
    </Card>
  ) : null;

  const staleBanner = staleAfterError ? (
    <div
      role="alert"
      data-testid="workspaces-stale-banner"
      className="rounded-xl border border-[var(--ovpt-warn-border,var(--ovpt-danger-border))] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-sm text-[var(--ovpt-danger-ink)] flex flex-wrap items-center justify-between gap-3"
    >
      <div className="space-y-0.5 min-w-0">
        <p className="font-semibold">
          {t("WorkspacesView.refresh_failed_displayed_dat_9bc6d8")}
        </p>
        <div className="text-xs">
          {errorMessage}
          {lastLoadedAt ? (
            <>
              {" · "}
              {t("SupervisionView.last_confirmed_read_b70db7")}
              <RelativeTime iso={lastLoadedAt} />
            </>
          ) : null}
        </div>
      </div>
      <Button data-testid="workspaces-btn-retry" variant="secondary" size="sm" onClick={() => void loadWorkspaces()} loading={loading}>
        {t("retry")}
      </Button>
    </div>
  ) : null;

  const initialErrorBanner = initialLoadError ? (
    <div
      role="alert"
      data-testid="workspaces-load-error"
      className="rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-4 text-sm text-[var(--ovpt-danger-ink)] flex flex-wrap items-center justify-between gap-3"
    >
      <div className="space-y-0.5 min-w-0">
        <p className="font-semibold">
          {t("WorkspacesView.unable_to_load_workspaces_8dd3ee")}
        </p>
        <p className="text-xs">{errorMessage}</p>
      </div>
      <Button data-testid="workspaces-btn-retry-2" variant="secondary" size="sm" onClick={() => void loadWorkspaces()} loading={loading}>
        {t("retry")}
      </Button>
    </div>
  ) : null;

  // ── Standard User (Personal Mode) Experience (UX-25 + AUI-3214 personal sessions tab) ──
  if (!isAdmin) {
    // AUI-3215: Never substitute another workspace when a specific selectedWorkspaceId was requested.
    const primaryWs = selectedWorkspaceId
      ? selectedWorkspace
      : (workspaces.find((w) => w.state !== "KILLED" && !isPersistentWorkspaceExpired(w)) ??
          workspaces.find((w) => w.state !== "KILLED") ??
          workspaces[0] ??
          null);
    const otherWorkspaces = selectedWorkspaceId
      ? []
      : workspaces.filter((w) => w.workspace_id !== primaryWs?.workspace_id);
    const visibleOtherWorkspaces = otherWorkspaces.slice(0, otherVisibleCount);
    const showPersonalSessionsTab = personalSessions.hasAnySessionAccess && activeTab === "sessions";
    const showPersonalBlocksTab = activeTab === "blocks";
    const hasOpenableWorkspace = Boolean(
      primaryWs && primaryWs.state !== "KILLED" && !isPersistentWorkspaceExpired(primaryWs),
    );
    const personalIntroText = showPersonalSessionsTab
      ? t("WorkspacesView.launch_inspect_or_send_instr_ffe373")
      : loading && !hasLoaded
        ? t("WorkspacesView.loading_your_personal_worksp_b2c0d6")
        : initialLoadError
          ? t("WorkspacesView.unable_to_read_your_personal_a4b00c")
          : selectedWorkspaceMissing
            ? t("WorkspacesView.the_requested_workspace_is_n_9562dc")
            : hasOpenableWorkspace
              ? t("WorkspacesView.open_your_secure_personal_wo_e59ca7")
              : primaryWs
                ? t("WorkspacesView.inspect_your_personal_worksp_2bf70c")
                : effectiveAifmMode2Enabled === false
                  ? t("WorkspacesView.persistent_unleash_workspace_dfb8d8")
                  : t("WorkspacesView.no_personal_workspace_is_ini_a94bae");

    const renderCreateOpenUnleashButton = () => (
      <Button
        variant="primary"
        size="lg"
        loading={creatingPersonal}
        disabled={creatingPersonal || loading}
        onClick={() => void handleCreateAndOpenUnleash()}
        data-testid="workspace-create-open-unleash-btn"
        className="min-h-11 px-6"
      >
        <ExternalLink className="h-4 w-4" aria-hidden="true" />
        <span>{t("WorkspacesView.open_my_secure_workspace_2b911a")}</span>
      </Button>
    );

    return (
      <div className="w-full space-y-6" data-testid="user-workspaces-view">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            {selectedWorkspaceId && !showPersonalSessionsTab ? (
              <Button data-testid="workspaces-btn-back-to-my-spaces" variant="ghost" size="sm" onClick={onBackToWorkspaces} className="mb-1 -ml-2">
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                <span>{t("WorkspacesView.back_to_my_spaces_3ae8c6")}</span>
              </Button>
            ) : null}
            <h1
              className="text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
              data-view-heading
              tabIndex={-1}
            >
              {showPersonalSessionsTab
                ? t("WorkspacesView.my_ai_sessions_a8b6d8")
                : t("WorkspacesView.my_secure_workspace_d313d3")}
            </h1>
            <p className="text-sm text-[var(--ovpt-text-secondary)]" data-testid="user-workspaces-intro">
              {personalIntroText}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div
              className="inline-flex rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-1 gap-1"
              data-testid="personal-workspaces-tabs"
            >
              <button
                type="button"
                data-testid="personal-tab-workspace"
                aria-pressed={!showPersonalSessionsTab && !showPersonalBlocksTab}
                onClick={() => {
                  setActiveTab("primary");
                  updateUrlParam("tab", null);
                }}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer",
                  !showPersonalSessionsTab && !showPersonalBlocksTab
                    ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                    : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                )}
              >
                <FolderKanban className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("WorkspacesView.secure_workspace_59c38d")}</span>
              </button>
              {personalSessions.hasAnySessionAccess ? (
                <button
                  type="button"
                  data-testid="personal-tab-sessions"
                  data-tour="personal-tab-sessions"
                  aria-pressed={showPersonalSessionsTab}
                  onClick={() => {
                    setActiveTab("sessions");
                    updateUrlParam("tab", "sessions");
                  }}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer",
                    showPersonalSessionsTab
                      ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                      : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                  )}
                >
                  <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("WorkspacesView.my_ai_sessions_a8b6d8")}</span>
                </button>
              ) : null}
              <button
                type="button"
                data-testid="m321-personal-tab-blocks"
                aria-pressed={showPersonalBlocksTab}
                onClick={() => {
                  setActiveTab("blocks");
                  updateUrlParam("tab", "blocks");
                }}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer",
                  showPersonalBlocksTab
                    ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                    : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                )}
              >
                <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("m321.personal.tabBlocks")}</span>
              </button>
            </div>

            {!showPersonalSessionsTab && !showPersonalBlocksTab && (primaryWs || loading) ? (
              <Button data-testid="workspaces-btn-refresh" variant="secondary" size="sm" onClick={() => void loadWorkspaces()} loading={loading}>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("refresh")}</span>
              </Button>
            ) : null}
          </div>
        </div>

        {showPersonalBlocksTab ? (
          <PersonalBlocksPanel api={api} onNotify={(msg) => toast.success(msg)} />
        ) : showPersonalSessionsTab ? (
          <div data-testid="personal-sessions-panel">
            <Suspense fallback={<TableSkeleton data-testid="workspaces-loading" rows={4} />}>
              <LazySessionsView
                api={api}
                context={context}
                capabilities={capabilities}
                principal={principal}
                refreshSignal={refreshSignal}
                autoOpenWizard={personalSessions.canLaunch ? autoOpenWizard : false}
                embedded
                onClearAutoOpenWizard={onClearAutoOpenWizard}
                onSwitchContexts={onSwitchContexts}
                onNavigate={onNavigate}
              />
            </Suspense>
          </div>
        ) : (
          <>
            {!selectedWorkspaceId ? (
              <div
                data-testid="personal-welcome-banner"
                className="rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-5 py-4 flex items-start gap-3.5"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--ovpt-volt)] text-[var(--ovpt-volt-ink)] border border-[var(--ovpt-volt-deep)] mt-0.5">
                  <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                </span>
                <p className="text-sm leading-relaxed text-[var(--ovpt-text-secondary)]">
                  {t("WorkspacesView.ai_guard_mediates_your_unlea_605263")}
                </p>
              </div>
            ) : null}
            {initialErrorBanner}
            {staleBanner}
            {notFoundBanner}

            {loading && !hasLoaded ? (
              <TableSkeleton data-testid="workspaces-loading-2" rows={2} />
            ) : initialLoadError || selectedWorkspaceMissing ? null : primaryWs ? (
              (() => {
                const primaryBusyAction = busyActionById[primaryWs.workspace_id];
                const primaryBusy = Boolean(primaryBusyAction);
                const openInfo = describeOpenAction(primaryWs, {
                  isAdmin: false,
                  canStart,
                  busyAction: primaryBusyAction,
                  locale,
                  variant: "personal",
                });
                const badge = stateBadge(primaryWs.state, locale, openInfo.expired);
                const skillsInfo = describeSkillsReceipt(
                  syncReceiptById[primaryWs.workspace_id],
                  locale,
                );
                return (
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                    <Card
                      className="lg:col-span-8 overflow-hidden border-[var(--ovpt-border-control)] shadow-[var(--ovpt-shadow-lg)]"
                      data-testid="user-workspace-hero"
                      data-tour="personal-atelier-card"
                    >
                      <div className="h-1.5 w-full bg-[var(--ovpt-volt)]" aria-hidden="true" />
                      <div className="p-6 sm:p-8 space-y-6">
                        <div className="flex flex-wrap items-start justify-between gap-4">
                          <div className="space-y-2 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge data-testid="workspaces-badge" tone={badge.tone} dot={badge.dot} pulse={badge.pulse}>
                                {badge.label}
                              </Badge>
                              <Badge
                                tone={skillsInfo.badgeTone}
                                data-testid="workspace-skills-status-badge"
                              >
                                <Sparkles className="h-3 w-3" aria-hidden="true" />
                                <span>{skillsInfo.badgeLabel}</span>
                              </Badge>
                            </div>
                            <h2 className="text-xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] break-words">
                              {stripBidiControls(
                                primaryWs.label ||
                                  (t("WorkspacesView.personal_unleash_space_7281b8")),
                              )}
                            </h2>
                            <div className="text-xs text-[var(--ovpt-text-secondary)]">
                              {t("WorkspacesView.last_active_cbdcf9")}
                              <RelativeTime
                                iso={new Date(primaryWs.last_active_at * 1000).toISOString()}
                              />
                            </div>
                          </div>
                        </div>

                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-4 flex items-start gap-3">
                            <HardDrive
                              className="h-5 w-5 text-[var(--ovpt-accent)] shrink-0 mt-0.5"
                              aria-hidden="true"
                            />
                            <div>
                              <p className="text-xs font-semibold text-[var(--ovpt-text-primary)]">
                                {t("WorkspacesView.persistent_storage_960c0b")}
                              </p>
                              <p className="mt-0.5 text-sm font-medium text-[var(--ovpt-text-primary)] tabular-nums">
                                {formatUsedBytes(primaryWs.storage_bytes_used, locale)} /{" "}
                                {formatPvcCapacity(primaryWs, locale)}
                              </p>
                              <p className="mt-0.5 text-xs text-[var(--ovpt-text-secondary)]">
                                {t("WorkspacesView.preserved_across_restarts_9c9cc6")}
                              </p>
                            </div>
                          </div>

                          <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-4 flex items-start gap-3">
                            <FolderKanban
                              className="h-5 w-5 text-[var(--ovpt-accent)] shrink-0 mt-0.5"
                              aria-hidden="true"
                            />
                            <div>
                              <p className="text-xs font-semibold text-[var(--ovpt-text-primary)]">
                                {t("WorkspacesView.working_folder_ffa921")}
                              </p>
                              <p className="mt-0.5 text-sm font-mono text-[var(--ovpt-text-primary)]">
                                /workspace/work
                              </p>
                              <p className="mt-0.5 text-xs text-[var(--ovpt-text-secondary)]">
                                {t("WorkspacesView.automatically_mounted_218443")}
                              </p>
                            </div>
                          </div>
                        </div>

                        {openInfo.expired ? (
                          <div
                            role="status"
                            data-testid="workspace-expired-notice"
                            className="rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs text-[var(--ovpt-danger-ink)]"
                          >
                            {openInfo.disabledReason}
                          </div>
                        ) : null}

                        {primaryBusyAction ? (
                          <p
                            role="status"
                            aria-live="polite"
                            data-testid="workspace-busy-notice"
                            className="text-xs font-medium text-[var(--ovpt-text-secondary)]"
                          >
                            {busyActionNotice(primaryBusyAction, locale)}
                          </p>
                        ) : null}

                        <div className="flex flex-wrap items-center gap-3 pt-1">
                          <Button
                            variant="primary"
                            size="lg"
                            disabled={openInfo.disabled}
                            title={openInfo.disabledReason ?? undefined}
                            aria-label={openInfo.ariaLabel}
                            onClick={() => onOpenWorkspaceLaunch(primaryWs.workspace_id)}
                            data-testid="workspace-open-unleash-btn"
                            className="min-h-11 px-6"
                          >
                            <ExternalLink className="h-4 w-4" aria-hidden="true" />
                            <span>{openInfo.label}</span>
                          </Button>
                          {!hasOpenableWorkspace && effectiveAifmMode2Enabled !== false
                            ? renderCreateOpenUnleashButton()
                            : null}

                          {primaryWs.state === "RUNNING" && !openInfo.expired && canPause ? (
                            <Button
                              variant="secondary"
                              size="lg"
                              loading={primaryBusyAction === "pause"}
                              disabled={primaryBusy}
                              onClick={() => setPauseTarget(primaryWs)}
                              data-testid="workspace-pause-btn"
                            >
                              <Pause className="h-4 w-4" aria-hidden="true" />
                              <span>{t("WorkspacesView.put_to_sleep_329a62")}</span>
                            </Button>
                          ) : null}

                          {!selectedWorkspaceId ? (
                            <Button data-testid="workspaces-btn-view-details"
                              variant="ghost"
                              size="sm"
                              onClick={() => onOpenWorkspaceDetail(primaryWs.workspace_id)}
                            >
                              {t("WorkspacesView.view_details_a5cfb0")}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    </Card>

                    <Card className="lg:col-span-4 p-6 space-y-4">
                      <div className="flex items-center gap-2.5">
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--ovpt-volt)] text-[var(--ovpt-volt-ink)] border border-[var(--ovpt-volt-deep)]">
                          <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                        </span>
                        <h2 className="text-sm font-semibold text-[var(--ovpt-text-primary)]">
                          {t("WorkspacesView.active_isolation_guarantees_185582")}
                        </h2>
                      </div>
                      <ul className="space-y-3 text-xs text-[var(--ovpt-text-secondary)]">
                        <li className="flex items-start gap-2.5">
                          <HardDrive className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                          <span>
                            {t("WorkspacesView.dedicated_persistent_volume_6f4a2b")}
                          </span>
                        </li>
                        <li className="flex items-start gap-2.5">
                          <Lock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                          <span>
                            {t("WorkspacesView.zero_llm_secrets_inside_the_ec7d22")}
                          </span>
                        </li>
                        <li className="flex items-start gap-2.5">
                          <GlobeLock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                          <span>
                            {t("WorkspacesView.outbound_network_denied_by_d_087bc9")}
                          </span>
                        </li>
                        <li className="flex items-start gap-2.5">
                          <FileCheck2 className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                          <span>
                            {t("WorkspacesView.protected_by_single_use_acce_0d9730")}
                          </span>
                        </li>
                      </ul>
                    </Card>
                  </div>
                );
              })()
            ) : effectiveAifmMode2Enabled === false ? (
              <Card
                className="w-full overflow-hidden border-[var(--ovpt-border-control)] shadow-[var(--ovpt-shadow-lg)]"
                data-testid="workspace-service-unavailable"
              >
                <div className="h-1.5 w-full bg-[var(--ovpt-border-control)]" aria-hidden="true" />
                <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-[var(--ovpt-border)]">
                  <div className="lg:col-span-7 p-6 sm:p-8 flex flex-col justify-between gap-5">
                    <div className="flex items-start gap-4">
                      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[var(--ovpt-surface-elevated)] border border-[var(--ovpt-border)] text-[var(--ovpt-text-secondary)]">
                        <Info className="h-5 w-5" aria-hidden="true" />
                      </div>
                      <div className="min-w-0 space-y-1.5">
                        <h2 className="text-lg font-semibold text-[var(--ovpt-text-primary)]">
                          {t("WorkspacesView.unleash_workspaces_service_u_78c57d")}
                        </h2>
                        <p className="text-xs font-medium text-[var(--ovpt-text-secondary)]">
                          {t("WorkspacesView.persistent_workspaces_disabl_164247")}
                        </p>
                        <p className="pt-1 text-sm text-[var(--ovpt-text-secondary)] leading-relaxed">
                          {t("WorkspacesView.this_installation_does_not_e_265c39")}
                        </p>
                      </div>
                    </div>
                    {personalSessions.hasAnySessionAccess ? (
                      <div className="flex flex-wrap items-center gap-3">
                        <Button data-testid="workspaces-btn-open-my-ai-sessions"
                          variant="primary"
                          size="md"
                          onClick={() => {
                            setActiveTab("sessions");
                            updateUrlParam("tab", "sessions");
                          }}
                        >
                          <Terminal className="h-4 w-4" aria-hidden="true" />
                          <span>{t("WorkspacesView.open_my_ai_sessions_f07ef1")}</span>
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  <div className="lg:col-span-5 bg-[var(--ovpt-surface-elevated)] p-6 sm:p-8 space-y-3 text-xs text-[var(--ovpt-text-secondary)]">
                    <h3 className="text-sm font-semibold text-[var(--ovpt-text-primary)]">
                      {t("WorkspacesView.what_can_you_do_next_1be626")}
                    </h3>
                    <p className="leading-relaxed">
                      {t("WorkspacesView.ask_your_administrator_to_en_a15ac4")}
                    </p>
                  </div>
                </div>
              </Card>
            ) : (
              <Card
                className="w-full overflow-hidden border-[var(--ovpt-border-control)] shadow-[var(--ovpt-shadow-lg)]"
                data-testid="user-workspace-empty"
                data-tour="personal-atelier-card"
              >
                <div className="h-1.5 w-full bg-[var(--ovpt-volt)]" aria-hidden="true" />
                <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-[var(--ovpt-border)]">
                  <div className="lg:col-span-7 p-6 sm:p-8 flex flex-col justify-between gap-6">
                    <div className="space-y-4">
                      <div className="flex items-start gap-4">
                        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[var(--ovpt-volt)] text-[var(--ovpt-volt-ink)] border border-[var(--ovpt-volt-deep)]">
                          <FolderKanban className="h-5 w-5" aria-hidden="true" />
                        </div>
                        <div className="min-w-0 space-y-1">
                          <h2 className="text-lg font-semibold text-[var(--ovpt-text-primary)]">
                            {effectiveAifmMode2Enabled === undefined
                              ? t("WorkspacesView.initialize_your_secure_perso_05b410")
                              : t("WorkspacesView.prepare_your_secure_personal_13df02")}
                          </h2>
                          <p className="text-xs font-medium text-[var(--ovpt-text-secondary)]">
                            {effectiveAifmMode2Enabled === undefined
                              ? t("WorkspacesView.on_demand_initialization_pro_dc4e29")
                              : t("WorkspacesView.ready_in_one_click_preserved_233143")}
                          </p>
                        </div>
                      </div>
                      <p className="text-sm text-[var(--ovpt-text-secondary)] leading-relaxed max-w-2xl">
                        {effectiveAifmMode2Enabled === undefined
                          ? t("WorkspacesView.no_workspace_is_attached_to_1af308")
                          : t("WorkspacesView.open_your_personal_workspace_19a376")}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                      {renderCreateOpenUnleashButton()}
                      <Button data-testid="workspaces-btn-refresh-2"
                        variant="secondary"
                        size="lg"
                        disabled={creatingPersonal}
                        loading={loading}
                        onClick={() => void loadWorkspaces()}
                        className="min-h-11"
                      >
                        <RefreshCw className="h-4 w-4" aria-hidden="true" />
                        <span>{t("refresh")}</span>
                      </Button>
                    </div>
                  </div>

                  <div className="lg:col-span-5 bg-[var(--ovpt-surface-elevated)] p-6 sm:p-8 space-y-4">
                    <h3 className="text-sm font-semibold text-[var(--ovpt-text-primary)]">
                      {t("WorkspacesView.what_this_workspace_guarante_b083ba")}
                    </h3>
                    <ul className="space-y-3 text-xs text-[var(--ovpt-text-secondary)]">
                      <li className="flex items-start gap-2.5">
                        <HardDrive className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                        <span>
                          <strong className="text-[var(--ovpt-text-primary)]">
                            {t("WorkspacesView.files_preserved_1782a1")}
                          </strong>
                          {" — "}
                          {t("WorkspacesView.your_documents_and_drafts_ar_b68ec3")}
                        </span>
                      </li>
                      <li className="flex items-start gap-2.5">
                        <GlobeLock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                        <span>
                          <strong className="text-[var(--ovpt-text-primary)]">
                            {t("WorkspacesView.controlled_access_154225")}
                          </strong>
                          {" — "}
                          {t("WorkspacesView.your_work_stays_confined_to_de3a11")}
                        </span>
                      </li>
                      <li className="flex items-start gap-2.5">
                        <Lock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                        <span>
                          <strong className="text-[var(--ovpt-text-primary)]">
                            {t("WorkspacesView.organization_approved_models_3515dd")}
                          </strong>
                          {" — "}
                          {t("WorkspacesView.you_exclusively_use_approved_0ba50f")}
                        </span>
                      </li>
                    </ul>
                  </div>
                </div>
              </Card>
            )}

            {!selectedWorkspaceId && visibleOtherWorkspaces.length > 0 ? (
              <div className="space-y-3" data-testid="personal-other-workspaces">
                <h2 className="text-sm font-semibold text-[var(--ovpt-text-secondary)]">
                  {t("WorkspacesView.other_personal_spaces_459dd9", { v0: otherWorkspaces.length })}
                </h2>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {visibleOtherWorkspaces.map((ws, idx) => {
                    const wsBusyAction = busyActionById[ws.workspace_id];
                    const openInfo = describeOpenAction(ws, {
                      isAdmin: false,
                      canStart,
                      busyAction: wsBusyAction,
                      locale,
                      variant: "compact",
                    });
                    const st = stateBadge(ws.state, locale, openInfo.expired);
                    const safeLabel = stripBidiControls(ws.label) || ws.workspace_id;
                    return (
                      <div
                        key={ws.workspace_id}
                        ref={(el) => {
                          otherCardRefs.current[idx] = el;
                        }}
                        tabIndex={-1}
                        data-testid={`personal-other-card-${idx}`}
                        className="rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ovpt-focus)]"
                      >
                        <Card className="p-4 flex flex-col justify-between gap-3 h-full">
                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span
                                className="font-semibold text-sm text-[var(--ovpt-text-primary)] truncate"
                                title={safeLabel}
                              >
                                {safeLabel}
                              </span>
                              <Badge data-testid={`workspaces-badge-item-${idx}`} tone={st.tone} dot={st.dot} pulse={st.pulse}>
                                {st.label}
                              </Badge>
                            </div>
                            <p className="text-xs text-[var(--ovpt-text-secondary)]">
                              {formatPvcCapacity(ws, locale)} · /workspace/work
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <Button data-testid={`workspaces-btn-on-open-workspace-launch-item-${idx}`}
                              variant="primary"
                              size="sm"
                              disabled={openInfo.disabled}
                              title={openInfo.disabledReason ?? undefined}
                              aria-label={openInfo.ariaLabel}
                              onClick={() => onOpenWorkspaceLaunch(ws.workspace_id)}
                            >
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{openInfo.label}</span>
                            </Button>
                            <Button data-testid={`workspaces-btn-details-item-${idx}`}
                              variant="ghost"
                              size="sm"
                              aria-label={
                                t("WorkspacesView.details_6f958c", { v0: safeLabel })
                              }
                              onClick={() => onOpenWorkspaceDetail(ws.workspace_id)}
                            >
                              {t("detailsColumn")}
                            </Button>
                          </div>
                        </Card>
                      </div>
                    );
                  })}
                </div>
                <p
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                  data-testid="personal-other-status"
                  className={cn(
                    "text-center text-xs text-[var(--ovpt-text-secondary)] tabular-nums",
                    !otherLoadMoreActivated && "sr-only",
                  )}
                >
                  {otherLoadMoreActivated
                    ? t(
                        otherWorkspaces.length === 1
                          ? "WorkspacesView.otherShowingSingular"
                          : "WorkspacesView.otherShowing",
                        {
                          v0: visibleOtherWorkspaces.length.toLocaleString(
                            getLocaleDefinition(locale).intlTag,
                          ),
                          v1: otherWorkspaces.length.toLocaleString(
                            getLocaleDefinition(locale).intlTag,
                          ),
                        },
                      )
                    : ""}
                </p>
                {otherWorkspaces.length > visibleOtherWorkspaces.length ? (
                  <div className="flex justify-center pt-1">
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="personal-other-load-more"
                      onClick={() => {
                        pendingFocusOtherIndexRef.current = visibleOtherWorkspaces.length;
                        setOtherLoadMoreActivated(true);
                        setOtherVisibleCount((n) => n + PERSONAL_OTHER_WORKSPACES_PAGE_SIZE);
                      }}
                    >
                      {(() => {
                        const remaining = otherWorkspaces.length - visibleOtherWorkspaces.length;
                        return t("WorkspacesView.showMoreRemaining", {
                          v0: formatCount(remaining, locale, {
                            fr: ["restant", "restants"],
                            en: ["remaining", "remaining"],
                          }),
                        });
                      })()}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
        {pauseConfirmDialog}
      </div>
    );
  }

  // ── Admin / Auditor Experience: Tenant Workspaces Fleet + Secondary Tab for SessionsView ──
  const adminTab = activeTab === "sessions" ? "sessions" : "fleet";

  return (
    <div className="space-y-6" data-testid="admin-workspaces-view">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          {selectedWorkspaceId ? (
            <Button data-testid="workspaces-btn-back-to-workspaces-fleet" variant="ghost" size="sm" onClick={onBackToWorkspaces} className="mb-1 -ml-2">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>
                {t("WorkspacesView.back_to_workspaces_fleet_4e6c1d")}
              </span>
            </Button>
          ) : null}
          <h1
            className="text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
            data-view-heading
            tabIndex={-1}
          >
            {t("WorkspacesView.unleash_workspaces_sessions_8d373a")}
          </h1>
          <p className="text-sm text-[var(--ovpt-text-secondary)]">
            {t("WorkspacesView.supervise_persistent_organiz_847d20")}
          </p>
        </div>

        <div className="inline-flex rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-1 gap-1">
          <button
            type="button"
            data-testid="workspaces-tab-fleet"
            aria-pressed={adminTab === "fleet"}
            onClick={() => {
              setActiveTab("primary");
              updateUrlParam("tab", null);
            }}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer",
              adminTab === "fleet"
                ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
            )}
          >
            <FolderKanban className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("navSessions")}</span>
            <Badge data-testid="workspaces-badge-2" tone="neutral">{workspaces.length}</Badge>
          </button>
          <button
            type="button"
            data-testid="workspaces-tab-sessions"
            aria-pressed={adminTab === "sessions"}
            onClick={() => {
              setActiveTab("sessions");
              updateUrlParam("tab", "sessions");
            }}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer",
              adminTab === "sessions"
                ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
            )}
          >
            <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("WorkspacesView.cli_sessions_sandboxes_b0503e")}</span>
          </button>
        </div>
      </div>

      {adminTab === "sessions" ? (
        <Suspense fallback={<TableSkeleton data-testid="workspaces-loading-3" rows={4} />}>
          <LazySessionsView
            api={api}
            context={context}
            capabilities={capabilities}
            principal={principal}
            refreshSignal={refreshSignal}
            autoOpenWizard={autoOpenWizard}
            embedded
            onClearAutoOpenWizard={onClearAutoOpenWizard}
            onSwitchContexts={onSwitchContexts}
            onNavigate={onNavigate}
          />
        </Suspense>
      ) : (
        <div className="space-y-4">
          {notFoundBanner}

          {selectedWorkspace ? (
            (() => {
              const detailBusyAction = busyActionById[selectedWorkspace.workspace_id];
              const detailBusy = Boolean(detailBusyAction);
              const detailOpen = describeOpenAction(selectedWorkspace, {
                isAdmin: true,
                canStart,
                busyAction: detailBusyAction,
                locale,
                variant: "detail",
              });
              const detailBadge = stateBadge(selectedWorkspace.state, locale, detailOpen.expired);
              const detailReceipt = syncReceiptById[selectedWorkspace.workspace_id];
              const detailSkills = describeSkillsReceipt(detailReceipt, locale);
              const safeDetailName =
                stripBidiControls(selectedWorkspace.label) || selectedWorkspace.workspace_id;
              return (
                <Card className="p-6 space-y-5" data-testid="workspace-detail-card">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-lg font-semibold text-[var(--ovpt-text-primary)]">
                          {safeDetailName}
                        </h2>
                        <Badge data-testid="workspaces-badge-3"
                          tone={detailBadge.tone}
                          dot={detailBadge.dot}
                          pulse={detailBadge.pulse}
                        >
                          {detailBadge.label}
                        </Badge>
                      </div>
                      <p className="text-xs text-[var(--ovpt-text-secondary)]">
                        {t("WorkspacesView.owner_c4c929")}
                        <span className="font-medium text-[var(--ovpt-text-primary)]">
                          {stripBidiControls(selectedWorkspace.owner_display_name)}
                        </span>
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={detailOpen.disabled}
                        title={detailOpen.disabledReason ?? undefined}
                        aria-label={detailOpen.ariaLabel}
                        data-testid="workspace-detail-open-btn"
                        onClick={() => onOpenWorkspaceLaunch(selectedWorkspace.workspace_id)}
                      >
                        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{detailOpen.label}</span>
                      </Button>
                      {canSyncSkills && selectedWorkspace.state !== "KILLED" && !detailOpen.expired ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={detailBusyAction === "sync"}
                          disabled={detailBusy}
                          aria-label={
                            t("WorkspacesView.sync_aifm_skills_4bd2d4", { v0: safeDetailName })
                          }
                          onClick={() => void handleSyncSkills(selectedWorkspace)}
                          data-testid="workspace-sync-skills-btn"
                        >
                          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>
                            {t("WorkspacesView.sync_aifm_skills_9bc2f1")}
                          </span>
                        </Button>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`${t("inspect")} — ${safeDetailName}`}
                        onClick={() => setInspectTarget(selectedWorkspace)}
                        data-testid="workspace-detail-inspect-btn"
                      >
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("inspect")}</span>
                      </Button>
                      {selectedWorkspace.state === "RUNNING" && !detailOpen.expired && canPause ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={detailBusyAction === "pause"}
                          disabled={detailBusy}
                          aria-label={
                            t("WorkspacesView.pause_70fe9d", { v0: safeDetailName })
                          }
                          onClick={() => setPauseTarget(selectedWorkspace)}
                          data-testid="workspace-detail-pause-btn"
                        >
                          <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t("SessionsView.pause_a0790f")}</span>
                        </Button>
                      ) : null}
                      {selectedWorkspace.state !== "KILLED" && canPause ? (
                        <Button
                          variant="danger"
                          size="sm"
                          loading={detailBusyAction === "kill"}
                          disabled={detailBusy}
                          aria-label={`${t("emergencyStopAction")} — ${safeDetailName}`}
                          onClick={() => {
                            setKillReason("");
                            setKillRemoveVolume(false);
                            setKillTarget(selectedWorkspace);
                          }}
                          data-testid="workspace-detail-kill-btn"
                        >
                          <OctagonX className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t("emergencyStopAction")}</span>
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {detailOpen.blockedByReadOnlyAdmin ? (
                    <div
                      role="note"
                      data-testid="workspace-wake-role-notice"
                      className="rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-4 py-3 text-xs text-[var(--ovpt-text-secondary)] flex items-start gap-2.5"
                    >
                      <Info className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-accent)]" aria-hidden="true" />
                      <span>
                        {t("WorkspacesView.read_only_administration_con_8d88ee")}
                      </span>
                    </div>
                  ) : null}

                  {detailBusyAction ? (
                    <p
                      role="status"
                      aria-live="polite"
                      data-testid="workspace-detail-busy-notice"
                      className="text-xs font-medium text-[var(--ovpt-text-secondary)]"
                    >
                      {busyActionNotice(detailBusyAction, locale)}
                    </p>
                  ) : null}

                  <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3 text-xs">
                    <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
                      <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                        {t("WorkspacesView.persistent_storage_pvc_8990fc")}
                      </dt>
                      <dd className="mt-1 text-sm font-semibold text-[var(--ovpt-text-primary)] tabular-nums">
                        {formatUsedBytes(selectedWorkspace.storage_bytes_used, locale)} /{" "}
                        {formatPvcCapacity(selectedWorkspace, locale)}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
                      <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                        {t("WorkspacesView.working_folder_ffa921")}
                      </dt>
                      <dd className="mt-1 text-sm font-mono text-[var(--ovpt-text-primary)]">
                        /workspace/work
                      </dd>
                    </div>
                    <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
                      <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                        {t("WorkspacesView.aifm_skills_109ac1")}
                      </dt>
                      <dd
                        data-testid="workspace-detail-skills-status"
                        className="mt-1 text-sm font-medium text-[var(--ovpt-text-primary)] flex flex-wrap items-center gap-1.5"
                      >
                        <span>{detailSkills.detailLabel}</span>
                        {detailReceipt ? <RelativeTime iso={detailReceipt.requestedAt} /> : null}
                      </dd>
                    </div>
                  </dl>
                </Card>
              );
            })()
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3 flex-1 min-w-[220px]">
              <div className="relative flex-1 min-w-[220px] max-w-md">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--ink-muted)]"
                  aria-hidden="true"
                />
                <input
                  id="workspaces-search-input"
                  type="search"
                  data-testid="workspaces-search-input"
                  value={search}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSearch(next);
                    setFleetPage(1);
                    updateUrlParam("q", next.trim() || null);
                  }}
                  placeholder={
                    t("WorkspacesView.filter_by_name_or_owner_d09521")
                  }
                  aria-label={t("WorkspacesView.filter_workspaces_02260e")}
                  className="h-9 min-h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] pl-9 pr-3 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
                />
              </div>
              {search.trim() && hasLoaded ? (
                <span
                  className="text-xs text-[var(--ovpt-text-secondary)] tabular-nums"
                  data-testid="workspaces-filter-count"
                >
                  {t("WorkspacesView.msg_3236d5", { v0: formatNumberForLocale(filteredWorkspaces.length, locale), v1: formatCount(workspaces.length, locale, {
                        fr: ["espace", "espaces"],
                        en: ["workspace", "workspaces"],
                      }) })}
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {onOpenProvisionWizard ? (
                <Button
                  variant="accent"
                  size="sm"
                  data-testid="m321-workspaces-provision-btn"
                  onClick={onOpenProvisionWizard}
                >
                  <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("m321.lev18.provisionButton")}</span>
                </Button>
              ) : null}
              <Button data-testid="workspaces-btn-refresh-3"
                variant="secondary"
                size="sm"
                onClick={() => void loadWorkspaces()}
                loading={loading}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("refresh")}</span>
              </Button>
            </div>
          </div>

          {/* M321 (LEV-09): Status filter pills + bulk actions */}
          <div className="flex flex-wrap items-center justify-between gap-2" data-testid="m321-ws-status-filters">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: "all", label: t("m321.gov.filterAll", { count: String(wsStatusCounts.all) }) },
                  { id: "active", label: t("m321.gov.filterActive", { count: String(wsStatusCounts.active) }) },
                  { id: "paused", label: t("m321.gov.filterPaused", { count: String(wsStatusCounts.paused) }) },
                  { id: "other", label: t("m321.gov.filterOther", { count: String(wsStatusCounts.other) }) },
                ] as const
              ).map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  aria-pressed={statusFilter === pill.id}
                  data-testid={`m321-ws-filter-${pill.id}`}
                  onClick={() => {
                    setStatusFilter(pill.id);
                    setFleetPage(1);
                  }}
                  className={cn(
                    "min-h-[34px] rounded-full border px-3 text-xs font-medium cursor-pointer transition-colors",
                    statusFilter === pill.id
                      ? "border-transparent bg-[var(--primary)] text-[var(--primary-ink)]"
                      : "border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)]",
                  )}
                >
                  {pill.label}
                </button>
              ))}
            </div>
            {selectedWsIds.size > 0 ? (
              <div className="flex flex-wrap items-center gap-2" data-testid="m321-ws-bulk-bar">
                {canSyncSkills ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={bulkBusy}
                    data-testid="m321-ws-bulk-sync"
                    onClick={() => void handleBulkAction("sync")}
                  >
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("m321.gov.bulkSyncAifm", { count: String(selectedWsIds.size) })}</span>
                  </Button>
                ) : null}
                {canPause ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={bulkBusy}
                    data-testid="m321-ws-bulk-pause"
                    onClick={() => void handleBulkAction("pause")}
                  >
                    <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("m321.gov.bulkPause", { count: String(selectedWsIds.size) })}</span>
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>

          {initialErrorBanner}
          {staleBanner}

          {loading && !hasLoaded ? (
            <TableSkeleton data-testid="workspaces-loading-4" rows={3} />
          ) : initialLoadError ? null : workspaces.length === 0 ? (
            effectiveAifmMode2Enabled === false ? (
              <div data-testid="workspace-service-unavailable">
                <EmptyState data-testid="workspaces-empty-unleash-workspaces"
                  icon={<Info className="h-6 w-6" aria-hidden="true" />}
                  title={
                    t("WorkspacesView.unleash_workspaces_service_u_78c57d")
                  }
                  description={
                    t("WorkspacesView.persistent_workspaces_are_no_e0f607")
                  }
                  action={
                    <Button data-testid="workspaces-btn-view-cli-sessions"
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setActiveTab("sessions");
                        updateUrlParam("tab", "sessions");
                      }}
                    >
                      <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {t("WorkspacesView.view_cli_sessions_sandboxes_0442c3")}
                      </span>
                    </Button>
                  }
                />
              </div>
            ) : (
              <div data-testid="admin-workspaces-empty">
                <EmptyState data-testid="workspaces-empty-no-unleash-workspaces"
                  icon={<FolderKanban className="h-6 w-6" aria-hidden="true" />}
                  title={
                    effectiveAifmMode2Enabled === undefined
                      ? t("WorkspacesView.no_unleash_workspaces_return_48ff9d")
                      : t("WorkspacesView.no_unleash_workspaces_provis_3dcc1c")
                  }
                  description={
                    effectiveAifmMode2Enabled === undefined
                      ? t("WorkspacesView.the_returned_list_is_empty_a_a2599a")
                      : t("WorkspacesView.persistent_unleash_workspace_c11cdd")
                  }
                  action={
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      {onNavigate ? (
                        <Button
                          variant="primary"
                          size="sm"
                          data-testid="admin-workspaces-empty-policies-btn"
                          onClick={() => onNavigate("policies")}
                        >
                          <span>
                            {t("WorkspacesView.configure_workspace_policy_9d5691")}
                          </span>
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={loading}
                        data-testid="admin-workspaces-empty-refresh-btn"
                        onClick={() => void loadWorkspaces()}
                      >
                        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("refresh")}</span>
                      </Button>
                    </div>
                  }
                />
              </div>
            )
          ) : filteredWorkspaces.length === 0 ? (
            <div data-testid="workspaces-filter-empty">
              <EmptyState data-testid="workspaces-empty-no-workspace-matches"
                icon={<Search className="h-6 w-6" aria-hidden="true" />}
                title={
                  t("WorkspacesView.no_workspace_matches_54dd4a", { v0: stripBidiControls(search.trim()) })
                }
                description={
                  t("WorkspacesView.0_matches_out_of_total_in_th_b91755", { v0: formatCount(workspaces.length, locale, {
                        fr: ["espace", "espaces"],
                        en: ["workspace", "workspaces"],
                      }) })
                }
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={clearSearchFilter}
                    data-testid="workspaces-clear-filter-btn"
                  >
                    {t("EgressPolicyWizardModal.clear_filter_01e678")}
                  </Button>
                }
              />
            </div>
          ) : (
            <Card className="overflow-hidden">
              <div
                className="ag-table-wrap"
                tabIndex={0}
                role="region"
                aria-label={
                  t("WorkspacesView.unleash_workspaces_fleet_58c3ca")
                }
              >
                <table className="ag-table ag-table-stack">
                  <thead>
                    <tr>
                      <th>{t("PoliciesAdminView.space_aeb02f")}</th>
                      <th>{t("ownerColumn")}</th>
                      <th>{t("status")}</th>
                      <th>{t("WorkspacesView.pvc_volume_518a10")}</th>
                      <th className="text-right">{t("actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {paginatedFleetWorkspaces.map((ws) => {
                      const rowBusyAction = busyActionById[ws.workspace_id];
                      const busy = Boolean(rowBusyAction);
                      const openInfo = describeOpenAction(ws, {
                        isAdmin: true,
                        canStart,
                        busyAction: rowBusyAction,
                        locale,
                        variant: "compact",
                      });
                      const st = stateBadge(ws.state, locale, openInfo.expired);
                      const safeLabel = stripBidiControls(ws.label) || ws.workspace_id;
                      return (
                        <tr key={ws.workspace_id}>
                          <th
                            scope="row"
                            data-label={t("PoliciesAdminView.space_aeb02f")}
                            className="font-normal text-left"
                          >
                            <div className="flex items-start gap-2.5">
                              <input
                                type="checkbox"
                                checked={selectedWsIds.has(ws.workspace_id)}
                                onChange={() =>
                                  setSelectedWsIds((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(ws.workspace_id)) next.delete(ws.workspace_id);
                                    else next.add(ws.workspace_id);
                                    return next;
                                  })
                                }
                                aria-label={safeLabel}
                                data-testid={`m321-ws-select-${ws.workspace_id}`}
                                className="mt-1 h-4 w-4 rounded"
                              />
                              <div>
                                <button data-testid={`workspaces-btn-button-item-${ws.workspace_id}`}
                                  type="button"
                                  onClick={() => onOpenWorkspaceDetail(ws.workspace_id)}
                                  className="font-semibold text-[var(--ovpt-text-primary)] hover:text-[var(--ovpt-accent)] text-left cursor-pointer"
                                >
                                  {safeLabel}
                                </button>
                                <p className="text-xs text-[var(--ovpt-text-secondary)] font-mono">
                                  /workspace/work
                                </p>
                              </div>
                            </div>
                          </th>
                          <td
                            data-label={t("ownerColumn")}
                            className="text-[var(--ovpt-text-secondary)]"
                          >
                            {stripBidiControls(ws.owner_display_name)}
                          </td>
                          <td data-label={t("status")}>
                            <Badge data-testid={`workspaces-badge-item-2-${ws.workspace_id}`} tone={st.tone} dot={st.dot} pulse={st.pulse}>
                              {st.label}
                            </Badge>
                          </td>
                          <td
                            data-label={t("WorkspacesView.pvc_volume_518a10")}
                            className="tabular-nums text-[var(--ovpt-text-secondary)]"
                          >
                            {formatUsedBytes(ws.storage_bytes_used, locale)} /{" "}
                            {formatPvcCapacity(ws, locale)}
                          </td>
                          <td data-label={t("actions")} className="text-right">
                            <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={openInfo.disabled}
                                title={openInfo.disabledReason ?? undefined}
                                aria-label={openInfo.ariaLabel}
                                onClick={() => onOpenWorkspaceLaunch(ws.workspace_id)}
                                data-testid={`workspace-launch-${ws.workspace_id}`}
                              >
                                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{openInfo.label}</span>
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label={`${t("inspect")} — ${safeLabel}`}
                                onClick={() => setInspectTarget(ws)}
                                data-testid={`workspace-row-inspect-${ws.workspace_id}`}
                              >
                                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{t("inspect")}</span>
                              </Button>
                              {canSyncSkills && ws.state !== "KILLED" && !openInfo.expired ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  loading={rowBusyAction === "sync"}
                                  disabled={busy}
                                  aria-label={`Sync AIFM — ${safeLabel}`}
                                  onClick={() => void handleSyncSkills(ws)}
                                  data-testid={`workspace-row-sync-${ws.workspace_id}`}
                                >
                                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>Sync AIFM</span>
                                </Button>
                              ) : null}
                              {ws.state === "RUNNING" && !openInfo.expired && canPause ? (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  loading={rowBusyAction === "pause"}
                                  disabled={busy}
                                  aria-label={
                                    t("WorkspacesView.sleep_2be32f", { v0: safeLabel })
                                  }
                                  onClick={() => setPauseTarget(ws)}
                                  data-testid={`workspace-row-pause-${ws.workspace_id}`}
                                >
                                  <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>{t("WorkspacesView.sleep_3511aa")}</span>
                                </Button>
                              ) : null}
                              {ws.state !== "KILLED" && canPause ? (
                                <Button
                                  variant="danger"
                                  size="sm"
                                  loading={rowBusyAction === "kill"}
                                  disabled={busy}
                                  aria-label={`${t("emergencyStopAction")} — ${safeLabel}`}
                                  onClick={() => {
                                    setKillReason("");
                                    setKillRemoveVolume(false);
                                    setKillTarget(ws);
                                  }}
                                  data-testid={`workspace-row-kill-${ws.workspace_id}`}
                                >
                                  <OctagonX className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>{t("emergencyStopAction")}</span>
                                </Button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {totalFleetPages > 1 ? (
                <div
                  data-testid="fleet-pagination"
                  className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--ovpt-border)] px-4 py-3 text-xs text-[var(--ovpt-text-secondary)]"
                >
                  <span className="tabular-nums">
                    {t("WorkspacesView.page_of_a89550", { v0: safeFleetPage, v1: totalFleetPages, v2: fleetSliceStart + 1, v3: Math.min(fleetSliceStart + WORKSPACES_PAGE_SIZE, filteredWorkspaces.length), v4: filteredWorkspaces.length })}
                  </span>
                  <div className="inline-flex items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={safeFleetPage <= 1}
                      data-testid="fleet-page-prev"
                      onClick={() => setFleetPage(Math.max(1, safeFleetPage - 1))}
                    >
                      <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("usagePrevPage")}</span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={safeFleetPage >= totalFleetPages}
                      data-testid="fleet-page-next"
                      onClick={() => setFleetPage(Math.min(totalFleetPages, safeFleetPage + 1))}
                    >
                      <span>{t("next")}</span>
                      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              ) : null}
            </Card>
          )}
        </div>
      )}
      {pauseConfirmDialog}
    </div>
  );
}
