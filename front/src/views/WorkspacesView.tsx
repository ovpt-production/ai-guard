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
  Lock,
  OctagonX,
  Pause,
  RefreshCw,
  Search,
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
import { formatCount, stripBidiControls } from "../human-display.ts";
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

const LazySessionsView = lazy(() =>
  import("./SessionsView.tsx").then((m) => ({ default: m.SessionsView })),
);

export const WORKSPACES_PAGE_SIZE = 20;
export const PERSONAL_OTHER_WORKSPACES_PAGE_SIZE = 6;

type WorkspaceWithStorageMib = PersistentWorkspaceRecordV1 & { storage_mib?: number };
type WorkspaceBusyAction = "pause" | "sync" | "kill";

function busyActionNotice(action: WorkspaceBusyAction, locale: "fr" | "en"): string {
  if (action === "sync") {
    return locale === "fr"
      ? "Synchronisation AIFM en cours…"
      : "AIFM skills sync in progress…";
  }
  if (action === "kill") {
    return locale === "fr"
      ? "Arrêt d’urgence en cours…"
      : "Emergency stop in progress…";
  }
  return locale === "fr"
    ? "Mise en veille en cours…"
    : "Putting workspace to sleep…";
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
    return { label: locale === "fr" ? "Expiré" : "Expired", tone: "rose", dot: false, pulse: false };
  }
  switch (state) {
    case "RUNNING":
      return { label: locale === "fr" ? "Actif" : "Active", tone: "emerald", dot: true, pulse: false };
    case "PROVISIONING":
      return { label: locale === "fr" ? "Démarrage…" : "Starting…", tone: "indigo", dot: true, pulse: true };
    case "PAUSED":
      return { label: locale === "fr" ? "En veille" : "Sleeping", tone: "amber", dot: true, pulse: false };
    case "STOPPED":
      return { label: locale === "fr" ? "Arrêté" : "Stopped", tone: "neutral", dot: false, pulse: false };
    case "KILLED":
      return { label: locale === "fr" ? "Fermé" : "Closed", tone: "rose", dot: false, pulse: false };
    case "ERROR":
      return { label: locale === "fr" ? "À vérifier" : "Needs attention", tone: "rose", dot: true, pulse: false };
  }
}

function formatPvcCapacity(ws: WorkspaceWithStorageMib, locale: "fr" | "en"): string {
  return formatWorkspaceStorageCapacity(ws.resources, locale, ws.storage_mib);
}

function formatUsedBytes(bytes: number, locale: "fr" | "en"): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return locale === "fr" ? "0 Mio" : "0 MiB";
  }
  const mib = bytes / (1024 * 1024);
  if (mib < 1024) {
    return `${Math.max(1, Math.round(mib))} ${locale === "fr" ? "Mio" : "MiB"}`;
  }
  const gib = (mib / 1024).toLocaleString(locale === "fr" ? "fr-FR" : "en-US", {
    maximumFractionDigits: 1,
  });
  return `${gib} ${locale === "fr" ? "Gio" : "GiB"}`;
}

