import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRightLeft,
  Camera,
  CheckCircle2,
  ChevronDown,
  Cpu,
  ExternalLink,
  Eye,
  Link2,
  MessageSquare,
  OctagonX,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
  Terminal,
  Unlink,
} from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanApiError, HumanSuperseded } from "../human-api.ts";
import type { HumanContext, HumanResource, HumanWorker, Principal } from "../human-model.ts";
import type { HumanCapabilitiesV1 } from "../capabilities-model.ts";
import { tokenizeStructuredArgv } from "../persistent-sessions-model.ts";
import type {
  PersistentSessionCheckpointReceiptV1,
  PersistentSessionExecResultV1,
  PersistentSessionPageResponseV2,
  PersistentSessionRecordV1,
} from "../persistent-sessions-model.ts";
import {
  formatWorkspaceResourcesSummary,
  type PersistentWorkspaceRecordV1,
} from "../persistent-workspaces-model.ts";
import type {
  EphemeralSandboxListResponseV1,
  EphemeralSandboxViewV1,
} from "../ephemeral-sandboxes-model.ts";
import { EphemeralSandboxesPanel } from "../components/EphemeralSandboxesPanel.tsx";
import {
  collectDataWorkspaceOptions,
  formatDataWorkspaceLabel,
  type DataWorkspaceOption,
} from "../data-workspace-display.ts";
import { can } from "../access-model.ts";
import {
  SESSION_PREPARE_TTL_MS,
  TARGET_PROBLEM_TEXT,
  preparationExpired,
  sessionLaunchOffers,
  targetReferenceProblems,
  type ConversationLaunchMode,
  type SessionLaunchReceipt,
  type SessionLaunchTarget,
  type SessionPrepareReceipt,
} from "../session-launch-model.ts";
import {
  MESSAGE_STATUS_TEXT,
  MESSAGE_UNKNOWN_WARNING,
  SESSION_MESSAGE_CONTENT_BYTES,
  isNonNilCanonicalUuid,
  messageContentProblem,
  messageDestination,
  sessionMessageAvailable,
  type SessionConversationViewV1,
  type SessionMessageReceipt,
  type SessionMessageStatus,
} from "../session-message-model.ts";
import { dataWorkspaceKillSwitchAvailable, sessionStopAvailable, workspaceStopAvailable } from "../delegation-model.ts";
import { MESSAGE_OUTCOME_UNKNOWN, SessionMessageJourney } from "../session-message-flow.ts";
import { SessionLaunchJourney } from "../session-launch-flow.ts";
import {
  formatGibibytes,
  formatRevision,
  humanContentProblem,
  humanConversationStatus,
  humanDeliveryStep,
  humanPersistentSessionState,
  humanPrincipalName,
  humanResourceLabel,
  humanRuntimeLabel,
  humanAttentionKind,
  humanWorkerLabel,
  humanWorkerState,
} from "../human-display.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Combobox, type ComboboxOption } from "../ui/Combobox.tsx";
import { ConfirmDialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { ToggleSwitch } from "../ui/RadixPrimitives.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { TechDetailsInline } from "../ui/TechDetailsDrawer.tsx";
import { InspectionDrawer } from "../ui/InspectionDrawer.tsx";
import { PersistentSessionWizardModal } from "../components/PersistentSessionWizardModal.tsx";
import { useToast } from "../ui/Toast.tsx";
import { cn } from "../ui/cn.ts";

const CONVERSATION_STAGES = [
  "queued",
  "emission_authorized",
  "transmitted",
  "acknowledged",
  "turn_result",
] as const;

function persistentSessionActive(session: PersistentSessionRecordV1): boolean {
  return session.state === "running" || session.state === "detached";
}

function persistentStateTone(state: PersistentSessionRecordV1["state"]): BadgeTone {
  if (state === "running") return "emerald";
  if (state === "detached" || state === "starting") return "indigo";
  if (state === "revoked" || state === "failed") return "rose";
  if (state === "stopping" || state === "expired") return "amber";
  return "neutral";
}

function persistentWorkspaceStateTone(state: PersistentWorkspaceRecordV1["state"]): BadgeTone {
  if (state === "RUNNING") return "emerald";
  if (state === "PAUSED" || state === "STOPPED") return "indigo";
  if (state === "KILLED" || state === "ERROR") return "rose";
  return "amber";
}

function persistentWorkspaceStateLabel(state: PersistentWorkspaceRecordV1["state"], locale: "fr" | "en"): string {
  const labels: Record<PersistentWorkspaceRecordV1["state"], { fr: string; en: string }> = {
    PROVISIONING: { fr: "Préparation", en: "Provisioning" },
    RUNNING: { fr: "Actif", en: "Running" },
    PAUSED: { fr: "En veille", en: "Paused" },
    STOPPED: { fr: "Arrêté", en: "Stopped" },
    KILLED: { fr: "Révoqué (arrêt d’urgence)", en: "Emergency stopped" },
    ERROR: { fr: "Erreur", en: "Error" },
  };
  return labels[state][locale];
}

function workerTone(state: HumanWorker["state"]): BadgeTone {
  if (state === "running") return "emerald";
  if (state === "in_doubt") return "amber";
  if (state === "cancelled") return "rose";
  if (state === "terminal") return "neutral";
  return "indigo";
}

const UNSPECIFIED_DATA_WORKSPACE_FILTER = "__unassigned__";

function formatSessionVcpu(cpuMillis: number, locale: "fr" | "en"): string {
  const vcpu = cpuMillis / 1000;
  return `${vcpu.toLocaleString(locale === "fr" ? "fr-FR" : "en-US", { maximumFractionDigits: 3 })} vCPU`;
}

function renderWorkspaceResourcesTokens(summary: string) {
  const parts = summary.split(" · ");
  return parts.map((part, idx) => (
    <span key={`${part}-${idx}`}>
      {idx > 0 ? " · " : null}
      <span className="whitespace-nowrap">{part}</span>
    </span>
  ));
}

function pluralCount(count: number, locale: "fr" | "en", fr: [string, string], en: [string, string]): string {
  const [singular, plural] = locale === "fr" ? fr : en;
  const usePlural = locale === "fr" ? count > 1 : count !== 1;
  return `${count} ${usePlural ? plural : singular}`;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref?: () => void }).unref?.();
  }
}

function shortUniqueWorkspaceTag(id: string, groupIds: readonly string[]): string {
  const compact = id.replaceAll("-", "");
  for (const len of [6, 8, 12]) {
    const prefix = compact.slice(0, len);
    if (groupIds.filter((other) => other.replaceAll("-", "").slice(0, len) === prefix).length === 1) {
      return `#${prefix}`;
    }
  }
  const ends = `${compact.slice(0, 4)}…${compact.slice(-4)}`;
  if (
    groupIds.filter((other) => {
      const c = other.replaceAll("-", "");
      return `${c.slice(0, 4)}…${c.slice(-4)}` === ends;
    }).length === 1
  ) {
    return `#${ends}`;
  }
  return `#${id}`;
}

function disambiguateWorkspaceOptions(options: DataWorkspaceOption[]): DataWorkspaceOption[] {
  const byLabel = new Map<string, string[]>();
  for (const opt of options) {
    const list = byLabel.get(opt.label) ?? [];
    list.push(opt.id);
    byLabel.set(opt.label, list);
  }
  return options.map((opt) => {
    const siblings = byLabel.get(opt.label) ?? [];
    return siblings.length > 1
      ? { ...opt, label: `${opt.label} · ${shortUniqueWorkspaceTag(opt.id, siblings)}` }
      : opt;
  });
}

function humanConversationProtocol(
  protocol: ConversationLaunchMode["protocol"],
  locale: "fr" | "en",
): string {
  if (protocol === "codex_app_server_v2") return "Codex";
  if (protocol === "claude_stream_json") return "Claude";
  return locale === "fr" ? "Client déterministe" : "Deterministic peer";
}

function humanTargetProblem(problem: "target" | "revision", locale: "fr" | "en"): string {
  return TARGET_PROBLEM_TEXT[locale][problem];
}

function humanCloseReason(
  reason: SessionConversationViewV1["closed_reason"],
  locale: "fr" | "en",
): string | null {
  switch (reason) {
    case "stop":
      return locale === "fr" ? "Arrêt demandé (STOP)" : "Stop requested (STOP)";
    case "rights_revoked":
      return locale === "fr" ? "Droits retirés" : "Rights revoked";
    case "expired":
      return locale === "fr" ? "Échéance atteinte" : "Deadline reached";
    case "channel_lost":
      return locale === "fr" ? "Canal perdu" : "Channel lost";
    case "attempt_ended":
      return locale === "fr" ? "Tentative terminée" : "Attempt ended";
    case "broker_rotated":
      return locale === "fr" ? "Changement de broker" : "Broker changed";
    default:
      return null;
  }
}

function messageReceiptTone(status: SessionMessageStatus): BadgeTone {
  if (status === "acknowledged") return "emerald";
  if (status === "transmitted") return "indigo";
  if (status === "unknown") return "amber";
  return "neutral";
}

function humanMessageReceiptText(status: SessionMessageStatus, locale: "fr" | "en"): string {
  if (locale === "fr") return MESSAGE_STATUS_TEXT[status];
  switch (status) {
    case "queued":
      return "Queued · durable receipt recorded.";
    case "transmitted":
      return "Transmitted to channel · awaiting acknowledgement.";
    case "acknowledged":
      return "Acknowledged by client · correlated response.";
    case "unknown":
      return "Delivery uncertain (unknown) · no automatic resend.";
  }
}

function isDefinitiveStopError(err: unknown): boolean {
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


type AdminSessionFamily = "ephemeral" | "workspaces" | "isolated" | "nominative";

interface SessionsUrlState {
  ws: string;
  psQ: string;
  session: string | null;
  ps: string | null;
  wsInspect: string | null;
  psInspect: string | null;
  subtab: AdminSessionFamily | null;
}

function readSessionsUrlParams(): SessionsUrlState {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return { ws: "all", psQ: "", session: null, ps: null, wsInspect: null, psInspect: null, subtab: null };
  }
  const params = new URLSearchParams(window.location.search);
  const rawSession = params.get("session");
  const rawPs = params.get("ps");
  const rawWsInspect = params.get("ws_inspect");
  const rawPsInspect = params.get("ps_inspect");
  const rawSubtab = params.get("subtab");
  const subtab: AdminSessionFamily | null =
    rawSubtab === "ephemeral" ||
    rawSubtab === "workspaces" ||
    rawSubtab === "isolated" ||
    rawSubtab === "nominative"
      ? rawSubtab
      : null;
  return {
    ws: params.get("ws") || "all",
    psQ: params.get("ps_q") ?? "",
    session: rawSession && isNonNilCanonicalUuid(rawSession) ? rawSession : null,
    ps: rawPs && isNonNilCanonicalUuid(rawPs) ? rawPs : null,
    wsInspect: rawWsInspect && isNonNilCanonicalUuid(rawWsInspect) ? rawWsInspect : null,
    psInspect: rawPsInspect && isNonNilCanonicalUuid(rawPsInspect) ? rawPsInspect : null,
    subtab,
  };
}

function writeSessionsUrlParams(state: SessionsUrlState): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (state.ws && state.ws !== "all") params.set("ws", state.ws);
    else params.delete("ws");
    if (state.psQ.trim()) params.set("ps_q", state.psQ.trim());
    else params.delete("ps_q");
    if (state.session) params.set("session", state.session);
    else params.delete("session");
    if (state.ps) params.set("ps", state.ps);
    else params.delete("ps");
    if (state.wsInspect) params.set("ws_inspect", state.wsInspect);
    else params.delete("ws_inspect");
    if (state.psInspect) params.set("ps_inspect", state.psInspect);
    else params.delete("ps_inspect");
    if (state.subtab && state.subtab !== "ephemeral") params.set("subtab", state.subtab);
    else params.delete("subtab");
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

export function SessionsView({
  api,
  context,
  capabilities,
  principal,
  refreshSignal,
  autoOpenWizard = false,
  embedded = false,
  onClearAutoOpenWizard,
  onSwitchContexts,
  onNavigate,
}: {
  api: HumanApiClient;
  context: HumanContext;
  capabilities: HumanCapabilitiesV1 | null;
  principal: Principal;
  refreshSignal: number;
  autoOpenWizard?: boolean;
  embedded?: boolean;
  onClearAutoOpenWizard?: () => void;
  onSwitchContexts?: () => void;
  onNavigate?: (view: string) => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const notifyInfo = useCallback(
    (msg: string) => {
      if (typeof toast.info === "function") toast.info(msg);
      else toast.success(msg);
    },
    [toast],
  );
  const initialUrl = useMemo(readSessionsUrlParams, []);
  const pendingUrlSessionRef = useRef<string | null>(initialUrl.session);
  const pendingUrlPsRef = useRef<string | null>(initialUrl.ps);
  const pendingUrlWsInspectRef = useRef<string | null>(initialUrl.wsInspect);
  const pendingUrlPsInspectRef = useRef<string | null>(initialUrl.psInspect);
  const offers = sessionLaunchOffers(context);
  const canMessage = sessionMessageAvailable(context);
  const canWorkers = can(context, "workers_read");
  const canJournal = Boolean(onNavigate && can(context, "events_read_metadata"));
  const canApprove = can(context, "launch_approve");
  const canStop = workspaceStopAvailable(context);
  const canDataWorkspaceKillSwitch = dataWorkspaceKillSwitchAvailable(context);
  const persistentEnabled = capabilities?.features.persistent_sessions_enabled ?? false;
  const workspacesFeatureEnabled = capabilities?.features.aifm_mode2_enabled !== false;
  const isAdminMode = context.mode === "administration";
  const [adminFamily, setAdminFamily] = useState<AdminSessionFamily>(() => {
    if (autoOpenWizard && persistentEnabled) return "isolated";
    if (initialUrl.subtab && !(embedded && initialUrl.subtab === "workspaces")) {
      return initialUrl.subtab;
    }
    if (workspacesFeatureEnabled && typeof api.listEphemeralSandboxes === "function") {
      return "ephemeral";
    }
    if (!embedded && workspacesFeatureEnabled && typeof api.listPersistentWorkspaces === "function") {
      return "workspaces";
    }
    if (persistentEnabled && typeof api.persistentSessions === "function") {
      return "isolated";
    }
    return "nominative";
  });
  const effectiveAdminFamily: AdminSessionFamily =
    embedded && adminFamily === "workspaces" ? "ephemeral" : adminFamily;
  const showEphemeralSection = !isAdminMode || effectiveAdminFamily === "ephemeral";
  const showWorkspacesSection = !embedded && (!isAdminMode || effectiveAdminFamily === "workspaces");
  const showIsolatedSection = !isAdminMode || effectiveAdminFamily === "isolated";
  const showNominativeSection = !isAdminMode || effectiveAdminFamily === "nominative";
  const ephemeralBusyRef = useRef<Set<string>>(new Set());
  const wsBusyRef = useRef<Set<string>>(new Set());
  const dwsKillBusyRef = useRef(false);
  const psBusyRef = useRef(false);
  const stoppingRef = useRef(false);
  // AUI-1596: Scope STOP operation IDs strictly per (context, session) so a failed/uncertain STOP on A never leaks to B.
  const stopPendingByTargetRef = useRef<Map<string, { operationId: string; uncertain: boolean }>>(new Map());
  const [uncertainStopIds, setUncertainStopIds] = useState<Set<string>>(() => new Set());

  // Persistent Long Sessions state (FIAB-046 keyset pagination + AUI-1585 independent active/history windows)
  const [persistentSessions, setPersistentSessions] = useState<PersistentSessionRecordV1[]>([]);
  const [psActiveItems, setPsActiveItems] = useState<PersistentSessionRecordV1[]>([]);
  const psActiveItemsRef = useRef<PersistentSessionRecordV1[]>([]);
  const [psHistoryItems, setPsHistoryItems] = useState<PersistentSessionRecordV1[]>([]);
  const [psActiveNext, setPsActiveNext] = useState<string | null>(null);
  const psActiveNextRef = useRef<string | null>(null);
  const psActivePagesRef = useRef(1);
  const [psHistoryNext, setPsHistoryNext] = useState<string | null>(null);
  const psHistoryStack = useRef<(string | null)[]>([null]);
  const [psHistoryPageIndex, setPsHistoryPageIndex] = useState(1);
  const [psPaginatedMode, setPsPaginatedMode] = useState(false);
  const [psPagePending, setPsPagePending] = useState(false);
  const [psPageError, setPsPageError] = useState<string | null>(null);
  const psPageBusy = useRef(false);
  const psPageGen = useRef(0);
  const psPendingRetry = useRef<{
    direction: "prev" | "next" | "active_more";
    historyStack: (string | null)[];
    activeCursor: string | null;
  } | null>(null);
  const [psLoading, setPsLoading] = useState(persistentEnabled);
  const [psReadFailed, setPsReadFailed] = useState(false);
  const [psWizardOpen, setPsWizardOpen] = useState(false);
  const [psSelectedId, setPsSelectedId] = useState<string | null>(initialUrl.ps);
  const [psDrafts, setPsDrafts] = useState<Map<string, { text: string }>>(() => new Map());
  const psDraft = psSelectedId ? psDrafts.get(psSelectedId) : undefined;
  const psCmdDraft = psDraft?.text ?? "";
  const [psCmdError, setPsCmdError] = useState<{ sessionId: string; message: string } | null>(null);
  // AUI-1610: Track both target session ID and action kind so Checkpoint/Detach never spin the Run button.
  const [psBusyAction, setPsBusyAction] = useState<{
    sessionId: string;
    kind: "attach" | "detach" | "checkpoint" | "stop" | "exec" | "revoke";
  } | null>(null);
  const psBusyId = psBusyAction?.sessionId ?? null;
  const [psLastExec, setPsLastExec] = useState<PersistentSessionExecResultV1 | null>(null);
  const [psLastCheckpoint, setPsLastCheckpoint] = useState<PersistentSessionCheckpointReceiptV1 | null>(null);
  const [psInspectRecord, setPsInspectRecord] = useState<PersistentSessionRecordV1 | null>(null);
  const [psStopTarget, setPsStopTarget] = useState<PersistentSessionRecordV1 | null>(null);
  const [psRevokeTarget, setPsRevokeTarget] = useState<PersistentSessionRecordV1 | null>(null);
  const [psRevokeReason, setPsRevokeReason] = useState("");
  const [psRevokeRemoveVolume, setPsRevokeRemoveVolume] = useState(false);
  const [psRevokeSubmitted, setPsRevokeSubmitted] = useState<{ reason: string; removeVolume: boolean } | null>(null);
  const [psSearch, setPsSearch] = useState(initialUrl.psQ);

  // Mode 2 Persistent Unleash Workspaces state (Mandat 41)
  const [unleashWorkspaces, setUnleashWorkspaces] = useState<PersistentWorkspaceRecordV1[]>([]);
  const [wsLoading, setWsLoading] = useState(workspacesFeatureEnabled);
  const [wsLoadedOnce, setWsLoadedOnce] = useState(false);
  const [wsReadFailed, setWsReadFailed] = useState(false);
  const [wsBusyIds, setWsBusyIds] = useState<Set<string>>(() => new Set());
  function setWorkspaceBusy(id: string, busy: boolean) {
    setWsBusyIds((current) => {
      const next = new Set(current);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  const [wsPauseTarget, setWsPauseTarget] = useState<PersistentWorkspaceRecordV1 | null>(null);
  const [wsKillTarget, setWsKillTarget] = useState<PersistentWorkspaceRecordV1 | null>(null);
  const [wsKillReason, setWsKillReason] = useState("");
  const [wsKillRemoveVolume, setWsKillRemoveVolume] = useState(false);
  const [wsKillSubmitted, setWsKillSubmitted] = useState<{ reason: string; removeVolume: boolean } | null>(null);
  const [wsInspectTarget, setWsInspectTarget] = useState<PersistentWorkspaceRecordV1 | null>(null);
  const [wsDataWorkspaceFilter, setWsDataWorkspaceFilter] = useState<string>(initialUrl.ws);
  const [dwsKillTarget, setDwsKillTarget] = useState<DataWorkspaceOption | null>(null);
  const [dwsKillReason, setDwsKillReason] = useState("");
  const [dwsKillRemoveVolumes, setDwsKillRemoveVolumes] = useState(false);
  const [dwsKillSubmitted, setDwsKillSubmitted] = useState<{ reason: string; removeVolumes: boolean } | null>(null);
  const [dwsKillBusy, setDwsKillBusy] = useState(false);

  // Mode 2 Ephemeral Sandboxes & Isolation Proofs state
  const [ephemeralSandboxes, setEphemeralSandboxes] = useState<EphemeralSandboxListResponseV1 | null>(null);
  const [ephLoading, setEphLoading] = useState(false);
  const [ephReadFailed, setEphReadFailed] = useState(false);
  const [ephBusyIds, setEphBusyIds] = useState<Set<string>>(() => new Set());
  function setEphemeralBusy(id: string, busy: boolean) {
    setEphBusyIds((current) => {
      const next = new Set(current);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  // Targets & Nominative Launch Journey state
  const [targets, setTargets] = useState<SessionLaunchTarget[]>([]);
  const [targetsLoading, setTargetsLoading] = useState(false);
  const targetDepth = useRef(1);
  const [targetsReadFailed, setTargetsReadFailed] = useState(false);
  const targetBusy = useRef(false);
  const [targetNext, setTargetNext] = useState<string | null>(null);
  const [targetError, setTargetError] = useState<string | null>(null);
  const [selectedTargetId, setSelectedTargetId] = useState("");
  const [useConversation, setUseConversation] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [adminPersonalDeckOpen, setAdminPersonalDeckOpen] = useState(false);
  const personalDeckToggleRef = useRef<HTMLButtonElement>(null);
  const personalDeckBodyRef = useRef<HTMLDivElement>(null);
  const [manualTargetId, setManualTargetId] = useState("");
  const [manualRevision, setManualRevision] = useState("");
  // AUI-1614: Dedicated preparation resume state (GET /preparations/{operation_id}, never creates)
  const [resumeOpId, setResumeOpId] = useState("");
  const [resumingPrep, setResumingPrep] = useState(false);
  const [resumePrepError, setResumePrepError] = useState<string | null>(null);
  const [prepareReceipt, setPrepareReceipt] = useState<SessionPrepareReceipt | null>(null);
  const [launchReceipt, setLaunchReceipt] = useState<SessionLaunchReceipt | null>(null);
  const [launchBusy, setLaunchBusy] = useState(false);
  const [launchJourney] = useState(() => new SessionLaunchJourney());
  const deadline = useRef<{ id: string; expiresAt: string } | null>(null);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Active sessions, workers & Conversation state
  const [sessions, setSessions] = useState<HumanResource[]>([]);
  const [workers, setWorkers] = useState<HumanWorker[]>([]);
  const [workersHasMore, setWorkersHasMore] = useState(false);
  const [workersShowAllLoaded, setWorkersShowAllLoaded] = useState(false);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsLoadError, setSessionsLoadError] = useState<string | null>(null);
  const resourceHistory = useRef<(string | null)[]>([null]);
  const resourceBusy = useRef(false);
  const [resourcePage, setResourcePage] = useState<{ next: string | null; index: number } | null>(null);
  const [resourceError, setResourceError] = useState<string | null>(null);
  const [resourcePending, setResourcePending] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(initialUrl.session);
  // AUI-1593: Preserve newly launched session B until it appears in the resource catalog (never silently retarget A).
  const pendingLaunchedSessionIdRef = useRef<string | null>(null);
  const [pendingLaunchedSessionId, setPendingLaunchedSessionId] = useState<string | null>(null);
  const [loadedConversation, setConversation] = useState<SessionConversationViewV1 | null>(null);
  const conversation = loadedConversation?.session_id === selectedSessionId ? loadedConversation : null;
  const closeNotice =
    conversation?.status === "closed" ? humanCloseReason(conversation.closed_reason, locale) : null;
  const [conversationRevision, refreshConversation] = useState(0);
  const [convObservedAt, setConvObservedAt] = useState<string | null>(null);
  const [convLoading, setConvLoading] = useState(false);
  const [convError, setConvError] = useState<string | null>(null);
  const [instructionDrafts, setInstructionDrafts] = useState<Map<string, { text: string }>>(() => new Map());
  const draftKey =
    conversation && selectedSessionId === conversation.session_id
      ? `${conversation.session_id}:${conversation.input_epoch}`
      : null;
  const visibleDraftKey = useRef(draftKey);
  useEffect(() => {
    visibleDraftKey.current = draftKey;
  }, [draftKey]);
  const currentInstruction = draftKey ? instructionDrafts.get(draftKey) : undefined;
  const draft = currentInstruction?.text ?? "";
  const instructionField = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<{
    key: string;
    start: number;
    end: number;
    direction: "forward" | "backward" | "none";
  } | null>(null);
  const [sendingMsg, setSendingMsg] = useState(false);
  const pendingMessages = useRef(new Map<string, SessionMessageJourney>());
  const [lastReceipt, setLastReceipt] = useState<SessionMessageReceipt | null>(null);
  const [rereadingReceipt, setRereadingReceipt] = useState(false);
  const [receiptReadError, setReceiptReadError] = useState<string | null>(null);

  // STOP confirmation dialog
  const [stopTarget, setStopTarget] = useState<{ sessionId: string; label: string } | null>(null);
  const [stopping, setStopping] = useState(false);

  // AUI-1583 & AUI-3198: Persist durable non-draft selections & inspection refs in URL using dedicated ps_q.
  useEffect(() => {
    writeSessionsUrlParams({
      ws: wsDataWorkspaceFilter,
      psQ: psSearch,
      session: selectedSessionId ?? pendingUrlSessionRef.current,
      ps: psSelectedId ?? pendingUrlPsRef.current,
      wsInspect: wsInspectTarget?.workspace_id ?? pendingUrlWsInspectRef.current,
      psInspect: psInspectRecord?.session_id ?? pendingUrlPsInspectRef.current,
      subtab: isAdminMode && effectiveAdminFamily !== "ephemeral" ? effectiveAdminFamily : null,
    });
  }, [
    wsDataWorkspaceFilter,
    psSearch,
    selectedSessionId,
    psSelectedId,
    wsInspectTarget,
    psInspectRecord,
    isAdminMode,
    effectiveAdminFamily,
  ]);

  // AUI-4745: When opening the personal sessions disclosure at the bottom of a mobile viewport,
  // scroll the toggle button toward the top so both the focused button and the first heading are visible.
  useEffect(() => {
    if (!adminPersonalDeckOpen) return;
    if (typeof window === "undefined") return;
    const bodyEl = personalDeckBodyRef.current;
    const toggleEl = personalDeckToggleRef.current;
    if (!bodyEl) return;
    const viewportHeight = window.innerHeight || (typeof document !== "undefined" ? document.documentElement?.clientHeight : 0) || 0;
    if (viewportHeight <= 0) return;
    const bodyRect = bodyEl.getBoundingClientRect();
    if (bodyRect.top >= viewportHeight - 48) {
      const reducedMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const target = toggleEl ?? bodyEl;
      if (typeof target.scrollIntoView === "function") {
        target.scrollIntoView({
          behavior: reducedMotion ? "auto" : "smooth",
          block: "start",
        });
      }
    }
  }, [adminPersonalDeckOpen]);

  useEffect(() => {
    if (typeof window === "undefined" || window.location.protocol === "about:") return;
    const onPopState = () => {
      const next = readSessionsUrlParams();
      setWsDataWorkspaceFilter(next.ws);
      setPsSearch(next.psQ);
      if (next.session) {
        pendingUrlSessionRef.current = next.session;
        setSelectedSessionId(next.session);
      }
      if (next.ps) {
        pendingUrlPsRef.current = next.ps;
        setPsSelectedId(next.ps);
      }
      if (next.wsInspect) {
        const found = unleashWorkspaces.find((w) => w.workspace_id === next.wsInspect) ?? null;
        if (found) {
          pendingUrlWsInspectRef.current = null;
          setWsInspectTarget(found);
        } else {
          pendingUrlWsInspectRef.current = next.wsInspect;
          setWsInspectTarget(null);
        }
      } else {
        pendingUrlWsInspectRef.current = null;
        setWsInspectTarget(null);
      }
      if (next.psInspect) {
        const found = persistentSessions.find((s) => s.session_id === next.psInspect) ?? null;
        if (found) {
          pendingUrlPsInspectRef.current = null;
          setPsInspectRecord(found);
        } else {
          pendingUrlPsInspectRef.current = next.psInspect;
          setPsInspectRecord(null);
        }
      } else {
        pendingUrlPsInspectRef.current = null;
        setPsInspectRecord(null);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [persistentSessions, unleashWorkspaces]);

  const abortRef = useRef<AbortController | null>(null);
  // UX-13: Stale-while-revalidate flag so background refreshes after exec/checkpoint
  // never flash already-rendered sibling panels ("Nouvelle session IA", "Canal de consignes")
  // back into "Chargement...".
  const hasLoadedOnceRef = useRef(false);
  useEffect(() => {
    hasLoadedOnceRef.current = false;
    targetDepth.current = 1;
    resourceHistory.current = [null];
    psHistoryStack.current = [null];
    psActivePagesRef.current = 1;
    psActiveItemsRef.current = [];
    psActiveNextRef.current = null;
    psPendingRetry.current = null;
    psPageBusy.current = false;
    psPageGen.current += 1;
    stopPendingByTargetRef.current.clear();
    pendingLaunchedSessionIdRef.current = null;
    setUncertainStopIds(new Set());
    setPendingLaunchedSessionId(null);
    setPsPagePending(false);
    setPsHistoryPageIndex(1);
    setPsActiveNext(null);
    setPsHistoryNext(null);
    setPsPageError(null);
    setLastReceipt(null);
    setReceiptReadError(null);
    setWsLoadedOnce(false);
  }, [context.id]);

  useEffect(() => {
    if (autoOpenWizard && persistentEnabled && offers.prepare) {
      setPsWizardOpen(true);
      onClearAutoOpenWizard?.();
    }
  }, [autoOpenWizard, offers.prepare, onClearAutoOpenWizard, persistentEnabled]);

  const selectedTarget = useMemo(
    () => targets.find((tg) => tg.launch_target_id === selectedTargetId) ?? null,
    [selectedTargetId, targets],
  );

  useEffect(() => {
    if (targetsLoading || targetsReadFailed || targetNext || launchBusy || prepareReceipt) return;
    if (selectedTargetId && !selectedTarget) setSelectedTargetId("");
  }, [launchBusy, prepareReceipt, selectedTarget, selectedTargetId, targetNext, targetsLoading, targetsReadFailed]);

  const targetOptions = useMemo<ComboboxOption[]>(
    () =>
      targets.map((tg, i) => ({
        value: tg.launch_target_id,
        label: tg.display_name || `${locale === "fr" ? "Cible autorisée" : "Authorized target"} #${i + 1}`,
        hint: `${formatRevision(tg.revision, locale)}${tg.conversation ? (locale === "fr" ? " · Consignes en direct" : " · Live channel") : ""}`,
      })),
    [locale, targets],
  );

  const readTargetWindow = useCallback(async (signal: AbortSignal) => {
    const rows = new Map<string, SessionLaunchTarget>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      signal.throwIfAborted();
      const page = await api.sessionTargets(cursor, signal);
      for (const row of page.items) rows.set(row.launch_target_id, row);
      cursor = page.next_cursor ?? null;
      pages++;
    } while (cursor && pages < targetDepth.current);
    return { items: [...rows.values()], next: cursor, pages };
  }, [api]);

  const loadMoreTargets = async () => {
    const signal = abortRef.current?.signal;
    if (!targetNext || !signal || signal.aborted || targetBusy.current) return;
    targetBusy.current = true;
    setTargetsLoading(true);
    setTargetError(null);
    try {
      const page = await api.sessionTargets(targetNext, signal);
      if (signal.aborted) return;
      setTargets(previous => {
        const rows = new Map(previous.map(row => [row.launch_target_id, row]));
        for (const row of page.items) rows.set(row.launch_target_id, row);
        return [...rows.values()];
      });
      targetDepth.current++;
      setTargetNext(page.next_cursor);
    } catch (reason) {
      if (!signal.aborted && !(reason instanceof HumanSuperseded))
        setTargetError((reason instanceof Error && reason.message.trim()) || t("unavailable"));
    } finally {
      if (!signal.aborted) {
        targetBusy.current = false;
        setTargetsLoading(false);
      }
    }
  };

  const showSessionPage = useCallback((page: { items: HumanResource[]; next_cursor: string | null }, history: (string | null)[]) => {
    const rows = page.items.filter(row => row.resource.kind === "session");
    resourceHistory.current = history;
    setResourcePage({ next: page.next_cursor ?? null, index: history.length });
    setSessions(rows);
    setSelectedSessionId(prev => {
      // AUI-1593: Never silently redirect away from a newly launched session B before it appears in the page.
      if (prev && pendingLaunchedSessionIdRef.current === prev) {
        if (rows.some(row => row.resource.resource_id === prev)) {
          pendingLaunchedSessionIdRef.current = null;
          setPendingLaunchedSessionId(null);
        }
        return prev;
      }
      if (pendingUrlSessionRef.current) {
        const target = pendingUrlSessionRef.current;
        pendingUrlSessionRef.current = null;
        if (rows.some(row => row.resource.resource_id === target)) return target;
      }
      return prev && rows.some(row => row.resource.resource_id === prev)
        ? prev
        : rows[0]?.resource.resource_id ?? null;
    });
  }, []);

  const navigateSessions = async (direction: "prev" | "next") => {
    const signal = abortRef.current?.signal;
    if (!signal || signal.aborted || resourceBusy.current || !resourcePage) return;
    if (direction === "next" ? !resourcePage.next : resourcePage.index === 1) return;
    const history = direction === "next"
      ? [...resourceHistory.current, resourcePage.next]
      : resourceHistory.current.slice(0, -1);
    resourceBusy.current = true;
    setResourcePending(true);
    setResourceError(null);
    try {
      const result = await api.resources(history.at(-1) ?? null, signal, 50);
      if (!signal.aborted) showSessionPage(result, history);
    } catch (reason) {
      if (!signal.aborted && !(reason instanceof HumanSuperseded))
        setResourceError((reason instanceof Error && reason.message.trim()) || t("unavailable"));
    } finally {
      if (!signal.aborted) {
        resourceBusy.current = false;
        setResourcePending(false);
      }
    }
  };

  const mergePersistentPageRows = useCallback(
    (activeRows: PersistentSessionRecordV1[], historyRows: PersistentSessionRecordV1[]) => {
      const seen = new Set<string>();
      const merged: PersistentSessionRecordV1[] = [];
      for (const row of activeRows) {
        if (!seen.has(row.session_id)) {
          seen.add(row.session_id);
          merged.push(row);
        }
      }
      for (const row of historyRows) {
        if (!seen.has(row.session_id)) {
          seen.add(row.session_id);
          merged.push(row);
        }
      }
      return merged;
    },
    [],
  );

  const applyPersistentSessionRows = useCallback(
    (
      rows: PersistentSessionRecordV1[],
      options: { paginated: boolean; preserveMissingSelection: boolean },
    ) => {
      setPsReadFailed(false);
      setPersistentSessions(rows);
      setPsDrafts((current) => {
        if (!current.size) return current;
        if (options.paginated) {
          // FIAB-046: Only prune a draft when a session is explicitly observed terminal;
          // never delete drafts belonging to sessions on another page.
          const confirmedTerminal = new Set(
            rows.filter((s) => !persistentSessionActive(s)).map((s) => s.session_id),
          );
          if (!confirmedTerminal.size) return current;
          return new Map([...current].filter(([id]) => !confirmedTerminal.has(id)));
        }
        const active = new Set(rows.filter(persistentSessionActive).map((s) => s.session_id));
        return new Map([...current].filter(([id]) => active.has(id)));
      });
      const refreshRecord = (record: PersistentSessionRecordV1 | null) =>
        record ? rows.find((row) => row.session_id === record.session_id) ?? null : null;
      if (pendingUrlPsInspectRef.current) {
        const wanted = pendingUrlPsInspectRef.current;
        pendingUrlPsInspectRef.current = null;
        setPsInspectRecord(rows.find((row) => row.session_id === wanted) ?? null);
      } else {
        setPsInspectRecord(refreshRecord);
      }
      setPsStopTarget((current) => {
        const refreshed = refreshRecord(current);
        return refreshed && persistentSessionActive(refreshed) ? refreshed : null;
      });
      setPsRevokeTarget((current) => {
        const refreshed = refreshRecord(current);
        return refreshed && persistentSessionActive(refreshed) ? refreshed : null;
      });
      if (rows.length < 2 && !options.paginated) setPsSearch("");
      setPsSelectedId((prev) => {
        if (pendingUrlPsRef.current) {
          const wanted = pendingUrlPsRef.current;
          pendingUrlPsRef.current = null;
          if (rows.some((s) => s.session_id === wanted)) return wanted;
        }
        if (prev && rows.some((s) => s.session_id === prev)) return prev;
        if (prev && options.preserveMissingSelection) return prev;
        return rows[0]?.session_id ?? null;
      });
    },
    [],
  );

  const navigatePersistentHistory = async (direction: "prev" | "next" | "active_more") => {
    const signal = abortRef.current?.signal;
    if (
      typeof api.persistentSessionPages !== "function" ||
      !signal ||
      signal.aborted ||
      psPageBusy.current
    ) {
      return;
    }
    let nextStack = psHistoryStack.current;
    let activeCursor: string | null = null;
    if (direction === "next") {
      if (!psHistoryNext) return;
      nextStack = [...psHistoryStack.current, psHistoryNext];
    } else if (direction === "prev") {
      if (psHistoryStack.current.length <= 1) return;
      nextStack = psHistoryStack.current.slice(0, -1);
    } else if (direction === "active_more") {
      if (!psActiveNext) return;
      activeCursor = psActiveNext;
    }

    const gen = ++psPageGen.current;
    psPageBusy.current = true;
    setPsPagePending(true);
    setPsPageError(null);
    psPendingRetry.current = { direction, historyStack: nextStack, activeCursor };

    try {
      const page: PersistentSessionPageResponseV2 =
        direction === "active_more"
          ? await api.persistentSessionPages(
              { activeCursor, activeLimit: 50, historyLimit: 0 },
              signal,
            )
          : await api.persistentSessionPages(
              {
                activeLimit: 50,
                historyCursor: nextStack.at(-1) ?? null,
                historyLimit: 50,
              },
              signal,
            );
      if (signal.aborted || gen !== psPageGen.current) return;
      psPendingRetry.current = null;
      if (direction === "active_more") {
        const appendedActive = mergePersistentPageRows(psActiveItemsRef.current, page.active.items);
        psActivePagesRef.current += 1;
        psActiveItemsRef.current = appendedActive;
        psActiveNextRef.current = page.active.next_cursor;
        setPsActiveItems(appendedActive);
        setPsActiveNext(page.active.next_cursor);
        const merged = mergePersistentPageRows(appendedActive, psHistoryItems);
        applyPersistentSessionRows(merged, { paginated: true, preserveMissingSelection: true });
      } else {
        // AUI-1585: Preserve already-loaded extra active pages (#51+) when browsing history pages,
        // pruning only sessions explicitly observed terminal in the returned history page.
        const confirmedTerminalIds = new Set(
          page.history.items.filter((s) => !persistentSessionActive(s)).map((s) => s.session_id),
        );
        const nextActive =
          psActivePagesRef.current > 1
            ? mergePersistentPageRows(
                page.active.items,
                psActiveItemsRef.current.filter((s) => !confirmedTerminalIds.has(s.session_id)),
              )
            : page.active.items;
        const nextActiveCursor = psActivePagesRef.current > 1 ? psActiveNextRef.current : page.active.next_cursor;
        psHistoryStack.current = nextStack;
        psActiveItemsRef.current = nextActive;
        psActiveNextRef.current = nextActiveCursor;
        setPsHistoryPageIndex(nextStack.length);
        setPsActiveItems(nextActive);
        setPsHistoryItems(page.history.items);
        setPsActiveNext(nextActiveCursor);
        setPsHistoryNext(page.history.next_cursor);
        const merged = mergePersistentPageRows(nextActive, page.history.items);
        applyPersistentSessionRows(merged, { paginated: true, preserveMissingSelection: true });
      }
    } catch (reason) {
      if (!signal.aborted && gen === psPageGen.current && !(reason instanceof HumanSuperseded)) {
        // FIAB-046: Preserve visible items, selected session, and all drafts on transient page error.
        setPsPageError(
          (reason instanceof Error && reason.message.trim()) ||
            (locale === "fr"
              ? "Échec du chargement de cette page d’historique. Votre sélection et vos brouillons sont conservés."
              : "Failed to load this history page. Your selection and drafts have been preserved."),
        );
      }
    } finally {
      if (!signal.aborted && gen === psPageGen.current) {
        psPageBusy.current = false;
        setPsPagePending(false);
      }
    }
  };

  const retryPersistentPage = async () => {
    const pending = psPendingRetry.current;
    if (!pending) {
      await loadTargetsAndSessions();
      return;
    }
    const signal = abortRef.current?.signal;
    if (
      typeof api.persistentSessionPages !== "function" ||
      !signal ||
      signal.aborted ||
      psPageBusy.current
    ) {
      return;
    }
    const gen = ++psPageGen.current;
    psPageBusy.current = true;
    setPsPagePending(true);
    setPsPageError(null);
    try {
      const page =
        pending.direction === "active_more"
          ? await api.persistentSessionPages(
              { activeCursor: pending.activeCursor, activeLimit: 50, historyLimit: 0 },
              signal,
            )
          : await api.persistentSessionPages(
              {
                activeLimit: 50,
                historyCursor: pending.historyStack.at(-1) ?? null,
                historyLimit: 50,
              },
              signal,
            );
      if (signal.aborted || gen !== psPageGen.current) return;
      psPendingRetry.current = null;
      if (pending.direction === "active_more") {
        const appendedActive = mergePersistentPageRows(psActiveItemsRef.current, page.active.items);
        psActivePagesRef.current += 1;
        psActiveItemsRef.current = appendedActive;
        psActiveNextRef.current = page.active.next_cursor;
        setPsActiveItems(appendedActive);
        setPsActiveNext(page.active.next_cursor);
        const merged = mergePersistentPageRows(appendedActive, psHistoryItems);
        applyPersistentSessionRows(merged, { paginated: true, preserveMissingSelection: true });
      } else {
        const confirmedTerminalIds = new Set(
          page.history.items.filter((s) => !persistentSessionActive(s)).map((s) => s.session_id),
        );
        const nextActive =
          psActivePagesRef.current > 1
            ? mergePersistentPageRows(
                page.active.items,
                psActiveItemsRef.current.filter((s) => !confirmedTerminalIds.has(s.session_id)),
              )
            : page.active.items;
        const nextActiveCursor = psActivePagesRef.current > 1 ? psActiveNextRef.current : page.active.next_cursor;
        psHistoryStack.current = pending.historyStack;
        psActiveItemsRef.current = nextActive;
        psActiveNextRef.current = nextActiveCursor;
        setPsHistoryPageIndex(pending.historyStack.length);
        setPsActiveItems(nextActive);
        setPsHistoryItems(page.history.items);
        setPsActiveNext(nextActiveCursor);
        setPsHistoryNext(page.history.next_cursor);
        const merged = mergePersistentPageRows(nextActive, page.history.items);
        applyPersistentSessionRows(merged, { paginated: true, preserveMissingSelection: true });
      }
    } catch (reason) {
      if (!signal.aborted && gen === psPageGen.current && !(reason instanceof HumanSuperseded)) {
        setPsPageError(
          (reason instanceof Error && reason.message.trim()) ||
            (locale === "fr"
              ? "Échec du chargement de cette page d’historique. Votre sélection et vos brouillons sont conservés."
              : "Failed to load this history page. Your selection and drafts have been preserved."),
        );
      }
    } finally {
      if (!signal.aborted && gen === psPageGen.current) {
        psPageBusy.current = false;
        setPsPagePending(false);
      }
    }
  };

  const loadTargetsAndSessions = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (!hasLoadedOnceRef.current) {
      setSessionsLoading(true);
      if (offers.prepare && context.mode === "personal") setTargetsLoading(true);
    }
    let psRefreshGen = psPageGen.current;
    const refreshHistoryStack = [...psHistoryStack.current];
    if (persistentEnabled) {
      setPsLoading(true);
      setPsReadFailed(false);
      setPsPageError(null);
      // AUI-1586 & AUI-4395: Share generation counter between refresh and pagination so a late refresh
      // can never overwrite a newer history page navigation.
      psPageBusy.current = false;
      psPendingRetry.current = null;
      setPsPagePending(false);
      psRefreshGen = ++psPageGen.current;
    }

    const workspacesEnabled = capabilities?.features.aifm_mode2_enabled !== false;
    if (workspacesEnabled && typeof api.listPersistentWorkspaces === "function") {
      setWsLoading(true);
    }
    if (
      workspacesEnabled &&
      context.mode === "administration" &&
      typeof api.listEphemeralSandboxes === "function"
    ) {
      setEphLoading(true);
    }
    setSessionsLoadError(null);
    resourceBusy.current = true;
    setResourcePending(true);
    setResourceError(null);
    targetBusy.current = true;
    setTargetError(null);
    const usePaginatedPs = persistentEnabled && typeof api.persistentSessionPages === "function";
    const readPersistentWindow = async (): Promise<{ page: PersistentSessionPageResponseV2; pagesRead: number }> => {
      const first = await api.persistentSessionPages(
        {
          activeLimit: 50,
          historyCursor: refreshHistoryStack.at(-1) ?? null,
          historyLimit: 50,
        },
        controller.signal,
      );
      let activeRows = first.active.items;
      let activeNext = first.active.next_cursor;
      let pagesRead = 1;
      while (activeNext && pagesRead < psActivePagesRef.current) {
        controller.signal.throwIfAborted();
        if (psRefreshGen !== psPageGen.current) {
          return {
            page: {
              ...first,
              active: { items: activeRows, has_more: activeNext !== null, next_cursor: activeNext },
            },
            pagesRead,
          };
        }
        const extra = await api.persistentSessionPages(
          { activeCursor: activeNext, activeLimit: 50, historyLimit: 0 },
          controller.signal,
        );
        activeRows = mergePersistentPageRows(activeRows, extra.active.items);
        activeNext = extra.active.next_cursor;
        pagesRead += 1;
      }
      return {
        page: {
          ...first,
          active: { items: activeRows, has_more: activeNext !== null, next_cursor: activeNext },
        },
        pagesRead,
      };
    };
    const persistentRead = Promise.allSettled([
      usePaginatedPs
        ? readPersistentWindow()
        : persistentEnabled
          ? api.persistentSessions(controller.signal)
          : Promise.resolve(null),
    ]).then(([psRes]) => {
      if (controller.signal.aborted) return;
      if (persistentEnabled && psRefreshGen !== psPageGen.current) {
        setPsLoading(false);
        return;
      }
      if (psRes.status === "fulfilled" && psRes.value) {
        setPsReadFailed(false);
        if (usePaginatedPs) {
          const { page, pagesRead } = psRes.value as {
            page: PersistentSessionPageResponseV2;
            pagesRead: number;
          };
          psActivePagesRef.current = pagesRead;
          setPsPaginatedMode(true);
          psActiveItemsRef.current = page.active.items;
          psActiveNextRef.current = page.active.next_cursor;
          setPsActiveItems(page.active.items);
          setPsHistoryItems(page.history.items);
          setPsActiveNext(page.active.next_cursor);
          setPsHistoryNext(page.history.next_cursor);
          setPsHistoryPageIndex(refreshHistoryStack.length);
          const merged = mergePersistentPageRows(page.active.items, page.history.items);
          applyPersistentSessionRows(merged, {
            paginated: true,
            preserveMissingSelection: refreshHistoryStack.length > 1 || pagesRead > 1,
          });
        } else {
          const rows = psRes.value as PersistentSessionRecordV1[];
          setPsPaginatedMode(false);
          const activeRows = rows.filter(persistentSessionActive);
          psActiveItemsRef.current = activeRows;
          psActiveNextRef.current = null;
          setPsActiveItems(activeRows);
          setPsHistoryItems(rows.filter((s) => !persistentSessionActive(s)));
          setPsActiveNext(null);
          setPsHistoryNext(null);
          applyPersistentSessionRows(rows, { paginated: false, preserveMissingSelection: false });
        }
      } else if (psRes.status === "rejected" && !(psRes.reason instanceof HumanSuperseded)) {
        setPsReadFailed(true);
        setPersistentSessions([]);
        // Keep only the selection key (and confirmed history cursor & drafts) across a transient 5xx failure.
        if (!(psRes.reason instanceof HumanApiError && psRes.reason.status >= 500)) {
          setPsSelectedId(null);
          psHistoryStack.current = [null];
          psActivePagesRef.current = 1;
          setPsHistoryPageIndex(1);
        }
        setPsInspectRecord(null);
        setPsStopTarget(null);
        setPsRevokeTarget(null);
        setPsLastExec(null);
        setPsLastCheckpoint(null);
      }
      setPsLoading(false);
    });

    // AUI-1587: Publish Unleash workspaces & ephemeral sandboxes independently so slow multi-page
    // target/resource reads never delay workspace availability, errors, or actions.
    const workspacesRead = Promise.allSettled([
      workspacesEnabled && typeof api.listPersistentWorkspaces === "function"
        ? api.listPersistentWorkspaces(controller.signal)
        : Promise.resolve([]),
    ]).then(([wsRes]) => {
      if (controller.signal.aborted) return;
      if (wsRes.status === "fulfilled" && wsRes.value) {
        const wsRows = wsRes.value;
        setUnleashWorkspaces(wsRows);
        setWsReadFailed(false);
        setWsLoadedOnce(true);
        if (pendingUrlWsInspectRef.current) {
          const wanted = pendingUrlWsInspectRef.current;
          pendingUrlWsInspectRef.current = null;
          setWsInspectTarget(wsRows.find((row) => row.workspace_id === wanted) ?? null);
        } else {
          setWsInspectTarget((current) =>
            current ? wsRows.find((row) => row.workspace_id === current.workspace_id) ?? null : null,
          );
        }
        setWsPauseTarget((current) => {
          if (!current) return null;
          const refreshed = wsRows.find((row) => row.workspace_id === current.workspace_id);
          return refreshed && refreshed.state === "RUNNING" ? refreshed : null;
        });
        setWsKillTarget((current) => {
          if (!current) return null;
          const refreshed = wsRows.find((row) => row.workspace_id === current.workspace_id);
          return refreshed && refreshed.state !== "KILLED" ? refreshed : null;
        });
      } else if (wsRes.status === "rejected" && !(wsRes.reason instanceof HumanSuperseded)) {
        setWsReadFailed(true);
        setWsPauseTarget(null);
        setWsKillTarget(null);
        setWsInspectTarget(null);
        if (!(wsRes.reason instanceof HumanApiError && wsRes.reason.status >= 500)) {
          setUnleashWorkspaces([]);
        }
      }
      setWsLoading(false);
    });

    const ephemeralRead = Promise.allSettled([
      workspacesEnabled &&
      context.mode === "administration" &&
      typeof api.listEphemeralSandboxes === "function"
        ? api.listEphemeralSandboxes(controller.signal)
        : Promise.resolve(null),
    ]).then(([ephRes]) => {
      if (controller.signal.aborted) return;
      if (ephRes.status === "fulfilled") {
        setEphemeralSandboxes(ephRes.value);
        setEphReadFailed(false);
      } else if (ephRes.status === "rejected" && !(ephRes.reason instanceof HumanSuperseded)) {
        setEphReadFailed(true);
        setEphemeralSandboxes(null);
      }
      setEphLoading(false);
    });

    const [targetsRes, resourcesRes, workersRes] = await Promise.allSettled([
      offers.prepare && context.mode === "personal"
        ? readTargetWindow(controller.signal)
        : Promise.resolve(null),
      api.resources(resourceHistory.current.at(-1) ?? null, controller.signal, 50),
      canWorkers ? api.workers(null, controller.signal, 50) : Promise.resolve(null),
    ]);

    if (controller.signal.aborted) return;

    let firstSessionErr: string | null = null;
    targetBusy.current = false;
    setTargetsReadFailed(targetsRes.status === "rejected");
    if (targetsRes.status === "fulfilled" && targetsRes.value) {
      targetDepth.current = targetsRes.value.pages;
      setTargetNext(targetsRes.value.next);
      setTargets(targetsRes.value.items);
    } else if (targetsRes.status === "rejected" && !(targetsRes.reason instanceof HumanSuperseded)) {
      setTargets([]);
      setTargetNext(null);
      targetDepth.current = 1;
      firstSessionErr ??= (targetsRes.reason instanceof Error && targetsRes.reason.message.trim()) || t("unavailable");
    }
    resourceBusy.current = false;
    setResourcePending(false);
    if (resourcesRes.status === "fulfilled" && resourcesRes.value) {
      showSessionPage(resourcesRes.value, resourceHistory.current);
    } else if (resourcesRes.status === "rejected" && !(resourcesRes.reason instanceof HumanSuperseded)) {
      setSessions([]);
      setResourcePage(null);
      // A server failure hides the rows but does not invalidate the last confirmed cursor.
      if (!(resourcesRes.reason instanceof HumanApiError && resourcesRes.reason.status >= 500)) {
        resourceHistory.current = [null];
      }
      firstSessionErr = (resourcesRes.reason instanceof Error && resourcesRes.reason.message.trim()) || t("unavailable");
    }
    if (workersRes.status === "fulfilled" && workersRes.value) {
      setWorkers(workersRes.value.items);
      setWorkersHasMore(Boolean(workersRes.value.has_more || workersRes.value.next_cursor));
    } else if (workersRes.status === "rejected" && !(workersRes.reason instanceof HumanSuperseded)) {
      setWorkers([]);
      setWorkersHasMore(false);
      firstSessionErr ??= workersRes.reason instanceof Error ? workersRes.reason.message : t("unavailable");
    }
    setSessionsLoadError(firstSessionErr);
    hasLoadedOnceRef.current = true;
    setTargetsLoading(false);
    setSessionsLoading(false);
    await Promise.all([persistentRead, workspacesRead, ephemeralRead]);
  }, [api, applyPersistentSessionRows, canWorkers, capabilities?.features.aifm_mode2_enabled, context.mode, mergePersistentPageRows, offers.prepare, persistentEnabled, readTargetWindow, showSessionPage, t]);

  useEffect(() => {
    void loadTargetsAndSessions();
    return () => abortRef.current?.abort();
  }, [loadTargetsAndSessions, refreshSignal]);

  // AUI-1785, AUI-1601 & AUI-4643: Disambiguate homonymous business workspace options, track unassigned count & reconcile stale filter.
  const wsOptions = useMemo(
    () => disambiguateWorkspaceOptions(collectDataWorkspaceOptions(unleashWorkspaces, locale)),
    [locale, unleashWorkspaces],
  );
  const wsLabelById = useMemo(
    () => new Map(wsOptions.map((opt) => [opt.id, opt.label])),
    [wsOptions],
  );
  const wsUnassignedCount = useMemo(
    () =>
      unleashWorkspaces.filter(
        (ws) => !(typeof ws.data_workspace_id === "string" && ws.data_workspace_id.trim().length > 0),
      ).length,
    [unleashWorkspaces],
  );
  const hasMixedDataWorkspaces = wsOptions.length > 0 && wsUnassignedCount > 0;
  useEffect(() => {
    if (!wsLoadedOnce || wsLoading || wsReadFailed || unleashWorkspaces.length === 0) return;
    if (
      wsDataWorkspaceFilter !== "all" &&
      !(wsDataWorkspaceFilter === UNSPECIFIED_DATA_WORKSPACE_FILTER && hasMixedDataWorkspaces) &&
      !wsOptions.some((opt) => opt.id === wsDataWorkspaceFilter)
    ) {
      setWsDataWorkspaceFilter("all");
    }
  }, [
    hasMixedDataWorkspaces,
    unleashWorkspaces.length,
    wsDataWorkspaceFilter,
    wsLoadedOnce,
    wsLoading,
    wsOptions,
    wsReadFailed,
  ]);

  const handleEphemeralSandboxKill = async (
    sandbox: EphemeralSandboxViewV1,
    reason: string,
  ): Promise<boolean | string> => {
    if (!canDataWorkspaceKillSwitch) {
      const denied =
        locale === "fr"
          ? "Droit d’arrêt de session indisponible dans ce contexte."
          : "Session stop permission is not available in this context.";
      toast.error(denied);
      return denied;
    }
    if (ephemeralBusyRef.current.has(sandbox.operation_id)) return false;
    ephemeralBusyRef.current.add(sandbox.operation_id);
    setEphemeralBusy(sandbox.operation_id, true);
    try {
      const receipt = await api.killEphemeralSandbox(sandbox.operation_id, reason);
      if (receipt.display_status === "DESTROYED") {
        toast.success(locale === "fr" ? "Destruction de la sandbox confirmée" : "Sandbox destruction confirmed");
      } else {
        notifyInfo(locale === "fr" ? "Arrêt demandé, destruction à confirmer" : "Stop requested, awaiting cleanup");
      }
      await loadTargetsAndSessions();
      return true;
    } catch (err) {
      const msg =
        err instanceof Error && err.message.trim()
          ? err.message
          : locale === "fr"
            ? "Impossible d’arrêter la sandbox éphémère."
            : "Could not stop ephemeral sandbox.";
      toast.error(msg);
      return msg;
    } finally {
      ephemeralBusyRef.current.delete(sandbox.operation_id);
      setEphemeralBusy(sandbox.operation_id, false);
    }
  };

  const handleOpenWorkspaceUi = (ws: PersistentWorkspaceRecordV1) => {
    // UX-01 / PISTE-GUARD-04: Never submit a cross-origin POST form to /_exchange.
    // Navigate via History API to the dedicated same-origin launch flow /workspaces/:id/launch
    // which auto-wakes PAUSED/STOPPED workspaces and hands off safely via /_auth/launch.
    navigateSpa(`/workspaces/${encodeURIComponent(ws.workspace_id)}/launch`);
  };

  const handleWorkspacePause = async (ws: PersistentWorkspaceRecordV1) => {
    if (wsReadFailed || !canStop || wsBusyRef.current.has(ws.workspace_id) || wsBusyIds.has(ws.workspace_id)) return;
    wsBusyRef.current.add(ws.workspace_id);
    setWorkspaceBusy(ws.workspace_id, true);
    try {
      const paused = await api.pausePersistentWorkspace(ws.workspace_id, "dashboard_pause");
      if (paused.state !== "PAUSED") {
        throw new Error(
          locale === "fr"
            ? "L’arrêt de l’espace n’est pas confirmé."
            : "Workspace stop is not confirmed.",
        );
      }
      setWsPauseTarget(null);
      toast.success(
        locale === "fr"
          ? `Espace « ${ws.label} » mis en veille (volume préservé).`
          : `Workspace "${ws.label}" paused (volume preserved).`,
      );
      await loadTargetsAndSessions();
    } catch (err) {
      if (!(err instanceof HumanSuperseded)) {
        toast.error(err instanceof Error ? err.message : String(err));
        // The control may already have committed PAUSED before the runtime failed.
        await loadTargetsAndSessions();
      }
    } finally {
      wsBusyRef.current.delete(ws.workspace_id);
      setWorkspaceBusy(ws.workspace_id, false);
    }
  };

  const handleWorkspaceKillConfirm = async () => {
    if (!wsKillTarget || wsReadFailed || !canStop || wsBusyRef.current.has(wsKillTarget.workspace_id) || wsBusyIds.has(wsKillTarget.workspace_id)) return;
    const target = wsKillTarget;
    const requestedReason = wsKillReason.trim();
    const requestedRemoveVolume = wsKillRemoveVolume;
    wsBusyRef.current.add(target.workspace_id);
    setWorkspaceBusy(target.workspace_id, true);
    setWsKillSubmitted({ reason: requestedReason, removeVolume: requestedRemoveVolume });
    try {
      const resp = await api.killPersistentWorkspace(
        target.workspace_id,
        requestedReason || "dashboard_kill_switch",
        requestedRemoveVolume,
      );
      const volumeRetainedNote =
        requestedRemoveVolume && !resp.volume_removed
          ? locale === "fr"
            ? " Volume conservé par la politique de stockage (purge non attestée)."
            : " Volume retained by storage policy (erasure not attested)."
          : "";
      const revokedSessionsLabel = pluralCount(
        resp.ui_sessions_revoked,
        locale,
        ["session d’interface révoquée", "sessions d’interface révoquées"],
        ["UI session revoked", "UI sessions revoked"],
      );
      toast.success(
        (locale === "fr"
          ? `Arrêt d’urgence activé sur « ${target.label} » (${revokedSessionsLabel}).`
          : `Emergency stop activated on "${target.label}" (${revokedSessionsLabel}).`) +
          volumeRetainedNote,
      );
      setWsKillTarget(null);
      setWsKillReason("");
      setWsKillRemoveVolume(false);
      await loadTargetsAndSessions();
    } catch (err) {
      if (!(err instanceof HumanSuperseded)) {
        toast.error(err instanceof Error ? err.message : String(err));
        await loadTargetsAndSessions();
      }
    } finally {
      wsBusyRef.current.delete(target.workspace_id);
      setWorkspaceBusy(target.workspace_id, false);
      setWsKillSubmitted(null);
    }
  };

  const handleDataWorkspaceKillConfirm = async () => {
    if (!dwsKillTarget || dwsKillBusy || dwsKillBusyRef.current) return;
    // AUI-1599: Never swallow a missing stop right silently; explain why the confirmation cannot proceed.
    if (!canDataWorkspaceKillSwitch) {
      toast.error(
        locale === "fr"
          ? "Le droit d’arrêt collectif n’est plus disponible dans ce contexte."
          : "Collective emergency stop permission is no longer available in this context.",
      );
      setDwsKillTarget(null);
      return;
    }
    const target = dwsKillTarget;
    const requestedReason = dwsKillReason.trim();
    const requestedVolumeRemoval = dwsKillRemoveVolumes;
    dwsKillBusyRef.current = true;
    setDwsKillBusy(true);
    setDwsKillSubmitted({ reason: requestedReason, removeVolumes: requestedVolumeRemoval });
    try {
      const resp = await api.killDataWorkspace(
        target.id,
        requestedReason || "dashboard_data_workspace_kill_switch",
        requestedVolumeRemoval,
      );
      const wsSummary = pluralCount(
        resp.killed_persistent_workspace_ids.length,
        locale,
        ["espace traité", "espaces traités"],
        ["workspace processed", "workspaces processed"],
      );
      const runsSummary = pluralCount(
        resp.revoked_mission_ids.length,
        locale,
        ["exécution révoquée", "exécutions révoquées"],
        ["run revoked", "runs revoked"],
      );
      const uiSummary = pluralCount(
        resp.ui_sessions_revoked,
        locale,
        ["session d’interface révoquée", "sessions d’interface révoquées"],
        ["UI session revoked", "UI sessions revoked"],
      );
      const volumeNote = requestedVolumeRemoval
        ? locale === "fr"
          ? " Retrait des volumes demandé (suppression physique soumise à la politique de stockage)."
          : " Volume removal requested (physical erasure remains subject to storage policy)."
        : "";
      // AUI-1589: Distinguish confirmed cleanup from cleanup still pending verification.
      if (resp.cleanup_confirmed) {
        toast.success(
          (locale === "fr"
            ? `Arrêt d’urgence exécuté sur « ${target.label} » (${wsSummary}, ${runsSummary}, ${uiSummary}) · nettoyage confirmé.`
            : `Emergency stop executed on "${target.label}" (${wsSummary}, ${runsSummary}, ${uiSummary}) · cleanup confirmed.`) +
            volumeNote,
        );
      } else {
        notifyInfo(
          (locale === "fr"
            ? `Arrêt d’urgence demandé sur « ${target.label} » (${wsSummary}, ${runsSummary}, ${uiSummary}) · nettoyage en attente de confirmation (vérification requise).`
            : `Emergency stop requested on "${target.label}" (${wsSummary}, ${runsSummary}, ${uiSummary}) · cleanup pending confirmation (verification required).`) +
            volumeNote,
        );
      }
      setDwsKillTarget(null);
      setDwsKillReason("");
      setDwsKillRemoveVolumes(false);
      await loadTargetsAndSessions();
    } catch (err) {
      if (!(err instanceof HumanSuperseded)) {
        toast.error(err instanceof Error ? err.message : String(err));
        await loadTargetsAndSessions();
      }
    } finally {
      dwsKillBusyRef.current = false;
      setDwsKillBusy(false);
      setDwsKillSubmitted(null);
    }
  };

  useEffect(() => {
    const field = instructionField.current;
    const key = visibleDraftKey.current;
    if (field) {
      pendingCaret.current =
        key && field.ownerDocument?.activeElement === field
          ? {
              key,
              start: field.selectionStart,
              end: field.selectionEnd,
              direction: field.selectionDirection,
            }
          : null;
    }
    setConvError(null);
    setConversation(null);
    setConvObservedAt(null);
    if (!canMessage || !selectedSessionId || !isNonNilCanonicalUuid(selectedSessionId)) {
      setConvLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setConvLoading(true);
    void api.sessionConversation(selectedSessionId, signal).then(
      view => {
        if (!signal.aborted) {
          setConversation(view);
          setConvObservedAt(new Date().toISOString());
          setNowMs(Date.now());
        }
      },
      err => {
        if (!signal.aborted && !(err instanceof HumanSuperseded))
          setConvError((err instanceof Error && err.message.trim()) || t("unavailable"));
      },
    ).finally(() => { if (!signal.aborted) setConvLoading(false); });
    return () => controller.abort();
  }, [api, canMessage, selectedSessionId, conversationRevision, refreshSignal, t]);

  // AUI-1615 & R2-V1-AUI-1620: Update local clock exactly at prepareReceipt or conversation expiration deadline,
  // re-arming automatically for subsequent deadlines via nowMs.
  useEffect(() => {
    const now = Math.max(Date.now(), nowMs);
    const deadlines: number[] = [];
    if (prepareReceipt && !launchReceipt) {
      const tExp = Date.parse(prepareReceipt.expires_at);
      if (Number.isFinite(tExp) && tExp > now) deadlines.push(tExp);
    }
    if (conversation?.status === "active" && conversation.expires_at) {
      const cExp = Date.parse(conversation.expires_at);
      if (Number.isFinite(cExp) && cExp > now) deadlines.push(cExp);
    }
    if (deadlines.length === 0) return;
    const nextAt = Math.min(...deadlines);
    const delay = Math.min(2_147_483_647, Math.max(10, nextAt - now + 15));
    const timer = setTimeout(() => setNowMs(Date.now()), delay);
    unrefTimer(timer);
    return () => clearTimeout(timer);
  }, [conversation?.expires_at, conversation?.status, launchReceipt, nowMs, prepareReceipt]);

  // R2-V1-AUI-1590: Bounded, budget-respecting follow-up refresh while a message delivery is in flight
  // AND bounded visibilitychange refresh on tab return, without resetting the session budget on input_epoch.
  const convFollowUpCountRef = useRef(0);
  const convVisibilityRefreshCountRef = useRef(0);
  useEffect(() => {
    convFollowUpCountRef.current = 0;
    convVisibilityRefreshCountRef.current = 0;
  }, [selectedSessionId]);

  useEffect(() => {
    if (
      typeof document === "undefined" ||
      typeof document.addEventListener !== "function" ||
      !canMessage ||
      !selectedSessionId ||
      conversation?.status !== "active"
    ) {
      return;
    }
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (api.readBudgetStopped) return;
      if (convVisibilityRefreshCountRef.current >= 4) return;
      convVisibilityRefreshCountRef.current += 1;
      refreshConversation((n) => n + 1);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      if (typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [api, canMessage, conversation?.status, selectedSessionId]);
  const activeEpochMessages = useMemo(
    () =>
      conversation?.messages?.filter((message) => message.input_epoch === conversation.input_epoch) ?? [],
    [conversation],
  );
  const lastMessage = activeEpochMessages.at(-1);
  const latestSteps = lastMessage?.steps ?? [];
  const latestState = latestSteps.at(-1)?.state;
  const hasInFlightDelivery =
    conversation?.status === "active" &&
    (latestState === "queued" ||
      latestState === "emission_authorized" ||
      latestState === "transmitted" ||
      (lastReceipt !== null &&
        lastReceipt.session_id === selectedSessionId &&
        lastReceipt.input_epoch === conversation.input_epoch &&
        (lastReceipt.status === "queued" || lastReceipt.status === "transmitted")));

  useEffect(() => {
    if (!canMessage || !hasInFlightDelivery || convLoading || api.readBudgetStopped) return;
    if (convFollowUpCountRef.current >= 4) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const delayMs = 4000 * (convFollowUpCountRef.current + 1);
    const timer = setTimeout(() => {
      if (api.readBudgetStopped) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      convFollowUpCountRef.current += 1;
      refreshConversation((n) => n + 1);
    }, delayMs);
    unrefTimer(timer);
    return () => clearTimeout(timer);
  }, [api, canMessage, convLoading, hasInFlightDelivery]);

  useEffect(() => {
    if (convLoading) return;
    const caret = pendingCaret.current;
    pendingCaret.current = null;
    const field = instructionField.current;
    if (!field || !caret || caret.key !== draftKey) return;
    if (field.ownerDocument?.activeElement !== field.ownerDocument?.body) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(caret.start, caret.end, caret.direction);
  }, [convLoading, draftKey]);

  const refreshAfterPersistentError = async (err: unknown) => {
    if (err instanceof HumanSuperseded || abortRef.current?.signal.aborted) return;
    if (err instanceof Error && err.name === "AbortError") return;
    toast.error(err instanceof Error ? err.message : t("unavailable"));
    // The operation may have completed even though its reply was lost.
    await loadTargetsAndSessions();
  };

  const handlePsAction = async (
    record: PersistentSessionRecordV1,
    action: "attach" | "detach" | "checkpoint" | "stop",
  ) => {
    if (psBusyId || psBusyRef.current) return;
    psBusyRef.current = true;
    setPsBusyAction({ sessionId: record.session_id, kind: action });
    try {
      if (action === "attach") {
        await api.attachPersistentSession(record.session_id);
        toast.success(locale === "fr" ? "Session rattachée." : "Session attached.");
      } else if (action === "detach") {
        await api.detachPersistentSession(record.session_id);
        notifyInfo(locale === "fr" ? "Session détachée (active en arrière-plan)." : "Session detached.");
      } else if (action === "checkpoint") {
        const receipt = await api.checkpointPersistentSession(record.session_id);
        setPsLastCheckpoint(receipt);
        toast.success(locale === "fr" ? "Point de sauvegarde vérifié enregistré." : "Verified checkpoint saved.");
      } else if (action === "stop") {
        await api.stopPersistentSession(record.session_id, false);
        setPsStopTarget(null);
        toast.success(locale === "fr" ? "Session arrêtée proprement (volume conservé)." : "Session stopped cleanly (volume preserved).");
      }
      await loadTargetsAndSessions();
    } catch (err) {
      await refreshAfterPersistentError(err);
    } finally {
      psBusyRef.current = false;
      setPsBusyAction(null);
    }
  };

  const handlePsExec = async (record: PersistentSessionRecordV1) => {
    if (!psDraft || psSelectedId !== record.session_id || psBusyId || psBusyRef.current) return;
    const argv = tokenizeStructuredArgv(psCmdDraft);
    // Input mistakes stay next to the field (cleared on edit) instead of a sticky error toast.
    if (!argv) {
      setPsCmdError({
        sessionId: record.session_id,
        message: locale === "fr" ? "Fermez les guillemets de la commande." : "Close the unmatched quote in the command.",
      });
      return;
    }
    if (!argv[0]?.trim()) {
      setPsCmdError({
        sessionId: record.session_id,
        message: locale === "fr" ? "Indiquez le programme à exécuter." : "Enter a program to run.",
      });
      return;
    }
    psBusyRef.current = true;
    setPsBusyAction({ sessionId: record.session_id, kind: "exec" });
    try {
      const res = await api.execPersistentSession(record.session_id, argv);
      setPsLastExec(res);
      setPsDrafts((current) => {
        if (current.get(record.session_id) !== psDraft) return current;
        const next = new Map(current);
        next.delete(record.session_id);
        return next;
      });
      const message =
        locale === "fr"
          ? `Commande terminée (code ${res.exit_code} · ${res.duration_ms} ms)`
          : `Command finished (exit ${res.exit_code} · ${res.duration_ms} ms)`;
      if (res.exit_code !== 0) toast.error(message);
      else if (res.stdout_truncated || res.stderr_truncated) {
        notifyInfo(message + (locale === "fr" ? " · Sortie incomplète" : " · Incomplete output"));
      } else toast.success(message);
      await loadTargetsAndSessions();
    } catch (err) {
      await refreshAfterPersistentError(err);
    } finally {
      psBusyRef.current = false;
      setPsBusyAction(null);
    }
  };

  const handlePsRevokeConfirm = async () => {
    if (!psRevokeTarget || psBusyId || psBusyRef.current) return;
    const requestedReason = psRevokeReason.trim();
    const requestedVolumeRemoval = psRevokeRemoveVolume;
    psBusyRef.current = true;
    setPsBusyAction({ sessionId: psRevokeTarget.session_id, kind: "revoke" });
    setPsRevokeSubmitted({ reason: requestedReason, removeVolume: requestedVolumeRemoval });
    try {
      // AUI-1591: Pass explicit operator choice for remove_workspace_volume (default false) instead of hardcoded true.
      const outcome = await api.revokePersistentSession(
        psRevokeTarget.session_id,
        requestedReason || (locale === "fr" ? "Arrêt d’urgence opérateur" : "Operator emergency stop"),
        requestedVolumeRemoval,
      );
      const volumeNote = requestedVolumeRemoval
        ? locale === "fr"
          ? " · retrait du volume demandé."
          : " · volume removal requested."
        : locale === "fr"
          ? " · volume conservé."
          : " · volume preserved.";
      if (outcome.audit === "unavailable") {
        notifyInfo(
          (locale === "fr"
            ? "Arrêt d’urgence exécuté immédiatement · audit de clôture temporairement indisponible (rattrapage en attente)"
            : "Emergency stop executed immediately · closure audit temporarily unavailable (queued for catch-up)") +
            volumeNote,
        );
      } else {
        toast.success(`${t("stopSent")}${volumeNote}`);
      }
      setPsRevokeTarget(null);
      setPsRevokeReason("");
      setPsRevokeRemoveVolume(false);
      await loadTargetsAndSessions();
    } catch (err) {
      await refreshAfterPersistentError(err);
    } finally {
      psBusyRef.current = false;
      setPsBusyAction(null);
      setPsRevokeSubmitted(null);
    }
  };

  const launchFailureText = () => launchJourney.phase === "unknown"
    ? locale === "fr"
      ? "Réponse perdue. Réessayez sans modifier la demande pour retrouver le résultat de la même opération."
      : "Reply lost. Retry without changing the request to reconcile the same operation."
    : launchJourney.error?.message ?? t("unavailable");

  // A manual reference is one pair. Never complete it from a different catalog selection.
  const manual = showAdvanced && Boolean(manualTargetId.trim() || manualRevision.trim());
  const manualProblems = useMemo(
    () => (manual ? targetReferenceProblems(manualTargetId, manualRevision) : []),
    [manual, manualRevision, manualTargetId],
  );
  const manualTargetError =
    manual && manualTargetId.trim().length > 0 && manualProblems.includes("target")
      ? humanTargetProblem("target", locale)
      : null;
  const manualRevisionError =
    manual && manualRevision.trim().length > 0 && manualProblems.includes("revision")
      ? humanTargetProblem("revision", locale)
      : null;
  const targetId = manual ? manualTargetId.trim() : selectedTargetId;
  const revStr = manual ? manualRevision.trim() : selectedTarget?.revision ?? "";
  const preparedTarget = prepareReceipt && targets.find(target =>
    target.launch_target_id === prepareReceipt.launch_target_id &&
    target.revision === String(prepareReceipt.target_revision),
  );
  const isPrepExpired =
    prepareReceipt !== null &&
    Number.isFinite(Date.parse(prepareReceipt.expires_at)) &&
    preparationExpired(prepareReceipt, nowMs);

  const handlePrepare = async () => {
    if (!targetId || !revStr || launchBusy || launchJourney.sending) return;
    // AUI-1592 / CLDB-020: Validate target & revision before BigInt conversion so invalid input never throws a raw SyntaxError.
    const problems = targetReferenceProblems(targetId, revStr);
    if (problems.length > 0) {
      const msg = problems.map((problem) => humanTargetProblem(problem, locale)).join(" ");
      setLaunchError(msg);
      toast.error(msg);
      return;
    }
    setLaunchBusy(true);
    setLaunchError(null);
    try {
      const revision = BigInt(revStr);
      const channel = !manual && useConversation ? selectedTarget?.conversation : null;
      const intent = JSON.stringify([targetId, revision.toString(), channel]);
      const phase = await launchJourney.prepare(intent, id => {
        if (deadline.current?.id !== id) {
          deadline.current = { id, expiresAt: new Date(Date.now() + SESSION_PREPARE_TTL_MS).toISOString() };
        }
        return api.sessionPrepare({
          version: 1,
          operation_id: id,
          launch_target_id: targetId,
          expected_target_revision: revision,
          expires_at: deadline.current.expiresAt,
          ...(channel ? { conversation: channel } : {}),
        });
      });
      if (phase !== "prepared") throw new Error(launchFailureText());
      setPrepareReceipt(launchJourney.preparation);
      setNowMs(Date.now());
      toast.success(locale === "fr" ? "Préparation validée par le contrôle." : "Session preparation validated.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("unavailable");
      setLaunchError(msg);
      toast.error(msg);
    } finally {
      setLaunchBusy(false);
    }
  };

  // AUI-1614: Re-read an existing preparation receipt by operation ID without creating a new preparation.
  const handleResumePreparation = async () => {
    const opId = resumeOpId.trim();
    if (!opId || resumingPrep || launchBusy || launchJourney.sending || typeof api.sessionPreparation !== "function") {
      return;
    }
    if (!isNonNilCanonicalUuid(opId)) {
      setResumePrepError(
        locale === "fr"
          ? "Indiquez une référence d’opération de préparation valide (UUID canonique)."
          : "Enter a valid preparation operation reference (canonical UUID).",
      );
      return;
    }
    setResumingPrep(true);
    setResumePrepError(null);
    setLaunchError(null);
    try {
      const receipt = await api.sessionPreparation(opId);
      launchJourney.resumePreparation(receipt);
      setPrepareReceipt(receipt);
      setLaunchReceipt(null);
      setNowMs(Date.now());
      if (Number.isFinite(Date.parse(receipt.expires_at)) && preparationExpired(receipt, Date.now())) {
        notifyInfo(
          locale === "fr"
            ? "Préparation retrouvée, mais son échéance est dépassée."
            : "Preparation found, but its deadline has passed.",
        );
      } else {
        toast.success(
          locale === "fr"
            ? "Préparation retrouvée et prête à être confirmée."
            : "Preparation retrieved and ready for confirmation.",
        );
      }
    } catch (err) {
      const isNotFound = err instanceof HumanApiError && err.status === 404;
      const msg = isNotFound
        ? locale === "fr"
          ? "Aucune préparation trouvée pour cette référence d’opération dans ce périmètre."
          : "No preparation found for this operation reference in this scope."
        : (err instanceof Error && err.message.trim()) || t("unavailable");
      setResumePrepError(msg);
    } finally {
      setResumingPrep(false);
    }
  };

  const handleLaunch = async () => {
    if (!prepareReceipt || launchBusy || launchJourney.sending) return;
    // AUI-1615: Refuse first confirmation of an expired preparation, while still allowing reconciliation of an unknown launch outcome.
    const expiredNow =
      Number.isFinite(Date.parse(prepareReceipt.expires_at)) &&
      preparationExpired(prepareReceipt, Date.now());
    if (expiredNow && !launchJourney.launchUnknown) {
      setNowMs(Date.now());
      const msg =
        locale === "fr"
          ? "Cette préparation a expiré. Préparez à nouveau la cible avant de lancer."
          : "This preparation has expired. Prepare the target again before launching.";
      setLaunchError(msg);
      toast.error(msg);
      return;
    }
    setLaunchBusy(true);
    setLaunchError(null);
    try {
      const phase = await launchJourney.launch(prepareReceipt.operation_id, operation_id => api.sessionLaunch({
        version: 1,
        operation_id,
        preparation_operation_id: prepareReceipt.operation_id,
        launch_target_id: prepareReceipt.launch_target_id,
        expected_target_revision: prepareReceipt.target_revision,
        preparation_input_hash: prepareReceipt.input_hash,
      }));
      const receipt = launchJourney.receipt;
      if (phase !== "launched" || !receipt) throw new Error(launchFailureText());
      setLaunchReceipt(receipt);
      resourceHistory.current = [null];
      // AUI-1593: Retain newly launched session B as selected until it appears in the refreshed page.
      pendingLaunchedSessionIdRef.current = receipt.session_id;
      setPendingLaunchedSessionId(receipt.session_id);
      setSelectedSessionId(receipt.session_id);
      // AUI-1594: Launch receipt attests acceptance & audit, not observed runtime start.
      toast.success(
        locale === "fr"
          ? "Lancement accepté et audité par le contrôle (démarrage observé séparément)."
          : "Launch accepted and audited by control (runtime start observed separately).",
      );
      await loadTargetsAndSessions();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("unavailable");
      setLaunchError(msg);
      toast.error(msg);
    } finally {
      setLaunchBusy(false);
    }
  };

  // AUI-1620: Evaluate active conversation deadline against local clock (preserving minimal mocks without expires_at).
  const convExpired = Boolean(
    conversation?.status === "active" &&
      conversation.expires_at &&
      Number.isFinite(Date.parse(conversation.expires_at)) &&
      messageDestination(conversation, nowMs) === null,
  );

  const handleSendMessage = async () => {
    if (!conversation || conversation.status !== "active" || sendingMsg || !draftKey) return;
    // AUI-1620: Check binding expiry before sending, keeping draft intact.
    if (
      conversation.expires_at &&
      Number.isFinite(Date.parse(conversation.expires_at)) &&
      messageDestination(conversation, Date.now()) === null
    ) {
      setNowMs(Date.now());
      toast.error(
        locale === "fr"
          ? "L’échéance de ce canal est dépassée. Relisez le canal avant tout envoi (votre brouillon est conservé)."
          : "This channel deadline has elapsed. Re-read the channel before sending (your draft is preserved).",
      );
      return;
    }
    const problem = messageContentProblem(draft);
    if (problem) {
      toast.error(humanContentProblem(problem, locale));
      return;
    }
    const sentKey = draftKey;
    const sentEntry = currentInstruction;
    const intent = JSON.stringify([conversation.session_id, conversation.input_epoch, draft]);
    const messageJourney = pendingMessages.current.get(intent) ?? new SessionMessageJourney();
    if (messageJourney.sending) return;
    pendingMessages.current.set(intent, messageJourney);
    setSendingMsg(true);
    setReceiptReadError(null);
    try {
      const phase = await messageJourney.send(intent, operation_id => api.sessionMessageSend({
        version: 1,
        operation_id,
        session_id: conversation.session_id,
        expected_input_epoch: conversation.input_epoch,
        content: draft,
      }));
      if (phase === "unknown") {
        toast.error(locale === "fr" ? MESSAGE_OUTCOME_UNKNOWN
          : "Delivery unknown. Retry the same instruction to reconcile the original request.");
        return;
      }
      if (phase !== "sent") {
        toast.error(messageJourney.error?.message ?? t("unavailable"));
        return;
      }
      const receipt = messageJourney.receipt;
      setLastReceipt(receipt);
      setInstructionDrafts((current) => {
        if (current.get(sentKey) !== sentEntry) return current;
        const next = new Map(current);
        next.delete(sentKey);
        return next;
      });
      // AUI-1595: Surface truthful receipt status (never mask receipt.status === "unknown" as normal success).
      if (receipt?.status === "unknown") {
        toast.error(
          locale === "fr"
            ? "Consigne reçue avec livraison incertaine (unknown) · relisez le statut du reçu sans renvoyer."
            : "Instruction receipt reports uncertain delivery (unknown) · re-read receipt status without resending.",
        );
      } else if (receipt?.status === "acknowledged") {
        toast.success(
          locale === "fr"
            ? "Consigne acquittée par le client (livraison distincte de l’exécution)."
            : "Instruction acknowledged by client (delivery distinct from execution).",
        );
      } else if (receipt?.status === "transmitted") {
        toast.success(
          locale === "fr"
            ? "Consigne transmise au canal · en attente d’accusé."
            : "Instruction transmitted to channel · awaiting acknowledgement.",
        );
      } else {
        toast.success(
          locale === "fr"
            ? "Consigne enregistrée en file dans l’audit."
            : "Instruction queued in audit.",
        );
      }
      if (visibleDraftKey.current === sentKey) refreshConversation(n => n + 1);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("unavailable"));
    } finally {
      if (messageJourney.phase !== "unknown") pendingMessages.current.delete(intent);
      setSendingMsg(false);
    }
  };

  // AUI-1595: Re-read correlated message receipt status via GET /messages/{operation_id} without ever resending.
  const handleRereadMessageReceipt = async () => {
    if (!lastReceipt || rereadingReceipt || typeof api.sessionMessageReceipt !== "function") return;
    setRereadingReceipt(true);
    setReceiptReadError(null);
    try {
      const updated = await api.sessionMessageReceipt(lastReceipt.operation_id);
      setLastReceipt(updated);
      refreshConversation((n) => n + 1);
    } catch (err) {
      const msg = (err instanceof Error && err.message.trim()) || t("unavailable");
      setReceiptReadError(msg);
    } finally {
      setRereadingReceipt(false);
    }
  };

  const handleConfirmStop = async () => {
    if (!stopTarget || stopping || stoppingRef.current) return;
    const target = stopTarget;
    const stopKey = `${context.id}:${target.sessionId}`;
    stoppingRef.current = true;
    setStopping(true);
    // AUI-1596: Reuse operation_id strictly for the same (context, session) target; allocate fresh ID for any other target.
    const existing = stopPendingByTargetRef.current.get(stopKey);
    const operationId = existing?.operationId ?? crypto.randomUUID();
    stopPendingByTargetRef.current.set(stopKey, { operationId, uncertain: existing?.uncertain ?? false });
    try {
      await api.sessionStop(target.sessionId, operationId);
      stopPendingByTargetRef.current.delete(stopKey);
      setUncertainStopIds((prev) => {
        if (!prev.has(target.sessionId)) return prev;
        const next = new Set(prev);
        next.delete(target.sessionId);
        return next;
      });
      toast.success(t("stopSent"));
      setStopTarget(null);
      await loadTargetsAndSessions();
      if (selectedSessionId === target.sessionId) refreshConversation(n => n + 1);
    } catch (err) {
      if (isDefinitiveStopError(err)) {
        stopPendingByTargetRef.current.delete(stopKey);
        setUncertainStopIds((prev) => {
          if (!prev.has(target.sessionId)) return prev;
          const next = new Set(prev);
          next.delete(target.sessionId);
          return next;
        });
      } else {
        stopPendingByTargetRef.current.set(stopKey, { operationId, uncertain: true });
        setUncertainStopIds((prev) => new Set(prev).add(target.sessionId));
      }
      toast.error(err instanceof Error ? err.message : t("unavailable"));
    } finally {
      stoppingRef.current = false;
      setStopping(false);
    }
  };

  const openSessionJournal = useCallback(
    (sessionId: string) => {
      if (!onNavigate) return;
      onNavigate(`/audit?rk=session&rid=${encodeURIComponent(sessionId)}`);
    },
    [onNavigate],
  );

  const activeStep = launchReceipt ? 2 : prepareReceipt ? 1 : 0;
  const draftBytes = useMemo(() => new TextEncoder().encode(draft).length, [draft]);
  const draftProblem = useMemo(() => (draft.length > 0 ? messageContentProblem(draft) : null), [draft]);
  const excessDraftBytes = Math.max(0, draftBytes - SESSION_MESSAGE_CONTENT_BYTES);
  const selectedSessionResource = useMemo(
    () => sessions.find((s) => s.resource.resource_id === selectedSessionId) ?? null,
    [selectedSessionId, sessions],
  );
  const selectedSessionLabel = useMemo(() => {
    if (!selectedSessionId) return null;
    const idx = sessions.findIndex((s) => s.resource.resource_id === selectedSessionId);
    if (selectedSessionResource) return humanResourceLabel(selectedSessionResource, Math.max(0, idx), locale);
    return locale === "fr"
      ? `Session #${selectedSessionId.slice(0, 8)}`
      : `Session #${selectedSessionId.slice(0, 8)}`;
  }, [locale, selectedSessionId, selectedSessionResource, sessions]);
  const canStopSelected =
    selectedSessionResource !== null && sessionStopAvailable(context, selectedSessionResource, principal);

  const selectedPersistent = useMemo(
    () => persistentSessions.find((s) => s.session_id === psSelectedId) ?? null,
    [persistentSessions, psSelectedId],
  );

  const filteredPersistentSessions = useMemo(() => {
    const q = psSearch.trim().toLowerCase();
    return persistentSessions
      .map((ps, idx) => ({ ps, idx }))
      .filter(({ ps, idx }) => {
        if (!q) return true;
        const stateLabel = humanPersistentSessionState(ps.state, locale);
        return `#${idx + 1} ${ps.image_ref} ${ps.state} ${stateLabel} ${ps.session_id}`
          .toLowerCase()
          .includes(q);
      });
  }, [locale, persistentSessions, psSearch]);

  const selectedPersistentEntry = useMemo(
    () => filteredPersistentSessions.find(({ ps }) => ps.session_id === psSelectedId) ?? null,
    [filteredPersistentSessions, psSelectedId],
  );
  const correlatedLastReceipt =
    lastReceipt &&
    lastReceipt.session_id === selectedSessionId &&
    (!conversation || lastReceipt.input_epoch === conversation.input_epoch)
      ? lastReceipt
      : null;

  return (
    <div className="space-y-6" data-testid="sessions-view">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          {embedded ? (
            <h2 className="text-xl sm:text-2xl font-semibold tracking-tight text-[var(--ink)]">
              {t("sessionsTitle")}
            </h2>
          ) : (
            <h1
              data-view-heading
              tabIndex={-1}
              className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
            >
              {t("sessionsTitle")}
            </h1>
          )}
          <p className="mt-1 text-sm text-[var(--ink-secondary)]" data-testid="sessions-header-subtitle">
            {offers.prepare
              ? canMessage
                ? t("sessionsSub")
                : locale === "fr"
                  ? "Préparez et lancez une session isolée, suivez vos environnements ou déclenchez un arrêt d’urgence."
                  : "Prepare and launch an isolated session, monitor your environments, or trigger an emergency stop."
              : context.mode === "administration"
                ? canMessage
                  ? locale === "fr"
                    ? "Supervisez les espaces et envoyez des consignes sur les sessions autorisées. Le lancement d’une session IA nominative passe par votre espace personnel."
                    : "Supervise workspaces and send instructions to authorized sessions. Launching a nominative AI session requires switching to your personal workspace."
                  : canStop
                    ? locale === "fr"
                      ? "Supervisez les espaces et environnements actifs, inspectez leurs preuves ou déclenchez un arrêt d’urgence. Le lancement nominatif d’une session passe par votre espace personnel."
                      : "Supervise active workspaces and environments, inspect proofs, or trigger an emergency stop. Nominative session launches are performed from your personal workspace."
                    : locale === "fr"
                      ? "Consultez les espaces, sessions et workers visibles en administration. Le lancement nominatif d’une session passe par votre espace personnel."
                      : "Inspect workspaces, sessions, and workers visible in administration mode. Nominative session launches are performed from your personal workspace."
                : canMessage
                  ? locale === "fr"
                    ? "Suivez les sessions autorisées et envoyez une consigne en direct (la préparation d’une nouvelle session n’est pas offerte dans ce contexte)."
                    : "Follow authorized sessions and send live instructions (preparing a new session is not available in this context)."
                  : canStop
                    ? locale === "fr"
                      ? "Supervisez les espaces et environnements actifs, inspectez leurs preuves ou déclenchez un arrêt d’urgence."
                      : "Supervise active workspaces and environments, inspect proofs, or trigger an emergency stop."
                    : locale === "fr"
                      ? "Consultez les espaces, sessions et workers visibles dans ce contexte en lecture."
                      : "Inspect workspaces, sessions, and workers visible in this read-only context."}
          </p>
        </div>

        {persistentEnabled && offers.prepare && (!isAdminMode || effectiveAdminFamily === "isolated") ? (
          <Button
            variant="primary"
            size="sm"
            data-testid="ps-open-wizard-btn"
            onClick={() => setPsWizardOpen(true)}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>{t("newPersistentSession")}</span>
          </Button>
        ) : !offers.prepare && context.mode === "administration" && onSwitchContexts ? (
          <Button
            variant="secondary"
            size="sm"
            data-testid="sessions-header-switch-context-btn"
            onClick={onSwitchContexts}
          >
            <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{locale === "fr" ? "Choisir un espace" : "Choose a workspace"}</span>
          </Button>
        ) : null}
      </div>

      {/* R2-V1-AUI-1598: Separate heterogeneous administration families into dedicated sub-tabs */}
      {isAdminMode ? (
        <div
          role="group"
          aria-label={locale === "fr" ? "Familles d’environnements et sessions" : "Environment and session families"}
          data-testid="sessions-admin-family-tabs"
          className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-1.5"
        >
          {(
            [
              {
                id: "ephemeral" as const,
                fr: "Environnements isolés éphémères",
                en: "Ephemeral environments",
                count: ephemeralSandboxes?.items.length,
              },
              ...(!embedded
                ? [
                    {
                      id: "workspaces" as const,
                      fr: "Ateliers Unleash",
                      en: "Unleash workspaces",
                      count: unleashWorkspaces.length,
                    },
                  ]
                : []),
              {
                id: "isolated" as const,
                fr: "Sessions isolées",
                en: "Isolated sessions",
                count: persistentSessions.length,
              },
              {
                id: "nominative" as const,
                fr: "Parcours nominatif",
                en: "Nominative sessions",
                count: sessions.length,
              },
            ]
          ).map((tab) => {
            const active = effectiveAdminFamily === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={active}
                data-testid={`sessions-family-tab-${tab.id}`}
                onClick={() => setAdminFamily(tab.id)}
                className={cn(
                  "min-h-[38px] inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]",
                  active
                    ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                    : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                )}
              >
                <span>{tab[locale]}</span>
                {typeof tab.count === "number" ? (
                  <Badge tone="neutral">{tab.count}</Badge>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {sessionsLoadError ? (
        <div
          role="alert"
          data-testid="sessions-load-error"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-4 py-3 text-xs text-[var(--rose-ink)]"
        >
          <span>{sessionsLoadError}</span>
          <Button
            size="sm"
            variant="secondary"
            loading={sessionsLoading}
            onClick={() => void loadTargetsAndSessions()}
          >
            {t("retry")}
          </Button>
        </div>
      ) : null}

      {/* Mode 2 Ephemeral Sandboxes & Isolation Proofs (AUI-1599 / AUI-1724 / AUI-1726) */}
      {showEphemeralSection ? (
        <>
          <EphemeralSandboxesPanel
            key={ephReadFailed ? "failed" : "ready"}
            data={ephemeralSandboxes}
            loading={ephLoading}
            readFailed={ephReadFailed}
            canStop={canDataWorkspaceKillSwitch}
            canApprove={canApprove}
            busyIds={ephBusyIds}
            locale={locale}
            onRefresh={() => void loadTargetsAndSessions()}
            onKill={handleEphemeralSandboxKill}
            onKillDataWorkspace={
              canDataWorkspaceKillSwitch
                ? (opt) => {
                    setDwsKillTarget(opt);
                    setDwsKillReason("");
                    setDwsKillRemoveVolumes(false);
                  }
                : undefined
            }
            onNavigateApprovals={
              onNavigate
                ? (target) => {
                    const params = new URLSearchParams();
                    if (target?.dataWorkspaceId) params.set("workspace", target.dataWorkspaceId);
                    if (target?.approvalRequestId) params.set("inspect", target.approvalRequestId);
                    const qs = params.toString();
                    onNavigate(qs ? `/approvals?${qs}` : "approvals");
                  }
                : undefined
            }
          />
          {isAdminMode && !ephReadFailed && !ephemeralSandboxes?.enabled ? (
            <EmptyState
              icon={<Terminal className="h-6 w-6" />}
              title={
                locale === "fr"
                  ? "Environnements isolés éphémères indisponibles"
                  : "Ephemeral environments unavailable"
              }
              description={
                ephLoading
                  ? locale === "fr"
                    ? "Lecture des environnements isolés éphémères…"
                    : "Loading ephemeral environments…"
                  : locale === "fr"
                    ? "Aucun environnement isolé éphémère n’est actif sur cette instance. Actualisez ou sélectionnez une autre famille ci-dessus."
                    : "No ephemeral environment is active on this instance. Refresh or select another family above."
              }
              action={
                <Button
                  size="sm"
                  variant="secondary"
                  loading={ephLoading}
                  onClick={() => void loadTargetsAndSessions()}
                >
                  {t("refresh")}
                </Button>
              }
            />
          ) : null}
        </>
      ) : null}

      {/* Mode 2 Persistent Unleash Workspaces — omitted when embedded in WorkspacesView (R2-VIS-B-010) */}
      {showWorkspacesSection && wsReadFailed ? (
        <div
          role="alert"
          data-testid="pw-load-error"
          className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-4 py-3 text-xs text-[var(--rose-ink)]"
        >
          <span>
            {locale === "fr" ? "Lecture des espaces impossible." : "Could not load workspaces."}
            {unleashWorkspaces.length > 0 &&
              (locale === "fr"
                ? " Les dernières données affichées peuvent être périmées."
                : " The last available data may be out of date.")}
          </span>
          <Button
            size="sm"
            variant="secondary"
            loading={wsLoading}
            onClick={() => void loadTargetsAndSessions()}
          >
            {locale === "fr" ? "Réessayer" : "Retry"}
          </Button>
        </div>
      ) : null}
      {!showWorkspacesSection ? null : !workspacesFeatureEnabled ? (
        <Card data-testid="persistent-unleash-workspaces-disabled">
          <CardHeader
            title={locale === "fr" ? "Espaces Unleash (Persistants)" : "Persistent Unleash Workspaces"}
            subtitle={
              locale === "fr"
                ? "Fonctionnalité désactivée sur cette instance du contrôle."
                : "Feature disabled on this control instance."
            }
            action={<Badge tone="neutral">{locale === "fr" ? "Désactivé" : "Disabled"}</Badge>}
          />
        </Card>
      ) : unleashWorkspaces.length === 0 && !wsReadFailed && typeof api.listPersistentWorkspaces === "function" ? (
        <Card data-testid="persistent-unleash-workspaces-empty">
          <CardHeader
            className="flex-wrap gap-y-2"
            title={locale === "fr" ? "Espaces Unleash (Persistants)" : "Persistent Unleash Workspaces"}
            subtitle={
              locale === "fr" ? (
                <>
                  Espaces interactifs confinés sans secret, supervisés en direct par{" "}
                  <span className="whitespace-nowrap">AI-Guard</span>.
                </>
              ) : (
                <>
                  Zero-secret confined interactive workspaces supervised live by{" "}
                  <span className="whitespace-nowrap">AI-Guard</span>.
                </>
              )
            }
            action={
              <Button
                variant="ghost"
                size="sm"
                loading={wsLoading}
                onClick={() => void loadTargetsAndSessions()}
                aria-label={t("refresh")}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            }
          />
          <div className="px-5 pb-5">
            {wsLoading ? (
              <p role="status" className="text-xs text-[var(--ovpt-text-secondary)]">
                {locale === "fr" ? "Chargement des espaces Unleash…" : "Loading Unleash workspaces…"}
              </p>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="flex-1 min-w-[240px] text-xs text-[var(--ovpt-text-secondary)] leading-relaxed">
                  {context.mode === "administration"
                    ? locale === "fr"
                      ? "Aucun espace Unleash n’est actuellement provisionné pour cette organisation. Après provisionnement d’un espace persistant, actualisez cette liste pour l’afficher."
                      : "No Unleash workspace is currently provisioned for this organization. After a persistent workspace is provisioned, refresh this list to display it."
                    : locale === "fr"
                      ? "Aucun espace Unleash ne vous est attribué dans ce contexte. Contactez votre administrateur pour obtenir un atelier Unleash, puis actualisez cette liste une fois l’attribution effectuée."
                      : "No Unleash workspace is assigned to you in this context. Contact your administrator to request an Unleash workspace, then refresh this list once assigned."}
                </p>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={wsLoading}
                  data-testid="pw-empty-refresh-btn"
                  onClick={() => void loadTargetsAndSessions()}
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{locale === "fr" ? "Actualiser" : "Refresh"}</span>
                </Button>
              </div>
            )}
          </div>
        </Card>
      ) : unleashWorkspaces.length > 0 ? (() => {
        const selectedWsOption = wsOptions.find((opt) => opt.id === wsDataWorkspaceFilter) ?? null;
        const visibleWorkspaces =
          wsDataWorkspaceFilter === "all"
            ? unleashWorkspaces
            : wsDataWorkspaceFilter === UNSPECIFIED_DATA_WORKSPACE_FILTER
              ? unleashWorkspaces.filter(
                  (ws) => !(typeof ws.data_workspace_id === "string" && ws.data_workspace_id.trim().length > 0),
                )
              : unleashWorkspaces.filter((ws) => ws.data_workspace_id === wsDataWorkspaceFilter);
        const runningWsCount = visibleWorkspaces.filter((ws) => ws.state === "RUNNING").length;
        const wsLabelCounts = new Map<string, number>();
        for (const row of visibleWorkspaces) {
          wsLabelCounts.set(row.label, (wsLabelCounts.get(row.label) ?? 0) + 1);
        }
        return (
        <Card data-testid="persistent-unleash-workspaces-card">
          <CardHeader
            className="flex-wrap gap-y-2"
            title={
              locale === "fr"
                ? "Espaces Unleash (Persistants)"
                : "Persistent Unleash Workspaces"
            }
            subtitle={
              locale === "fr" ? (
                <>
                  Espaces interactifs confinés sans secret, supervisés en direct par{" "}
                  <span className="whitespace-nowrap">AI-Guard</span>.
                </>
              ) : (
                <>
                  Zero-secret confined interactive workspaces supervised live by{" "}
                  <span className="whitespace-nowrap">AI-Guard</span>.
                </>
              )
            }
            action={
              <Badge tone="indigo">
                {runningWsCount} / {visibleWorkspaces.length}{" "}
                {locale === "fr" ? (runningWsCount > 1 ? "actifs" : "actif") : "running"}
              </Badge>
            }
          />
          {wsOptions.length > 0 || wsDataWorkspaceFilter !== "all" ? (
            <div
              className="mx-5 mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-2"
              data-testid="pw-data-workspace-filter-bar"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                  {locale === "fr" ? "Espace :" : "Workspace:"}
                </span>
                <button
                  type="button"
                  aria-pressed={wsDataWorkspaceFilter === "all"}
                  data-testid="pw-ws-filter-all"
                  onClick={() => setWsDataWorkspaceFilter("all")}
                  className={cn(
                    "min-h-8 rounded-full border px-3 py-1 text-xs font-medium cursor-pointer transition-colors tabular-nums",
                    wsDataWorkspaceFilter === "all"
                      ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-ink)]"
                      : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                  )}
                >
                  {locale === "fr" ? `Tous (${unleashWorkspaces.length})` : `All (${unleashWorkspaces.length})`}
                </button>
                {wsOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={wsDataWorkspaceFilter === opt.id}
                    data-testid={`pw-ws-filter-${opt.slug ?? opt.id}`}
                    onClick={() => setWsDataWorkspaceFilter(opt.id)}
                    className={cn(
                      "min-h-8 rounded-full border px-3 py-1 text-xs font-medium cursor-pointer transition-colors tabular-nums",
                      wsDataWorkspaceFilter === opt.id
                        ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-ink)]"
                        : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                    )}
                  >
                    {opt.label} ({opt.count})
                  </button>
                ))}
                {hasMixedDataWorkspaces ? (
                  <button
                    type="button"
                    aria-pressed={wsDataWorkspaceFilter === UNSPECIFIED_DATA_WORKSPACE_FILTER}
                    data-testid="pw-ws-filter-unassigned"
                    onClick={() => setWsDataWorkspaceFilter(UNSPECIFIED_DATA_WORKSPACE_FILTER)}
                    className={cn(
                      "min-h-8 rounded-full border px-3 py-1 text-xs font-medium cursor-pointer transition-colors tabular-nums",
                      wsDataWorkspaceFilter === UNSPECIFIED_DATA_WORKSPACE_FILTER
                        ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-ink)]"
                        : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                    )}
                  >
                    {locale === "fr"
                      ? `Espace non renseigné (${wsUnassignedCount})`
                      : `Workspace unspecified (${wsUnassignedCount})`}
                  </button>
                ) : null}
              </div>
              {selectedWsOption && canDataWorkspaceKillSwitch ? (
                <Button
                  variant="danger"
                  size="sm"
                  data-testid="pw-data-workspace-kill-switch-btn"
                  onClick={() => {
                    setDwsKillTarget(selectedWsOption);
                    setDwsKillReason("");
                    setDwsKillRemoveVolumes(false);
                  }}
                >
                  <OctagonX className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {locale === "fr"
                      ? `Arrêt d’urgence · ${selectedWsOption.label}`
                      : `Emergency stop · ${selectedWsOption.label}`}
                  </span>
                </Button>
              ) : null}
            </div>
          ) : null}
          {visibleWorkspaces.length === 0 && wsDataWorkspaceFilter !== "all" ? (
            <div
              data-testid="pw-ws-filter-empty"
              className="mx-5 mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-[var(--ovpt-border-strong)] bg-[var(--ovpt-surface-elevated)] px-4 py-4 text-xs text-[var(--ovpt-text-secondary)]"
            >
              <span>
                {locale === "fr"
                  ? "Aucun espace Unleash ne correspond à l’espace métier filtré."
                  : "No Unleash workspace matches the selected business workspace filter."}
              </span>
              <Button
                size="sm"
                variant="secondary"
                data-testid="pw-ws-filter-reset-btn"
                onClick={() => setWsDataWorkspaceFilter("all")}
              >
                {locale === "fr" ? "Afficher tous les espaces" : "Show all workspaces"}
              </Button>
            </div>
          ) : (
          <div
            className="ag-table-wrap"
            tabIndex={0}
            role="region"
            aria-label={locale === "fr" ? "Espaces Unleash (Persistants)" : "Persistent Unleash Workspaces"}
          >
            <table className="ag-table ag-table-stack">
              <thead>
                <tr>
                  <th>{locale === "fr" ? "Espace" : "Workspace"}</th>
                  <th>{locale === "fr" ? "Propriétaire" : "Owner"}</th>
                  <th>{t("status")}</th>
                  <th>{locale === "fr" ? "Ressources" : "Resources"}</th>
                  <th>{locale === "fr" ? "Moteur" : "Runtime"}</th>
                  <th className="text-right">{locale === "fr" ? "Actions" : "Actions"}</th>
                </tr>
              </thead>
              <tbody>
                {visibleWorkspaces.map((ws) => {
                  const busy = wsReadFailed || wsBusyIds.has(ws.workspace_id);
                  const openableState = ws.state === "RUNNING" || ws.state === "PAUSED" || ws.state === "STOPPED";
                  const canOpen = Boolean(ws.ui_origin) && openableState;
                  const canPause = canStop && ws.state === "RUNNING";
                  const canKill = canStop && ws.state !== "KILLED";
                  const dataWsLabel =
                    (ws.data_workspace_id ? wsLabelById.get(ws.data_workspace_id) : undefined) ??
                    formatDataWorkspaceLabel(ws.data_workspace_slug, ws.data_workspace_id, locale);
                  const duplicateWsLabel = (wsLabelCounts.get(ws.label) ?? 0) > 1;
                  const inspectAriaLabel = duplicateWsLabel
                    ? `${t("inspect")} — ${ws.label} (${ws.owner_display_name}, #${ws.workspace_id.slice(0, 8)})`
                    : `${t("inspect")} — ${ws.label}`;
                  return (
                    <tr key={ws.workspace_id} data-testid={`pw-row-${ws.workspace_id}`}>
                      <td data-label={locale === "fr" ? "Espace" : "Workspace"}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-[var(--ovpt-text-primary)]">{ws.label}</span>
                          {dataWsLabel ? (
                            <Badge tone="indigo" data-testid="persistent-workspace-data-badge">
                              {dataWsLabel}
                            </Badge>
                          ) : hasMixedDataWorkspaces ? (
                            <Badge tone="neutral" data-testid="persistent-workspace-unassigned-badge">
                              {locale === "fr" ? "Espace non renseigné" : "Workspace unspecified"}
                            </Badge>
                          ) : null}
                        </div>
                        <div className="text-xs text-[var(--ovpt-text-secondary)]">
                          {locale === "fr" ? `Génération #${ws.generation}` : `Generation #${ws.generation}`}
                          {ws.latest_checkpoint_sha256
                            ? ` · ${locale === "fr" ? "Sauvegarde vérifiée" : "Verified checkpoint"}`
                            : ""}
                        </div>
                      </td>
                      <td data-label={locale === "fr" ? "Propriétaire" : "Owner"} className="text-sm text-[var(--ovpt-text-secondary)]">
                        {ws.owner_display_name}
                      </td>
                      <td data-label={t("status")}>
                        <Badge tone={persistentWorkspaceStateTone(ws.state)} dot>
                          {persistentWorkspaceStateLabel(ws.state, locale)}
                        </Badge>
                      </td>
                      <td
                        data-label={locale === "fr" ? "Ressources" : "Resources"}
                        className="tabular-nums text-xs text-[var(--ovpt-text-secondary)]"
                      >
                        {renderWorkspaceResourcesTokens(formatWorkspaceResourcesSummary(ws.resources, locale))}
                      </td>
                      <td data-label={locale === "fr" ? "Moteur" : "Runtime"} className="text-xs text-[var(--ovpt-text-secondary)]">
                        {ws.runtime_kind === "kubernetes" ? "Kubernetes" : "Docker"}
                      </td>
                      <td data-label="Actions">
                        <div className="flex flex-wrap justify-end items-center gap-2">
                          {canOpen ? (
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={busy}
                              data-testid={`pw-open-ui-${ws.workspace_id}`}
                              onClick={() => handleOpenWorkspaceUi(ws)}
                            >
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>
                                {ws.state === "RUNNING"
                                  ? locale === "fr"
                                    ? "Ouvrir"
                                    : "Open"
                                  : locale === "fr"
                                    ? "Réveiller et ouvrir"
                                    : "Wake and open"}
                              </span>
                            </Button>
                          ) : openableState ? (
                            <span
                              data-testid={`pw-open-unavailable-${ws.workspace_id}`}
                              className="inline-flex items-center rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--ovpt-text-secondary)]"
                              title={
                                locale === "fr"
                                  ? "Origine d’accès interactif non configurée pour cet espace. Contactez un opérateur."
                                  : "Interactive UI origin is not configured for this workspace. Contact an operator."
                              }
                            >
                              {ws.state === "PAUSED" || ws.state === "STOPPED"
                                ? locale === "fr"
                                  ? "Reprise indisponible (accès non configuré)"
                                  : "Resume unavailable (access unconfigured)"
                                : locale === "fr"
                                  ? "Ouverture indisponible (origine absente)"
                                  : "Open unavailable (missing origin)"}
                            </span>
                          ) : null}
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid={`pw-inspect-${ws.workspace_id}`}
                            aria-label={inspectAriaLabel}
                            onClick={() => setWsInspectTarget(ws)}
                          >
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{t("inspect")}</span>
                          </Button>
                          {canPause ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busy}
                              data-testid={`pw-pause-${ws.workspace_id}`}
                              onClick={() => setWsPauseTarget(ws)}
                            >
                              <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                              {locale === "fr" ? "Mettre en veille" : "Pause"}
                            </Button>
                          ) : null}
                          {canKill ? (
                            <Button
                              variant="danger"
                              size="sm"
                              disabled={busy}
                              data-testid={`pw-kill-${ws.workspace_id}`}
                              onClick={() => {
                                setWsKillTarget(ws);
                                setWsKillReason("");
                                setWsKillRemoveVolume(false);
                              }}
                            >
                              <OctagonX className="h-3.5 w-3.5" aria-hidden="true" />
                              {t("emergencyStopAction")}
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
          )}
        </Card>
        );
      })() : null}

      {/* Persistent Long Sessions Deck (when enabled on gateway) */}
      {showIsolatedSection && persistentEnabled ? (
        <Card data-testid="persistent-sessions-section">
          <CardHeader
            title={t("persistentSessionsTitle")}
            subtitle={
              locale === "fr"
                ? "Environnements confinés sans secret, avec point de sauvegarde et arrêt d’urgence instantané."
                : "Zero-secret confined environments with verified checkpoints and instant emergency stop."
            }
            icon={<Terminal className="h-4 w-4" />}
            action={
              <Button
                variant="ghost"
                size="sm"
                loading={psLoading}
                onClick={() => void loadTargetsAndSessions()}
                aria-label={t("refresh")}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            }
          />
          <div className="px-5 pb-5 space-y-4">
            {psReadFailed ? (
              <div role="alert" data-testid="ps-load-error" className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-4 py-3 text-xs text-[var(--rose-ink)]">
                <span>
                  {locale === "fr"
                    ? "Impossible de charger les sessions isolées."
                    : "Could not load isolated sessions."}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  loading={psLoading}
                  onClick={() => void loadTargetsAndSessions()}
                >
                  {locale === "fr" ? "Réessayer" : "Retry"}
                </Button>
              </div>
            ) : psLoading && persistentSessions.length === 0 ? (
              <p role="status" className="text-xs text-[var(--ovpt-text-secondary)] py-4">
                {locale === "fr"
                  ? "Chargement des sessions isolées…"
                  : "Loading isolated sessions…"}
              </p>
            ) : persistentSessions.length === 0 ? (
              unleashWorkspaces.length > 0 && context.mode === "administration" ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-3 text-xs text-[var(--ovpt-text-secondary)]">
                  <span>
                    {locale === "fr"
                      ? "Aucune session isolée CLI active. Les espaces Unleash ci-dessus sont supervisés en direct."
                      : "No active CLI isolated sessions. The Unleash workspaces above are supervised live."}
                  </span>
                  {offers.prepare ? (
                    <Button variant="secondary" size="sm" onClick={() => setPsWizardOpen(true)}>
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("newPersistentSession")}</span>
                    </Button>
                  ) : null}
                </div>
              ) : (
                <EmptyState
                  icon={<Terminal className="h-6 w-6" />}
                  title={locale === "fr" ? "Aucune session isolée active" : "No active isolated sessions"}
                  description={
                    offers.prepare
                      ? locale === "fr"
                        ? "Lancez une session isolée confinée avec l’assistant guidé en 3 étapes."
                        : "Launch a confined isolated session using the 3-step guided wizard."
                      : locale === "fr"
                        ? "Aucune session isolée n’est visible dans ce contexte en lecture. La création requiert un droit de préparation sur un espace autorisé."
                        : "No isolated session is visible in this read-only context. Creating a session requires preparation permission in an authorized workspace."
                  }
                  action={
                    offers.prepare ? (
                      <Button variant="primary" size="sm" onClick={() => setPsWizardOpen(true)}>
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("newPersistentSession")}</span>
                      </Button>
                    ) : onSwitchContexts ? (
                      <Button variant="secondary" size="sm" onClick={onSwitchContexts}>
                        <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{locale === "fr" ? "Choisir un espace" : "Choose a workspace"}</span>
                      </Button>
                    ) : undefined
                  }
                />
              )
            ) : (
              <div className="space-y-3">
                {persistentSessions.length >= 2 || psSearch.trim().length > 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
                      <div className="relative w-full sm:w-72">
                        <Search
                          className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--ink-muted)]"
                          aria-hidden="true"
                        />
                        <input
                          type="search"
                          value={psSearch}
                          onChange={(e) => setPsSearch(e.target.value)}
                          data-testid="ps-search-input"
                          placeholder={
                            locale === "fr"
                              ? "Filtrer par image, statut ou numéro…"
                              : "Filter by image, state, or number…"
                          }
                          aria-label={locale === "fr" ? "Filtrer les sessions isolées" : "Filter isolated sessions"}
                          className="h-8 w-full rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] pl-8 pr-3 text-xs text-[var(--ink)] placeholder:text-[var(--ink-muted)]"
                        />
                      </div>
                      {psSearch.length > 0 ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid="ps-search-clear-btn"
                          onClick={() => setPsSearch("")}
                        >
                          {locale === "fr" ? "Effacer" : "Clear"}
                        </Button>
                      ) : null}
                    </div>
                    <span className="text-xs text-[var(--ovpt-text-secondary)] tabular-nums">
                      {filteredPersistentSessions.length} /{" "}
                      {pluralCount(
                        persistentSessions.length,
                        locale,
                        ["session", "sessions"],
                        ["session", "sessions"],
                      )}
                    </span>
                  </div>
                ) : null}

                {psBusyAction ? (
                  <p
                    role="status"
                    data-testid="ps-busy-status"
                    className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-2 text-xs text-[var(--ovpt-text-secondary)]"
                  >
                    {locale === "fr"
                      ? "Une opération est en cours sur la session isolée sélectionnée ; les autres actions patientent jusqu’à confirmation."
                      : "An operation is in progress on the selected isolated session; other actions wait until confirmation."}
                  </p>
                ) : null}

                {psPageError ? (
                  <div
                    role="alert"
                    data-testid="ps-page-error"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-4 py-3 text-xs text-[var(--rose-ink)]"
                  >
                    <span>{psPageError}</span>
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={psPagePending}
                      data-testid="ps-page-retry-btn"
                      onClick={() => void retryPersistentPage()}
                    >
                      {locale === "fr" ? "Réessayer cette page" : "Retry this page"}
                    </Button>
                  </div>
                ) : null}

                {psPaginatedMode && (psHistoryPageIndex > 1 || psHistoryNext !== null || psActiveNext !== null) ? (
                  <div
                    data-testid="ps-pagination-bar"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-2 text-xs text-[var(--ovpt-text-secondary)]"
                  >
                    <span data-testid="ps-page-scope" className="tabular-nums">
                      {locale === "fr"
                        ? `Page d’historique ${psHistoryPageIndex} · ${pluralCount(psActiveItems.length, "fr", ["active", "actives"], ["active", "active"])}, ${pluralCount(psHistoryItems.length, "fr", ["archivée", "archivées"], ["archived", "archived"])}`
                        : `History page ${psHistoryPageIndex} · ${psActiveItems.length} active, ${psHistoryItems.length} archived`}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {psActiveNext !== null ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={psPagePending}
                          data-testid="ps-active-more-btn"
                          onClick={() => void navigatePersistentHistory("active_more")}
                        >
                          {locale === "fr" ? "Plus d’actives" : "More active"}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={psPagePending || psHistoryPageIndex <= 1}
                        data-testid="ps-history-prev-btn"
                        onClick={() => void navigatePersistentHistory("prev")}
                      >
                        {locale === "fr" ? "Page précédente" : "Previous page"}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={psPagePending || psHistoryNext === null}
                        data-testid="ps-history-next-btn"
                        onClick={() => void navigatePersistentHistory("next")}
                      >
                        {locale === "fr" ? "Page suivante" : "Next page"}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {filteredPersistentSessions.length === 0 ? (
                  <div
                    data-testid="ps-search-empty"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-[var(--ovpt-border-strong)] bg-[var(--ovpt-surface-elevated)] px-4 py-4 text-xs text-[var(--ovpt-text-secondary)]"
                  >
                    <span>
                      {locale === "fr"
                        ? `Aucune session isolée ne correspond à « ${psSearch.trim()} ».`
                        : `No isolated session matches "${psSearch.trim()}".`}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      data-testid="ps-search-empty-clear-btn"
                      onClick={() => setPsSearch("")}
                    >
                      {locale === "fr" ? "Effacer le filtre" : "Clear filter"}
                    </Button>
                  </div>
                ) : null}

                {filteredPersistentSessions.length > 0 ? (
                <div
                  className={cn(
                    "grid grid-cols-1 gap-3",
                    filteredPersistentSessions.length > 1 && "xl:grid-cols-2",
                  )}
                >
                {filteredPersistentSessions.map(({ ps, idx }) => {
                  const busy = psBusyId !== null;
                  const active = persistentSessionActive(ps);
                  const selected = ps.session_id === psSelectedId;
                  const cmdPanelId = `ps-command-panel-${ps.session_id}`;
                  return (
                    <div
                      key={ps.session_id}
                      data-testid="persistent-session-card"
                      className={cn(
                        "ag-cv-auto rounded-xl border p-4 space-y-3 transition-colors",
                        selected
                          ? "border-[var(--primary)] bg-[var(--ovpt-surface)]"
                          : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)]",
                      )}
                    >
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              aria-pressed={selected}
                              aria-controls={selected && ps.state === "running" && canMessage ? cmdPanelId : undefined}
                              onClick={() => setPsSelectedId(ps.session_id)}
                              className="text-sm font-semibold text-[var(--ovpt-text-primary)] hover:underline cursor-pointer"
                            >
                              {locale === "fr" ? `Session isolée #${idx + 1}` : `Isolated Session #${idx + 1}`}
                            </button>
                            <Badge tone={persistentStateTone(ps.state)} dot>
                              {humanPersistentSessionState(ps.state, locale)}
                            </Badge>
                            <Badge
                              tone="neutral"
                              title={ps.image_ref}
                              className="max-w-full whitespace-normal break-all text-left"
                            >
                              {ps.image_ref}
                            </Badge>
                          </div>
                          <p
                            className="text-xs text-[var(--ovpt-text-secondary)] tabular-nums"
                            data-testid="ps-card-resources"
                          >
                            <span className="whitespace-nowrap font-medium text-[var(--ovpt-text-primary)]">
                              {formatSessionVcpu(ps.hardening.cpus_millicores, locale)}
                            </span>
                            {" · "}
                            <span className="whitespace-nowrap">{ps.hardening.cpus_millicores} mCPU</span>
                            {" · "}
                            <span className="whitespace-nowrap">
                              {ps.hardening.memory_mb} {locale === "fr" ? "Mio" : "MiB"} RAM
                            </span>
                            {" · "}
                            {pluralCount(ps.exec_count, locale, ["commande", "commandes"], ["exec", "exec"])}
                            {" · "}
                            {pluralCount(
                              ps.checkpoint_count,
                              locale,
                              ["sauvegarde", "sauvegardes"],
                              ["checkpoint", "checkpoints"],
                            )}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid="ps-inspect-btn"
                            aria-label={`${t("inspect")} — ${
                              locale === "fr" ? `Session isolée #${idx + 1}` : `Isolated Session #${idx + 1}`
                            }`}
                            onClick={() => setPsInspectRecord(ps)}
                          >
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{t("inspect")}</span>
                          </Button>
                          {canMessage && ps.state === "running" ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              loading={psBusyAction?.sessionId === ps.session_id && psBusyAction.kind === "detach"}
                              disabled={busy}
                              data-testid="ps-detach-btn"
                              onClick={() => void handlePsAction(ps, "detach")}
                            >
                              <Unlink className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{locale === "fr" ? "Détacher" : "Detach"}</span>
                            </Button>
                          ) : canMessage && ps.state === "detached" ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              loading={psBusyAction?.sessionId === ps.session_id && psBusyAction.kind === "attach"}
                              disabled={busy}
                              data-testid="ps-attach-btn"
                              onClick={() => void handlePsAction(ps, "attach")}
                            >
                              <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{locale === "fr" ? "Rattacher" : "Attach"}</span>
                            </Button>
                          ) : null}
                          {active ? (
                            <>
                              {canMessage ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  loading={psBusyAction?.sessionId === ps.session_id && psBusyAction.kind === "checkpoint"}
                                  disabled={busy}
                                  data-testid="ps-checkpoint-btn"
                                  onClick={() => void handlePsAction(ps, "checkpoint")}
                                >
                                  <Camera className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>{locale === "fr" ? "Sauvegarder" : "Checkpoint"}</span>
                                </Button>
                              ) : null}
                              {canStop ? (
                                <>
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    loading={psBusyAction?.sessionId === ps.session_id && psBusyAction.kind === "stop"}
                                    disabled={busy}
                                    data-testid="ps-stop-btn"
                                    onClick={() => setPsStopTarget(ps)}
                                  >
                                    <Square className="h-3.5 w-3.5" aria-hidden="true" />
                                    <span>{locale === "fr" ? "Arrêter" : "Stop"}</span>
                                  </Button>
                                  <Button
                                    variant="danger"
                                    size="sm"
                                    loading={psBusyAction?.sessionId === ps.session_id && psBusyAction.kind === "revoke"}
                                    disabled={busy}
                                    data-testid="ps-emergency-stop-btn"
                                    onClick={() => {
                                      setPsRevokeReason("");
                                      setPsRevokeRemoveVolume(false);
                                      setPsRevokeTarget(ps);
                                    }}
                                  >
                                    <OctagonX className="h-3.5 w-3.5" aria-hidden="true" />
                                    <span>{t("emergencyStopAction")}</span>
                                  </Button>
                                </>
                              ) : null}
                            </>
                          ) : null}
                        </div>
                      </div>

                      {/* Structured argv command bar when selected & running */}
                      {selected && ps.state === "running" && canMessage ? (
                        <div id={cmdPanelId} className="border-t border-[var(--border)] pt-3 space-y-1.5">
                        <div className="flex flex-col gap-2 sm:flex-row">
                          <input
                            type="text"
                            value={psCmdDraft}
                            onChange={(e) => {
                              const text = e.target.value;
                              setPsCmdError(null);
                              setPsDrafts((current) => new Map(current).set(ps.session_id, { text }));
                            }}
                            aria-invalid={psCmdError?.sessionId === ps.session_id}
                            aria-describedby={psCmdError?.sessionId === ps.session_id ? `ps-exec-error-${ps.session_id}` : undefined}
                            data-testid="ps-exec-input"
                            placeholder={
                              locale === "fr"
                                ? "Commande structurée (ex. ls -la /workspace)…"
                                : "Structured command (e.g. ls -la /workspace)…"
                            }
                            aria-label={locale === "fr" ? "Commande structurée" : "Structured command"}
                            className="h-9 flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg)] px-3 text-xs font-mono text-[var(--ink)]"
                          />
                          <Button
                            variant="primary"
                            size="sm"
                            loading={psBusyAction?.sessionId === ps.session_id && psBusyAction.kind === "exec"}
                            disabled={busy || !psCmdDraft.trim()}
                            data-testid="ps-exec-submit"
                            onClick={() => void handlePsExec(ps)}
                          >
                            <Send className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{locale === "fr" ? "Exécuter" : "Run"}</span>
                          </Button>
                        </div>
                        {psCmdError?.sessionId === ps.session_id ? (
                          <p
                            id={`ps-exec-error-${ps.session_id}`}
                            data-testid="ps-exec-error"
                            className="text-xs text-[var(--rose-ink)]"
                          >
                            {psCmdError.message}
                          </p>
                        ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
                </div>
                ) : null}

                {psLastExec && selectedPersistentEntry && psLastExec.session_id === selectedPersistentEntry.ps.session_id ? (
                  <div
                    data-testid="ps-last-exec-panel"
                    className="rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] p-3.5 space-y-1.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-[var(--ink)]">
                        {locale === "fr"
                          ? `Dernier résultat · Session isolée #${selectedPersistentEntry.idx + 1} (${selectedPersistentEntry.ps.image_ref}) · #${psLastExec.exec_seq}`
                          : `Last output · Isolated Session #${selectedPersistentEntry.idx + 1} (${selectedPersistentEntry.ps.image_ref}) · #${psLastExec.exec_seq}`}
                      </span>
                      <Badge tone={psLastExec.exit_code === 0 ? "emerald" : "rose"}>
                        exit {psLastExec.exit_code} · {psLastExec.duration_ms} ms
                      </Badge>
                    </div>
                    {psLastExec.stdout ? (
                      <pre className="rounded-lg bg-[var(--surface)] p-2.5 text-[11px] font-mono text-[var(--ink)] overflow-x-auto max-h-40">
                        {psLastExec.stdout}
                      </pre>
                    ) : null}
                    {psLastExec.stdout_truncated ? (
                      <p role="status" className="text-[11px] text-[var(--amber-ink)]">
                        {locale === "fr"
                          ? "Sortie standard incomplète (stdout)."
                          : "Incomplete standard output (stdout)."}
                      </p>
                    ) : null}
                    {psLastExec.stderr ? (
                      <pre className="rounded-lg bg-[var(--rose-bg)] p-2.5 text-[11px] font-mono text-[var(--rose-ink)] overflow-x-auto max-h-32">
                        {psLastExec.stderr}
                      </pre>
                    ) : null}
                    {psLastExec.stderr_truncated ? (
                      <p role="status" className="text-[11px] text-[var(--amber-ink)]">
                        {locale === "fr"
                          ? "Sortie d’erreur incomplète (stderr)."
                          : "Incomplete error output (stderr)."}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {psLastCheckpoint && selectedPersistentEntry && psLastCheckpoint.session_id === selectedPersistentEntry.ps.session_id ? (
                  <div
                    data-testid="ps-last-checkpoint-panel"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--emerald-border)] bg-[var(--emerald-bg)] px-3.5 py-2.5 text-xs text-[var(--emerald-ink)]"
                  >
                    <span className="font-medium">
                      {locale === "fr"
                        ? `Dernière sauvegarde vérifiée · Session isolée #${selectedPersistentEntry.idx + 1}`
                        : `Latest verified checkpoint · Isolated Session #${selectedPersistentEntry.idx + 1}`}{" "}
                      · {psLastCheckpoint.size_bytes.toLocaleString(locale === "fr" ? "fr-FR" : "en-US")}{" "}
                      {locale === "fr" ? "octets" : "bytes"}
                    </span>
                    <RelativeTime iso={new Date(psLastCheckpoint.created_at_ms).toISOString()} />
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </Card>
      ) : showIsolatedSection && isAdminMode && !persistentEnabled ? (
        <EmptyState
          icon={<Terminal className="h-6 w-6" />}
          title={locale === "fr" ? "Sessions isolées non activées" : "Isolated sessions disabled"}
          description={
            locale === "fr"
              ? "Les sessions isolées de longue durée ne sont pas activées sur cette passerelle."
              : "Long-lived isolated sessions are not enabled on this gateway."
          }
        />
      ) : null}

      {/* In administration mode without nominative launch capability and 0 active sessions,
          keep the disabled personal launch + conversation deck tucked behind a 1-click disclosure
          so admins see Ephemeral Sandboxes & Persistent Workspaces cleanly above the fold. */}
      {!showNominativeSection ? null : (() => {
        const collapsePersonalDeck =
          context.mode === "administration" && !offers.prepare && sessions.length === 0 && resourcePage?.index === 1 && !resourcePage.next;
        const deckBody = (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left Column: Create New Nominative Session */}
        <Card className="lg:col-span-5 flex flex-col">
          <CardHeader
            title={t("newSession")}
            icon={<Sparkles className="h-4 w-4" />}
            action={
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void loadTargetsAndSessions()}
                loading={targetsLoading}
                aria-label={t("refresh")}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            }
          />
          <div className="px-5 pb-5 space-y-5 flex-1">
            {/* Stepper (AUI-4723: consistent horizontal rows in 390px portrait, 3 columns on sm+) */}
            <ol
              className="grid grid-cols-1 sm:grid-cols-3 gap-2"
              aria-label={t("newSession")}
              data-testid="session-launch-stepper"
            >
              {[t("stepTarget"), t("stepPrepare"), t("stepLaunch")].map((stepLabel, idx) => {
                const done = idx < activeStep || launchReceipt !== null;
                const current = idx === activeStep && !launchReceipt;
                return (
                  <li
                    key={stepLabel}
                    aria-current={current ? "step" : undefined}
                    className={cn(
                      "flex items-center sm:justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium text-left sm:text-center transition-colors",
                      current
                        ? "border-transparent bg-[var(--primary)] text-[var(--primary-ink)] font-semibold"
                        : done
                          ? "border-[var(--emerald-border)] bg-[var(--emerald-bg)] text-[var(--emerald-ink)]"
                          : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-text-secondary)]",
                    )}
                  >
                    <span>{stepLabel}</span>
                  </li>
                );
              })}
            </ol>

            {/* Target Picker (upgraded to searchable Combobox; AUI-4744 read-only consultation when !offers.prepare) */}
            {!offers.prepare ? (
              <div
                data-testid="session-prepare-unavailable-notice"
                className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-4 space-y-3 text-xs"
              >
                <p className="font-semibold text-[var(--ovpt-text-primary)]">
                  {context.mode === "administration"
                    ? locale === "fr"
                      ? "Consultation uniquement en mode administration"
                      : "Read-only in administration mode"
                    : locale === "fr"
                      ? "Préparation non offerte dans ce contexte"
                      : "Preparation unavailable in this context"}
                </p>
                <p className="text-[var(--ovpt-text-secondary)] leading-relaxed">
                  {context.mode === "administration"
                    ? locale === "fr"
                      ? "La préparation et le lancement d’une session IA nominative s’effectuent depuis votre espace personnel. Aucune saisie manuelle ne peut préparer une session depuis l’administration."
                      : "Preparing and launching a nominative AI session must be done from your personal workspace. Manual target entry cannot prepare a session from administration mode."
                    : locale === "fr"
                      ? "Ce contexte ne dispose pas du droit de préparation de session. Basculez vers un espace disposant de cette autorisation pour préparer un lancement."
                      : "This context does not hold the session preparation capability. Switch to an authorized workspace to prepare a launch."}
                </p>
                {onSwitchContexts ? (
                  <div>
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="session-prepare-switch-context-btn"
                      onClick={onSwitchContexts}
                    >
                      <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{locale === "fr" ? "Choisir un espace" : "Choose a workspace"}</span>
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <span className="block text-xs font-semibold text-[var(--ink)]">{t("chooseTarget")}</span>
                <Combobox
                  value={manual ? "" : selectedTargetId}
                  onChange={(val) => {
                    setSelectedTargetId(val);
                    const nextTarget = targets.find((tg) => tg.launch_target_id === val);
                    if (!nextTarget?.conversation) setUseConversation(false);
                    setPrepareReceipt(null);
                    setLaunchReceipt(null);
                    setLaunchError(null);
                  }}
                  disabled={manual || launchBusy || prepareReceipt !== null || targets.length === 0}
                  placeholder={
                    targetsLoading
                      ? t("loading")
                      : targetsReadFailed ? t("unavailable")
                      : targets.length === 0 && targetNext
                        ? locale === "fr" ? "Aucune cible sur cette page" : "No targets on this page"
                      : targets.length === 0
                        ? locale === "fr"
                          ? "Aucune cible disponible"
                          : "No target available"
                        : t("selectTargetPlaceholder")
                  }
                  ariaLabel={t("chooseTarget")}
                  options={targetOptions}
                  dataTestId="session-target-combobox"
                />
                {targetError ? (
                  <div
                    role="alert"
                    data-testid="session-targets-error"
                    className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)]"
                  >
                    {targetError}
                  </div>
                ) : null}
                {targetNext && (
                  <Button data-testid="session-targets-more" size="sm" loading={targetsLoading}
                    disabled={launchBusy || prepareReceipt !== null} onClick={() => void loadMoreTargets()}>
                    {locale === "fr" ? "Charger la suite des cibles" : "Load more targets"}
                  </Button>
                )}
                {targetsReadFailed ? (
                  <p
                    data-testid="session-targets-unavailable-guide"
                    className="text-xs text-[var(--rose-ink)] leading-relaxed"
                  >
                    {locale === "fr"
                      ? "La liste des cibles autorisées n’a pas pu être lue. Utilisez « Actualiser » pour relire la liste ou saisissez une référence connue dans les options avancées ci-dessous."
                      : "The authorized targets list could not be read. Use Refresh to reload the list or enter a known reference in the advanced options below."}
                  </p>
                ) : !targetsLoading && targets.length === 0 && !targetNext ? (
                  <p
                    data-testid="session-targets-empty-guide"
                    className="text-xs text-[var(--ink-secondary)] leading-relaxed"
                  >
                    {locale === "fr"
                      ? "Aucune cible autorisée n’est actuellement attribuée dans cet espace. Demandez l’attribution d’une cible à votre administrateur puis utilisez « Actualiser » pour relire la liste, ou saisissez une référence connue dans les options avancées ci-dessous."
                      : "No authorized target is currently assigned in this workspace. Request a target assignment from your administrator and click Refresh to reload the list, or enter a known reference in the advanced options below."}
                  </p>
                ) : null}
              </div>

              {!manual && selectedTarget?.conversation ? (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5">
                  <div>
                    <label htmlFor="conv-v2-switch" className="text-xs font-medium text-[var(--ovpt-text-primary)] cursor-pointer">
                      {t("enableConversation")}
                    </label>
                    <p
                      data-testid="session-target-conv-summary"
                      className="text-[11px] text-[var(--ovpt-text-secondary)]"
                    >
                      {humanConversationProtocol(selectedTarget.conversation.protocol, locale)} ·{" "}
                      {locale === "fr" ? "rév. client" : "client rev."}{" "}
                      {selectedTarget.conversation.client_revision}
                    </p>
                  </div>
                  <ToggleSwitch
                    id="conv-v2-switch"
                    checked={useConversation}
                    onCheckedChange={setUseConversation}
                    disabled={launchBusy || prepareReceipt !== null}
                  />
                </div>
              ) : !manual && selectedTarget?.conversation_unavailable ? (
                <div
                  role="status"
                  data-testid="session-target-conv-unavailable"
                  className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
                >
                  {locale === "fr"
                    ? "Canal de consignes en direct indisponible sur cette cible avant préparation."
                    : "Live instruction channel is currently unavailable for this target before preparation."}
                </div>
              ) : null}

              {/* Advanced Manual Entry & Preparation Resume collapsed by default (AUI-3016 >= 44px target; AUI-4610 persistent labels) */}
              <div className="border-t border-[var(--border)] pt-2">
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  disabled={launchBusy || prepareReceipt !== null}
                  aria-expanded={showAdvanced}
                  data-testid="session-advanced-toggle"
                  className="flex min-h-[44px] w-full items-center justify-between rounded-lg px-2 py-2.5 -mx-2 text-xs font-medium text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)] cursor-pointer"
                >
                  <span>{t("advancedManualTarget")}</span>
                  <ChevronDown className={cn("h-4 w-4 transition-transform", showAdvanced && "rotate-180")} aria-hidden="true" />
                </button>
                {showAdvanced ? (
                  <div className="mt-2 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <div className="sm:col-span-2 space-y-1">
                        <label
                          htmlFor="session-manual-target-input"
                          data-testid="manual-target-label"
                          className="block text-[11px] font-semibold text-[var(--ovpt-text-primary)]"
                        >
                          {t("targetUuidPlaceholder")}
                        </label>
                        <input
                          id="session-manual-target-input"
                          type="text"
                          disabled={launchBusy || prepareReceipt !== null}
                          value={manualTargetId}
                          onChange={(e) => setManualTargetId(e.target.value)}
                          placeholder={t("targetUuidPlaceholder")}
                          aria-label={t("targetUuidPlaceholder")}
                          aria-invalid={manualTargetError !== null || undefined}
                          aria-describedby={manualTargetError ? "manual-target-error" : undefined}
                          data-testid="session-manual-target-input"
                          className="h-9 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg)] px-3 text-xs font-mono text-[var(--ink)]"
                        />
                        {manualTargetError ? (
                          <p
                            id="manual-target-error"
                            role="alert"
                            data-testid="manual-target-error"
                            className="text-[11px] text-[var(--rose-ink)]"
                          >
                            {manualTargetError}
                          </p>
                        ) : null}
                      </div>
                      <div className="space-y-1">
                        <label
                          htmlFor="session-manual-revision-input"
                          data-testid="manual-revision-label"
                          className="block text-[11px] font-semibold text-[var(--ovpt-text-primary)]"
                        >
                          {t("revisionLabel")}
                        </label>
                        <input
                          id="session-manual-revision-input"
                          type="text"
                          inputMode="numeric"
                          disabled={launchBusy || prepareReceipt !== null}
                          value={manualRevision}
                          onChange={(e) => setManualRevision(e.target.value)}
                          placeholder={t("revisionPlaceholder")}
                          aria-label={t("revisionLabel")}
                          aria-invalid={manualRevisionError !== null || undefined}
                          aria-describedby={manualRevisionError ? "manual-revision-error" : undefined}
                          data-testid="session-manual-revision-input"
                          className="h-9 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg)] px-3 text-xs font-mono text-[var(--ink)]"
                        />
                        {manualRevisionError ? (
                          <p
                            id="manual-revision-error"
                            role="alert"
                            data-testid="manual-revision-error"
                            className="text-[11px] text-[var(--rose-ink)]"
                          >
                            {manualRevisionError}
                          </p>
                        ) : null}
                      </div>
                    </div>

                    {/* AUI-1614: Re-read an existing preparation by operation ID via GET /preparations/{id} */}
                    {typeof api.sessionPreparation === "function" ? (
                      <div
                        data-testid="session-resume-prep-section"
                        className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3 space-y-2"
                      >
                        <label
                          htmlFor="session-resume-op-input"
                          className="block text-[11px] font-semibold text-[var(--ovpt-text-primary)]"
                        >
                          {locale === "fr"
                            ? "Reprendre une préparation existante par référence d’opération"
                            : "Resume an existing preparation by operation reference"}
                        </label>
                        <div className="flex flex-col sm:flex-row gap-2">
                          <input
                            id="session-resume-op-input"
                            type="text"
                            disabled={resumingPrep || launchBusy || prepareReceipt !== null}
                            value={resumeOpId}
                            onChange={(e) => {
                              setResumeOpId(e.target.value);
                              setResumePrepError(null);
                            }}
                            data-testid="session-resume-op-input"
                            placeholder={
                              locale === "fr"
                                ? "UUID d’opération de préparation…"
                                : "Preparation operation UUID…"
                            }
                            aria-invalid={resumePrepError !== null || undefined}
                            aria-describedby={resumePrepError ? "session-resume-prep-error" : undefined}
                            className="h-9 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg)] px-3 text-xs font-mono text-[var(--ink)]"
                          />
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={resumingPrep}
                            disabled={
                              !offers.prepare ||
                              !resumeOpId.trim() ||
                              resumingPrep ||
                              launchBusy ||
                              prepareReceipt !== null
                            }
                            data-testid="session-resume-prep-btn"
                            onClick={() => void handleResumePreparation()}
                          >
                            {locale === "fr" ? "Retrouver la préparation" : "Look up preparation"}
                          </Button>
                        </div>
                        {resumePrepError ? (
                          <p
                            id="session-resume-prep-error"
                            role="alert"
                            data-testid="session-resume-prep-error"
                            className="text-[11px] text-[var(--rose-ink)]"
                          >
                            {resumePrepError}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
            )}

            {launchError ? (
              <div role="alert" className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)]">
                {launchError}
              </div>
            ) : null}

            {prepareReceipt && !launchReceipt ? (
              <div
                className={cn(
                  "rounded-xl border p-4 space-y-2.5 text-xs",
                  isPrepExpired && !launchJourney.launchUnknown
                    ? "border-[var(--amber-border)] bg-[var(--amber-bg)]"
                    : "border-[var(--emerald-border)] bg-[var(--emerald-bg)]",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  {isPrepExpired && !launchJourney.launchUnknown ? (
                    <Badge tone="amber" dot data-testid="session-prepare-expired-badge">
                      {locale === "fr" ? "Préparation expirée" : "Preparation expired"}
                    </Badge>
                  ) : launchJourney.launchUnknown ? (
                    <Badge tone="amber" dot data-testid="session-launch-reconcile-badge">
                      {locale === "fr" ? "Résultat de lancement inconnu" : "Launch outcome unknown"}
                    </Badge>
                  ) : (
                    <Badge tone="emerald" dot>
                      {locale === "fr" ? "Préparation prête" : "Preparation ready"}
                    </Badge>
                  )}
                  <RelativeTime iso={prepareReceipt.expires_at} className="text-[var(--ovpt-text-secondary)]" />
                </div>
                <p className="text-[var(--ovpt-text-secondary)]">
                  {preparedTarget?.display_name ?? (locale === "fr" ? "Cible vérifiée" : "Verified target")} ·{" "}
                  {formatRevision(prepareReceipt.target_revision, locale)}
                </p>
                {isPrepExpired && !launchJourney.launchUnknown ? (
                  <p role="alert" data-testid="session-prepare-expired-notice" className="text-[var(--amber-ink)] font-medium">
                    {locale === "fr"
                      ? "Cette préparation a dépassé son échéance et ne peut plus être confirmée. Relancez une nouvelle préparation."
                      : "This preparation has passed its deadline and can no longer be confirmed. Start a new preparation."}
                  </p>
                ) : launchJourney.launchUnknown ? (
                  <p role="status" className="text-[var(--amber-ink)] font-medium">
                    {locale === "fr"
                      ? "La première confirmation reste sans réponse : réessayer réconcilie la même opération sans doublon."
                      : "The initial confirmation received no reply: retrying reconciles the same operation without duplicating it."}
                  </p>
                ) : null}
                <TechDetailsInline
                  entries={[
                    {
                      label: locale === "fr" ? "Identifiant de préparation" : "Preparation ID",
                      value: prepareReceipt.preparation_id,
                    },
                    {
                      label: locale === "fr" ? "Identifiant d'opération" : "Operation ID",
                      value: prepareReceipt.operation_id,
                    },
                    {
                      label: locale === "fr" ? "Empreinte d'entrée (SHA-256)" : "Input Hash (SHA-256)",
                      value: prepareReceipt.input_hash,
                    },
                    {
                      label: locale === "fr" ? "Empreinte d'audit (SHA-256)" : "Audit Hash (SHA-256)",
                      value: prepareReceipt.audit_hash,
                    },
                    {
                      label: locale === "fr" ? "Identifiant de cible" : "Target ID",
                      value: prepareReceipt.launch_target_id,
                    },
                    ...(prepareReceipt.conversation
                      ? [
                          {
                            label: locale === "fr" ? "Profil conversation" : "Conversation profile",
                            value: `${prepareReceipt.conversation.profile} (${prepareReceipt.conversation.protocol} · ${prepareReceipt.conversation.client_revision})`,
                          },
                        ]
                      : []),
                  ]}
                />
              </div>
            ) : null}

            {launchReceipt ? (
              <div className="rounded-xl border border-[var(--emerald-border)] bg-[var(--emerald-bg)] p-4 space-y-2.5 text-xs text-[var(--emerald-ink)]">
                <div className="flex items-center gap-2 font-semibold">
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                  <span>{locale === "fr" ? "Lancement accepté par le contrôle" : "Launch accepted by control"}</span>
                </div>
                <p className="text-[var(--ovpt-text-secondary)]">
                  {locale === "fr"
                    ? "L’autorisation et le reçu durable sont enregistrés ; le démarrage effectif du worker est observé séparément."
                    : "Authorization and durable receipt are recorded; actual worker start is observed separately."}
                </p>
                <TechDetailsInline
                  entries={[
                    {
                      label: locale === "fr" ? "Identifiant de session" : "Session ID",
                      value: launchReceipt.session_id,
                    },
                    {
                      label: locale === "fr" ? "Identifiant d'opération de lancement" : "Launch Operation ID",
                      value: launchReceipt.operation_id,
                    },
                    {
                      label: locale === "fr" ? "Empreinte d'audit" : "Audit Hash",
                      value: launchReceipt.audit_hash,
                    },
                  ]}
                />
              </div>
            ) : null}

            {/* Action Buttons */}
            {offers.prepare || prepareReceipt || launchReceipt ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {!prepareReceipt ? (
                <Button
                  variant="primary"
                  loading={launchBusy}
                  data-testid="session-prepare-btn"
                  disabled={!offers.prepare || !targetId || !revStr || (manual && manualProblems.length > 0)}
                  onClick={() => void handlePrepare()}
                >
                  <Play className="h-4 w-4" aria-hidden="true" />
                  <span>{t("prepareLaunch")}</span>
                </Button>
              ) : !launchReceipt ? (
                <Button
                  variant="primary"
                  loading={launchBusy}
                  data-testid="session-launch-btn"
                  disabled={!offers.launch || (isPrepExpired && !launchJourney.launchUnknown)}
                  onClick={() => void handleLaunch()}
                >
                  <Play className="h-4 w-4" aria-hidden="true" />
                  <span>
                    {launchJourney.launchUnknown
                      ? locale === "fr"
                        ? "Réconcilier le lancement"
                        : "Reconcile launch"
                      : t("confirmLaunch")}
                  </span>
                </Button>
              ) : null}

              {prepareReceipt || launchReceipt ? (
                <Button
                  variant="secondary"
                  disabled={launchBusy || launchJourney.launchUnknown}
                  onClick={() => {
                    launchJourney.reset();
                    pendingLaunchedSessionIdRef.current = null;
                    setPendingLaunchedSessionId(null);
                    setPrepareReceipt(null);
                    setLaunchReceipt(null);
                    setLaunchError(null);
                    setResumePrepError(null);
                  }}
                >
                  {isPrepExpired && !launchReceipt && !launchJourney.launchUnknown
                    ? locale === "fr"
                      ? "Préparer à nouveau"
                      : "Prepare again"
                    : t("reset")}
                </Button>
              ) : null}
            </div>
            ) : null}
          </div>
        </Card>

        {/* Right Column: Active Sessions + Instruction Channel + Emergency Stop */}
        <Card className="lg:col-span-7 flex flex-col">
          <CardHeader
            title={t("conversationChannel")}
            subtitle={t("deliveryNotExecuted")}
            icon={<MessageSquare className="h-4 w-4" />}
            action={
              selectedSessionId && canStopSelected ? (
                <Button
                  variant="danger"
                  size="sm"
                  data-testid="session-emergency-stop-btn"
                  onClick={() => {
                    const idx = sessions.findIndex((s) => s.resource.resource_id === selectedSessionId);
                    const lbl = selectedSessionResource
                      ? humanResourceLabel(selectedSessionResource, Math.max(0, idx), locale)
                      : "Session";
                    setStopTarget({ sessionId: selectedSessionId, label: lbl });
                  }}
                >
                  <OctagonX className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("stopSession")}</span>
                </Button>
              ) : null
            }
          />

          <div className="px-5 pb-5 space-y-5 flex-1">
            {resourceError ? (
              <div
                role="alert"
                data-testid="sessions-resources-error"
                className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-4 py-3 text-xs text-[var(--rose-ink)]"
              >
                {resourceError}
              </div>
            ) : null}
            {resourcePage && (resourcePage.next || resourcePage.index > 1) ? (
              <nav className="flex items-center gap-2" aria-label={locale === "fr" ? "Pages de ressources" : "Resource pages"}>
                {resourcePage.index > 1 && <Button data-testid="sessions-resources-prev" loading={resourcePending} onClick={() => void navigateSessions("prev")}>
                  {locale === "fr" ? "Précédente" : "Previous"}
                </Button>}
                <span className="inline-flex min-h-8 items-center px-2 text-xs font-medium text-[var(--ovpt-text-secondary)] tabular-nums">
                  Page {resourcePage.index}
                </span>
                {resourcePage.next && <Button data-testid="sessions-resources-next" loading={resourcePending} onClick={() => void navigateSessions("next")}>
                  {locale === "fr" ? "Suivante" : "Next"}
                </Button>}
              </nav>
            ) : null}
            {sessionsLoading ? (
              <p className="text-xs text-[var(--ovpt-text-secondary)]">{t("loading")}</p>
            ) : !resourcePage ? null : sessions.length === 0 && (resourcePage.next || resourcePage.index > 1) ? (
              <EmptyState
                icon={<Terminal className="h-6 w-6" />}
                title={locale === "fr" ? "Aucune session sur cette page" : "No sessions on this page"}
                description={
                  locale === "fr"
                    ? "Parcourez les pages suivantes ou précédentes pour consulter les autres sessions."
                    : "Browse the next or previous pages to inspect other sessions."
                }
              />
            ) : sessions.length === 0 ? (
              <div className="space-y-4" data-testid="sessions-empty-guide">
                <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-4">
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--surface)] border border-[var(--border)] text-[var(--ink-secondary)]">
                      <Terminal className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-0 space-y-1">
                      <h3 className="text-sm font-semibold text-[var(--ink)]">{t("noSessionsTitle")}</h3>
                      <p
                        className="text-xs leading-relaxed text-[var(--ink-secondary)]"
                        data-testid="sessions-empty-desc"
                      >
                        {!offers.prepare
                          ? context.mode === "administration"
                            ? locale === "fr"
                              ? "Aucune session active dans ce contexte en consultation seule. Basculez vers votre espace personnel pour préparer et lancer une session nominative."
                              : "No active session in this read-only consultation context. Switch to your personal workspace to prepare and launch a nominative session."
                            : locale === "fr"
                              ? "Aucune session active dans ce contexte. Vos droits actuels sont en consultation seule : vous pouvez consulter les sessions visibles sans préparer ni lancer de nouvelle session."
                              : "No active session in this context. Your current permissions are read-only: you can inspect visible sessions without preparing or launching a new session."
                          : targetsReadFailed
                            ? locale === "fr"
                              ? "La liste des cibles est momentanément indisponible. Actualisez pour réessayer ou utilisez les options avancées avec une référence connue."
                              : "The targets list is temporarily unavailable. Refresh to retry or use advanced options with a known reference."
                            : !targetsLoading && targets.length === 0 && !targetNext
                              ? locale === "fr"
                                ? "Aucune cible autorisée n’est encore listée dans cet espace. Demandez une attribution à votre administrateur puis actualisez, ou renseignez une référence connue dans les options avancées."
                                : "No authorized target is listed in this workspace yet. Request an assignment from your administrator and refresh, or enter a known reference in advanced options."
                              : t("noSessionsDesc")}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {context.mode === "administration" && onSwitchContexts ? (
                      <Button
                        variant="primary"
                        size="sm"
                        data-testid="sessions-switch-personal-btn"
                        onClick={onSwitchContexts}
                      >
                        <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {locale === "fr" ? "Choisir un espace" : "Choose a workspace"}
                        </span>
                      </Button>
                    ) : null}
                    {persistentEnabled && offers.prepare ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        data-testid="sessions-empty-ps-wizard-btn"
                        onClick={() => setPsWizardOpen(true)}
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("newPersistentSession")}</span>
                      </Button>
                    ) : null}
                  </div>
                </div>

                {/* AUI-4868 & R2-V1-AUI-1605: Show launch how-to guide ONLY when offers.prepare is true; explain read-only rights otherwise */}
                {offers.prepare ? (
                  <div className="space-y-2" data-testid="sessions-empty-howto">
                    <p
                      data-testid="sessions-empty-howto-heading"
                      className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-secondary)]"
                    >
                      {locale === "fr" ? "Comment fonctionne une session IA" : "How an AI session works"}
                    </p>
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                      {[
                        {
                          icon: Sparkles,
                          title: locale === "fr" ? "Préparer et vérifier la cible" : "Prepare and verify target",
                          desc:
                            locale === "fr"
                              ? "L’intention sera vérifiée et enregistrée dans le journal d’audit avant tout démarrage."
                              : "The launch intent will be verified and recorded in the audit log before any start.",
                        },
                        {
                          icon: Terminal,
                          title: locale === "fr" ? "Exécuter en confinement strict" : "Run in strict confinement",
                          desc:
                            locale === "fr"
                              ? "La session fonctionnera sans secret hôte exposé et avec un accès réseau refusé par défaut."
                              : "The session will run with no host secrets exposed and default-deny network filtering.",
                        },
                        {
                          icon: OctagonX,
                          title: locale === "fr" ? "Suivre et arrêter à tout moment" : "Track and stop anytime",
                          desc:
                            locale === "fr"
                              ? "Chaque consigne sera suivie étape par étape avec un bouton d’arrêt d’urgence dédié."
                              : "Each instruction will be tracked step by step with a dedicated emergency stop button.",
                        },
                      ].map((item) => {
                        const Icon = item.icon;
                        return (
                          <div
                            key={item.title}
                            className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 space-y-1"
                          >
                            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--ink)]">
                              <Icon className="h-3.5 w-3.5 text-[var(--ink-secondary)] shrink-0" aria-hidden="true" />
                              <span>{item.title}</span>
                            </div>
                            <p className="text-[11px] leading-relaxed text-[var(--ink-secondary)]">{item.desc}</p>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div
                    data-testid="sessions-empty-readonly-guide"
                    className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5 space-y-1 text-xs"
                  >
                    <p className="font-semibold text-[var(--ovpt-text-primary)]">
                      {locale === "fr" ? "Droits de consultation seule" : "Read-only permissions"}
                    </p>
                    <p className="leading-relaxed text-[var(--ovpt-text-secondary)]">
                      {locale === "fr"
                        ? "Ce contexte est en consultation seule : vous pouvez suivre l’état des sessions visibles et leurs journaux d’audit, sans droit de préparation ni de lancement."
                        : "This context is read-only: you can inspect visible sessions and their audit trails without preparation or launch permissions."}
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-4">
                {pendingLaunchedSessionId &&
                selectedSessionId === pendingLaunchedSessionId &&
                !selectedSessionResource ? (
                  <div
                    role="status"
                    data-testid="session-pending-launch-notice"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--indigo-border)] bg-[var(--indigo-bg)] px-3.5 py-2.5 text-xs text-[var(--indigo-ink)]"
                  >
                    <span>
                      {locale === "fr"
                        ? `Nouvelle session #${pendingLaunchedSessionId.slice(0, 8)} acceptée et sélectionnée · en attente de visibilité dans la liste des ressources.`
                        : `New session #${pendingLaunchedSessionId.slice(0, 8)} accepted and selected · awaiting visibility in the resource list.`}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={sessionsLoading}
                      onClick={() => void loadTargetsAndSessions()}
                    >
                      {t("refresh")}
                    </Button>
                  </div>
                ) : null}

                <div
                  className="flex flex-wrap gap-2"
                  role="group"
                  aria-label={locale === "fr" ? "Sessions autorisées" : "Authorized sessions"}
                >
                  {sessions.map((s, idx) => {
                    const id = s.resource.resource_id;
                    const active = id === selectedSessionId;
                    const label = humanResourceLabel(s, idx, locale);
                    const ownerName = humanPrincipalName(s.owner, {
                      displayName: s.owner_display_name,
                      locale,
                    });
                    return (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={active}
                        aria-controls="session-conversation-panel"
                        onClick={() => {
                          pendingLaunchedSessionIdRef.current = null;
                          setPendingLaunchedSessionId(null);
                          setSelectedSessionId(id);
                        }}
                        className={cn(
                          "inline-flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium transition-colors cursor-pointer",
                          active
                            ? "border-transparent bg-[var(--primary)] text-[var(--primary-ink)]"
                            : "border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)] hover:text-[var(--ink)]",
                        )}
                      >
                        <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{label}</span>
                        <span>· {ownerName}</span>
                      </button>
                    );
                  })}
                </div>

                {selectedSessionId && uncertainStopIds.has(selectedSessionId) ? (
                  <div
                    role="alert"
                    data-testid="session-stop-uncertain-notice"
                    className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
                  >
                    {locale === "fr"
                      ? `Arrêt d’urgence incertain sur ${selectedSessionLabel ?? "cette session"} : réessayer sur cette même cible réutilise la même référence d’opération.`
                      : `Uncertain emergency stop on ${selectedSessionLabel ?? "this session"}: retrying on this same target reuses the same operation reference.`}
                  </div>
                ) : null}

                {/* Delivery Stepper / Channel State (AUI-1618, AUI-1619, AUI-1590, AUI-1595, AUI-1597) */}
                <div
                  id="session-conversation-panel"
                  className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-4 space-y-3"
                >
                  {!canMessage ? (
                    <div data-testid="session-conv-not-offered" className="space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Badge tone="neutral">
                          {locale === "fr" ? "Non offert dans ce contexte" : "Not available in this context"}
                        </Badge>
                        {onSwitchContexts ? (
                          <Button size="sm" variant="secondary" onClick={onSwitchContexts}>
                            <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{locale === "fr" ? "Choisir un espace" : "Choose a workspace"}</span>
                          </Button>
                        ) : null}
                      </div>
                      <p className="text-xs text-[var(--ovpt-text-secondary)] leading-relaxed">
                        {locale === "fr"
                          ? "L’envoi et le suivi du canal de consignes requièrent un contexte personnel disposant de la capacité d’envoi de consigne."
                          : "Sending and following live instructions require a personal context holding the instruction-send capability."}
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge
                            tone={
                              convError
                                ? "rose"
                                : convExpired
                                  ? "amber"
                                  : conversation?.status === "active"
                                    ? "emerald"
                                    : "neutral"
                            }
                            dot
                          >
                            {convError
                              ? locale === "fr"
                                ? "Erreur de lecture"
                                : "Read error"
                              : convExpired
                                ? locale === "fr"
                                  ? "Échéance dépassée"
                                  : "Deadline elapsed"
                                : conversation
                                  ? humanConversationStatus(conversation.status, locale)
                                  : convLoading
                                    ? t("loading")
                                    : t("unavailable")}
                          </Badge>
                          {closeNotice ? (
                            <span data-testid="session-conv-close-notice" className="text-xs font-medium text-[var(--ovpt-text-primary)]">
                              {closeNotice}
                            </span>
                          ) : null}
                          {conversation?.provider ? (
                            <span className="text-xs text-[var(--ovpt-text-secondary)]">{conversation.provider}</span>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {conversation?.expires_at ? (
                            <span className="text-xs text-[var(--ovpt-text-secondary)]">
                              {t("expiresAt")}: <RelativeTime iso={conversation.expires_at} />
                            </span>
                          ) : null}
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={convLoading}
                            data-testid="session-conv-refresh-btn"
                            onClick={() => {
                              convFollowUpCountRef.current = 0;
                              convVisibilityRefreshCountRef.current = 0;
                              refreshConversation((n) => n + 1);
                            }}
                          >
                            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{locale === "fr" ? "Actualiser le canal" : "Refresh channel"}</span>
                          </Button>
                        </div>
                      </div>

                      {convObservedAt ? (
                        <div
                          data-testid="session-conv-observed-at"
                          className="text-[11px] text-[var(--ovpt-text-secondary)]"
                        >
                          {locale === "fr" ? "Dernière observation : " : "Last observed: "}
                          <RelativeTime iso={convObservedAt} />
                        </div>
                      ) : null}

                      {conversation?.messages_truncated ? (
                        <p role="status" className="text-xs text-[var(--ovpt-text-secondary)]">
                          {locale === "fr"
                            ? "Historique partiel · seules les dernières consignes sont fournies."
                            : "Partial history · only the latest instructions are included."}
                        </p>
                      ) : conversation?.conversation && !conversation.messages?.length ? (
                        <p className="text-xs text-[var(--ovpt-text-secondary)]">
                          {locale === "fr" ? "Aucune consigne enregistrée." : "No recorded instructions."}
                        </p>
                      ) : null}

                      {latestState ? (
                        <p role="status" className="text-sm font-medium">
                          {locale === "fr" ? "Dernière étape de la consigne · " : "Latest instruction state · "}
                          {humanDeliveryStep(latestState, locale)}
                        </p>
                      ) : null}
                      {!convError ? (
                        <ol className="grid grid-cols-1 gap-1.5 pt-1 sm:grid-cols-5">
                          {CONVERSATION_STAGES.map((stage, i) => {
                            const reached = latestSteps.some((st) => st.state === stage);
                            return (
                              <li
                                key={stage}
                                className={cn(
                                  "min-w-0 rounded-lg border px-2 py-2 text-center text-[11px] font-medium",
                                  reached
                                    ? "border-[var(--emerald-border)] bg-[var(--emerald-bg)] text-[var(--emerald-ink)]"
                                    : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)]",
                                )}
                              >
                                <span className="block text-[10px] font-semibold">{i + 1}</span>
                                <span className="block whitespace-normal break-words leading-snug">
                                  {humanDeliveryStep(stage, locale)}
                                </span>
                              </li>
                            );
                          })}
                        </ol>
                      ) : null}

                      {/* AUI-1595: Correlated message receipt tracking & re-read without resending */}
                      {correlatedLastReceipt ? (
                        <div
                          data-testid="session-message-receipt-status"
                          className={cn(
                            "rounded-xl border p-3 space-y-2 text-xs",
                            correlatedLastReceipt.status === "unknown"
                              ? "border-[var(--amber-border)] bg-[var(--amber-bg)] text-[var(--amber-ink)]"
                              : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-primary)]",
                          )}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge tone={messageReceiptTone(correlatedLastReceipt.status)} dot>
                                {correlatedLastReceipt.status}
                              </Badge>
                              <span className="font-medium">
                                {humanMessageReceiptText(correlatedLastReceipt.status, locale)}
                              </span>
                            </div>
                            {typeof api.sessionMessageReceipt === "function" ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                loading={rereadingReceipt}
                                data-testid="session-message-reread-btn"
                                onClick={() => void handleRereadMessageReceipt()}
                              >
                                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>
                                  {locale === "fr"
                                    ? "Relire le statut (sans renvoi)"
                                    : "Re-read status (no resend)"}
                                </span>
                              </Button>
                            ) : null}
                          </div>
                          {correlatedLastReceipt.status === "unknown" ? (
                            <p role="alert" data-testid="session-message-unknown-warning" className="leading-relaxed">
                              {locale === "fr"
                                ? MESSAGE_UNKNOWN_WARNING
                                : "Possible emission without reconcilable acknowledgement: the instruction is never resent automatically. Write a new instruction on an active channel if needed."}
                            </p>
                          ) : null}
                          {correlatedLastReceipt.ack ? (
                            <p className="text-[11px] text-[var(--ovpt-text-secondary)] font-mono">
                              {locale === "fr" ? "Accusé corrélé" : "Correlated ack"}: rpc #{correlatedLastReceipt.ack.rpc_id} ·{" "}
                              {correlatedLastReceipt.ack.turn_id}
                            </p>
                          ) : null}
                          {receiptReadError ? (
                            <p role="alert" className="text-[11px] text-[var(--rose-ink)]">
                              {receiptReadError}
                            </p>
                          ) : null}
                        </div>
                      ) : null}

                      {/* AUI-1597: Accessible history of all received messages across active & previous epochs */}
                      {conversation?.messages && conversation.messages.length > 0 ? (
                        <div data-testid="session-message-history" className="border-t border-[var(--ovpt-border)] pt-3 space-y-2">
                          <p className="text-[11px] font-semibold text-[var(--ovpt-text-secondary)]">
                            {locale === "fr"
                              ? `Chronologie des consignes reçues (${conversation.messages.length})`
                              : `Received instruction history (${conversation.messages.length})`}
                          </p>
                          <div className="space-y-1.5">
                            {[...conversation.messages].reverse().map((msg) => {
                              const isActiveEpoch = msg.input_epoch === conversation.input_epoch;
                              const msgClose = msg.closed_reason ? humanCloseReason(msg.closed_reason, locale) : null;
                              const lastStep = msg.steps.at(-1)?.state;
                              return (
                                <div
                                  key={msg.operation_id}
                                  data-testid="session-message-history-item"
                                  data-epoch-scope={isActiveEpoch ? "active" : "previous"}
                                  className="rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-3 py-2 text-xs space-y-1"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <Badge tone={isActiveEpoch ? "indigo" : "neutral"}>
                                        {isActiveEpoch
                                          ? locale === "fr"
                                            ? `Époque active #${msg.input_epoch}`
                                            : `Active epoch #${msg.input_epoch}`
                                          : locale === "fr"
                                            ? `Époque précédente #${msg.input_epoch}`
                                            : `Previous epoch #${msg.input_epoch}`}
                                      </Badge>
                                      <span className="font-mono text-[11px] text-[var(--ovpt-text-secondary)]">
                                        #{msg.operation_id.slice(0, 8)}
                                      </span>
                                    </div>
                                    {lastStep ? (
                                      <span className="font-medium text-[var(--ovpt-text-primary)]">
                                        {humanDeliveryStep(lastStep, locale)}
                                      </span>
                                    ) : null}
                                  </div>
                                  <p className="text-[11px] text-[var(--ovpt-text-secondary)]">
                                    {msg.steps.map((st) => humanDeliveryStep(st.state, locale)).join(" → ")}
                                    {msgClose ? ` · ${msgClose}` : ""}
                                  </p>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}
                    </>
                  )}
                </div>

                {convError ? (
                  <div
                    role="alert"
                    data-testid="session-conv-error"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)]"
                  >
                    <span>{convError}</span>
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={convLoading}
                      onClick={() => refreshConversation((n) => n + 1)}
                    >
                      {locale === "fr" ? "Réessayer" : "Retry"}
                    </Button>
                  </div>
                ) : null}

                {canMessage && conversation?.status === "active" && convExpired ? (
                  <div
                    role="alert"
                    data-testid="session-conv-expired-notice"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
                  >
                    <span>
                      {locale === "fr"
                        ? "L’échéance de ce canal est dépassée. Relisez le canal avant d’envoyer une consigne (votre brouillon reste conservé)."
                        : "This channel deadline has passed. Re-read the channel before sending an instruction (your draft is preserved)."}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={convLoading}
                      data-testid="session-conv-expired-reread-btn"
                      onClick={() => refreshConversation((n) => n + 1)}
                    >
                      {locale === "fr" ? "Relire le canal" : "Re-read channel"}
                    </Button>
                  </div>
                ) : null}

                {canMessage && conversation?.status === "active" ? (
                  <div className="space-y-2.5">
                    {selectedSessionLabel ? (
                      <p
                        data-testid="session-instruction-destination"
                        className="text-xs font-medium text-[var(--ovpt-text-secondary)]"
                      >
                        {locale === "fr" ? "Destination : " : "Destination: "}
                        <span className="font-semibold text-[var(--ovpt-text-primary)]">
                          {selectedSessionLabel}
                        </span>
                      </p>
                    ) : null}
                    <textarea
                      rows={3}
                      value={draft}
                      disabled={convExpired}
                      onChange={(e) => {
                        const key = `${conversation.session_id}:${conversation.input_epoch}`;
                        const value = e.target.value;
                        setInstructionDrafts((current) => {
                          const next = new Map(current);
                          if (value) next.set(key, { text: value });
                          else next.delete(key);
                          return next;
                        });
                      }}
                      ref={instructionField}
                      data-testid="session-instruction-input"
                      placeholder={t("instructionPlaceholder")}
                      aria-label={t("instructionPlaceholder")}
                      aria-invalid={draftProblem !== null || undefined}
                      aria-describedby={
                        draftProblem !== null
                          ? "session-instruction-counter session-instruction-error"
                          : "session-instruction-counter"
                      }
                      className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg)] p-3 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] resize-y disabled:opacity-60"
                    />
                    {draftProblem !== null ? (
                      <p
                        id="session-instruction-error"
                        role="alert"
                        data-testid="session-instruction-error"
                        className="text-xs font-medium text-[var(--rose-ink)]"
                      >
                        {humanContentProblem(draftProblem, locale)}
                        {draftProblem === "too_long"
                          ? locale === "fr"
                            ? ` Retirez au moins ${excessDraftBytes.toLocaleString("fr-FR")} ${excessDraftBytes > 1 ? "octets" : "octet"} UTF-8.`
                            : ` Remove at least ${excessDraftBytes.toLocaleString("en-US")} UTF-8 ${excessDraftBytes === 1 ? "byte" : "bytes"}.`
                          : ""}
                      </p>
                    ) : null}
                    <div className="flex items-center justify-between gap-3">
                      <span
                        id="session-instruction-counter"
                        className={cn(
                          "text-xs tabular-nums",
                          draftBytes > SESSION_MESSAGE_CONTENT_BYTES
                            ? "text-[var(--rose-ink)] font-semibold"
                            : "text-[var(--ovpt-text-secondary)]",
                        )}
                      >
                        {draftBytes.toLocaleString(locale === "fr" ? "fr-FR" : "en-US")} /{" "}
                        {SESSION_MESSAGE_CONTENT_BYTES.toLocaleString(locale === "fr" ? "fr-FR" : "en-US")}{" "}
                        {locale === "fr" ? "o" : "B"} UTF-8
                      </span>
                      <Button
                        variant="primary"
                        loading={sendingMsg}
                        data-testid="session-send-instruction-btn"
                        disabled={convExpired || !draft.trim() || draftProblem !== null}
                        onClick={() => void handleSendMessage()}
                      >
                        <Send className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("sendInstruction")}</span>
                      </Button>
                    </div>
                  </div>
                ) : null}

                {selectedSessionId ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <TechDetailsInline
                        entries={[
                          {
                            label: locale === "fr" ? "Identifiant de session" : "Session ID",
                            value: selectedSessionId,
                          },
                          ...(correlatedLastReceipt
                            ? [
                                {
                                  label: locale === "fr" ? "Identifiant du dernier message" : "Last Message ID",
                                  value: correlatedLastReceipt.message_id,
                                },
                                {
                                  label: locale === "fr" ? "Identifiant d’opération" : "Operation ID",
                                  value: correlatedLastReceipt.operation_id,
                                },
                                {
                                  label: locale === "fr" ? "Empreinte d'audit" : "Audit Hash",
                                  value: correlatedLastReceipt.audit_hash,
                                },
                              ]
                            : []),
                        ]}
                      />
                    </div>
                    {canJournal ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        data-testid="session-channel-journal-btn"
                        onClick={() => openSessionJournal(selectedSessionId)}
                      >
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{locale === "fr" ? "Journal de la session" : "Session journal"}</span>
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </Card>
      </div>
        );
        if (!collapsePersonalDeck) return deckBody;
        return (
          <Card data-testid="sessions-personal-launch-disclosure">
            <button
              ref={personalDeckToggleRef}
              type="button"
              aria-expanded={adminPersonalDeckOpen}
              data-testid="sessions-personal-launch-toggle"
              onClick={() => setAdminPersonalDeckOpen((open) => !open)}
              className={cn(
                "flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-[var(--surface-hover)] cursor-pointer scroll-mt-4",
                adminPersonalDeckOpen ? "rounded-t-2xl" : "rounded-2xl",
              )}
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-[var(--ink)]">
                    {locale === "fr"
                      ? "Sessions nominatives & canal de consignes"
                      : "Nominative sessions & instruction channel"}
                  </span>
                  <Badge tone="neutral">
                    {locale === "fr" ? "Espace personnel" : "Personal workspace"}
                  </Badge>
                </div>
                <p
                  data-testid="sessions-personal-launch-hint"
                  className="mt-0.5 text-xs text-[var(--ink-secondary)]"
                >
                  {adminPersonalDeckOpen
                    ? locale === "fr"
                      ? "Le lancement d’une session IA nominative s’effectue depuis votre espace personnel ; replier pour masquer ce volet."
                      : "Nominative AI session launches happen from your personal workspace; collapse to hide this panel."
                    : locale === "fr"
                      ? "Le lancement d’une session IA nominative s’effectue depuis votre espace personnel ; déployer pour consulter ou basculer."
                      : "Nominative AI session launches happen from your personal workspace; expand to inspect or switch."}
                </p>
              </div>
              <span className="inline-flex items-center gap-1.5 shrink-0 text-xs font-medium text-[var(--ink-secondary)]">
                <span>
                  {adminPersonalDeckOpen
                    ? locale === "fr"
                      ? "Replier"
                      : "Collapse"
                    : locale === "fr"
                      ? "Déployer"
                      : "Expand"}
                </span>
                <ChevronDown
                  className={cn(
                    "h-4 w-4 shrink-0 text-[var(--ink-secondary)] transition-transform",
                    adminPersonalDeckOpen && "rotate-180",
                  )}
                  aria-hidden="true"
                />
              </span>
            </button>
            {adminPersonalDeckOpen ? (
              <div
                ref={personalDeckBodyRef}
                data-testid="sessions-personal-launch-content"
                className="border-t border-[var(--border)] p-5"
              >
                {deckBody}
              </div>
            ) : null}
          </Card>
        );
      })()}

      {/* Unified Active Workers Summary (when authorized; AUI-1622 & AUI-1623) */}
      {showNominativeSection && canWorkers && workers.length > 0 ? (() => {
        const visibleWorkers = workersShowAllLoaded ? workers : workers.slice(0, 10);
        const scopeLabel =
          workers.length > visibleWorkers.length || workersHasMore
            ? locale === "fr"
              ? `${visibleWorkers.length} affichés sur ${workers.length} chargés${workersHasMore ? " · suite disponible" : ""}`
              : `Showing ${visibleWorkers.length} of ${workers.length} loaded${workersHasMore ? " · more available" : ""}`
            : String(workers.length);
        return (
        <Card data-testid="sessions-workers-summary">
          <CardHeader
            title={t("workers")}
            subtitle={
              locale === "fr"
                ? "Workers observés dans votre espace d’exécution."
                : "Workers observed in your execution workspace."
            }
            icon={<Cpu className="h-4 w-4" />}
            action={
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="neutral" data-testid="sessions-workers-scope">
                  {scopeLabel}
                </Badge>
                {workers.length > 10 ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid="sessions-workers-expand-btn"
                    onClick={() => setWorkersShowAllLoaded((v) => !v)}
                  >
                    {workersShowAllLoaded
                      ? locale === "fr"
                        ? "Réduire à 10"
                        : "Show 10"
                      : locale === "fr"
                        ? `Afficher les ${workers.length} chargés`
                        : `Show all ${workers.length} loaded`}
                  </Button>
                ) : null}
                {onNavigate && context.mode === "administration" ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid="sessions-workers-open-supervision-btn"
                    onClick={() => onNavigate("supervision")}
                  >
                    <span>{locale === "fr" ? "Registre complet" : "Full registry"}</span>
                  </Button>
                ) : null}
              </div>
            }
          />
          <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={t("workers")}>
            <table className="ag-table ag-table-stack">
              <thead>
                <tr>
                  <th>{locale === "fr" ? "Instance" : "Worker"}</th>
                  <th>{t("status")}</th>
                  <th>{locale === "fr" ? "Moteur" : "Runtime"}</th>
                  <th>CPU / RAM</th>
                  <th>{t("date")}</th>
                  {canJournal ? <th className="text-right">{locale === "fr" ? "Journal" : "Journal"}</th> : null}
                </tr>
              </thead>
              <tbody>
                {visibleWorkers.map((w, idx) => {
                  const workerName = humanWorkerLabel(w, idx, locale);
                  return (
                  <tr key={w.worker_id}>
                    <td data-label={locale === "fr" ? "Instance" : "Worker"} className="font-medium text-[var(--ovpt-text-primary)]">
                      {workerName}
                    </td>
                    <td data-label={t("status")}>
                      <Badge tone={workerTone(w.state)} dot>
                        {humanWorkerState(w.state, locale)}
                      </Badge>
                      {w.allocation_inconsistent ? (
                        <Badge tone="amber">{humanAttentionKind("worker_allocation_inconsistent", locale)}</Badge>
                      ) : null}
                      {w.last_observation?.oom_killed === true ? (
                        <Badge tone="rose">{humanAttentionKind("worker_oom_killed", locale)}</Badge>
                      ) : null}
                    </td>
                    <td data-label={locale === "fr" ? "Moteur" : "Runtime"}>{humanRuntimeLabel(w.runtime_kind)}</td>
                    <td
                      data-label="CPU / RAM"
                      title={`${w.cpu_millis.toLocaleString(locale === "fr" ? "fr-FR" : "en-US")} mCPU`}
                      className="tabular-nums text-xs text-[var(--ovpt-text-secondary)]"
                    >
                      <span className="whitespace-nowrap">{formatSessionVcpu(w.cpu_millis, locale)}</span>
                      {" · "}
                      <span className="whitespace-nowrap">{formatGibibytes(w.memory_bytes, locale)}</span>
                    </td>
                    <td data-label={t("date")}>
                      <RelativeTime
                        iso={w.last_observation?.observed_at ?? null}
                        className="text-xs text-[var(--ovpt-text-secondary)]"
                      />
                    </td>
                    {canJournal ? (
                      <td data-label={locale === "fr" ? "Journal" : "Journal"} className="text-right">
                        {w.session_id ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            data-testid={`worker-journal-btn-${w.worker_id}`}
                            aria-label={`${locale === "fr" ? "Journal" : "Journal"} — ${workerName}`}
                            onClick={() => openSessionJournal(w.session_id)}
                          >
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{locale === "fr" ? "Journal" : "Journal"}</span>
                          </Button>
                        ) : null}
                      </td>
                    ) : null}
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
        );
      })() : null}

      {/* Structured Inspection Drawer for Persistent Sessions */}
      <InspectionDrawer
        open={psInspectRecord !== null}
        onClose={() => setPsInspectRecord(null)}
        title={locale === "fr" ? "Détail de la session isolée" : "Isolated session details"}
        subtitle={psInspectRecord?.image_ref}
        dataTestId="ps-inspection-drawer"
        summary={
          psInspectRecord
            ? {
                who: locale === "fr" ? "Propriétaire authentifié" : "Authenticated owner",
                what: psInspectRecord.image_ref,
                decisionLabel: humanPersistentSessionState(psInspectRecord.state, locale),
                decisionTone: persistentStateTone(psInspectRecord.state),
                reason:
                  psInspectRecord.termination_reason ??
                  (locale === "fr"
                    ? `Confiné sans secret · ${formatSessionVcpu(psInspectRecord.hardening.cpus_millicores, locale)} · ${psInspectRecord.hardening.cpus_millicores} mCPU · ${psInspectRecord.hardening.memory_mb} Mio RAM · réseau coupé par défaut`
                    : `Zero-secret confined · ${formatSessionVcpu(psInspectRecord.hardening.cpus_millicores, locale)} · ${psInspectRecord.hardening.cpus_millicores} mCPU · ${psInspectRecord.hardening.memory_mb} MiB RAM · default-deny network`),
                timestampIso: new Date(psInspectRecord.created_at_ms).toISOString(),
                primaryRefId: psInspectRecord.session_id,
              }
            : { who: "", what: "", decisionLabel: "", decisionTone: "neutral", reason: "" }
        }
        techEntries={
          psInspectRecord
            ? [
                {
                  label: locale === "fr" ? "Identifiant de session" : "Session ID",
                  value: psInspectRecord.session_id,
                },
                {
                  label: locale === "fr" ? "Nom du conteneur" : "Container Name",
                  value: psInspectRecord.container_name,
                },
                {
                  label: locale === "fr" ? "Volume d'espace" : "Workspace Volume",
                  value: psInspectRecord.workspace_volume,
                },
                {
                  label: locale === "fr" ? "Version de schéma" : "Schema Version",
                  value: psInspectRecord.schema_version,
                },
                {
                  label: "CPU (mCPU)",
                  value: String(psInspectRecord.hardening.cpus_millicores),
                },
              ]
            : []
        }
        rawJson={psInspectRecord ?? undefined}
      />

      <PersistentSessionWizardModal
        open={psWizardOpen}
        onClose={() => setPsWizardOpen(false)}
        api={api}
        capabilities={capabilities}
        onLaunched={(record) => {
          setPsSelectedId(record.session_id);
          void loadTargetsAndSessions();
        }}
      />

      <ConfirmDialog
        open={stopTarget !== null}
        onClose={() => setStopTarget(null)}
        onConfirm={() => void handleConfirmStop()}
        loading={stopping}
        dataTestId="session-stop-dialog"
        title={`${t("confirmStopTitle")} — ${stopTarget?.label ?? ""}`}
        body={t("confirmStopBody")}
        confirmLabel={t("stopSession")}
        confirmVariant="danger"
      />

      {/* AUI-1609 & AUI-4397: Cancellable confirmation dialog for normal stop of an isolated session */}
      {(() => {
        const stopIdx = psStopTarget
          ? persistentSessions.findIndex((s) => s.session_id === psStopTarget.session_id)
          : -1;
        const stopNum = stopIdx >= 0 ? `#${stopIdx + 1}` : "";
        return (
          <ConfirmDialog
            open={psStopTarget !== null}
            onClose={() => setPsStopTarget(null)}
            onConfirm={() => {
              if (psStopTarget) void handlePsAction(psStopTarget, "stop");
            }}
            loading={psBusyAction?.kind === "stop"}
            dataTestId="ps-stop-dialog"
            title={
              psStopTarget
                ? locale === "fr"
                  ? `Arrêter la session isolée ${stopNum} (#${psStopTarget.session_id.slice(0, 8)}) ?`
                  : `Stop isolated session ${stopNum} (#${psStopTarget.session_id.slice(0, 8)})?`
                : locale === "fr"
                  ? "Arrêter cette session isolée ?"
                  : "Stop this isolated session?"
            }
            body={
              locale === "fr"
                ? "Met fin proprement au conteneur actif tout en conservant le volume de travail. Cette action est distincte d’un arrêt d’urgence (révocation)."
                : "Cleanly stops the active container while preserving the workspace volume. This is distinct from an emergency revocation."
            }
            confirmLabel={locale === "fr" ? "Confirmer l’arrêt" : "Confirm stop"}
            confirmVariant="primary"
          >
            {psStopTarget ? (
              <dl
                data-testid="ps-stop-target-summary"
                className="grid grid-cols-1 sm:grid-cols-2 gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3 text-xs"
              >
                <div>
                  <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                    {locale === "fr" ? "Image" : "Image"}
                  </dt>
                  <dd className="font-semibold text-[var(--ovpt-text-primary)] break-all [overflow-wrap:anywhere]">
                    {psStopTarget.image_ref}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                    {locale === "fr" ? "Repère stable" : "Stable reference"}
                  </dt>
                  <dd className="font-mono text-[var(--ovpt-text-primary)] break-all [overflow-wrap:anywhere]">
                    {psStopTarget.container_name || `#${psStopTarget.session_id.slice(0, 8)}`} · #
                    {psStopTarget.session_id.slice(0, 8)}
                  </dd>
                </div>
                {psStopTarget.workspace_volume ? (
                  <div className="sm:col-span-2">
                    <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                      {locale === "fr" ? "Volume conservé" : "Preserved volume"}
                    </dt>
                    <dd className="font-mono text-[var(--ovpt-text-primary)] break-all [overflow-wrap:anywhere]">
                      {psStopTarget.workspace_volume}
                    </dd>
                  </div>
                ) : null}
              </dl>
            ) : null}
          </ConfirmDialog>
        );
      })()}

      {/* AUI-1591, AUI-1624, AUI-4397 & AUI-4398: Revocation dialog naming unambiguous target, short title, & frozen controls during pending */}
      {(() => {
        const revIdx = psRevokeTarget
          ? persistentSessions.findIndex((s) => s.session_id === psRevokeTarget.session_id)
          : -1;
        const revNum = revIdx >= 0 ? `#${revIdx + 1}` : "";
        const psRevokeBusy = psBusyAction?.kind === "revoke";
        const effectiveRevokeReason = psRevokeBusy && psRevokeSubmitted ? psRevokeSubmitted.reason : psRevokeReason;
        const effectiveRevokeRemoveVol =
          psRevokeBusy && psRevokeSubmitted ? psRevokeSubmitted.removeVolume : psRevokeRemoveVolume;
        return (
          <ConfirmDialog
            open={psRevokeTarget !== null}
            onClose={() => {
              if (psRevokeBusy) return;
              setPsRevokeTarget(null);
              setPsRevokeRemoveVolume(false);
            }}
            onConfirm={() => void handlePsRevokeConfirm()}
            loading={psRevokeBusy}
            dataTestId="ps-revoke-dialog"
            title={
              psRevokeTarget
                ? `${t("confirmStopTitle")} — ${
                    locale === "fr" ? `Session isolée ${revNum}` : `Isolated Session ${revNum}`
                  } (#${psRevokeTarget.session_id.slice(0, 8)})`
                : t("confirmStopTitle")
            }
            body={
              psRevokeTarget
                ? locale === "fr"
                  ? `Révoque immédiatement la session isolée ${revNum} (#${psRevokeTarget.session_id.slice(0, 8)}) et enregistre l’arrêt d’urgence dans l’audit. Par défaut, le volume de travail est conservé sauf si vous cochez sa suppression ci-dessous.`
                  : `Immediately revokes isolated session ${revNum} (#${psRevokeTarget.session_id.slice(0, 8)}) and records the emergency stop in durable audit. By default, the workspace volume is preserved unless you opt in to removal below.`
                : t("confirmStopBody")
            }
            confirmLabel={t("emergencyStopAction")}
            confirmVariant="danger"
          >
            <div className="space-y-3">
              {psRevokeTarget ? (
                <dl
                  data-testid="ps-revoke-target-summary"
                  className="grid grid-cols-1 sm:grid-cols-2 gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3 text-xs"
                >
                  <div>
                    <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                      {locale === "fr" ? "Image" : "Image"}
                    </dt>
                    <dd className="font-semibold text-[var(--ovpt-text-primary)] break-all [overflow-wrap:anywhere]">
                      {psRevokeTarget.image_ref}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                      {locale === "fr" ? "Conteneur & repère" : "Container & reference"}
                    </dt>
                    <dd className="font-mono text-[var(--ovpt-text-primary)] break-all [overflow-wrap:anywhere]">
                      {psRevokeTarget.container_name || `#${psRevokeTarget.session_id.slice(0, 8)}`} · #
                      {psRevokeTarget.session_id.slice(0, 8)}
                    </dd>
                  </div>
                  {psRevokeTarget.workspace_volume ? (
                    <div>
                      <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                        {locale === "fr" ? "Volume" : "Volume"}
                      </dt>
                      <dd className="font-mono text-[var(--ovpt-text-primary)] break-all [overflow-wrap:anywhere]">
                        {psRevokeTarget.workspace_volume}
                      </dd>
                    </div>
                  ) : null}
                  {Number.isFinite(psRevokeTarget.created_at_ms) ? (
                    <div>
                      <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                        {locale === "fr" ? "Créée" : "Created"}
                      </dt>
                      <dd className="text-[var(--ovpt-text-primary)]">
                        <RelativeTime iso={new Date(psRevokeTarget.created_at_ms).toISOString()} />
                      </dd>
                    </div>
                  ) : null}
                </dl>
              ) : null}
              {psRevokeBusy ? (
                <div
                  role="status"
                  data-testid="ps-revoke-submitted-summary"
                  className="rounded-xl border border-[var(--indigo-border)] bg-[var(--indigo-bg)] px-3 py-2 text-xs text-[var(--indigo-ink)]"
                >
                  {locale === "fr"
                    ? `Demande transmise : ${
                        effectiveRevokeRemoveVol
                          ? "retrait définitif du volume demandé"
                          : "volume de travail conservé"
                      }${effectiveRevokeReason ? ` · Motif : « ${effectiveRevokeReason} »` : " · Motif par défaut"}.`
                    : `Submitted request: ${
                        effectiveRevokeRemoveVol
                          ? "permanent workspace volume removal requested"
                          : "workspace volume preserved"
                      }${effectiveRevokeReason ? ` · Reason: "${effectiveRevokeReason}"` : " · Default reason"}.`}
                </div>
              ) : null}
              <div className="space-y-1.5">
                <label htmlFor="ps-revoke-reason" className="block text-xs font-semibold text-[var(--ink)]">
                  {t("decisionReasonLabel")}
                </label>
                <input
                  id="ps-revoke-reason"
                  type="text"
                  maxLength={256}
                  disabled={psRevokeBusy}
                  value={effectiveRevokeReason}
                  onChange={(e) => setPsRevokeReason(e.target.value)}
                  data-testid="ps-revoke-reason-input"
                  placeholder={locale === "fr" ? "Motif de l’arrêt d’urgence…" : "Reason for emergency stop…"}
                  className="h-9 w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg)] px-3 text-sm text-[var(--ink)] disabled:opacity-60 disabled:cursor-not-allowed"
                />
              </div>
              <label
                className={cn(
                  "flex items-start gap-2 text-xs text-[var(--ovpt-text-secondary)]",
                  psRevokeBusy ? "opacity-60 cursor-not-allowed" : "cursor-pointer",
                )}
              >
                <input
                  type="checkbox"
                  disabled={psRevokeBusy}
                  checked={effectiveRevokeRemoveVol}
                  onChange={(e) => setPsRevokeRemoveVolume(e.target.checked)}
                  data-testid="ps-revoke-remove-volume"
                  className="mt-0.5"
                />
                <span>
                  {locale === "fr"
                    ? `Demander aussi le retrait définitif du volume de travail${psRevokeTarget?.workspace_volume ? ` (${psRevokeTarget.workspace_volume})` : ""}`
                    : `Also request permanent removal of the workspace volume${psRevokeTarget?.workspace_volume ? ` (${psRevokeTarget.workspace_volume})` : ""}`}
                </span>
              </label>
            </div>
          </ConfirmDialog>
        );
      })()}

      {/* AUI-1604: Cancellable confirmation dialog for putting an Unleash workspace to sleep */}
      <ConfirmDialog
        open={wsPauseTarget !== null}
        onClose={() => setWsPauseTarget(null)}
        onConfirm={() => {
          if (wsPauseTarget) void handleWorkspacePause(wsPauseTarget);
        }}
        loading={wsPauseTarget !== null && wsBusyIds.has(wsPauseTarget.workspace_id)}
        dataTestId="pw-pause-dialog"
        title={
          locale === "fr"
            ? `Mettre en veille — ${wsPauseTarget?.label ?? ""}`
            : `Pause workspace — ${wsPauseTarget?.label ?? ""}`
        }
        body={
          wsPauseTarget
            ? locale === "fr"
              ? `Interrompt la charge active de l’espace « ${wsPauseTarget.label} » (${wsPauseTarget.owner_display_name}, génération #${wsPauseTarget.generation}) tout en conservant le volume persistant. ${
                  wsPauseTarget.ui_origin
                    ? "Vous pourrez le réveiller à tout moment depuis cette page via « Réveiller et ouvrir »."
                    : "L’accès interactif n’est pas configuré pour cet espace : un opérateur devra assurer sa remise en route."
                }`
              : `Stops the active workload for workspace "${wsPauseTarget.label}" (${wsPauseTarget.owner_display_name}, generation #${wsPauseTarget.generation}) while preserving the persistent volume. ${
                  wsPauseTarget.ui_origin
                    ? 'You can wake it anytime from this page via "Wake and open".'
                    : "Interactive access is not configured for this workspace: an operator will need to restart it."
                }`
            : ""
        }
        confirmLabel={locale === "fr" ? "Confirmer la mise en veille" : "Confirm pause"}
        confirmVariant="primary"
      />

      {(() => {
        const wsKillBusy = wsKillTarget !== null && wsBusyIds.has(wsKillTarget.workspace_id);
        const effectiveWsKillReason = wsKillBusy && wsKillSubmitted ? wsKillSubmitted.reason : wsKillReason;
        const effectiveWsKillRemoveVol =
          wsKillBusy && wsKillSubmitted ? wsKillSubmitted.removeVolume : wsKillRemoveVolume;
        return (
      <ConfirmDialog
        open={wsKillTarget !== null}
        onClose={() => {
          if (wsKillBusy) return;
          setWsKillTarget(null);
        }}
        onConfirm={() => void handleWorkspaceKillConfirm()}
        loading={wsKillTarget !== null && wsBusyIds.has(wsKillTarget.workspace_id)}
        dataTestId="pw-kill-dialog"
        title={
          locale === "fr"
            ? `Arrêt d’urgence — ${wsKillTarget?.label ?? ""}`
            : `Emergency stop — ${wsKillTarget?.label ?? ""}`
        }
        body={
          locale === "fr"
            ? "Révoque immédiatement toutes les sessions Web UI et WebSockets actifs et détruit le conteneur/Pod."
            : "Immediately revokes all active Web UI sessions and WebSockets and destroys the container/Pod."
        }
        confirmLabel={t("emergencyStopAction")}
        confirmVariant="danger"
      >
        <div className="space-y-3">
          {wsKillBusy ? (
            <div
              role="status"
              data-testid="pw-kill-submitted-summary"
              className="rounded-xl border border-[var(--indigo-border)] bg-[var(--indigo-bg)] px-3 py-2 text-xs text-[var(--indigo-ink)]"
            >
              {locale === "fr"
                ? `Demande transmise : ${
                    effectiveWsKillRemoveVol
                      ? "suppression définitive du volume persistant demandée"
                      : "volume persistant conservé"
                  }${effectiveWsKillReason ? ` · Motif : « ${effectiveWsKillReason} »` : " · Motif par défaut"}.`
                : `Submitted request: ${
                    effectiveWsKillRemoveVol
                      ? "permanent deletion of persistent volume requested"
                      : "persistent volume preserved"
                  }${effectiveWsKillReason ? ` · Reason: "${effectiveWsKillReason}"` : " · Default reason"}.`}
            </div>
          ) : null}
          <div className="space-y-1.5">
            <label htmlFor="pw-kill-reason" className="block text-xs font-semibold text-[var(--ink)]">
              {t("decisionReasonLabel")}
            </label>
            <input
              id="pw-kill-reason"
              type="text"
              maxLength={256}
              disabled={wsKillBusy}
              value={effectiveWsKillReason}
              onChange={(e) => setWsKillReason(e.target.value)}
              data-testid="pw-kill-reason-input"
              placeholder={
                locale === "fr" ? "Motif de révocation immédiate…" : "Immediate revocation reason…"
              }
              className="h-9 w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg)] px-3 text-sm text-[var(--ink)] disabled:opacity-60 disabled:cursor-not-allowed"
            />
          </div>
          <label
            className={cn(
              "flex items-center gap-2 text-xs text-[var(--ink-secondary)]",
              wsKillBusy ? "opacity-60 cursor-not-allowed" : "cursor-pointer",
            )}
          >
            <input
              type="checkbox"
              disabled={wsKillBusy}
              checked={effectiveWsKillRemoveVol}
              onChange={(e) => setWsKillRemoveVolume(e.target.checked)}
              data-testid="pw-kill-remove-volume"
            />
            {locale === "fr"
              ? "Supprimer définitivement le volume persistant /workspace"
              : "Permanently delete the persistent /workspace volume"}
          </label>
        </div>
      </ConfirmDialog>
        );
      })()}

      {(() => {
        const effectiveDwsKillReason = dwsKillBusy && dwsKillSubmitted ? dwsKillSubmitted.reason : dwsKillReason;
        const effectiveDwsKillRemoveVols =
          dwsKillBusy && dwsKillSubmitted ? dwsKillSubmitted.removeVolumes : dwsKillRemoveVolumes;
        return (
      <ConfirmDialog
        open={dwsKillTarget !== null}
        onClose={() => {
          if (dwsKillBusy) return;
          setDwsKillTarget(null);
        }}
        onConfirm={() => void handleDataWorkspaceKillConfirm()}
        loading={dwsKillBusy}
        dataTestId="dws-kill-dialog"
        title={
          locale === "fr"
            ? `Arrêt d’urgence Espace — ${dwsKillTarget?.label ?? ""}`
            : `Workspace emergency stop — ${dwsKillTarget?.label ?? ""}`
        }
        body={
          locale === "fr"
            ? "Action définitive et irréversible : révoque immédiatement tous les espaces persistants, connexions temps réel actives et exécutions éphémères de cet espace métier sans affecter les autres espaces de l’organisation. Aucun nouvel espace, aucune mission ni aucune action d’agent ne pourra plus être exécuté dans cet espace, y compris après redémarrage."
            : "Permanent and irreversible action: immediately revokes all persistent workspaces, active WebSockets/SSE streams, and ephemeral runs in this business workspace without affecting sibling workspaces in the tenant. No new workspace, mission, or agent action will be allowed in this workspace afterwards, even after a restart."
        }
        confirmLabel={t("emergencyStopAction")}
        confirmVariant="danger"
      >
        <div className="space-y-3">
          {dwsKillBusy ? (
            <div
              role="status"
              data-testid="dws-kill-submitted-summary"
              className="rounded-xl border border-[var(--indigo-border)] bg-[var(--indigo-bg)] px-3 py-2 text-xs text-[var(--indigo-ink)]"
            >
              {locale === "fr"
                ? `Demande transmise : ${
                    effectiveDwsKillRemoveVols
                      ? "suppression définitive des volumes persistants demandée"
                      : "volumes persistants conservés"
                  }${effectiveDwsKillReason ? ` · Motif : « ${effectiveDwsKillReason} »` : " · Motif par défaut"}.`
                : `Submitted request: ${
                    effectiveDwsKillRemoveVols
                      ? "permanent deletion of persistent volumes requested"
                      : "persistent volumes preserved"
                  }${effectiveDwsKillReason ? ` · Reason: "${effectiveDwsKillReason}"` : " · Default reason"}.`}
            </div>
          ) : null}
          <div className="space-y-1.5">
            <label htmlFor="dws-kill-reason" className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
              {t("decisionReasonLabel")}
            </label>
            <textarea
              id="dws-kill-reason"
              rows={2}
              maxLength={256}
              disabled={dwsKillBusy}
              value={effectiveDwsKillReason}
              onChange={(e) => setDwsKillReason(e.target.value)}
              data-testid="dws-kill-reason-input"
              placeholder={
                locale === "fr" ? "Motif de l’arrêt d’urgence de l’espace…" : "Reason for workspace emergency stop…"
              }
              className="w-full rounded-xl border border-[var(--ovpt-control-border)] bg-[var(--ovpt-surface)] px-3 py-2 text-sm text-[var(--ovpt-text-primary)] resize-none disabled:opacity-60 disabled:cursor-not-allowed"
            />
          </div>
          <label
            className={cn(
              "flex items-center gap-2 text-xs text-[var(--ovpt-text-secondary)]",
              dwsKillBusy ? "opacity-60 cursor-not-allowed" : "cursor-pointer",
            )}
          >
            <input
              type="checkbox"
              disabled={dwsKillBusy}
              checked={effectiveDwsKillRemoveVols}
              onChange={(e) => setDwsKillRemoveVolumes(e.target.checked)}
              data-testid="dws-kill-remove-volumes"
            />
            {locale === "fr"
              ? "Supprimer définitivement les volumes persistants /workspace de cet espace (les conserver ne permet pas de remettre cet espace en service)"
              : "Permanently delete persistent /workspace volumes for this workspace (keeping them does not allow re-enabling this workspace)"}
          </label>
        </div>
      </ConfirmDialog>
        );
      })()}

      {/* Structured Inspection Drawer for Persistent Unleash Workspaces */}
      <InspectionDrawer
        open={wsInspectTarget !== null}
        onClose={() => setWsInspectTarget(null)}
        title={wsInspectTarget?.label ?? (locale === "fr" ? "Détail de l’espace" : "Workspace details")}
        subtitle={wsInspectTarget ? formatWorkspaceResourcesSummary(wsInspectTarget.resources, locale) : undefined}
        dataTestId="pw-inspection-drawer"
        summary={
          wsInspectTarget
            ? {
                who: wsInspectTarget.owner_display_name,
                what: `${wsInspectTarget.label} · ${wsInspectTarget.runtime_kind === "kubernetes" ? "Kubernetes" : "Docker"}`,
                decisionLabel: persistentWorkspaceStateLabel(wsInspectTarget.state, locale),
                decisionTone: persistentWorkspaceStateTone(wsInspectTarget.state),
                reason:
                  locale === "fr"
                    ? `Génération #${wsInspectTarget.generation} · ${formatWorkspaceResourcesSummary(wsInspectTarget.resources, locale)} · sans secret`
                    : `Generation #${wsInspectTarget.generation} · ${formatWorkspaceResourcesSummary(wsInspectTarget.resources, locale)} · zero-secret`,
                timestampIso: new Date(wsInspectTarget.updated_at * 1000).toISOString(),
                primaryRefId: wsInspectTarget.workspace_id,
              }
            : { who: "", what: "", decisionLabel: "", decisionTone: "neutral", reason: "" }
        }
        techEntries={
          wsInspectTarget
            ? [
                {
                  label: locale === "fr" ? "Identifiant d'espace" : "Workspace ID",
                  value: wsInspectTarget.workspace_id,
                },
                ...(wsInspectTarget.data_workspace_id
                  ? [
                      {
                        label: locale === "fr" ? "Identifiant d'espace de données" : "Data Workspace ID",
                        value: wsInspectTarget.data_workspace_slug
                          ? `${wsInspectTarget.data_workspace_slug} (${wsInspectTarget.data_workspace_id})`
                          : wsInspectTarget.data_workspace_id,
                      },
                    ]
                  : []),
                {
                  label: locale === "fr" ? "Chemin proxy UI" : "UI Proxy Path",
                  value: wsInspectTarget.ui_base_path,
                },
                {
                  label: locale === "fr" ? "Nom du volume" : "Volume Name",
                  value: wsInspectTarget.volume_name,
                },
                {
                  label: locale === "fr" ? "Nom de charge de travail" : "Workload Name",
                  value: wsInspectTarget.workload_name,
                },
                ...(wsInspectTarget.latest_checkpoint_sha256
                  ? [
                      {
                        label: locale === "fr" ? "Empreinte dernière sauvegarde (SHA-256)" : "Latest Checkpoint SHA-256",
                        value: wsInspectTarget.latest_checkpoint_sha256,
                      },
                    ]
                  : []),
              ]
            : []
        }
        rawJson={wsInspectTarget ?? undefined}
      />
    </div>
  );
}