function readRouteSnapshot(routeQuery?: Record<string, string>): {
  tab: "primary" | "sessions";
  q: string;
  key: string;
} {
  if (routeQuery !== undefined) {
    const entries = Object.entries(routeQuery).sort(([a], [b]) => a.localeCompare(b));
    return {
      tab: routeQuery.tab === "sessions" ? "sessions" : "primary",
      q: routeQuery.q ?? "",
      key: new URLSearchParams(entries).toString(),
    };
  }
  if (typeof window === "undefined") {
    return { tab: "primary", q: "", key: "" };
  }
  const rawSearch = window.location.search ?? "";
  const params = new URLSearchParams(rawSearch);
  return {
    tab: params.get("tab") === "sessions" ? "sessions" : "primary",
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
      badgeLabel: locale === "fr" ? "Compétences AIFM : non vérifié" : "AIFM skills: unverified",
      badgeTone: "neutral",
      detailLabel:
        locale === "fr"
          ? "Dernière synchro non observée — état non vérifié"
          : "Last sync not observed — status unverified",
    };
  }
  switch (receipt.kind) {
    case "scheduled_for_running_workspace":
      return {
        badgeLabel:
          locale === "fr"
            ? "Synchro AIFM planifiée (espace actif)"
            : "AIFM sync scheduled (active space)",
        badgeTone: "indigo",
        detailLabel:
          locale === "fr"
            ? "Planifiée sur espace actif · demande enregistrée :"
            : "Scheduled on active workspace · request recorded:",
      };
    case "queued_for_next_start":
      return {
        badgeLabel:
          locale === "fr"
            ? "Synchro AIFM en file (prochain démarrage)"
            : "AIFM sync queued (next start)",
        badgeTone: "amber",
        detailLabel:
          locale === "fr"
            ? "Mise en file pour le prochain démarrage · demande :"
            : "Queued for next start · request recorded:",
      };
    case "request_recorded":
      return {
        badgeLabel:
          locale === "fr"
            ? "Demande de synchro AIFM enregistrée"
            : "AIFM sync request recorded",
        badgeTone: "neutral",
        detailLabel:
          locale === "fr"
            ? `Demande enregistrée (${receipt.rawStatus}) · fin non observée :`
            : `Request recorded (${receipt.rawStatus}) · completion not observed:`,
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
    label = locale === "fr" ? "Espace expiré" : "Workspace expired";
  } else if (killed) {
    label = locale === "fr" ? "Fermé" : "Closed";
  } else if (needsWake) {
    if (variant === "personal") {
      label =
        locale === "fr"
          ? "Réveiller et ouvrir mon espace Unleash"
          : "Wake and open my Unleash space";
    } else if (variant === "detail") {
      label = locale === "fr" ? "Réveiller et ouvrir l’espace" : "Wake and open space";
    } else {
      label = locale === "fr" ? "Réveiller et ouvrir" : "Wake & open";
    }
  } else {
    if (variant === "personal") {
      label = locale === "fr" ? "Ouvrir mon espace Unleash" : "Open my Unleash space";
    } else if (variant === "detail") {
      label = locale === "fr" ? "Ouvrir l’espace" : "Open space";
    } else {
      label = locale === "fr" ? "Ouvrir" : "Open";
    }
  }

  let disabledReason: string | null = null;
  if (expired) {
    disabledReason =
      locale === "fr"
        ? "Cet espace a dépassé sa date d’expiration et ne peut plus être réveillé."
        : "This workspace has passed its expiration deadline and can no longer be woken.";
  } else if (killed) {
    disabledReason =
      locale === "fr"
        ? "Cet espace est fermé définitivement."
        : "This workspace is permanently closed.";
  } else if (blockedByReadOnlyAdmin) {
    disabledReason =
      locale === "fr"
        ? "Réveil bloqué en lecture seule : une capacité d’écriture d’administration (ManageMemberships, ManageGrants, StopSession ou SettleExecution) est requise."
        : "Wake blocked in read-only mode: an administration write capability (ManageMemberships, ManageGrants, StopSession, or SettleExecution) is required.";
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

  const [activeTab, setActiveTab] = useState<"primary" | "sessions">(() => {
    if (autoOpenWizard && (isAdmin || personalSessions.canLaunch)) return "sessions";
    if (routeSnapshot.tab === "sessions" && canUseSessionsTab) return "sessions";
    return "primary";
  });
  const [search, setSearch] = useState<string>(routeSnapshot.q);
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
  const [syncReceiptById, setSyncReceiptById] = useState<Record<string, SyncReceiptEntry>>({});
  const [pauseTarget, setPauseTarget] = useState<WorkspaceWithStorageMib | null>(null);
  const [inspectTarget, setInspectTarget] = useState<WorkspaceWithStorageMib | null>(null);
  const [killTarget, setKillTarget] = useState<WorkspaceWithStorageMib | null>(null);
  const [killReason, setKillReason] = useState("");
  const [killRemoveVolume, setKillRemoveVolume] = useState(false);
  const [creatingPersonal, setCreatingPersonal] = useState(false);
  const creatingPersonalRef = useRef(false);
  const [otherLoadMoreActivated, setOtherLoadMoreActivated] = useState(false);
  const otherCardRefs = useRef<Array<HTMLDivElement | null>>([]);
  const pendingFocusOtherIndexRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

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
    const nextTab =
      routeSnapshot.tab === "sessions" && canUseSessionsTab ? "sessions" : "primary";
    setActiveTab(nextTab);
    setSearch(routeSnapshot.q);
    setFleetPage(1);
  }, [routeSnapshot.key, routeSnapshot.tab, routeSnapshot.q, canUseSessionsTab]);

  // AUI-3221: Sync tab & search on browser Back/Forward (`popstate`) when reading window.location.search.
  useEffect(() => {
    if (routeQuery !== undefined || typeof window === "undefined") return;
    const onPopState = () => {
      const next = readRouteSnapshot();
      lastSyncedUrlKeyRef.current = next.key;
      setActiveTab(next.tab === "sessions" && canUseSessionsTab ? "sessions" : "primary");
      setSearch(next.q);
      setFleetPage(1);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [routeQuery, canUseSessionsTab]);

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

  const loadWorkspaces = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setLoadError(null);
    try {
      const list = await api.listPersistentWorkspaces(controller.signal);
      if (!controller.signal.aborted) {
        setWorkspaces(list);
        setServerPermissions({
          ...(typeof list.can_sync_skills === "boolean" ? { canSyncSkills: list.can_sync_skills } : {}),
          ...(typeof list.can_start === "boolean" ? { canStart: list.can_start } : {}),
        });
        setHasLoaded(true);
        setLastLoadedAt(new Date().toISOString());
      }
    } catch (err) {
      if (!controller.signal.aborted && !(err instanceof HumanSuperseded)) {
        setLoadError({ raw: err instanceof Error && err.message.trim() ? err.message : null });
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadWorkspaces();
    return () => abortRef.current?.abort();
  }, [loadWorkspaces, refreshSignal]);

  const setBusyAction = (id: string, action: WorkspaceBusyAction | null) => {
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
    if (busyActionById[ws.workspace_id]) return;
    setBusyAction(ws.workspace_id, "pause");
    try {
      const updated = await api.pausePersistentWorkspace(ws.workspace_id, "dashboard_pause");
      setWorkspaces((prev) =>
        prev.map((item) =>
          item.workspace_id === updated.workspace_id ? { ...item, ...updated } : item,
        ),
      );
      toast.success(
        locale === "fr" ? "Espace mis en veille" : "Workspace put to sleep",
        locale === "fr"
          ? "Vos fichiers dans /workspace/work sont conservés."
          : "Your files in /workspace/work remain preserved.",
      );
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
    if (busyActionById[ws.workspace_id]) return;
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
          locale === "fr" ? "Synchronisation AIFM planifiée" : "AIFM sync scheduled",
          locale === "fr"
            ? "Demande enregistrée dans l’audit pour cet espace actif. La fin d’exécution n’est pas encore confirmée."
            : "Request recorded in durable audit for this active workspace. Completion is not yet confirmed.",
        );
      } else if (kind === "queued_for_next_start") {
        toast.success(
          locale === "fr"
            ? "Synchronisation AIFM mise en file"
            : "AIFM sync queued for next start",
          locale === "fr"
            ? "Demande enregistrée dans l’audit : la synchronisation s’appliquera au prochain démarrage de l’espace."
            : "Request recorded in durable audit: skills will sync on the next workspace start.",
        );
      } else {
        toast.success(
          locale === "fr" ? "Demande de synchronisation enregistrée" : "Sync request recorded",
          locale === "fr"
            ? `Demande enregistrée dans l’audit (statut : ${res.status}). Fin d’exécution non observée.`
            : `Request recorded in durable audit (status: ${res.status}). Completion not observed.`,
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

  const filteredWorkspaces = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return workspaces;
    return workspaces.filter((ws) =>
      `${ws.label} ${ws.owner_display_name} ${ws.state} ${ws.data_workspace_slug ?? ""}`
        .toLowerCase()
        .includes(term),
    );
  }, [workspaces, search]);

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
      setWorkspaces((prev) =>
        prev.some((item) => item.workspace_id === ws.workspace_id)
          ? prev.map((item) => (item.workspace_id === ws.workspace_id ? { ...item, ...ws } : item))
          : [ws, ...prev],
      );
      setHasLoaded(true);
      onOpenWorkspaceLaunch(ws.workspace_id);
    } catch (err) {
      if (!(err instanceof HumanSuperseded)) {
        toast.error(err instanceof Error ? err.message : t("unavailable"));
      }
    } finally {
      creatingPersonalRef.current = false;
      setCreatingPersonal(false);
    }
  }, [api, onOpenWorkspaceLaunch, t, toast]);

  const clearSearchFilter = useCallback(() => {
    setSearch("");
    setFleetPage(1);
    updateUrlParam("q", null);
  }, [updateUrlParam]);

  const handleKillConfirm = async () => {
    if (!killTarget || busyActionById[killTarget.workspace_id]) return;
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
          ? locale === "fr"
            ? " Volume conservé par la politique de stockage."
            : " Volume retained by storage policy."
          : "";
      toast.success(
        (locale === "fr"
          ? `Arrêt d’urgence activé sur « ${stripBidiControls(target.label)} ».`
          : `Emergency stop activated on "${stripBidiControls(target.label)}".`) + volumeNote,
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
        loading={pauseTarget !== null && busyActionById[pauseTarget.workspace_id] === "pause"}
        dataTestId="ws-pause-dialog"
        title={
          locale === "fr"
            ? `Mettre en veille — ${stripBidiControls(pauseTarget?.label ?? "")}`
            : `Put workspace to sleep — ${stripBidiControls(pauseTarget?.label ?? "")}`
        }
        body={
          pauseTarget
            ? locale === "fr"
              ? `Interrompt la charge active de l’espace « ${stripBidiControls(pauseTarget.label)} » (${stripBidiControls(pauseTarget.owner_display_name)}) tout en conservant vos fichiers dans /workspace/work. Vous pourrez le réveiller à tout moment.`
              : `Stops the active workload for workspace "${stripBidiControls(pauseTarget.label)}" (${stripBidiControls(pauseTarget.owner_display_name)}) while preserving your files in /workspace/work. You can wake it anytime.`
            : ""
        }
        confirmLabel={locale === "fr" ? "Confirmer la mise en veille" : "Confirm sleep"}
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
          locale === "fr"
            ? `Arrêt d’urgence — ${stripBidiControls(killTarget?.label ?? "")}`
            : `Emergency stop — ${stripBidiControls(killTarget?.label ?? "")}`
        }
        body={
          locale === "fr"
            ? "Révoque immédiatement toutes les sessions Web actives et détruit le conteneur d’exécution de cet espace."
            : "Immediately revokes all active Web sessions and destroys the execution container for this workspace."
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
                locale === "fr" ? "Motif de l’arrêt d’urgence…" : "Emergency stop reason…"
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
            {locale === "fr"
              ? "Supprimer définitivement le volume de fichiers de cet espace"
              : "Permanently delete the persistent storage volume for this workspace"}
          </label>
        </div>
      </ConfirmDialog>
      <InspectionDrawer
        open={inspectTarget !== null}
        onClose={() => setInspectTarget(null)}
        title={
          inspectTarget
            ? stripBidiControls(inspectTarget.label) || inspectTarget.workspace_id
            : locale === "fr"
              ? "Détail de l’espace"
              : "Workspace details"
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
                    locale === "fr"
                      ? `Génération #${inspectTarget.generation} · ${formatWorkspaceResourcesSummary(inspectTarget.resources, locale)} · sans secret`
                      : `Generation #${inspectTarget.generation} · ${formatWorkspaceResourcesSummary(inspectTarget.resources, locale)} · zero-secret`,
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
                  label: locale === "fr" ? "Identifiant d’espace" : "Workspace ID",
                  value: inspectTarget.workspace_id,
                },
                ...(inspectTarget.data_workspace_id
                  ? [
                      {
                        label: locale === "fr" ? "Identifiant d’espace de données" : "Data Workspace ID",
                        value: inspectTarget.data_workspace_slug
                          ? `${inspectTarget.data_workspace_slug} (${inspectTarget.data_workspace_id})`
                          : inspectTarget.data_workspace_id,
                      },
                    ]
                  : []),
                {
                  label: locale === "fr" ? "Chemin proxy UI" : "UI Proxy Path",
                  value: inspectTarget.ui_base_path,
                },
                {
                  label: locale === "fr" ? "Nom du volume" : "Volume Name",
                  value: inspectTarget.volume_name,
                },
                {
                  label: locale === "fr" ? "Nom de charge de travail" : "Workload Name",
                  value: inspectTarget.workload_name,
                },
                ...(inspectTarget.latest_checkpoint_sha256
                  ? [
                      {
                        label:
                          locale === "fr"
                            ? "Empreinte dernière sauvegarde (SHA-256)"
                            : "Latest Checkpoint SHA-256",
                        value: inspectTarget.latest_checkpoint_sha256,
                      },
                    ]
                  : []),
              ]
            : []
        }
        rawJson={inspectTarget ?? undefined}
      />
    </>
  );

  const notFoundBanner = selectedWorkspaceMissing ? (
    <Card
      className="border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] p-5"
      data-testid="workspace-not-found-banner"
    >
      <div className="flex flex-wrap items-start justify-between gap-4" role="alert">
        <div className="flex items-start gap-3 min-w-0">
          <AlertTriangle
            className="h-5 w-5 shrink-0 text-[var(--ovpt-danger-ink)] mt-0.5"
            aria-hidden="true"
          />
          <div className="space-y-1 min-w-0">
            <h2 className="text-sm font-semibold text-[var(--ovpt-danger-ink)]">
              {locale === "fr" ? "Espace introuvable" : "Workspace not found"}
            </h2>
            <p className="text-xs text-[var(--ovpt-danger-ink)] leading-relaxed break-words">
              {locale === "fr"
                ? `L’espace demandé (${stripBidiControls(selectedWorkspaceId ?? "")}) n’est pas disponible dans ce contexte. Aucun autre espace n’a été substitué.`
                : `The requested workspace (${stripBidiControls(selectedWorkspaceId ?? "")}) is not available in this context. No other workspace was substituted.`}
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
              ? locale === "fr"
                ? "Retour à la flotte d’espaces"
                : "Back to workspaces fleet"
              : locale === "fr"
                ? "Retour à mes espaces"
                : "Back to my spaces"}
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
          {locale === "fr"
            ? "Actualisation impossible — données potentiellement périmées"
            : "Refresh failed — displayed data may be stale"}
        </p>
        <p className="text-xs">
          {errorMessage}
          {lastLoadedAt ? (
            <>
              {" · "}
              {locale === "fr" ? "Dernière lecture confirmée : " : "Last confirmed read: "}
              <RelativeTime iso={lastLoadedAt} />
            </>
          ) : null}
        </p>
      </div>
      <Button variant="secondary" size="sm" onClick={() => void loadWorkspaces()} loading={loading}>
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
          {locale === "fr"
            ? "Impossible de charger la liste des espaces"
            : "Unable to load workspaces"}
        </p>
        <p className="text-xs">{errorMessage}</p>
      </div>
      <Button variant="secondary" size="sm" onClick={() => void loadWorkspaces()} loading={loading}>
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
    const hasOpenableWorkspace = Boolean(
      primaryWs && primaryWs.state !== "KILLED" && !isPersistentWorkspaceExpired(primaryWs),
    );
    const personalIntroText = showPersonalSessionsTab
      ? locale === "fr"
        ? "Lancez, suivez ou envoyez une consigne à vos sessions autorisées."
        : "Launch, inspect, or send instructions to your authorized sessions."
      : loading && !hasLoaded
        ? locale === "fr"
          ? "Chargement de l’état de votre espace personnel…"
          : "Loading your personal workspace status…"
        : initialLoadError
          ? locale === "fr"
            ? "Impossible de lire l’état de votre espace personnel pour le moment. Vous pouvez relancer la lecture ci-dessous."
            : "Unable to read your personal workspace status right now. You can retry loading below."
          : selectedWorkspaceMissing
            ? locale === "fr"
              ? "L’espace demandé n’est pas disponible dans ce contexte."
              : "The requested workspace is not available in this context."
            : hasOpenableWorkspace
              ? locale === "fr"
                ? "Ouvrez votre espace personnel sécurisé. Vos documents restent conservés d’une session à l’autre."
                : "Open your secure personal workspace. Your documents persist across restarts."
              : primaryWs
                ? locale === "fr"
                  ? "Consultez l’état de votre espace personnel ci-dessous."
                  : "Inspect your personal workspace status below."
                : effectiveAifmMode2Enabled === false
                  ? locale === "fr"
                    ? "Les espaces persistants Unleash ne sont pas activés sur cette installation."
                    : "Persistent Unleash workspaces are not enabled on this installation."
                  : locale === "fr"
                    ? "Aucun espace personnel n’est encore prêt à être ouvert. Consultez le statut ci-dessous ou actualisez."
                    : "No personal workspace is ready to open yet. Check the status below or refresh.";

    return (
      <div className="w-full space-y-6" data-testid="user-workspaces-view">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            {selectedWorkspaceId && !showPersonalSessionsTab ? (
              <Button variant="ghost" size="sm" onClick={onBackToWorkspaces} className="mb-1 -ml-2">
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                <span>{locale === "fr" ? "Retour à mes espaces" : "Back to my spaces"}</span>
              </Button>
            ) : null}
            <h1
              className="text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
              data-view-heading
              tabIndex={-1}
            >
              {showPersonalSessionsTab
                ? locale === "fr"
                  ? "Mes sessions IA"
                  : "My AI Sessions"
                : locale === "fr"
                  ? "Mon atelier sécurisé"
                  : "My Secure Workspace"}
            </h1>
            <p className="text-sm text-[var(--ovpt-text-secondary)]" data-testid="user-workspaces-intro">
              {personalIntroText}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {personalSessions.hasAnySessionAccess ? (
              <div
                className="inline-flex rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-1 gap-1"
                data-testid="personal-workspaces-tabs"
              >
                <button
                  type="button"
                  data-testid="personal-tab-workspace"
                  aria-pressed={!showPersonalSessionsTab}
                  onClick={() => {
                    setActiveTab("primary");
                    updateUrlParam("tab", null);
                  }}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer",
                    !showPersonalSessionsTab
                      ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                      : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                  )}
                >
                  <FolderKanban className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{locale === "fr" ? "Atelier sécurisé" : "Secure Workspace"}</span>
                </button>
                <button
                  type="button"
                  data-testid="personal-tab-sessions"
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
                  <span>{locale === "fr" ? "Mes sessions IA" : "My AI Sessions"}</span>
                </button>
              </div>
            ) : null}

            {!showPersonalSessionsTab && (primaryWs || loading) ? (
              <Button variant="secondary" size="sm" onClick={() => void loadWorkspaces()} loading={loading}>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("refresh")}</span>
              </Button>
            ) : null}
          </div>
        </div>

        {showPersonalSessionsTab ? (
          <div data-testid="personal-sessions-panel">
            <Suspense fallback={<TableSkeleton rows={4} />}>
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
                  {locale === "fr"
                    ? "AI-Guard encadre votre atelier Unleash afin que vous puissiez travailler avec l’IA en toute sérénité. Vos documents restent protégés dans votre espace dédié et seuls les accès ainsi que les modèles validés par votre organisation sont autorisés."
                    : "AI-Guard mediates your Unleash workspace so you can work with AI safely. Your documents remain protected in your dedicated space and only connections and models approved by your organization are allowed."}
                </p>
              </div>
            ) : null}
            {initialErrorBanner}
            {staleBanner}
            {notFoundBanner}

            {loading && !hasLoaded ? (
              <TableSkeleton rows={2} />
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
                    >
                      <div className="h-1.5 w-full bg-[var(--ovpt-volt)]" aria-hidden="true" />
                      <div className="p-6 sm:p-8 space-y-6">
                        <div className="flex flex-wrap items-start justify-between gap-4">
                          <div className="space-y-2 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge tone={badge.tone} dot={badge.dot} pulse={badge.pulse}>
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
                                  (locale === "fr"
                                    ? "Espace Unleash personnel"
                                    : "Personal Unleash Space"),
                              )}
                            </h2>
                            <div className="text-xs text-[var(--ovpt-text-secondary)]">
                              {locale === "fr" ? "Dernière activité : " : "Last active: "}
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
                                {locale === "fr" ? "Volume persistant" : "Persistent storage"}
                              </p>
                              <p className="mt-0.5 text-sm font-medium text-[var(--ovpt-text-primary)] tabular-nums">
                                {formatUsedBytes(primaryWs.storage_bytes_used, locale)} /{" "}
                                {formatPvcCapacity(primaryWs, locale)}
                              </p>
                              <p className="mt-0.5 text-xs text-[var(--ovpt-text-secondary)]">
                                {locale === "fr"
                                  ? "Conservé au redémarrage"
                                  : "Preserved across restarts"}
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
                                {locale === "fr" ? "Dossier de travail" : "Working folder"}
                              </p>
                              <p className="mt-0.5 text-sm font-mono text-[var(--ovpt-text-primary)]">
                                /workspace/work
                              </p>
                              <p className="mt-0.5 text-xs text-[var(--ovpt-text-secondary)]">
                                {locale === "fr" ? "Monté automatiquement" : "Automatically mounted"}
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
                              <span>{locale === "fr" ? "Mettre en veille" : "Put to sleep"}</span>
                            </Button>
                          ) : null}

                          {!selectedWorkspaceId ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => onOpenWorkspaceDetail(primaryWs.workspace_id)}
                            >
                              {locale === "fr" ? "Voir les détails" : "View details"}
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
                          {locale === "fr"
                            ? "Garanties d’isolation actives"
                            : "Active isolation guarantees"}
                        </h2>
                      </div>
                      <ul className="space-y-3 text-xs text-[var(--ovpt-text-secondary)]">
                        <li className="flex items-start gap-2.5">
                          <HardDrive className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                          <span>
                            {locale === "fr"
                              ? "Volume persistant dédié sur /workspace/work, conservé entre les mises en veille."
                              : "Dedicated persistent volume on /workspace/work preserved across sleep cycles."}
                          </span>
                        </li>
                        <li className="flex items-start gap-2.5">
                          <Lock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                          <span>
                            {locale === "fr"
                              ? "Zéro secret LLM dans le worker : les appels modèles transitent par le relais chiffré."
                              : "Zero LLM secrets inside the worker: model calls traverse the encrypted relay."}
                          </span>
                        </li>
                        <li className="flex items-start gap-2.5">
                          <GlobeLock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                          <span>
                            {locale === "fr"
                              ? "Sorties réseau refusées par défaut hors destinations approuvées par votre organisation."
                              : "Outbound network denied by default outside organization-approved destinations."}
                          </span>
                        </li>
                        <li className="flex items-start gap-2.5">
                          <FileCheck2 className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                          <span>
                            {locale === "fr"
                              ? "Accès protégé par jeton à usage unique et journal d’audit durable avant effet."
                              : "Protected by single-use access tickets and durable audit-before-effect logging."}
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
                          {locale === "fr"
                            ? "Service d’espaces Unleash non activé"
                            : "Unleash workspaces service unavailable"}
                        </h2>
                        <p className="text-xs font-medium text-[var(--ovpt-text-secondary)]">
                          {locale === "fr"
                            ? "Mode 2 désactivé sur cette installation"
                            : "Mode 2 disabled on this installation"}
                        </p>
                        <p className="pt-1 text-sm text-[var(--ovpt-text-secondary)] leading-relaxed">
                          {locale === "fr"
                            ? "Cette installation n’active pas les espaces persistants Unleash. L’actualisation ne créera pas d’espace ; utilisez vos sessions disponibles ou contactez votre opérateur."
                            : "This installation does not enable persistent Unleash workspaces. Refreshing will not provision a workspace; use available sessions or contact your operator."}
                        </p>
                      </div>
                    </div>
                    {personalSessions.hasAnySessionAccess ? (
                      <div className="flex flex-wrap items-center gap-3">
                        <Button
                          variant="primary"
                          size="md"
                          onClick={() => {
                            setActiveTab("sessions");
                            updateUrlParam("tab", "sessions");
                          }}
                        >
                          <Terminal className="h-4 w-4" aria-hidden="true" />
                          <span>{locale === "fr" ? "Ouvrir mes sessions IA" : "Open my AI sessions"}</span>
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  <div className="lg:col-span-5 bg-[var(--ovpt-surface-elevated)] p-6 sm:p-8 space-y-3 text-xs text-[var(--ovpt-text-secondary)]">
                    <h3 className="text-sm font-semibold text-[var(--ovpt-text-primary)]">
                      {locale === "fr" ? "Que faire ensuite ?" : "What can you do next?"}
                    </h3>
                    <p className="leading-relaxed">
                      {locale === "fr"
                        ? "Demandez à votre administrateur d’activer le backend d’espaces persistants (Mode 2) sur cette passerelle pour disposer d’un atelier Unleash dédié."
                        : "Ask your administrator to enable the Mode 2 persistent workspaces backend on this gateway to unlock a dedicated Unleash workspace."}
                    </p>
                  </div>
                </div>
              </Card>
            ) : (
              <Card
                className="w-full overflow-hidden border-[var(--ovpt-border-control)] shadow-[var(--ovpt-shadow-lg)]"
                data-testid="user-workspace-empty"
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
                              ? locale === "fr"
                                ? "Votre atelier sécurisé est prêt à démarrer"
                                : "Your secure workspace is ready to start"
                              : locale === "fr"
                                ? "Préparez votre atelier personnel sécurisé"
                                : "Prepare your secure personal workspace"}
                          </h2>
                          <p className="text-xs font-medium text-[var(--ovpt-text-secondary)]">
                            {effectiveAifmMode2Enabled === undefined
                              ? locale === "fr"
                                ? "Initialisation à la demande · protégé par AI-Guard"
                                : "On-demand initialization · protected by AI-Guard"
                              : locale === "fr"
                                ? "Prêt en un clic · fichiers conservés et modèles approuvés"
                                : "Ready in one click · preserved files and approved models"}
                          </p>
                        </div>
                      </div>
                      <p className="text-sm text-[var(--ovpt-text-secondary)] leading-relaxed max-w-2xl">
                        {effectiveAifmMode2Enabled === undefined
                          ? locale === "fr"
                            ? "Aucun atelier n’est encore rattaché à votre compte. Ouvrez votre atelier sécurisé ci-dessous ou actualisez si une préparation est déjà en cours."
                            : "No workspace is attached to your account yet. Open your secure workspace below or refresh if one is already being prepared."
                          : locale === "fr"
                            ? "Ouvrez votre atelier personnel en un clic : AI-Guard prépare automatiquement votre espace isolé puis lance Unleash pour vous."
                            : "Open your personal workspace in one click: AI-Guard automatically prepares your isolated space and launches Unleash for you."}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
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
                        <span>
                          {locale === "fr"
                            ? "Ouvrir mon atelier sécurisé"
                            : "Open my secure workspace"}
                        </span>
                      </Button>
                      <Button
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
                      {locale === "fr"
                        ? "Ce que cet atelier vous garantit"
                        : "What this workspace guarantees"}
                    </h3>
                    <ul className="space-y-3 text-xs text-[var(--ovpt-text-secondary)]">
                      <li className="flex items-start gap-2.5">
                        <HardDrive className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                        <span>
                          <strong className="text-[var(--ovpt-text-primary)]">
                            {locale === "fr" ? "Fichiers conservés" : "Files preserved"}
                          </strong>
                          {" — "}
                          {locale === "fr"
                            ? "vos documents et brouillons sont sauvegardés automatiquement entre chaque visite."
                            : "your documents and drafts are automatically saved between visits."}
                        </span>
                      </li>
                      <li className="flex items-start gap-2.5">
                        <GlobeLock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                        <span>
                          <strong className="text-[var(--ovpt-text-primary)]">
                            {locale === "fr" ? "Accès contrôlés" : "Controlled access"}
                          </strong>
                          {" — "}
                          {locale === "fr"
                            ? "vos échanges restent confinés dans votre espace dédié, sans connexion externe non autorisée."
                            : "your work stays confined to your dedicated space, with no unauthorized external connections."}
                        </span>
                      </li>
                      <li className="flex items-start gap-2.5">
                        <Lock className="h-4 w-4 shrink-0 mt-0.5 text-[var(--ovpt-text-primary)]" aria-hidden="true" />
                        <span>
                          <strong className="text-[var(--ovpt-text-primary)]">
                            {locale === "fr"
                              ? "Modèles validés par votre organisation"
                              : "Organization-approved models"}
                          </strong>
                          {" — "}
                          {locale === "fr"
                            ? "vous utilisez exclusivement les modèles IA approuvés, sans clé à configurer sur votre poste."
                            : "you exclusively use approved AI models, with no API keys to configure on your device."}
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
                  {locale === "fr"
                    ? `Autres espaces personnels (${otherWorkspaces.length})`
                    : `Other personal spaces (${otherWorkspaces.length})`}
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
                              <Badge tone={st.tone} dot={st.dot} pulse={st.pulse}>
                                {st.label}
                              </Badge>
                            </div>
                            <p className="text-xs text-[var(--ovpt-text-secondary)]">
                              {formatPvcCapacity(ws, locale)} · /workspace/work
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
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
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-label={
                                locale === "fr"
                                  ? `Détails — ${safeLabel}`
                                  : `Details — ${safeLabel}`
                              }
                              onClick={() => onOpenWorkspaceDetail(ws.workspace_id)}
                            >
                              {locale === "fr" ? "Détails" : "Details"}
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
                    ? locale === "fr"
                      ? `${formatCount(visibleOtherWorkspaces.length, "fr", {
                          fr: ["espace affiché", "espaces affichés"],
                          en: ["space shown", "spaces shown"],
                        })} sur ${otherWorkspaces.length.toLocaleString("fr-FR")}`
                      : `Showing ${visibleOtherWorkspaces.length.toLocaleString("en-US")} of ${formatCount(otherWorkspaces.length, "en", {
                          fr: ["espace", "espaces"],
                          en: ["space", "spaces"],
                        })}`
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
                        return locale === "fr"
                          ? `Afficher plus (${formatCount(remaining, "fr", {
                              fr: ["restant", "restants"],
                              en: ["remaining", "remaining"],
                            })})`
                          : `Show more (${remaining.toLocaleString("en-US")} remaining)`;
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
            <Button variant="ghost" size="sm" onClick={onBackToWorkspaces} className="mb-1 -ml-2">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>
                {locale === "fr" ? "Retour à la flotte d’espaces" : "Back to workspaces fleet"}
              </span>
            </Button>
          ) : null}
          <h1
            className="text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
            data-view-heading
            tabIndex={-1}
          >
            {locale === "fr" ? "Espaces Unleash & sessions" : "Unleash Workspaces & Sessions"}
          </h1>
          <p className="text-sm text-[var(--ovpt-text-secondary)]">
            {locale === "fr"
              ? "Supervisez les espaces Unleash persistants de l’organisation, la synchronisation AIFM et les sessions isolées."
              : "Supervise persistent organization Unleash workspaces, AIFM skills synchronization, and isolated sessions."}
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
            <span>{locale === "fr" ? "Espaces Unleash" : "Unleash Workspaces"}</span>
            <Badge tone="neutral">{workspaces.length}</Badge>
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
            <span>{locale === "fr" ? "Sessions CLI & sandboxes" : "CLI Sessions & Sandboxes"}</span>
          </button>
        </div>
      </div>

      {adminTab === "sessions" ? (
        <Suspense fallback={<TableSkeleton rows={4} />}>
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
                        <Badge
                          tone={detailBadge.tone}
                          dot={detailBadge.dot}
                          pulse={detailBadge.pulse}
                        >
                          {detailBadge.label}
                        </Badge>
                      </div>
                      <p className="text-xs text-[var(--ovpt-text-secondary)]">
                        {locale === "fr" ? "Propriétaire : " : "Owner: "}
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
                            locale === "fr"
                              ? `Synchroniser compétences AIFM — ${safeDetailName}`
                              : `Sync AIFM skills — ${safeDetailName}`
                          }
                          onClick={() => void handleSyncSkills(selectedWorkspace)}
                          data-testid="workspace-sync-skills-btn"
                        >
                          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>
                            {locale === "fr"
                              ? "Synchroniser compétences AIFM"
                              : "Sync AIFM skills"}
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
                            locale === "fr"
                              ? `Mettre en veille — ${safeDetailName}`
                              : `Pause — ${safeDetailName}`
                          }
                          onClick={() => setPauseTarget(selectedWorkspace)}
                          data-testid="workspace-detail-pause-btn"
                        >
                          <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{locale === "fr" ? "Mettre en veille" : "Pause"}</span>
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
                        {locale === "fr"
                          ? "Contexte d’administration en lecture seule : une capacité d’écriture (ManageMemberships, ManageGrants, StopSession ou SettleExecution) est requise pour réveiller cet espace. La consultation des détails reste disponible."
                          : "Read-only administration context: a write capability (ManageMemberships, ManageGrants, StopSession, or SettleExecution) is required to wake this workspace. Read-only detail inspection remains available."}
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
                        {locale === "fr"
                          ? "Stockage persistant (PVC)"
                          : "Persistent storage (PVC)"}
                      </dt>
                      <dd className="mt-1 text-sm font-semibold text-[var(--ovpt-text-primary)] tabular-nums">
                        {formatUsedBytes(selectedWorkspace.storage_bytes_used, locale)} /{" "}
                        {formatPvcCapacity(selectedWorkspace, locale)}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
                      <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                        {locale === "fr" ? "Dossier de travail" : "Working folder"}
                      </dt>
                      <dd className="mt-1 text-sm font-mono text-[var(--ovpt-text-primary)]">
                        /workspace/work
                      </dd>
                    </div>
                    <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
                      <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                        {locale === "fr" ? "Compétences AIFM" : "AIFM Skills"}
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
                    locale === "fr"
                      ? "Filtrer par nom ou propriétaire…"
                      : "Filter by name or owner…"
                  }
                  aria-label={locale === "fr" ? "Filtrer les espaces" : "Filter workspaces"}
                  className="h-9 min-h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] pl-9 pr-3 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
                />
              </div>
              {search.trim() && hasLoaded ? (
                <span
                  className="text-xs text-[var(--ovpt-text-secondary)] tabular-nums"
                  data-testid="workspaces-filter-count"
                >
                  {locale === "fr"
                    ? `${filteredWorkspaces.length.toLocaleString("fr-FR")} / ${formatCount(workspaces.length, "fr", {
                        fr: ["espace", "espaces"],
                        en: ["workspace", "workspaces"],
                      })}`
                    : `${filteredWorkspaces.length.toLocaleString("en-US")} / ${formatCount(workspaces.length, "en", {
                        fr: ["espace", "espaces"],
                        en: ["workspace", "workspaces"],
                      })}`}
                </span>
              ) : null}
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadWorkspaces()}
              loading={loading}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("refresh")}</span>
            </Button>
          </div>

          {initialErrorBanner}
          {staleBanner}

          {loading && !hasLoaded ? (
            <TableSkeleton rows={3} />
          ) : initialLoadError ? null : workspaces.length === 0 ? (
            effectiveAifmMode2Enabled === false ? (
              <div data-testid="workspace-service-unavailable">
                <EmptyState
                  icon={<Info className="h-6 w-6" aria-hidden="true" />}
                  title={
                    locale === "fr"
                      ? "Service d’espaces Unleash non activé"
                      : "Unleash workspaces service unavailable"
                  }
                  description={
                    locale === "fr"
                      ? "Les espaces persistants Mode 2 ne sont pas activés sur cette installation. Consultez l’onglet Sessions CLI & sandboxes pour les autres workloads."
                      : "Mode 2 persistent workspaces are not enabled on this installation. Use the CLI Sessions & Sandboxes tab for other workloads."
                  }
                  action={
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setActiveTab("sessions");
                        updateUrlParam("tab", "sessions");
                      }}
                    >
                      <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>
                        {locale === "fr"
                          ? "Voir les sessions CLI & sandboxes"
                          : "View CLI sessions & sandboxes"}
                      </span>
                    </Button>
                  }
                />
              </div>
            ) : (
              <div data-testid="admin-workspaces-empty">
                <EmptyState
                  icon={<FolderKanban className="h-6 w-6" aria-hidden="true" />}
                  title={
                    effectiveAifmMode2Enabled === undefined
                      ? locale === "fr"
                        ? "Aucun espace Unleash retourné"
                        : "No Unleash workspaces returned"
                      : locale === "fr"
                        ? "Aucun espace Unleash provisionné"
                        : "No Unleash workspaces provisioned"
                  }
                  description={
                    effectiveAifmMode2Enabled === undefined
                      ? locale === "fr"
                        ? "La liste retournée est vide et la disponibilité du service Mode 2 n’est pas encore confirmée."
                        : "The returned list is empty and Mode 2 service availability is not yet confirmed."
                      : locale === "fr"
                        ? "Les espaces persistants provisionnés pour vos utilisateurs apparaîtront ici."
                        : "Persistent Unleash workspaces provisioned for your users will appear here."
                  }
                />
              </div>
            )
          ) : filteredWorkspaces.length === 0 ? (
            <div data-testid="workspaces-filter-empty">
              <EmptyState
                icon={<Search className="h-6 w-6" aria-hidden="true" />}
                title={
                  locale === "fr"
                    ? `Aucun espace ne correspond à « ${stripBidiControls(search.trim())} »`
                    : `No workspace matches "${stripBidiControls(search.trim())}"`
                }
                description={
                  locale === "fr"
                    ? `0 correspondance sur ${formatCount(workspaces.length, "fr", {
                        fr: ["espace", "espaces"],
                        en: ["workspace", "workspaces"],
                      })} au total dans la flotte.`
                    : `0 matches out of ${formatCount(workspaces.length, "en", {
                        fr: ["espace", "espaces"],
                        en: ["workspace", "workspaces"],
                      })} total in the fleet.`
                }
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={clearSearchFilter}
                    data-testid="workspaces-clear-filter-btn"
                  >
                    {locale === "fr" ? "Effacer le filtre" : "Clear filter"}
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
                  locale === "fr" ? "Flotte des espaces Unleash" : "Unleash workspaces fleet"
                }
              >
                <table className="ag-table ag-table-stack">
                  <thead>
                    <tr>
                      <th>{locale === "fr" ? "Espace" : "Space"}</th>
                      <th>{t("ownerColumn")}</th>
                      <th>{t("status")}</th>
                      <th>{locale === "fr" ? "Volume PVC" : "PVC Volume"}</th>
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
                            data-label={locale === "fr" ? "Espace" : "Space"}
                            className="font-normal text-left"
                          >
                            <button
                              type="button"
                              onClick={() => onOpenWorkspaceDetail(ws.workspace_id)}
                              className="font-semibold text-[var(--ovpt-text-primary)] hover:text-[var(--ovpt-accent)] text-left cursor-pointer"
                            >
                              {safeLabel}
                            </button>
                            <p className="text-xs text-[var(--ovpt-text-secondary)] font-mono">
                              /workspace/work
                            </p>
                          </th>
                          <td
                            data-label={t("ownerColumn")}
                            className="text-[var(--ovpt-text-secondary)]"
                          >
                            {stripBidiControls(ws.owner_display_name)}
                          </td>
                          <td data-label={t("status")}>
                            <Badge tone={st.tone} dot={st.dot} pulse={st.pulse}>
                              {st.label}
                            </Badge>
                          </td>
                          <td
                            data-label={locale === "fr" ? "Volume PVC" : "PVC Volume"}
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
                                    locale === "fr"
                                      ? `Veille — ${safeLabel}`
                                      : `Sleep — ${safeLabel}`
                                  }
                                  onClick={() => setPauseTarget(ws)}
                                  data-testid={`workspace-row-pause-${ws.workspace_id}`}
                                >
                                  <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>{locale === "fr" ? "Veille" : "Sleep"}</span>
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
                    {locale === "fr"
                      ? `Page ${safeFleetPage} / ${totalFleetPages} · ${fleetSliceStart + 1}–${Math.min(fleetSliceStart + WORKSPACES_PAGE_SIZE, filteredWorkspaces.length)} sur ${filteredWorkspaces.length}`
                      : `Page ${safeFleetPage} / ${totalFleetPages} · ${fleetSliceStart + 1}–${Math.min(fleetSliceStart + WORKSPACES_PAGE_SIZE, filteredWorkspaces.length)} of ${filteredWorkspaces.length}`}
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
                      <span>{locale === "fr" ? "Précédent" : "Previous"}</span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={safeFleetPage >= totalFleetPages}
                      data-testid="fleet-page-next"
                      onClick={() => setFleetPage(Math.min(totalFleetPages, safeFleetPage + 1))}
                    >
                      <span>{locale === "fr" ? "Suivant" : "Next"}</span>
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
