import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  Eye,
  FileText,
  Globe,
  GlobeLock,
  MoreHorizontal,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanApiError, HumanSuperseded } from "../human-api.ts";
import type { HumanContext } from "../human-model.ts";
import type { HumanCapabilitiesV1 } from "../capabilities-model.ts";
import { can } from "../access-model.ts";
import {
  egressSelectorFromSessionId,
  type EgressPolicyExpectedScopeV1,
  type EgressPolicyItem,
  type EgressPolicySelectorV1,
} from "../guard-telemetry-model.ts";
import type {
  EgressAttemptItemV1,
  EgressAttemptOutcome,
  EgressConnectionStatus,
  EgressCoverageV1,
  EgressGrantItemV1,
  EgressGrantStatus,
  EgressSimulateResultV1,
  EgressSummaryV1,
} from "../egress-model.ts";
import {
  formatCount,
  formatRevision,
  humanEgressConnectionStatus,
  humanEgressOutcome,
  humanEgressOwnerLabel,
  humanEgressReason,
  humanEgressStatus,
  humanGuardScopeLabel,
  humanResourceLabel,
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
import { DropdownMenu, Tabs } from "../ui/RadixPrimitives.tsx";
import {
  EgressPolicyWizardModal,
  type EgressWizardInitialDraft,
} from "../components/EgressPolicyWizardModal.tsx";
import {
  EgressCoveragePanel,
  EgressSummaryKpiStrip,
  type EgressTabId,
} from "../components/egress/EgressCoveragePanel.tsx";
import {
  EgressSimulatorCard,
  type EgressSessionsSourceStatus,
} from "../components/egress/EgressSimulatorCard.tsx";
import { EgressGrantsPanel } from "../components/egress/EgressGrantsPanel.tsx";
import { EgressAttemptsPanel } from "../components/egress/EgressAttemptsPanel.tsx";
import {
  formatEgressScopeLabel,
  formatEgressTtlBadgeLabel,
  normalizeGrantStatusForTab,
  resolveEgressPresets,
} from "../components/egress/egress-ui-helpers.ts";
import { useToast } from "../ui/Toast.tsx";
import { cn } from "../ui/cn.ts";

const EGRESS_COLLAPSE_THRESHOLD = 8;
const GRANTS_PAGE_LIMIT = 100;
const INITIAL_SESSION_SCAN_MAX_PAGES = 4;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMPTY_STARTER_PRESET_IDS: readonly string[] = ["strict", "balanced", "ai_dev"];

type InspectDetail =
  | { kind: "policy"; item: EgressPolicyItem }
  | { kind: "grant"; item: EgressGrantItemV1 }
  | { kind: "attempt"; item: EgressAttemptItemV1 };

type AttemptTabKey = "pending" | "attempts" | "denied";

interface AttemptTabBuffer {
  items: EgressAttemptItemV1[];
  hasMore: boolean;
  nextCursor: string | null;
  loadedAt: string | null;
}

const EMPTY_ATTEMPT_BUFFER: AttemptTabBuffer = {
  items: [],
  hasMore: false,
  nextCursor: null,
  loadedAt: null,
};

function initialAttemptBuffers(): Record<AttemptTabKey, AttemptTabBuffer> {
  return {
    pending: { ...EMPTY_ATTEMPT_BUFFER },
    attempts: { ...EMPTY_ATTEMPT_BUFFER },
    denied: { ...EMPTY_ATTEMPT_BUFFER },
  };
}

interface RevokeTarget {
  selector: EgressPolicySelectorV1;
  label: string;
  scopeKind: "tenant" | "session";
  displayedRevision: string | null;
  displayedEpoch: string | null;
  destinationCount: number;
  destinationsSummary: string;
  refreshedDestinationsState?: "loaded" | "unavailable" | null;
  reloadAttemptCount?: number;
  lastReloadFailedAt?: string | null;
  refreshedInspection?: {
    revision: number;
    epoch: number;
    scope: EgressPolicyExpectedScopeV1;
  } | null;
}

function summarizeDestinations(
  destinations: readonly { host: string; port: number }[],
  defaultDenyLabel: string,
): string {
  if (destinations.length === 0) return defaultDenyLabel;
  return (
    destinations
      .slice(0, 4)
      .map((d) => `${d.host}:${d.port}`)
      .join(", ") + (destinations.length > 4 ? ` (+${destinations.length - 4})` : "")
  );
}

function matchesSelectorPolicy(policy: EgressPolicyItem, selector: EgressPolicySelectorV1): boolean {
  if (selector.kind === "tenant") return policy.session_id === "tenant";
  return policy.session_id.toLowerCase() === selector.session_id.toLowerCase();
}

function matchesSelectorGrant(grant: EgressGrantItemV1, selector: EgressPolicySelectorV1): boolean {
  if (grant.source_kind !== "policy_scope") return false;
  if (selector.kind === "tenant") return grant.selector_kind === "tenant";
  return (
    grant.selector_kind === "session" &&
    Boolean(grant.session_id) &&
    grant.session_id!.toLowerCase() === selector.session_id.toLowerCase()
  );
}

function revokeIntentKey(
  selector: EgressPolicySelectorV1,
  revision: string | number | null,
  epoch: string | number | null,
): string {
  const scope = selector.kind === "tenant" ? "tenant" : `session:${selector.session_id.toLowerCase()}`;
  return `${scope}:rev=${revision ?? "unknown"}:epoch=${epoch ?? "unknown"}`;
}

function isAuthRefusal(err: unknown): boolean {
  return err instanceof HumanApiError && (err.status === 401 || err.status === 403);
}

function isDefinitiveClientRefusal(err: unknown): boolean {
  return (
    err instanceof HumanApiError &&
    (err.status === 400 || err.status === 401 || err.status === 403 || err.status === 404 || err.status === 409 || err.status === 422)
  );
}

function statusTone(status: string): BadgeTone {
  if (status === "active" || status === "allow") return "emerald";
  if (status === "revoke_requested" || status === "review") return "amber";
  if (status === "revoked" || status === "deny") return "rose";
  if (status === "direct_drop" || status === "pending") return "indigo";
  return "neutral";
}

const EMPTY_PENDING_SET: ReadonlySet<string> = new Set<string>();
const VALID_EGRESS_TABS: readonly EgressTabId[] = [
  "policies",
  "coverage",
  "pending",
  "grants",
  "revocations",
  "attempts",
  "denied",
];

function serializeInspectRef(detail: InspectDetail | null): string | null {
  if (!detail) return null;
  if (detail.kind === "policy") return `policy:${detail.item.policy_id}`;
  if (detail.kind === "grant") return `grant:${detail.item.grant_id}`;
  return `attempt:${detail.item.attempt_id}`;
}

interface EgressUrlState {
  tab: EgressTabId;
  q: string;
  proto: "all" | "https" | "http" | "tcp";
  aq: string;
  outcome: "all" | EgressAttemptOutcome;
  conn: "all" | EgressConnectionStatus;
  pq: string;
  dq: string;
  grantStatus: "all" | EgressGrantStatus;
  inspectRef: string | null;
  openNew: boolean;
}

function readEgressUrlState(defaultTab: EgressTabId, allowedTabs: readonly EgressTabId[]): EgressUrlState {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return {
      tab: defaultTab,
      q: "",
      proto: "all",
      aq: "",
      outcome: "all",
      conn: "all",
      pq: "",
      dq: "",
      grantStatus: "all",
      inspectRef: null,
      openNew: false,
    };
  }
  const params = new URLSearchParams(window.location.search);
  const rawTab = params.get("tab") as EgressTabId | null;
  const tab =
    rawTab && VALID_EGRESS_TABS.includes(rawTab) && (allowedTabs.length === 0 || allowedTabs.includes(rawTab))
      ? rawTab
      : defaultTab;
  const q = params.get("q") ?? "";
  const rawProto = params.get("proto");
  const proto = rawProto === "https" || rawProto === "http" || rawProto === "tcp" ? rawProto : "all";
  const aq = params.get("aq") ?? "";
  const rawOut = params.get("outcome");
  const outcome: "all" | EgressAttemptOutcome =
    rawOut === "allow" || rawOut === "deny" || rawOut === "review" || rawOut === "direct_drop"
      ? rawOut
      : "all";
  const rawConn = params.get("conn");
  const conn: "all" | EgressConnectionStatus =
    rawConn === "connected" || rawConn === "closed" || rawConn === "failed" || rawConn === "not_observed"
      ? rawConn
      : "all";
  const pq = params.get("pq") ?? "";
  const dq = params.get("dq") ?? "";
  const rawStatus = params.get("status");
  const parsedGrantStatus: "all" | EgressGrantStatus =
    rawStatus === "active" ||
    rawStatus === "pending" ||
    rawStatus === "expired" ||
    rawStatus === "revoke_requested" ||
    rawStatus === "revoked"
      ? rawStatus
      : "all";
  const grantStatus = normalizeGrantStatusForTab(tab, parsedGrantStatus);
  const inspectRef = params.get("inspect") || null;
  const openNew = window.location.pathname === "/egress/new";
  return { tab, q, proto, aq, outcome, conn, pq, dq, grantStatus, inspectRef, openNew };
}

function writeEgressUrlState(
  state: {
    tab: EgressTabId;
    defaultTab: EgressTabId;
    q: string;
    proto: "all" | "https" | "http" | "tcp";
    aq: string;
    outcome: "all" | EgressAttemptOutcome;
    conn: "all" | EgressConnectionStatus;
    pq: string;
    dq: string;
    grantStatus: "all" | EgressGrantStatus;
    inspectRef: string | null;
    pathname?: string;
  },
  mode: "push" | "replace" = "replace",
): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (state.tab !== state.defaultTab) params.set("tab", state.tab);
    else params.delete("tab");
    if (state.q.trim()) params.set("q", state.q.trim());
    else params.delete("q");
    if (state.proto !== "all") params.set("proto", state.proto);
    else params.delete("proto");
    if (state.aq.trim()) params.set("aq", state.aq.trim());
    else params.delete("aq");
    if (state.outcome !== "all") params.set("outcome", state.outcome);
    else params.delete("outcome");
    if (state.conn !== "all") params.set("conn", state.conn);
    else params.delete("conn");
    if (state.pq.trim()) params.set("pq", state.pq.trim());
    else params.delete("pq");
    if (state.dq.trim()) params.set("dq", state.dq.trim());
    else params.delete("dq");
    if (state.grantStatus !== "all") params.set("status", state.grantStatus);
    else params.delete("status");
    if (state.inspectRef) params.set("inspect", state.inspectRef);
    else params.delete("inspect");
    const qs = params.toString();
    const targetPath = state.pathname ?? window.location.pathname;
    const nextUrl = `${targetPath}${qs ? `?${qs}` : ""}`;
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl === currentUrl) return;
    if (mode === "push") {
      window.history.pushState(window.history.state, "", nextUrl);
    } else {
      window.history.replaceState(window.history.state, "", nextUrl);
    }
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

export function EgressView({
  api,
  context,
  capabilities,
  refreshSignal,
  autoOpenDraft,
  autoOpenNew = false,
  onClearAutoOpenDraft,
  onWizardClose,
}: {
  api: HumanApiClient;
  context: HumanContext;
  capabilities: HumanCapabilitiesV1 | null;
  refreshSignal: number;
  autoOpenDraft?: EgressWizardInitialDraft | null;
  autoOpenNew?: boolean;
  onClearAutoOpenDraft?: () => void;
  onWizardClose?: () => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();

  // Strictly driven by Rust's closed 7-operation egress catalog
  const canPoliciesRead = can(context, "egress_policies_read");
  const canAttemptsRead = can(context, "egress_attempts_read");
  const canGrantsRead = can(context, "egress_grants_read");
  const canCoverageRead = can(context, "egress_coverage_read");
  const canSummaryRead = can(context, "egress_summary_read");
  const canApproveEgress = can(context, "egress_grant_approve");
  const canRevokeEgress = can(context, "egress_grant_revoke");
  const canResources = can(context, "resources_read");

  // AUI-1755: Always pick the first actually rendered tab, including "revocations" when only canRevokeEgress is granted.
  const enabledTabIds = useMemo<EgressTabId[]>(() => {
    const ids: EgressTabId[] = [];
    if (canPoliciesRead) ids.push("policies");
    if (canCoverageRead || canSummaryRead) ids.push("coverage");
    if (canAttemptsRead) ids.push("pending");
    if (canGrantsRead) ids.push("grants");
    if (canGrantsRead || canRevokeEgress) ids.push("revocations");
    if (canAttemptsRead) ids.push("attempts");
    if (canAttemptsRead) ids.push("denied");
    return ids;
  }, [canAttemptsRead, canCoverageRead, canGrantsRead, canPoliciesRead, canRevokeEgress, canSummaryRead]);

  const defaultTab: EgressTabId = enabledTabIds[0] ?? "policies";

  const initialUrl = useMemo(() => readEgressUrlState(defaultTab, enabledTabIds), [defaultTab, enabledTabIds]);
  const [activeTab, setActiveTab] = useState<EgressTabId>(initialUrl.tab);
  const [items, setItems] = useState<EgressPolicyItem[]>([]);
  const [summary, setSummary] = useState<EgressSummaryV1 | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryLoadedAt, setSummaryLoadedAt] = useState<string | null>(null);
  const [coverage, setCoverage] = useState<EgressCoverageV1 | null>(null);
  const [coverageLoadedAt, setCoverageLoadedAt] = useState<string | null>(null);
  const [grants, setGrants] = useState<EgressGrantItemV1[]>([]);
  const [grantsLoadedAt, setGrantsLoadedAt] = useState<string | null>(null);
  const [grantsStatusFilter, setGrantsStatusFilter] = useState<"all" | EgressGrantStatus>(initialUrl.grantStatus);
  const grantsStatusFilterRef = useRef<"all" | EgressGrantStatus>(grantsStatusFilter);
  grantsStatusFilterRef.current = grantsStatusFilter;
  const [attemptsByTab, setAttemptsByTab] = useState<Record<AttemptTabKey, AttemptTabBuffer>>(initialAttemptBuffers);
  const [simResult, setSimResult] = useState<EgressSimulateResultV1 | null>(null);

  // AUI-1752: Dedicated session-resource pagination & status tracking
  const [sessions, setSessions] = useState<{ id: string; label: string }[]>([]);
  const [sessionsCursor, setSessionsCursor] = useState<string | null>(null);
  const [sessionsHasMore, setSessionsHasMore] = useState(false);
  const [sessionsStatus, setSessionsStatus] = useState<EgressSessionsSourceStatus>(() =>
    canResources ? "loading" : "unavailable",
  );
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [sessionsLoadedAt, setSessionsLoadedAt] = useState<string | null>(null);
  const [sessionsLoadingMore, setSessionsLoadingMore] = useState(false);

  // AUI-1737: Lifted filter states per attempts mode so switching tabs preserves filters without cross-bleed.
  const [journalSearch, setJournalSearch] = useState(initialUrl.aq);
  const [journalOutcome, setJournalOutcome] = useState<"all" | EgressAttemptOutcome>(initialUrl.outcome);
  const [journalConn, setJournalConn] = useState<"all" | EgressConnectionStatus>(initialUrl.conn);
  const [pendingSearch, setPendingSearch] = useState(initialUrl.pq);
  const [deniedSearch, setDeniedSearch] = useState(initialUrl.dq);

  const [loading, setLoading] = useState(true);
  const [tabLoading, setTabLoading] = useState(false);
  const [loadingMoreAttempts, setLoadingMoreAttempts] = useState(false);
  const [endpointPending, setEndpointPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // AUI-1748 / AUI-1749: Tab-scoped error map so errors never follow the user to another tab.
  const [tabErrors, setTabErrors] = useState<Partial<Record<EgressTabId, string>>>({});

  const [revokeTarget, setRevokeTarget] = useState<RevokeTarget | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [revokeUncertain, setRevokeUncertain] = useState(false);
  const [inspectDetail, setInspectDetail] = useState<InspectDetail | null>(null);
  const [pendingInspectRef, setPendingInspectRef] = useState<string | null>(initialUrl.inspectRef);
  const [mutating, setMutating] = useState(false);
  const mutatingRef = useRef(false);
  // AUI-5159: Separate read-only destination reload progress from revocation confirmation mutation.
  const [reloadingRevokeDestinations, setReloadingRevokeDestinations] = useState(false);
  const reloadingRevokeDestinationsRef = useRef(false);
  const revokeDialogSeqRef = useRef(0);
  // AUI-1746: Key operation_id strictly by exact target + revision + epoch intent (never leaked across targets).
  const revokeOpMapRef = useRef<Map<string, { operationId: string; uncertain: boolean }>>(new Map());
  // AUD-P5-AIGUARD-021 / AUI-1736: Synchronous ref guard + rendered busy/error states per pending attempt.
  const keepDeniedInFlightRef = useRef<Set<string>>(new Set());
  const [keepDeniedBusyIds, setKeepDeniedBusyIds] = useState<ReadonlySet<string>>(EMPTY_PENDING_SET);
  const [keepDeniedErrors, setKeepDeniedErrors] = useState<Record<string, string>>({});

  const [wizardOpen, setWizardOpen] = useState(() => initialUrl.openNew && canApproveEgress);
  const [wizardDraft, setWizardDraft] = useState<EgressWizardInitialDraft | null>(null);
  // AUI-5182: Track origin of currently open wizard draft so discarding a new rule B never wipes retained draft A.
  const [wizardDraftOrigin, setWizardDraftOrigin] = useState<"fresh" | "resumed" | "external">("fresh");
  // AUI-5158: Ensure `autoOpenNew` opens a clean draft only once per navigation cycle and each `autoOpenDraft` is consumed once.
  const autoOpenConsumedRef = useRef(initialUrl.openNew && canApproveEgress);
  const lastConsumedAutoDraftRef = useRef<EgressWizardInitialDraft | null>(null);
  // AUI-1782: Context-scoped in-memory draft preservation on accidental close (cleared on context switch / 403 / commit).
  const [savedWizardDraft, setSavedWizardDraft] = useState<EgressWizardInitialDraft | null>(null);
  const [destSearch, setDestSearch] = useState(initialUrl.q);
  const [protoFilter, setProtoFilter] = useState<"all" | "https" | "http" | "tcp">(initialUrl.proto);
  const [expandedPolicies, setExpandedPolicies] = useState<Record<string, boolean>>({});

  // Sync non-navigation filter edits with replaceState (never spamming browser history on keystrokes)
  useEffect(() => {
    writeEgressUrlState(
      {
        tab: activeTab,
        defaultTab,
        q: destSearch,
        proto: protoFilter,
        aq: journalSearch,
        outcome: journalOutcome,
        conn: journalConn,
        pq: pendingSearch,
        dq: deniedSearch,
        grantStatus: grantsStatusFilter,
        inspectRef: serializeInspectRef(inspectDetail) ?? pendingInspectRef,
      },
      "replace",
    );
  }, [
    activeTab,
    defaultTab,
    deniedSearch,
    destSearch,
    grantsStatusFilter,
    inspectDetail,
    journalConn,
    journalOutcome,
    journalSearch,
    pendingInspectRef,
    pendingSearch,
    protoFilter,
  ]);

  // AUI-1747 / AUI-4387: Push browser history entry on explicit tab changes & normalize incompatible grant status.
  const selectTab = useCallback(
    (nextTab: EgressTabId, nextGrantStatusOverride?: "all" | EgressGrantStatus) => {
      if (enabledTabIds.length > 0 && !enabledTabIds.includes(nextTab)) return;
      const normalizedStatus = normalizeGrantStatusForTab(
        nextTab,
        nextGrantStatusOverride ?? grantsStatusFilter,
      );
      if (normalizedStatus !== grantsStatusFilter) {
        setGrantsStatusFilter(normalizedStatus);
      }
      setActiveTab(nextTab);
      writeEgressUrlState(
        {
          tab: nextTab,
          defaultTab,
          q: destSearch,
          proto: protoFilter,
          aq: journalSearch,
          outcome: journalOutcome,
          conn: journalConn,
          pq: pendingSearch,
          dq: deniedSearch,
          grantStatus: normalizedStatus,
          inspectRef: serializeInspectRef(inspectDetail),
        },
        "push",
      );
    },
    [
      defaultTab,
      deniedSearch,
      destSearch,
      enabledTabIds,
      grantsStatusFilter,
      inspectDetail,
      journalConn,
      journalOutcome,
      journalSearch,
      pendingSearch,
      protoFilter,
    ],
  );

  const openInspectDetail = useCallback(
    (detail: InspectDetail) => {
      const ref = serializeInspectRef(detail);
      setInspectDetail(detail);
      setPendingInspectRef(null);
      writeEgressUrlState(
        {
          tab: activeTab,
          defaultTab,
          q: destSearch,
          proto: protoFilter,
          aq: journalSearch,
          outcome: journalOutcome,
          conn: journalConn,
          pq: pendingSearch,
          dq: deniedSearch,
          grantStatus: grantsStatusFilter,
          inspectRef: ref,
        },
        "push",
      );
    },
    [
      activeTab,
      defaultTab,
      deniedSearch,
      destSearch,
      grantsStatusFilter,
      journalConn,
      journalOutcome,
      journalSearch,
      pendingSearch,
      protoFilter,
    ],
  );

  const closeInspectDetail = useCallback(() => {
    setInspectDetail(null);
    setPendingInspectRef(null);
    writeEgressUrlState(
      {
        tab: activeTab,
        defaultTab,
        q: destSearch,
        proto: protoFilter,
        aq: journalSearch,
        outcome: journalOutcome,
        conn: journalConn,
        pq: pendingSearch,
        dq: deniedSearch,
        grantStatus: grantsStatusFilter,
        inspectRef: null,
      },
      "push",
    );
  }, [
    activeTab,
    defaultTab,
    deniedSearch,
    destSearch,
    grantsStatusFilter,
    journalConn,
    journalOutcome,
    journalSearch,
    pendingSearch,
    protoFilter,
  ]);

  // AUI-4425 / AUI-5182: Explicitly separate clean rule creation (`null`) from resuming a saved draft (`"resumed"`).
  const openWizardModal = useCallback(
    (
      draft: EgressWizardInitialDraft | null,
      origin: "fresh" | "resumed" | "external" = draft === null ? "fresh" : "external",
    ) => {
      setWizardDraft(draft);
      setWizardDraftOrigin(origin);
      setWizardOpen(true);
      if (typeof window !== "undefined" && window.location.protocol !== "about:" && window.location.pathname === "/egress") {
        try {
          window.history.pushState(window.history.state, "", `/egress/new${window.location.search}`);
        } catch {
          // Ignore
        }
      }
    },
    [],
  );

  const closeWizardModal = useCallback(() => {
    setWizardOpen(false);
    setWizardDraft(null);
    setWizardDraftOrigin("fresh");
    if (typeof window !== "undefined" && window.location.protocol !== "about:" && window.location.pathname === "/egress/new") {
      try {
        window.history.replaceState(window.history.state, "", `/egress${window.location.search}`);
      } catch {
        // Ignore
      }
    }
    onWizardClose?.();
  }, [onWizardClose]);

  // AUI-1747: Browser Back / Forward (`popstate`) restores tab, filters, detail drawer, and wizard visibility without replaying mutations.
  useEffect(() => {
    if (typeof window === "undefined" || window.location.protocol === "about:") return;
    const onPopState = () => {
      const next = readEgressUrlState(defaultTab, enabledTabIds);
      setActiveTab(next.tab);
      setDestSearch(next.q);
      setProtoFilter(next.proto);
      setJournalSearch(next.aq);
      setJournalOutcome(next.outcome);
      setJournalConn(next.conn);
      setPendingSearch(next.pq);
      setDeniedSearch(next.dq);
      setGrantsStatusFilter(next.grantStatus);
      const shouldOpenWizard = next.openNew && canApproveEgress;
      setWizardOpen(shouldOpenWizard);
      if (!shouldOpenWizard) {
        setWizardDraft(null);
        setWizardDraftOrigin("fresh");
      }
      if (!next.inspectRef) {
        setInspectDetail(null);
        setPendingInspectRef(null);
      } else {
        setPendingInspectRef(next.inspectRef);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [canApproveEgress, defaultTab, enabledTabIds]);

  // Keep activeTab within enabledTabIds whenever permissions change.
  useEffect(() => {
    if (enabledTabIds.length > 0 && !enabledTabIds.includes(activeTab)) {
      setActiveTab(enabledTabIds[0]!);
    }
  }, [activeTab, enabledTabIds]);

  // Resolve deep-linked `?inspect=policy:...|grant:...|attempt:...` once authorized items load.
  useEffect(() => {
    if (!pendingInspectRef) return;
    const colonIdx = pendingInspectRef.indexOf(":");
    if (colonIdx <= 0) {
      setPendingInspectRef(null);
      return;
    }
    const kind = pendingInspectRef.slice(0, colonIdx);
    const id = pendingInspectRef.slice(colonIdx + 1);
    if (kind === "policy") {
      const found = items.find((p) => p.policy_id === id);
      if (found) {
        setInspectDetail({ kind: "policy", item: found });
        setPendingInspectRef(null);
      }
    } else if (kind === "grant") {
      const found = grants.find((g) => g.grant_id === id);
      if (found) {
        setInspectDetail({ kind: "grant", item: found });
        setPendingInspectRef(null);
      }
    } else if (kind === "attempt") {
      const allAttempts = [
        ...attemptsByTab.pending.items,
        ...attemptsByTab.attempts.items,
        ...attemptsByTab.denied.items,
      ];
      const found = allAttempts.find((a) => a.attempt_id === id);
      if (found) {
        setInspectDetail({ kind: "attempt", item: found });
        setPendingInspectRef(null);
      }
    }
  }, [attemptsByTab, grants, items, pendingInspectRef]);

  const abortRef = useRef<AbortController | null>(null);
  const summaryAbortRef = useRef<AbortController | null>(null);
  const sessionsAbortRef = useRef<AbortController | null>(null);
  const sessionsLoadMoreAbortRef = useRef<AbortController | null>(null);
  const tabAbortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const tabsListRef = useRef<HTMLDivElement | null>(null);

  const seqRef = useRef(0);
  const summarySeqRef = useRef(0);
  const sessionsSeqRef = useRef(0);
  const tabSeqRef = useRef(0);
  const summaryLoadedAtRef = useRef<string | null>(null);
  const sessionsLoadedAtRef = useRef<string | null>(null);

  const contextKey = `${context.id}:${context.authorization_version}`;
  const prevContextKeyRef = useRef(contextKey);

  // Immediately clear all displayed data and close all dialogs/drawers on 403, context switch, or logout.
  const clearAllEgressData = useCallback(() => {
    loadMoreAbortRef.current?.abort();
    summaryAbortRef.current?.abort();
    sessionsAbortRef.current?.abort();
    sessionsLoadMoreAbortRef.current?.abort();
    sessionsLoadMoreAbortRef.current = null;
    setItems([]);
    setSummary(null);
    setSummaryError(null);
    setSummaryLoadedAt(null);
    summaryLoadedAtRef.current = null;
    setCoverage(null);
    setCoverageLoadedAt(null);
    setGrants([]);
    setGrantsLoadedAt(null);
    setAttemptsByTab(initialAttemptBuffers());
    setSimResult(null);
    setSessions([]);
    setSessionsCursor(null);
    setSessionsHasMore(false);
    setSessionsError(null);
    setSessionsLoadedAt(null);
    sessionsLoadedAtRef.current = null;
    setSessionsLoadingMore(false);
    setSessionsStatus(canResources ? "idle" : "unavailable");
    revokeDialogSeqRef.current += 1;
    reloadingRevokeDestinationsRef.current = false;
    setReloadingRevokeDestinations(false);
    setRevokeTarget(null);
    setRevokeError(null);
    setRevokeUncertain(false);
    revokeOpMapRef.current.clear();
    keepDeniedInFlightRef.current.clear();
    setKeepDeniedBusyIds(EMPTY_PENDING_SET);
    setKeepDeniedErrors({});
    setInspectDetail(null);
    setPendingInspectRef(null);
    setWizardOpen(false);
    setWizardDraft(null);
    setWizardDraftOrigin("fresh");
    autoOpenConsumedRef.current = false;
    lastConsumedAutoDraftRef.current = null;
    setSavedWizardDraft(null);
    setTabErrors({});
    setLoadingMoreAttempts(false);
    setJournalSearch("");
    setJournalOutcome("all");
    setJournalConn("all");
    setPendingSearch("");
    setDeniedSearch("");
    setGrantsStatusFilter("all");
  }, [canResources]);

  useEffect(() => {
    if (prevContextKeyRef.current !== contextKey) {
      prevContextKeyRef.current = contextKey;
      abortRef.current?.abort();
      summaryAbortRef.current?.abort();
      sessionsAbortRef.current?.abort();
      tabAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      seqRef.current += 1;
      summarySeqRef.current += 1;
      sessionsSeqRef.current += 1;
      tabSeqRef.current += 1;
      clearAllEgressData();
      setError(null);
      setEndpointPending(false);
      setActiveTab(defaultTab);
    }
  }, [clearAllEgressData, contextKey, defaultTab]);

  // AUI-5158: Consume simulator/external draft once without ever overwriting it with an empty default,
  // and open a fresh blank wizard once when `autoOpenNew` is active.
  useEffect(() => {
    if (!canApproveEgress) return;
    if (autoOpenDraft) {
      if (autoOpenDraft === lastConsumedAutoDraftRef.current) return;
      lastConsumedAutoDraftRef.current = autoOpenDraft;
      if (wizardOpen && autoOpenDraft.destinations.length === 0) {
        autoOpenConsumedRef.current = true;
        onClearAutoOpenDraft?.();
        return;
      }
      setWizardDraft(autoOpenDraft);
      setWizardDraftOrigin("external");
      setWizardOpen(true);
      autoOpenConsumedRef.current = true;
      onClearAutoOpenDraft?.();
      return;
    }
    lastConsumedAutoDraftRef.current = null;
    if (autoOpenNew) {
      if (wizardOpen) {
        autoOpenConsumedRef.current = true;
      } else if (!autoOpenConsumedRef.current) {
        setWizardDraft(null);
        setWizardDraftOrigin("fresh");
        setWizardOpen(true);
        autoOpenConsumedRef.current = true;
      }
    } else {
      autoOpenConsumedRef.current = false;
    }
  }, [autoOpenDraft, autoOpenNew, canApproveEgress, onClearAutoOpenDraft, wizardOpen]);

  // AUI-1750 & AUI-1751: Single shared summary loader with monotonic publication sequence & explicit failure state.
  const loadSummary = useCallback(async () => {
    if (!canSummaryRead) {
      setSummary(null);
      setSummaryError(null);
      setSummaryLoadedAt(null);
      summaryLoadedAtRef.current = null;
      return;
    }
    summaryAbortRef.current?.abort();
    const controller = new AbortController();
    summaryAbortRef.current = controller;
    const seq = ++summarySeqRef.current;
    try {
      const next = await api.egressSummary(controller.signal);
      if (controller.signal.aborted || seq !== summarySeqRef.current) return;
      setSummary(next);
      setSummaryError(null);
      setSummaryLoadedAt(next.evaluated_at);
      summaryLoadedAtRef.current = next.evaluated_at;
    } catch (err) {
      if (controller.signal.aborted || seq !== summarySeqRef.current || err instanceof HumanSuperseded) return;
      if (isAuthRefusal(err)) {
        clearAllEgressData();
        setError(err instanceof Error ? err.message : t("unavailable"));
        return;
      }
      setSummaryError(err instanceof Error ? err.message : t("unavailable"));
    }
  }, [api, canSummaryRead, clearAllEgressData, t]);

  // AUI-1752 / AUI-4423: Paginated session loader with dedicated load-more controller reset on refresh.
  const loadSessions = useCallback(async () => {
    sessionsLoadMoreAbortRef.current?.abort();
    sessionsLoadMoreAbortRef.current = null;
    setSessionsLoadingMore(false);
    if (!canResources) {
      setSessions([]);
      setSessionsCursor(null);
      setSessionsHasMore(false);
      setSessionsError(null);
      setSessionsStatus("unavailable");
      return;
    }
    sessionsAbortRef.current?.abort();
    const controller = new AbortController();
    sessionsAbortRef.current = controller;
    const seq = ++sessionsSeqRef.current;
    if (!sessionsLoadedAtRef.current) {
      setSessionsStatus("loading");
    }
    setSessionsError(null);
    try {
      const collected: { id: string; label: string }[] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      let nextCursor: string | null = null;
      let pagesFetched = 0;

      while (pagesFetched < INITIAL_SESSION_SCAN_MAX_PAGES) {
        const page = await api.resources(cursor, controller.signal, 50);
        if (controller.signal.aborted || seq !== sessionsSeqRef.current) return;
        pagesFetched += 1;
        for (const r of page.items) {
          if (r.resource.kind !== "session") continue;
          if (seen.has(r.resource.resource_id)) continue;
          seen.add(r.resource.resource_id);
          collected.push({
            id: r.resource.resource_id,
            label: humanResourceLabel(r, collected.length, locale),
          });
        }
        nextCursor = page.next_cursor ?? null;
        if (!nextCursor || collected.length > 0) break;
        cursor = nextCursor;
      }

      const nowIso = new Date().toISOString();
      setSessions(collected);
      setSessionsCursor(nextCursor);
      setSessionsHasMore(nextCursor !== null);
      setSessionsLoadedAt(nowIso);
      sessionsLoadedAtRef.current = nowIso;
      setSessionsError(null);
      setSessionsStatus(nextCursor !== null ? "partial" : "ready");
    } catch (err) {
      if (controller.signal.aborted || seq !== sessionsSeqRef.current || err instanceof HumanSuperseded) return;
      if (isAuthRefusal(err)) {
        clearAllEgressData();
        setError(err instanceof Error ? err.message : t("unavailable"));
        return;
      }
      setSessionsError(err instanceof Error ? err.message : t("unavailable"));
      setSessionsStatus(sessionsLoadedAtRef.current ? "stale" : "error");
    }
  }, [api, canResources, clearAllEgressData, locale, t]);

  const handleLoadMoreSessions = useCallback(async () => {
    if (!canResources || !sessionsCursor || sessionsLoadingMore || loading || sessionsStatus === "loading") return;
    const seq = sessionsSeqRef.current;
    sessionsLoadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    sessionsLoadMoreAbortRef.current = controller;
    setSessionsLoadingMore(true);
    try {
      const page = await api.resources(sessionsCursor, controller.signal, 50);
      if (controller.signal.aborted || seq !== sessionsSeqRef.current) return;
      setSessions((prev) => {
        const seen = new Set(prev.map((s) => s.id));
        const next = [...prev];
        for (const r of page.items) {
          if (r.resource.kind !== "session") continue;
          if (seen.has(r.resource.resource_id)) continue;
          seen.add(r.resource.resource_id);
          next.push({
            id: r.resource.resource_id,
            label: humanResourceLabel(r, next.length, locale),
          });
        }
        return next;
      });
      const nextCursor = page.next_cursor ?? null;
      setSessionsCursor(nextCursor);
      setSessionsHasMore(nextCursor !== null);
      setSessionsStatus(nextCursor !== null ? "partial" : "ready");
      setSessionsError(null);
    } catch (err) {
      if (controller.signal.aborted || seq !== sessionsSeqRef.current || err instanceof HumanSuperseded) return;
      if (isAuthRefusal(err)) {
        clearAllEgressData();
        setError(err instanceof Error ? err.message : t("unavailable"));
        return;
      }
      setSessionsError(err instanceof Error ? err.message : t("unavailable"));
      setSessionsStatus("stale");
    } finally {
      if (sessionsLoadMoreAbortRef.current === controller) {
        sessionsLoadMoreAbortRef.current = null;
        setSessionsLoadingMore(false);
      }
    }
  }, [api, canResources, clearAllEgressData, loading, locale, sessionsCursor, sessionsLoadingMore, sessionsStatus, t]);

  const loadCore = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;
    setError(null);
    setEndpointPending(false);
    setTabErrors((prev) => {
      if (!prev.policies) return prev;
      const next = { ...prev };
      delete next.policies;
      return next;
    });
    try {
      const [pageRes] = await Promise.allSettled([
        canPoliciesRead ? api.egressPolicies(controller.signal) : Promise.resolve(null),
        loadSummary(),
        loadSessions(),
      ]);
      if (controller.signal.aborted || seq !== seqRef.current) return;

      if (pageRes.status === "fulfilled") {
        if (pageRes.value) setItems(pageRes.value.items);
      } else if (!(pageRes.reason instanceof HumanSuperseded)) {
        throw pageRes.reason;
      }
    } catch (err) {
      if (controller.signal.aborted || seq !== seqRef.current || err instanceof HumanSuperseded) return;
      clearAllEgressData();
      if (err instanceof HumanApiError && err.status === 404) {
        setEndpointPending(true);
      } else {
        setError(err instanceof Error ? err.message : t("unavailable"));
      }
    } finally {
      if (!controller.signal.aborted && seq === seqRef.current) setLoading(false);
    }
  }, [api, canPoliciesRead, clearAllEgressData, loadSessions, loadSummary, t]);

  const loadTab = useCallback(
    async (tab: EgressTabId, statusOverride?: "all" | EgressGrantStatus) => {
      if (tab === "policies") {
        setTabErrors((prev) => {
          if (!prev.policies) return prev;
          const next = { ...prev };
          delete next.policies;
          return next;
        });
        return;
      }
      tabAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      const controller = new AbortController();
      tabAbortRef.current = controller;
      const seq = ++tabSeqRef.current;
      setLoadingMoreAttempts(false);
      setTabLoading(true);
      setTabErrors((prev) => {
        if (!prev[tab]) return prev;
        const next = { ...prev };
        delete next[tab];
        return next;
      });
      try {
        if (tab === "coverage") {
          // AUI-1751: Summary is fetched once via loadSummary() in loadCore/reloadAll, never duplicated here!
          if (!canCoverageRead) return;
          const cov = await api.egressCoverage(controller.signal);
          if (controller.signal.aborted || seq !== tabSeqRef.current) return;
          setCoverage(cov);
          setCoverageLoadedAt(cov.evaluated_at);
        } else if (tab === "grants" || tab === "revocations") {
          if (!canGrantsRead) return;
          // AUI-4387: Always normalize excluded statuses (`pending`/`expired`) before querying `revocations`.
          const effectiveStatus = normalizeGrantStatusForTab(
            tab,
            statusOverride ?? grantsStatusFilterRef.current,
          );
          // AUI-1753: Apply server-side status filter BEFORE the 100-item backend cap.
          const query =
            effectiveStatus !== "all"
              ? { limit: GRANTS_PAGE_LIMIT, status: effectiveStatus }
              : { limit: GRANTS_PAGE_LIMIT };
          const res = await api.egressGrants(query, controller.signal);
          if (controller.signal.aborted || seq !== tabSeqRef.current) return;
          setGrants(res.items);
          setGrantsLoadedAt(res.evaluated_at);
        } else if (tab === "pending" || tab === "attempts" || tab === "denied") {
          if (!canAttemptsRead) return;
          // AUI-1733: Filter pending queue server-side with `outcome: "review"` so older reviews are never starved behind 50 non-review items.
          const query = tab === "pending" ? { limit: 50, outcome: "review" as const } : { limit: 50 };
          const res = await api.egressAttempts(query, controller.signal);
          if (controller.signal.aborted || seq !== tabSeqRef.current) return;
          setAttemptsByTab((prev) => ({
            ...prev,
            [tab]: {
              items: res.items,
              hasMore: res.has_more,
              nextCursor: res.next_cursor,
              loadedAt: res.evaluated_at,
            },
          }));
        }
      } catch (err) {
        if (controller.signal.aborted || seq !== tabSeqRef.current || err instanceof HumanSuperseded) return;
        if (isAuthRefusal(err)) {
          clearAllEgressData();
          setError(err instanceof Error ? err.message : t("unavailable"));
          return;
        }
        const msg = err instanceof Error ? err.message : t("unavailable");
        setTabErrors((prev) => ({ ...prev, [tab]: msg }));
      } finally {
        if (!controller.signal.aborted && seq === tabSeqRef.current) {
          setTabLoading(false);
        }
      }
    },
    [api, canAttemptsRead, canCoverageRead, canGrantsRead, clearAllEgressData, t],
  );

  // AUI-4424: Bind tab reads to `(activeTab, effectiveTabGrantStatus)` so Back/Forward
  // between two grant statuses on the same tab always reloads matching server data without double fetches.
  const effectiveTabGrantStatus: "all" | EgressGrantStatus =
    activeTab === "grants" || activeTab === "revocations"
      ? normalizeGrantStatusForTab(activeTab, grantsStatusFilter)
      : "all";

  const reloadAll = useCallback(async () => {
    await Promise.all([
      loadCore(),
      activeTab !== "policies" ? loadTab(activeTab, effectiveTabGrantStatus) : Promise.resolve(),
    ]);
  }, [activeTab, effectiveTabGrantStatus, loadCore, loadTab]);

  useEffect(() => {
    void loadCore();
    return () => {
      abortRef.current?.abort();
      summaryAbortRef.current?.abort();
      sessionsAbortRef.current?.abort();
      sessionsLoadMoreAbortRef.current?.abort();
    };
  }, [loadCore, refreshSignal]);

  useEffect(() => {
    void loadTab(activeTab, effectiveTabGrantStatus);
    return () => {
      tabAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [activeTab, effectiveTabGrantStatus, loadTab, refreshSignal]);

  // AUI-3388: Keep the active tab visible inside the horizontal scroll strip on small viewports.
  useEffect(() => {
    const activeEl = tabsListRef.current?.querySelector<HTMLElement>('[data-state="active"]');
    activeEl?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeTab]);

  // AUI-1754: Bind load-more pagination strictly to the active traversal sequence & abort controller.
  const handleLoadMoreAttempts = async (tab: AttemptTabKey) => {
    const buf = attemptsByTab[tab];
    if (!buf.nextCursor || loadingMoreAttempts || loading || tabLoading || !canAttemptsRead) return;
    const traversalSeq = tabSeqRef.current;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    setLoadingMoreAttempts(true);
    try {
      const query =
        tab === "pending"
          ? { limit: 50, cursor: buf.nextCursor, outcome: "review" as const }
          : { limit: 50, cursor: buf.nextCursor };
      const page = await api.egressAttempts(query, controller.signal);
      if (controller.signal.aborted || traversalSeq !== tabSeqRef.current) return;
      setAttemptsByTab((prev) => {
        const current = prev[tab];
        const seen = new Set(current.items.map((a) => a.attempt_id));
        return {
          ...prev,
          [tab]: {
            items: [...current.items, ...page.items.filter((a) => !seen.has(a.attempt_id))],
            hasMore: page.has_more,
            nextCursor: page.next_cursor,
            loadedAt: page.evaluated_at,
          },
        };
      });
    } catch (err) {
      if (controller.signal.aborted || traversalSeq !== tabSeqRef.current || err instanceof HumanSuperseded) return;
      if (isAuthRefusal(err)) {
        clearAllEgressData();
        setError(err instanceof Error ? err.message : t("unavailable"));
      } else {
        toast.error(err instanceof Error ? err.message : t("unavailable"));
      }
    } finally {
      if (!controller.signal.aborted && traversalSeq === tabSeqRef.current) {
        setLoadingMoreAttempts(false);
      }
    }
  };

  const hasUncertainRevokeFor = (selector: EgressPolicySelectorV1, revision: string | null): boolean => {
    const scope = selector.kind === "tenant" ? "tenant" : `session:${selector.session_id.toLowerCase()}`;
    const prefix = `${scope}:rev=${revision ?? "unknown"}:`;
    for (const [key, entry] of revokeOpMapRef.current.entries()) {
      if (key.startsWith(prefix) && entry.uncertain) return true;
    }
    return false;
  };

  const openRevokeForPolicy = (policy: EgressPolicyItem) => {
    const selector = egressSelectorFromSessionId(policy.session_id);
    revokeDialogSeqRef.current += 1;
    reloadingRevokeDestinationsRef.current = false;
    setReloadingRevokeDestinations(false);
    setRevokeError(null);
    setRevokeUncertain(hasUncertainRevokeFor(selector, policy.revision));
    setRevokeTarget({
      selector,
      label: humanGuardScopeLabel(policy.session_label, locale),
      scopeKind: policy.session_id === "tenant" ? "tenant" : "session",
      displayedRevision: policy.revision,
      displayedEpoch: null,
      destinationCount: policy.destinations.length,
      destinationsSummary:
        policy.destinations.length > 0
          ? policy.destinations
              .slice(0, 4)
              .map((d) => `${d.host}:${d.port}`)
              .join(", ") +
            (policy.destinations.length > 4 ? ` (+${policy.destinations.length - 4})` : "")
          : t("defaultDenyBadge"),
      reloadAttemptCount: 0,
      lastReloadFailedAt: null,
      refreshedInspection: null,
    });
  };

  // AUI-4422: Re-fetch actual destinations for a newly observed revision so confirmation never pairs rev N+1 with rev N destinations.
  const fetchRefreshedDestinations = useCallback(
    async (
      selector: EgressPolicySelectorV1,
      expectedRevision: number,
    ): Promise<{ count: number; summary: string } | null> => {
      const targetRevStr = String(expectedRevision);
      if (canPoliciesRead) {
        try {
          const fresh = await api.egressPolicies();
          setItems(fresh.items);
          const matched = fresh.items.find(
            (p) => matchesSelectorPolicy(p, selector) && p.revision === targetRevStr,
          );
          if (matched) {
            return {
              count: matched.destinations.length,
              summary: summarizeDestinations(matched.destinations, t("defaultDenyBadge")),
            };
          }
        } catch {
          // Fall through to grants check or explicit unavailable state
        }
      }
      if (canGrantsRead) {
        try {
          const freshGrants = await api.egressGrants({ limit: GRANTS_PAGE_LIMIT });
          const matchedGrant = freshGrants.items.find(
            (g) => matchesSelectorGrant(g, selector) && g.revision === targetRevStr,
          );
          if (matchedGrant) {
            return {
              count: matchedGrant.destinations.length,
              summary: summarizeDestinations(matchedGrant.destinations, t("defaultDenyBadge")),
            };
          }
        } catch {
          // Explicit unavailable state below
        }
      }
      return null;
    },
    [api, canGrantsRead, canPoliciesRead, t],
  );

  // AUI-5159: Read-only destination reload tracks its own busy state (distinct from revocation confirmation `mutating`)
  // and records a dated retry notice when the revision's destinations remain unavailable.
  const handleReloadRevokeDestinations = async () => {
    if (
      !revokeTarget?.refreshedInspection ||
      mutating ||
      mutatingRef.current ||
      reloadingRevokeDestinations ||
      reloadingRevokeDestinationsRef.current
    ) {
      return;
    }
    const capturedSeq = revokeDialogSeqRef.current;
    const expectedRevision = revokeTarget.refreshedInspection.revision;
    reloadingRevokeDestinationsRef.current = true;
    setReloadingRevokeDestinations(true);
    try {
      const refreshed = await fetchRefreshedDestinations(revokeTarget.selector, expectedRevision);
      if (capturedSeq !== revokeDialogSeqRef.current) return;
      if (refreshed) {
        setRevokeTarget((prev) =>
          prev
            ? {
                ...prev,
                destinationCount: refreshed.count,
                destinationsSummary: refreshed.summary,
                refreshedDestinationsState: "loaded",
                lastReloadFailedAt: null,
              }
            : prev,
        );
      } else {
        const failedAt = new Date().toISOString();
        setRevokeTarget((prev) =>
          prev
            ? {
                ...prev,
                reloadAttemptCount: (prev.reloadAttemptCount ?? 0) + 1,
                lastReloadFailedAt: failedAt,
              }
            : prev,
        );
      }
    } catch {
      if (capturedSeq !== revokeDialogSeqRef.current) return;
      const failedAt = new Date().toISOString();
      setRevokeTarget((prev) =>
        prev
          ? {
              ...prev,
              reloadAttemptCount: (prev.reloadAttemptCount ?? 0) + 1,
              lastReloadFailedAt: failedAt,
            }
          : prev,
      );
    } finally {
      if (capturedSeq === revokeDialogSeqRef.current) {
        reloadingRevokeDestinationsRef.current = false;
        setReloadingRevokeDestinations(false);
      }
    }
  };

  // AUI-1744 / AUI-1745 / AUI-1746 / AUI-4422: Revision-checked revocation with fresh destination reload on drift.
  const handleRevoke = async () => {
    if (
      !revokeTarget ||
      mutating ||
      mutatingRef.current ||
      reloadingRevokeDestinations ||
      reloadingRevokeDestinationsRef.current ||
      !canRevokeEgress
    ) {
      return;
    }
    mutatingRef.current = true;
    setMutating(true);
    setRevokeError(null);

    const confirmedRevNum =
      revokeTarget.refreshedInspection?.revision ??
      (revokeTarget.displayedRevision !== null && /^\d+$/.test(revokeTarget.displayedRevision)
        ? Number(revokeTarget.displayedRevision)
        : null);
    const confirmedEpochNum =
      revokeTarget.refreshedInspection?.epoch ??
      (revokeTarget.displayedEpoch !== null && /^\d+$/.test(revokeTarget.displayedEpoch)
        ? Number(revokeTarget.displayedEpoch)
        : null);

    try {
      const inspection = await api.inspectEgressPolicy(revokeTarget.selector);
      if (inspection.head.presence !== "present") {
        toast.info(
          locale === "fr"
            ? "Aucune règle active à révoquer sur ce périmètre."
            : "No active rule remains to revoke on this scope.",
        );
        revokeOpMapRef.current.delete(
          revokeIntentKey(revokeTarget.selector, confirmedRevNum, confirmedEpochNum),
        );
        setRevokeTarget(null);
        setRevokeError(null);
        setRevokeUncertain(false);
        await reloadAll();
        return;
      }

      // AUI-1744 & AUI-4422: Refuse to silently revoke a newer/different revision AND reload its effective destinations!
      const revChanged = confirmedRevNum !== null && inspection.head.revision !== confirmedRevNum;
      const epochChanged = confirmedEpochNum !== null && inspection.head.epoch !== confirmedEpochNum;
      if (revChanged || epochChanged) {
        const refreshed = await fetchRefreshedDestinations(revokeTarget.selector, inspection.head.revision);
        setRevokeTarget({
          ...revokeTarget,
          destinationCount: refreshed ? refreshed.count : -1,
          destinationsSummary: refreshed
            ? refreshed.summary
            : locale === "fr"
              ? `Détail des destinations indisponible pour ${formatRevision(inspection.head.revision, "fr")} (la liste locale n’a pas encore renvoyé cette révision).`
              : `Destination details unavailable for ${formatRevision(inspection.head.revision, "en")} (local list has not yet returned this revision).`,
          refreshedDestinationsState: refreshed ? "loaded" : "unavailable",
          reloadAttemptCount: 0,
          lastReloadFailedAt: null,
          refreshedInspection: {
            revision: inspection.head.revision,
            epoch: inspection.head.epoch,
            scope: inspection.scope,
          },
        });
        setRevokeUncertain(false);
        setRevokeError(null);
        return;
      }

      const exactIntentKey = revokeIntentKey(
        revokeTarget.selector,
        inspection.head.revision,
        inspection.head.epoch,
      );
      const existingOp = revokeOpMapRef.current.get(exactIntentKey);
      const operationId = existingOp?.operationId ?? crypto.randomUUID();
      revokeOpMapRef.current.set(exactIntentKey, { operationId, uncertain: false });

      try {
        const receipt = await api.revokeEgressPolicy({
          operation_id: operationId,
          expected_scope: inspection.scope,
          selector: revokeTarget.selector,
          expected_revision: inspection.head.revision,
          expected_epoch: inspection.head.epoch,
        });
        revokeOpMapRef.current.delete(exactIntentKey);
        if (receipt.state === "revoke_requested") {
          toast.success(
            locale === "fr"
              ? "Demande de révocation enregistrée et auditée (en cours d’application — effet final en attente d’observation)."
              : "Revocation request recorded and audited (enforcement in progress — final effect awaiting observation).",
          );
        } else {
          toast.success(
            locale === "fr"
              ? "Révocation confirmée et auditée."
              : "Revocation confirmed and audited.",
          );
        }
        setRevokeTarget(null);
        setRevokeError(null);
        setRevokeUncertain(false);
        await reloadAll();
      } catch (revokeErr) {
        if (isAuthRefusal(revokeErr)) {
          clearAllEgressData();
          setError(revokeErr instanceof Error ? revokeErr.message : t("unavailable"));
          return;
        }
        if (isDefinitiveClientRefusal(revokeErr)) {
          revokeOpMapRef.current.delete(exactIntentKey);
          setRevokeUncertain(false);
        } else {
          // Uncertain delivery/outcome: retain operation_id strictly for this exact target+revision intent.
          revokeOpMapRef.current.set(exactIntentKey, { operationId, uncertain: true });
          setRevokeUncertain(true);
        }
        const msg = revokeErr instanceof Error ? revokeErr.message : t("unavailable");
        setRevokeError(msg);
        toast.error(msg);
      }
    } catch (err) {
      if (isAuthRefusal(err)) {
        clearAllEgressData();
        setError(err instanceof Error ? err.message : t("unavailable"));
      } else {
        const msg = err instanceof Error ? err.message : t("unavailable");
        setRevokeError(msg);
        toast.error(msg);
      }
    } finally {
      mutatingRef.current = false;
      setMutating(false);
    }
  };

  const handleDuplicate = (policy: EgressPolicyItem) => {
    openWizardModal({
      selector: policy.session_id === "tenant" ? "tenant" : "session",
      sessionId: policy.session_id === "tenant" ? undefined : policy.session_id,
      destinations: policy.destinations.map((d) => ({
        host: d.host,
        port: d.port,
        protocol: d.protocol,
      })),
      ttlHours: 24,
    });
  };

  const handleApproveAttempt = (attempt: EgressAttemptItemV1) => {
    if (!canApproveEgress) return;
    const isSession = Boolean(attempt.session_id && UUID_RE.test(attempt.session_id));
    openWizardModal({
      selector: isSession ? "session" : "tenant",
      sessionId: isSession ? attempt.session_id ?? undefined : undefined,
      destinations: [
        {
          host: attempt.host,
          port: attempt.port ?? 443,
          protocol: attempt.protocol,
        },
      ],
      ttlHours: 4,
      intent: "temporary_grant",
    });
  };

  const handleKeepDenied = async (attempt: EgressAttemptItemV1) => {
    if (!canApproveEgress || keepDeniedInFlightRef.current.has(attempt.attempt_id)) return;
    keepDeniedInFlightRef.current.add(attempt.attempt_id);
    setKeepDeniedBusyIds(new Set(keepDeniedInFlightRef.current));
    setKeepDeniedErrors((prev) => {
      if (!(attempt.attempt_id in prev)) return prev;
      const next = { ...prev };
      delete next[attempt.attempt_id];
      return next;
    });
    try {
      await api.keepEgressAttemptDenied(
        attempt.attempt_id,
        crypto.randomUUID(),
        "operator_kept_denied",
      );
      toast.success(t("egressKeptDeniedToast"));
      await reloadAll();
    } catch (err) {
      if (isAuthRefusal(err)) {
        clearAllEgressData();
        setError(err instanceof Error ? err.message : t("unavailable"));
      } else {
        const msg = err instanceof Error ? err.message : t("unavailable");
        setKeepDeniedErrors((prev) => ({ ...prev, [attempt.attempt_id]: msg }));
        toast.error(msg);
      }
    } finally {
      keepDeniedInFlightRef.current.delete(attempt.attempt_id);
      setKeepDeniedBusyIds(new Set(keepDeniedInFlightRef.current));
    }
  };

  // AUI-1743: Fail-closed distinction between policy_scope (revocable via policy revoke API) and temporary_grant (no unitary API).
  const handleRevokeGrant = (grant: EgressGrantItemV1) => {
    if (grant.source_kind !== "policy_scope") {
      toast.info(
        locale === "fr"
          ? "La révocation unitaire d’une autorisation temporaire n’est pas disponible sur cette route : révoquez la politique du périmètre ou attendez son expiration."
          : "Unitary revocation of a temporary grant is unavailable via this endpoint: revoke the scope policy or wait for expiry.",
      );
      return;
    }
    const selector: EgressPolicySelectorV1 =
      grant.selector_kind === "session" && grant.session_id && UUID_RE.test(grant.session_id)
        ? { kind: "session", session_id: grant.session_id }
        : { kind: "tenant" };
    const key = revokeIntentKey(selector, grant.revision, grant.epoch);
    const prior = revokeOpMapRef.current.get(key);
    revokeDialogSeqRef.current += 1;
    reloadingRevokeDestinationsRef.current = false;
    setReloadingRevokeDestinations(false);
    setRevokeError(null);
    setRevokeUncertain(Boolean(prior?.uncertain));
    setRevokeTarget({
      selector,
      label: humanGuardScopeLabel(grant.session_label, locale),
      scopeKind: selector.kind,
      displayedRevision: grant.revision,
      displayedEpoch: grant.epoch,
      destinationCount: grant.destinations.length,
      destinationsSummary:
        grant.destinations.length > 0
          ? grant.destinations
              .slice(0, 4)
              .map((d) => `${d.host}:${d.port}`)
              .join(", ") +
            (grant.destinations.length > 4 ? ` (+${grant.destinations.length - 4})` : "")
          : t("defaultDenyBadge"),
      reloadAttemptCount: 0,
      lastReloadFailedAt: null,
      refreshedInspection: null,
    });
  };

  const handleExportJson = (policy: EgressPolicyItem) => {
    const payload = {
      schema: "ai-guard.egress-policy.export.v1",
      scope: policy.session_id === "tenant" ? "tenant" : "session",
      revision: policy.revision,
      status: policy.status,
      exported_at: new Date().toISOString(),
      destinations: policy.destinations.map((d) => ({
        host: d.host,
        port: d.port,
        protocol: d.protocol,
      })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ai-guard-egress-rev-${policy.revision}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success(
      locale === "fr"
        ? `Politique exportée (${formatCount(policy.destinations.length, "fr", { fr: ["destination", "destinations"], en: ["destination", "destinations"] })}, sans secret).`
        : `Policy exported (${formatCount(policy.destinations.length, "en", { fr: ["destination", "destinations"], en: ["destination", "destinations"] })}, zero secrets).`,
    );
  };

  const totalDestinations = useMemo(
    () => items.reduce((sum, p) => sum + p.destinations.length, 0),
    [items],
  );
  const destSearchTerm = destSearch.trim().toLowerCase();

  // AUI-1761: Memoize filtered policy destinations so search does not force-expand all cards or rebuild on unrelated state.
  const filteredPolicyMap = useMemo(() => {
    const map = new Map<string, EgressPolicyItem["destinations"]>();
    for (const policy of items) {
      map.set(
        policy.policy_id,
        policy.destinations.filter((dest) => {
          if (protoFilter !== "all" && dest.protocol.toLowerCase() !== protoFilter) return false;
          if (!destSearchTerm) return true;
          return `${dest.host}:${dest.port} ${dest.protocol}`.toLowerCase().includes(destSearchTerm);
        }),
      );
    }
    return map;
  }, [destSearchTerm, items, protoFilter]);

  const pendingBadgeCount = useMemo(() => {
    if (summary) return Math.max(0, summary.pending_reviews);
    return attemptsByTab.pending.items.filter((a) => a.outcome === "review").length;
  }, [attemptsByTab.pending.items, summary]);

  const revokingBadgeCount = summary?.revoking_policies ?? 0;

  const emptyStarterPresets = useMemo(() => {
    const resolved = resolveEgressPresets(capabilities);
    const byId = new Map(resolved.map((p) => [p.id, p]));
    return EMPTY_STARTER_PRESET_IDS.map((id) => byId.get(id)).filter(
      (p): p is NonNullable<typeof p> => Boolean(p),
    );
  }, [capabilities]);

  const visibleTabs = useMemo(() => {
    const allTabs: { id: EgressTabId; testId: string; label: string; icon: typeof ShieldCheck; badge?: number; enabled: boolean }[] = [
      {
        id: "policies",
        testId: "egress-tab-policies",
        label: t("egressTabPolicies"),
        icon: ShieldCheck,
        badge: items.length > 0 ? items.length : undefined,
        enabled: canPoliciesRead,
      },
      {
        id: "coverage",
        testId: "egress-tab-coverage",
        label: t("egressTabCoverage"),
        icon: Activity,
        enabled: canCoverageRead || canSummaryRead,
      },
      {
        id: "pending",
        testId: "egress-tab-pending",
        label: t("egressTabPending"),
        icon: AlertTriangle,
        badge: pendingBadgeCount > 0 ? pendingBadgeCount : undefined,
        enabled: canAttemptsRead,
      },
      {
        id: "grants",
        testId: "egress-tab-grants",
        // AUI-4106 / AUI-4708: Harmonize tab name with "Autorisations temporaires" / "Temporary grants".
        label: locale === "fr" ? "Autorisations temporaires" : "Temporary grants",
        icon: Clock,
        badge: summary && summary.active_grants > 0 ? summary.active_grants : undefined,
        enabled: canGrantsRead,
      },
      {
        id: "revocations",
        testId: "egress-tab-revocations",
        // AUI-4712: Honest point-in-time tab name (never promise live streaming when refresh is manual).
        label: locale === "fr" ? "Révocations" : "Revocations",
        icon: ShieldOff,
        badge: revokingBadgeCount > 0 ? revokingBadgeCount : undefined,
        enabled: canGrantsRead || canRevokeEgress,
      },
      {
        id: "attempts",
        testId: "egress-tab-attempts",
        label: t("egressTabAttempts"),
        icon: FileText,
        enabled: canAttemptsRead,
      },
      {
        id: "denied",
        testId: "egress-tab-denied",
        label: t("egressTabDenied"),
        icon: ShieldAlert,
        badge:
          summary && summary.denied_attempts + summary.direct_drops > 0
            ? summary.denied_attempts + summary.direct_drops
            : undefined,
        enabled: canAttemptsRead,
      },
    ];
    return allTabs.filter((tab) => tab.enabled);
  }, [
      canAttemptsRead,
      canCoverageRead,
      canGrantsRead,
      canPoliciesRead,
      canRevokeEgress,
      canSummaryRead,
      items.length,
      locale,
      pendingBadgeCount,
      revokingBadgeCount,
      summary,
      t,
    ],
  );

  // Build InspectionDrawer props cleanly for whichever entity is being inspected (policy / grant / attempt).
  const drawerProps = useMemo(() => {
    if (!inspectDetail) return null;
    if (inspectDetail.kind === "policy") {
      const policy = inspectDetail.item;
      return {
        title: formatEgressScopeLabel(policy.session_label, locale),
        subtitle: `${humanEgressOwnerLabel(policy.owner_display_name, locale)} · ${formatRevision(policy.revision, locale)}`,
        summary: {
          who: humanEgressOwnerLabel(policy.owner_display_name, locale),
          what:
            policy.destinations.length > 0
              ? policy.destinations.map((d) => `${d.host}:${d.port}`).join(", ")
              : t("defaultDenyBadge"),
          decisionLabel: humanEgressStatus(policy.status, locale),
          decisionTone: statusTone(policy.status),
          reason:
            locale === "fr"
              ? "Politique de refus par défaut avec autorisations explicites bornées dans le temps."
              : "Default-deny network policy with explicit, time-bounded outbound destinations.",
          timestampIso: policy.updated_at,
          primaryRefId: policy.policy_id,
        },
        timeline: [
          {
            label: locale === "fr" ? "Dernière mise à jour vérifiée" : "Last verified update",
            at: policy.updated_at,
            detail: formatRevision(policy.revision, locale),
          },
          ...(policy.expires_at
            ? [
                {
                  label: locale === "fr" ? "Expiration automatique" : "Automatic expiration",
                  at: policy.expires_at,
                },
              ]
            : []),
        ],
        techEntries: [
          {
            label: locale === "fr" ? "Identifiant de politique" : "Policy ID",
            value: policy.policy_id,
          },
          {
            label: locale === "fr" ? "Sélecteur cible" : "Target Selector",
            value: policy.session_id,
          },
          {
            label: locale === "fr" ? "Révision" : "Revision",
            value: policy.revision,
          },
          {
            label: locale === "fr" ? "Action par défaut" : "Default Action",
            value: policy.default_action,
          },
        ],
        rawJson: policy,
      };
    }
    if (inspectDetail.kind === "grant") {
      const grant = inspectDetail.item;
      return {
        title: formatEgressScopeLabel(grant.session_label, locale),
        subtitle: humanEgressOwnerLabel(grant.approver_display_name, locale),
        summary: {
          who: humanEgressOwnerLabel(grant.approver_display_name, locale),
          what:
            grant.destinations.length > 0
              ? grant.destinations.map((d) => `${d.host}:${d.port}`).join(", ")
              : t("defaultDenyBadge"),
          decisionLabel: humanEgressStatus(grant.status, locale),
          decisionTone: statusTone(grant.status),
          reason:
            grant.reason ??
            (locale === "fr"
              ? "Autorisation réseau bornée dans le temps et auditée."
              : "Time-bounded audited network authorization."),
          timestampIso: grant.issued_at,
          primaryRefId: grant.grant_id,
        },
        timeline: [
          {
            label: t("egressIssuedLabel"),
            at: grant.issued_at,
            detail: grant.revision ? formatRevision(grant.revision, locale) : undefined,
          },
          ...(grant.expires_at
            ? [{ label: t("expiresAt"), at: grant.expires_at }]
            : []),
          ...(grant.revoked_at
            ? [{ label: t("egressRevokedAtLabel"), at: grant.revoked_at }]
            : []),
        ],
        techEntries: [
          {
            label: locale === "fr" ? "Identifiant d'autorisation" : "Grant ID",
            value: grant.grant_id,
          },
          {
            label: locale === "fr" ? "Type de source" : "Source Kind",
            value: grant.source_kind,
          },
          {
            label: locale === "fr" ? "Sélecteur" : "Selector",
            value: grant.selector_kind,
          },
          {
            label: locale === "fr" ? "Identifiant de session" : "Session ID",
            value: grant.session_id ?? (locale === "fr" ? "organisation" : "tenant"),
          },
          {
            label: locale === "fr" ? "Révision" : "Revision",
            value: grant.revision ?? "—",
          },
          {
            label: locale === "fr" ? "Époque" : "Epoch",
            value: grant.epoch ?? "—",
          },
        ],
        rawJson: grant,
      };
    }
    const attempt = inspectDetail.item;
    return {
      title:
        attempt.kind === "direct_drop"
          ? locale === "fr"
            ? "Tentative directe bloquée"
            : "Blocked direct attempt"
          : attempt.destination,
      subtitle: humanGuardScopeLabel(attempt.session_label, locale),
      summary: {
        who: humanGuardScopeLabel(attempt.session_label, locale),
        what:
          attempt.kind === "direct_drop"
            ? locale === "fr"
              ? "Sortie directe non médiée"
              : "Direct unmediated attempt"
            : `${attempt.destination} (${attempt.protocol.toUpperCase()})`,
        decisionLabel: humanEgressOutcome(attempt.outcome, locale),
        decisionTone: statusTone(attempt.outcome),
        reason: humanEgressReason(attempt.reason, locale),
        timestampIso: attempt.observed_at,
        primaryRefId: attempt.attempt_id,
        extraBadges: [
          {
            label: humanEgressConnectionStatus(attempt.connection_status, locale),
            tone: (attempt.connection_status === "connected" ? "emerald" : "neutral") as BadgeTone,
          },
        ],
      },
      timeline: [
        {
          label: locale === "fr" ? "Décision enregistrée" : "Decision recorded",
          at: attempt.observed_at,
          detail: humanEgressOutcome(attempt.outcome, locale),
        },
        {
          label: locale === "fr" ? "État de connexion observé" : "Observed connection state",
          detail: humanEgressConnectionStatus(attempt.connection_status, locale),
        },
      ],
      techEntries: [
        {
          label: locale === "fr" ? "Identifiant de tentative" : "Attempt ID",
          value: attempt.attempt_id,
        },
        {
          label: locale === "fr" ? "Identifiant de décision" : "Decision ID",
          value: attempt.decision_id ?? "—",
        },
        {
          label: locale === "fr" ? "Identifiant d'autorisation" : "Grant ID",
          value: attempt.grant_id ?? "—",
        },
        {
          label: locale === "fr" ? "Identifiant de session" : "Session ID",
          value: attempt.session_id ?? "—",
        },
        {
          label: locale === "fr" ? "Identifiant d'instance" : "Worker ID",
          value: attempt.worker_id ?? "—",
        },
        {
          label: locale === "fr" ? "Séquence d'audit" : "Audit Seq",
          value: attempt.audit_seq,
        },
        {
          label: locale === "fr" ? "Source de politique" : "Policy Source",
          value: attempt.policy_source ?? "—",
        },
        {
          label: locale === "fr" ? "Échec de connexion" : "Connection Failure",
          value: attempt.connection_failure ?? "—",
        },
      ],
      rawJson: attempt,
    };
  }, [inspectDetail, locale, t]);

  // AUI-1757: Honest default-deny header badge driven strictly by observed backend read state.
  const defaultDenyBadge: { tone: BadgeTone; dot?: boolean; label: string } = useMemo(() => {
    if (loading) {
      return {
        tone: "neutral",
        label: locale === "fr" ? "Refus par défaut : vérification…" : "Default deny: checking…",
      };
    }
    if (endpointPending || error || visibleTabs.length === 0) {
      return {
        tone: "amber",
        label:
          locale === "fr"
            ? "Refus par défaut : non vérifié (source indisponible)"
            : "Default deny: unverified (source unavailable)",
      };
    }
    if (summary !== null) {
      if (summaryError) {
        return {
          tone: "amber",
          dot: true,
          label: summary.default_deny_active
            ? locale === "fr"
              ? "Refus par défaut : dernier relevé périmé (actualisation en échec)"
              : "Default deny: stale snapshot (refresh failed)"
            : locale === "fr"
              ? "Refus par défaut non confirmé (dernier relevé périmé)"
              : "Default deny not confirmed (stale snapshot)",
        };
      }
      if (summary.default_deny_active) {
        return { tone: "emerald", dot: true, label: t("defaultDenyBadge") };
      }
      return {
        tone: "rose",
        dot: true,
        label: locale === "fr" ? "Refus par défaut non confirmé" : "Default deny not confirmed",
      };
    }
    if (summaryError) {
      return {
        tone: "amber",
        dot: true,
        label:
          locale === "fr"
            ? "Refus par défaut : non vérifié (dernier relevé périmé)"
            : "Default deny: unverified (stale snapshot)",
      };
    }
    if (coverage?.default_policy === "deny_all") {
      return { tone: "emerald", dot: true, label: t("defaultDenyBadge") };
    }
    return {
      tone: "neutral",
      label:
        locale === "fr"
          ? "Conception refus par défaut (statut non relevé)"
          : "Default-deny design (live status unverified)",
    };
  }, [coverage?.default_policy, endpointPending, error, loading, locale, summary, summaryError, t, visibleTabs.length]);

  const activeTabError = tabErrors[activeTab] ?? null;

  const handleRetryActiveTab = () => {
    if (activeTab === "policies") {
      void loadCore();
    } else {
      void loadTab(activeTab, effectiveTabGrantStatus);
    }
  };

  // AUI-4387 & AUI-4424: Normalize per tab, push history entry, and let the `(activeTab, effectiveTabGrantStatus)` effect perform a single fetch.
  const handleGrantsStatusChange = (nextStatus: "all" | EgressGrantStatus) => {
    const normalized = normalizeGrantStatusForTab(activeTab, nextStatus);
    setGrantsStatusFilter(normalized);
    writeEgressUrlState(
      {
        tab: activeTab,
        defaultTab,
        q: destSearch,
        proto: protoFilter,
        aq: journalSearch,
        outcome: journalOutcome,
        conn: journalConn,
        pq: pendingSearch,
        dq: deniedSearch,
        grantStatus: normalized,
        inspectRef: serializeInspectRef(inspectDetail),
      },
      "push",
    );
  };

  const renderTabStaleNotice = (loadedAt: string | null) =>
    activeTabError && loadedAt ? (
      <div
        role="status"
        data-testid="egress-tab-stale-notice"
        className="mb-3 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2 text-xs text-[var(--amber-ink)]"
      >
        {locale === "fr"
          ? "Les éléments ci-dessous proviennent d’une lecture antérieure ("
          : "Items below are from an earlier read ("}
        <RelativeTime iso={loadedAt} />
        {locale === "fr"
          ? ") — la dernière actualisation a échoué."
          : ") — the latest refresh failed."}
      </div>
    ) : null;

  const revokeEffectiveRev =
    revokeTarget?.refreshedInspection?.revision ?? revokeTarget?.displayedRevision ?? null;
  const revokeDialogBody =
    locale === "fr"
      ? "Cette action enregistre une demande de révocation dans l’audit durable pour ce périmètre, puis engage l’application effective de la coupure (statut « En application » jusqu’à observation de la révocation)."
      : "This records a revocation request in durable audit for this scope, then begins enforcement (status remains enforcing until revocation is observed).";

  return (
    <div className="space-y-6" data-testid="egress-view">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 data-view-heading tabIndex={-1} className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)]">{t("egressTitle")}</h1>
            <Badge
              tone={defaultDenyBadge.tone}
              dot={defaultDenyBadge.dot}
              data-testid="egress-default-deny-badge"
            >
              {defaultDenyBadge.label}
            </Badge>
          </div>
          <p className="mt-1 text-sm text-[var(--ink-secondary)]">{t("egressSub")}</p>
        </div>

        {!endpointPending && canApproveEgress ? (
          <Button
            variant="primary"
            size="sm"
            data-testid="egress-open-wizard"
            onClick={() => openWizardModal(null)}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>{t("addRule")}</span>
          </Button>
        ) : null}
      </div>

      {/* AUI-1782: Saved in-memory draft recovery banner (cleared on context switch / 403 / commit) */}
      {savedWizardDraft && canApproveEgress && !wizardOpen ? (
        <div
          role="status"
          data-testid="egress-wizard-saved-draft-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--indigo-border)] bg-[var(--indigo-bg)] px-4 py-2.5 text-xs text-[var(--indigo-ink)]"
        >
          <span>
            {locale === "fr"
              ? `Brouillon de règle conservé en mémoire (${formatCount(savedWizardDraft.destinations.length, "fr", { fr: ["destination", "destinations"], en: ["destination", "destinations"] })}).`
              : `Unsaved rule draft retained in memory (${formatCount(savedWizardDraft.destinations.length, "en", { fr: ["destination", "destinations"], en: ["destination", "destinations"] })}).`}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              data-testid="egress-wizard-resume-draft-btn"
              onClick={() => openWizardModal(savedWizardDraft, "resumed")}
            >
              {locale === "fr" ? "Reprendre le brouillon" : "Resume draft"}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              data-testid="egress-wizard-clear-saved-draft-btn"
              onClick={() => setSavedWizardDraft(null)}
            >
              {locale === "fr" ? "Effacer" : "Discard"}
            </Button>
          </div>
        </div>
      ) : null}

      {/* AUI-1750: Explicit summary error / stale banner + dedicated summary retry */}
      {!loading && !endpointPending && !error && summaryError ? (
        <div
          role="alert"
          data-testid={summary ? "egress-summary-stale-alert" : "egress-summary-error-alert"}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-4 py-3 text-xs text-[var(--amber-ink)]"
        >
          <span>
            {summary
              ? locale === "fr"
                ? `Actualisation de la synthèse réseau en échec (${summaryError}). Les compteurs affichés datent du dernier relevé réussi (`
                : `Network summary refresh failed (${summaryError}). Counters shown are from the last successful read (`
              : locale === "fr"
                ? `Synthèse réseau indisponible : ${summaryError}`
                : `Network summary unavailable: ${summaryError}`}
            {summary && summaryLoadedAt ? (
              <>
                <RelativeTime iso={summaryLoadedAt} />
                {locale === "fr" ? ")." : ")."}
              </>
            ) : null}
          </span>
          <Button
            variant="secondary"
            size="sm"
            data-testid="egress-summary-retry-btn"
            onClick={() => void loadSummary()}
          >
            {locale === "fr" ? "Réessayer la synthèse" : "Retry summary"}
          </Button>
        </div>
      ) : null}

      {/* Compact Top Summary KPI Strip (clicking a KPI card jumps straight to its tab when available) */}
      {!loading && !endpointPending && !error && summary ? (
        <EgressSummaryKpiStrip
          summary={summary}
          availableTabs={enabledTabIds}
          onJumpTab={(tab) => selectTab(tab)}
          onJumpActiveGrants={() => selectTab("grants", "active")}
        />
      ) : null}

      {loading ? <TableSkeleton rows={3} /> : null}

      {!loading && endpointPending ? (
        <EmptyState
          icon={<GlobeLock className="h-6 w-6" />}
          title={t("egressTitle")}
          description={t("egressEndpointPending")}
          action={
            <Button variant="secondary" size="sm" onClick={() => void reloadAll()}>
              {t("retry")}
            </Button>
          }
        />
      ) : null}

      {!loading && error ? (
        <div
          role="alert"
          data-testid="egress-error-alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-5 py-4 text-sm text-[var(--rose-ink)]"
        >
          <span>{error}</span>
          <Button variant="secondary" size="sm" onClick={() => void reloadAll()}>
            {t("retry")}
          </Button>
        </div>
      ) : null}

      {/* AUI-1756: Explicit explanation when an administrative/limited context has zero available egress operations */}
      {!loading && !endpointPending && !error && visibleTabs.length === 0 ? (
        <div data-testid="egress-no-operations-available">
          <EmptyState
            icon={<GlobeLock className="h-6 w-6 text-[var(--amber-solid)]" />}
            title={
              locale === "fr"
                ? "Aucune opération réseau disponible dans ce contexte"
                : "No network egress operations available in this context"
            }
            description={
              locale === "fr"
                ? "Ce contexte ne dispose d’aucun droit de consultation ni de gestion des politiques, de la couverture, des demandes ou des autorisations réseau. Sélectionnez un contexte doté de droits métadonnées ou d’approbation réseau."
                : "This context has no read or management permissions for network policies, coverage, pending requests, or grants. Select a context with metadata read or network approval permissions."
            }
          />
        </div>
      ) : null}

      {/* 7-View Accessible Radix Tabs Navigation */}
      {!loading && !endpointPending && !error && visibleTabs.length > 0 ? (
        <Tabs.Root
          value={activeTab}
          onValueChange={(v) => selectTab(v as EgressTabId)}
          className="space-y-4"
        >
          <Tabs.List
            ref={tabsListRef}
            data-testid="egress-tabs-list"
            aria-label={t("egressTitle")}
            className="flex flex-nowrap overflow-x-auto lg:flex-wrap gap-1 scroll-px-2 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] p-1 shadow-[var(--shadow-xs)]"
          >
            {visibleTabs.map((tab) => {
              const Icon = tab.icon;
              return (
                <Tabs.Trigger
                  key={tab.id}
                  value={tab.id}
                  data-testid={tab.testId}
                  className="inline-flex shrink-0 min-h-[36px] sm:min-h-[32px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[var(--ovpt-text-secondary)] whitespace-nowrap transition-colors cursor-pointer hover:text-[var(--ovpt-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--primary)] focus-visible:ring-inset data-[state=active]:bg-[var(--primary)] data-[state=active]:text-[var(--primary-ink)]"
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{tab.label}</span>
                  {tab.badge !== undefined ? (
                    <span className="rounded-full bg-[var(--ovpt-surface-elevated)] px-1.5 py-0.2 text-[10px] font-semibold text-[var(--ovpt-text-primary)] tabular-nums">
                      {tab.badge}
                    </span>
                  ) : null}
                </Tabs.Trigger>
              );
            })}
          </Tabs.List>

          {activeTabError ? (
            <div
              role="alert"
              data-testid="egress-tab-error-alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-5 py-4 text-sm text-[var(--rose-ink)]"
            >
              <span>{activeTabError}</span>
              <Button
                variant="secondary"
                size="sm"
                data-testid="egress-tab-retry-btn"
                onClick={handleRetryActiveTab}
              >
                {t("retry")}
              </Button>
            </div>
          ) : null}

          {/* View 2 (Default): Règles & Simulateur (`egress_policies_read` + `POST /api/v1/human/egress/simulate`) */}
          {canPoliciesRead ? (
            <Tabs.Content value="policies" className="space-y-5 scroll-mt-20 sm:scroll-mt-24">
              <div className="space-y-2">
                <details
                  className="ovpt-disclosure"
                  data-testid="egress-inline-simulator-disclosure"
                >
                  <summary>
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span>
                        {locale === "fr"
                          ? "Tester une destination réseau (simulateur rapide)"
                          : "Test a network destination (quick simulator)"}
                      </span>
                      <a
                        href="/simulator"
                        data-testid="egress-open-full-simulator"
                        onClick={(e) => e.stopPropagation()}
                        className="text-xs font-medium text-[var(--ovpt-link)] underline underline-offset-2 hover:text-[var(--ovpt-link-hover)]"
                      >
                        {locale === "fr" ? "Ouvrir /simulator →" : "Open /simulator →"}
                      </a>
                    </span>
                  </summary>
                  <div className="ovpt-disclosure__body">
                    <EgressSimulatorCard
                      api={api}
                      sessions={sessions}
                      sessionsStatus={sessionsStatus}
                      sessionsHasMore={sessionsHasMore}
                      sessionsLoadingMore={sessionsLoadingMore || loading || sessionsStatus === "loading"}
                      sessionsError={sessionsError}
                      sessionsLoadedAt={sessionsLoadedAt}
                      onLoadMoreSessions={() => void handleLoadMoreSessions()}
                      onRetrySessions={() => void loadSessions()}
                      result={simResult}
                      onResult={setSimResult}
                    />
                  </div>
                </details>
              </div>

              {items.length === 0 ? (
                <div className="space-y-4">
                  <EmptyState
                    className="[&_p]:text-balance"
                    icon={<GlobeLock className="h-6 w-6 text-[var(--emerald-solid)]" />}
                    title={t("noEgressTitle")}
                    description={
                      canApproveEgress
                        ? t("noEgressDesc")
                        : locale === "fr"
                          ? `${t("noEgressDesc")} Ce contexte est en consultation seule : contactez un administrateur ou un opérateur d’approbation réseau de votre organisation pour demander l’ajout d’une règle.`
                          : `${t("noEgressDesc")} This context is read-only: contact an organization administrator or network approval operator to request a new rule.`
                    }
                    action={
                      canApproveEgress ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          data-testid="egress-empty-open-wizard"
                          onClick={() => openWizardModal(null)}
                        >
                          <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
                          <span>{t("addRule")}</span>
                        </Button>
                      ) : undefined
                    }
                  />
                  {canApproveEgress ? (
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-3" data-testid="egress-empty-starters">
                      {emptyStarterPresets.map((starter) => {
                        const starterTtl = starter.ttl_hours > 0 ? starter.ttl_hours : 24;
                        return (
                          <button
                            key={starter.id}
                            type="button"
                            data-testid={`egress-starter-${starter.id}`}
                            onClick={() =>
                              openWizardModal({
                                selector: "tenant",
                                destinations: starter.destinations.map((d) => ({ ...d })),
                                ttlHours: starterTtl,
                                intent: "policy_rule",
                                presetId: starter.id,
                              })
                            }
                            className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 text-left transition-colors hover:border-[var(--primary)] cursor-pointer space-y-2"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--ink)]">
                                <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--primary)]" aria-hidden="true" />
                                <span>{locale === "fr" ? starter.label_fr : starter.label_en}</span>
                              </span>
                              <div className="flex flex-wrap items-center gap-1">
                                <Badge tone={starter.destinations.length === 0 ? "neutral" : "emerald"}>
                                  {formatCount(starter.destinations.length, locale, {
                                    fr: ["hôte", "hôtes"],
                                    en: ["host", "hosts"],
                                  })}
                                </Badge>
                                <Badge tone="indigo" data-testid={`egress-starter-${starter.id}-ttl`}>
                                  {formatEgressTtlBadgeLabel(starterTtl, locale)}
                                </Badge>
                              </div>
                            </div>
                            <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
                              {locale === "fr" ? starter.description_fr : starter.description_en}
                            </p>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="relative w-full sm:w-80">
                      <Search
                        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--ink-muted)]"
                        aria-hidden="true"
                      />
                      <input
                        type="search"
                        value={destSearch}
                        onChange={(e) => setDestSearch(e.target.value)}
                        data-testid="egress-dest-search"
                        placeholder={
                          locale === "fr"
                            ? `Filtrer parmi ${formatCount(totalDestinations, "fr", { fr: ["destination", "destinations"], en: ["destination", "destinations"] })}…`
                            : `Filter across ${formatCount(totalDestinations, "en", { fr: ["destination", "destinations"], en: ["destination", "destinations"] })}…`
                        }
                        aria-label={locale === "fr" ? "Filtrer les destinations réseau" : "Filter network destinations"}
                        className="min-h-[44px] w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] pl-9 pr-3 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)]"
                      />
                    </div>

                    <div
                      className="flex flex-wrap items-center gap-1.5"
                      role="group"
                      aria-label={locale === "fr" ? "Protocole" : "Protocol"}
                    >
                      {(["all", "https", "http", "tcp"] as const).map((proto) => (
                        <button
                          key={proto}
                          type="button"
                          data-testid={`egress-proto-${proto}`}
                          aria-pressed={protoFilter === proto}
                          onClick={() => setProtoFilter(proto)}
                          className={cn(
                            "min-h-[44px] rounded-lg border px-3 py-2 text-xs font-medium transition-colors cursor-pointer",
                            protoFilter === proto
                              ? "border-transparent bg-[var(--primary)] text-[var(--primary-ink)]"
                              : "border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                          )}
                        >
                          {proto === "all" ? (locale === "fr" ? "Tous" : "All") : proto.toUpperCase()}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-4">
                    {items.map((policy) => {
                      const filteredDests = filteredPolicyMap.get(policy.policy_id) ?? [];
                      // AUI-1761: Search never forces every card to expand all 128 destinations at once.
                      const isExpanded = Boolean(expandedPolicies[policy.policy_id]);
                      const visibleDests = isExpanded
                        ? filteredDests
                        : filteredDests.slice(0, EGRESS_COLLAPSE_THRESHOLD);
                      const hiddenCount = Math.max(0, filteredDests.length - visibleDests.length);
                      const listId = `egress-policy-dests-${policy.policy_id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

                      return (
                        <Card
                          key={policy.policy_id}
                          data-testid="egress-policy-card"
                          className="p-5 space-y-4 scroll-mt-20 sm:scroll-mt-24"
                        >
                          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                            <div className="space-y-1.5 min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <h2 className="text-base font-semibold text-[var(--ink)] break-words">
                                  {formatEgressScopeLabel(policy.session_label, locale)}
                                </h2>
                                <Badge
                                  tone={statusTone(policy.status)}
                                  dot
                                  pulse={policy.status === "revoke_requested"}
                                >
                                  {humanEgressStatus(policy.status, locale)}
                                </Badge>
                                <Badge tone="neutral">
                                  {formatCount(policy.destinations.length, locale, {
                                    fr: ["destination", "destinations"],
                                    en: ["destination", "destinations"],
                                  })}
                                </Badge>
                              </div>
                              <p className="text-xs text-[var(--ink-secondary)]">
                                {humanEgressOwnerLabel(policy.owner_display_name, locale)} ·{" "}
                                {formatRevision(policy.revision, locale)} · <RelativeTime iso={policy.updated_at} />
                                {policy.expires_at ? (
                                  <>
                                    {" "}
                                    · {t("expiresAt")}: <RelativeTime iso={policy.expires_at} />
                                  </>
                                ) : null}
                              </p>
                            </div>

                            <div className="flex flex-wrap items-center gap-2 shrink-0">
                              <Button
                                variant="secondary"
                                size="sm"
                                data-testid="egress-inspect-btn"
                                onClick={() => openInspectDetail({ kind: "policy", item: policy })}
                              >
                                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{t("inspect")}</span>
                              </Button>

                              <DropdownMenu.Root modal={false}>
                                <DropdownMenu.Trigger asChild>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    data-testid="egress-policy-actions-menu"
                                    aria-label={locale === "fr" ? "Autres actions de la règle" : "More rule actions"}
                                  >
                                    <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                                  </Button>
                                </DropdownMenu.Trigger>
                                <DropdownMenu.Portal>
                                  <DropdownMenu.Content
                                    align="end"
                                    sideOffset={6}
                                    className="z-50 min-w-[200px] rounded-xl border border-[var(--border-strong)] bg-[var(--surface-raised)] p-1 shadow-[var(--shadow-md)]"
                                  >
                                    {canApproveEgress ? (
                                      <DropdownMenu.Item
                                        data-testid="egress-duplicate-btn"
                                        onSelect={() => handleDuplicate(policy)}
                                        className="flex cursor-pointer select-none items-center gap-2.5 rounded-lg px-3 py-2 text-xs font-medium text-[var(--ink)] outline-none data-[highlighted]:bg-[var(--surface-hover)]"
                                      >
                                        <Copy className="h-3.5 w-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />
                                        <span>{t("duplicateRule")}</span>
                                      </DropdownMenu.Item>
                                    ) : null}

                                    <DropdownMenu.Item
                                      data-testid="egress-export-btn"
                                      onSelect={() => handleExportJson(policy)}
                                      className="flex cursor-pointer select-none items-center gap-2.5 rounded-lg px-3 py-2 text-xs font-medium text-[var(--ink)] outline-none data-[highlighted]:bg-[var(--surface-hover)]"
                                    >
                                      <Download className="h-3.5 w-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />
                                      <span>{locale === "fr" ? "Exporter en JSON" : "Export JSON"}</span>
                                    </DropdownMenu.Item>

                                    {canRevokeEgress && policy.can_manage && policy.status === "active" ? (
                                      <>
                                        <DropdownMenu.Separator className="my-1 h-px bg-[var(--border)]" />
                                        <DropdownMenu.Item
                                          data-testid="egress-revoke-btn"
                                          onSelect={() => openRevokeForPolicy(policy)}
                                          className="flex cursor-pointer select-none items-center gap-2.5 rounded-lg px-3 py-2 text-xs font-medium text-[var(--rose-ink)] outline-none data-[highlighted]:bg-[var(--rose-bg)]"
                                        >
                                          <Trash2 className="h-3.5 w-3.5 text-[var(--rose-solid)]" aria-hidden="true" />
                                          <span>{t("revokePolicy")}</span>
                                        </DropdownMenu.Item>
                                      </>
                                    ) : null}
                                  </DropdownMenu.Content>
                                </DropdownMenu.Portal>
                              </DropdownMenu.Root>
                            </div>
                          </div>

                          <div className="space-y-2.5">
                            <div id={listId} className="flex flex-wrap gap-2">
                              {policy.destinations.length === 0 ? (
                                <Badge tone="neutral">
                                  <ShieldOff className="h-3 w-3" aria-hidden="true" />
                                  <span>{t("defaultDenyBadge")}</span>
                                </Badge>
                              ) : filteredDests.length === 0 ? (
                                <span className="text-xs text-[var(--ink-secondary)]">
                                  {locale === "fr"
                                    ? "Aucune destination ne correspond au filtre actif."
                                    : "No destination matches the active filter."}
                                </span>
                              ) : (
                                visibleDests.map((dest, idx) => (
                                  <span
                                    key={`${dest.host}:${dest.port}:${idx}`}
                                    data-testid="egress-dest-pill"
                                    className="ag-cv-auto inline-flex max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--ink)]"
                                  >
                                    <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--emerald-solid)]" aria-hidden="true" />
                                    <span className="min-w-0 break-all">{dest.host}</span>
                                    <span className="shrink-0 text-[var(--ink-secondary)] tabular-nums">
                                      :{dest.port} ({dest.protocol.toUpperCase()})
                                    </span>
                                  </span>
                                ))
                              )}
                            </div>

                            {filteredDests.length > EGRESS_COLLAPSE_THRESHOLD ? (
                              <div>
                                <button
                                  type="button"
                                  aria-expanded={isExpanded}
                                  aria-controls={listId}
                                  data-testid="egress-toggle-expand"
                                  onClick={() =>
                                    setExpandedPolicies((prev) => ({
                                      ...prev,
                                      [policy.policy_id]: !prev[policy.policy_id],
                                    }))
                                  }
                                  className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer"
                                >
                                  {isExpanded ? (
                                    <>
                                      <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                                      <span>{locale === "fr" ? "Réduire la liste" : "Collapse list"}</span>
                                    </>
                                  ) : (
                                    <>
                                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                                      <span>
                                        {locale === "fr"
                                          ? `Afficher +${hiddenCount} autre${hiddenCount > 1 ? "s" : ""} (${filteredDests.length} au total)`
                                          : `Show +${hiddenCount} more (${filteredDests.length} total)`}
                                      </span>
                                    </>
                                  )}
                                </button>
                              </div>
                            ) : null}
                          </div>
                        </Card>
                      );
                    })}
                  </div>
                </div>
              )}
            </Tabs.Content>
          ) : null}

          {/* View 1: État & Couverture */}
          {canCoverageRead || canSummaryRead ? (
            <Tabs.Content value="coverage" className="scroll-mt-20 sm:scroll-mt-24">
              {tabLoading && !coverageLoadedAt && !summary ? (
                <TableSkeleton rows={3} />
              ) : activeTabError && !coverageLoadedAt && !summary ? null : (
                <>
                  {renderTabStaleNotice(coverageLoadedAt)}
                  <EgressCoveragePanel
                    coverage={coverage}
                    summary={summary}
                    canCoverage={canCoverageRead}
                    canSummary={canSummaryRead}
                  />
                </>
              )}
            </Tabs.Content>
          ) : null}

          {/* View 3: Demandes en attente */}
          {canAttemptsRead ? (
            <Tabs.Content value="pending" className="scroll-mt-20 sm:scroll-mt-24">
              {tabLoading && !attemptsByTab.pending.loadedAt ? (
                <TableSkeleton rows={3} />
              ) : activeTabError && !attemptsByTab.pending.loadedAt ? null : (
                <>
                  {renderTabStaleNotice(attemptsByTab.pending.loadedAt)}
                  <EgressAttemptsPanel
                    mode="pending"
                    attempts={attemptsByTab.pending.items}
                    hasMore={attemptsByTab.pending.hasMore}
                    loadingMore={loadingMoreAttempts || loading || tabLoading}
                    canApprove={canApproveEgress}
                    dismissedPendingIds={EMPTY_PENDING_SET}
                    busyAttemptIds={keepDeniedBusyIds}
                    attemptErrors={keepDeniedErrors}
                    search={pendingSearch}
                    onSearchChange={setPendingSearch}
                    onLoadMore={() => void handleLoadMoreAttempts("pending")}
                    onApproveAttempt={handleApproveAttempt}
                    onKeepDenied={handleKeepDenied}
                    onInspectAttempt={(item) => openInspectDetail({ kind: "attempt", item })}
                  />
                </>
              )}
            </Tabs.Content>
          ) : null}

          {/* View 4: Autorisations temporaires */}
          {canGrantsRead ? (
            <Tabs.Content value="grants" className="scroll-mt-20 sm:scroll-mt-24">
              {tabLoading && !grantsLoadedAt ? (
                <TableSkeleton rows={3} />
              ) : activeTabError && !grantsLoadedAt ? null : (
                <>
                  {renderTabStaleNotice(grantsLoadedAt)}
                  <EgressGrantsPanel
                    mode="grants"
                    grants={grants}
                    canApprove={canApproveEgress}
                    canRevoke={canRevokeEgress}
                    statusFilter={effectiveTabGrantStatus}
                    onStatusFilterChange={handleGrantsStatusChange}
                    serverLimit={GRANTS_PAGE_LIMIT}
                    loadedAt={grantsLoadedAt}
                    refreshing={tabLoading}
                    onRefresh={() => void loadTab("grants", effectiveTabGrantStatus)}
                    onOpenWizard={() =>
                      openWizardModal({
                        selector: "tenant",
                        destinations: [],
                        ttlHours: 4,
                        intent: "temporary_grant",
                      })
                    }
                    onRevokeGrant={handleRevokeGrant}
                    onInspectGrant={(item) => openInspectDetail({ kind: "grant", item })}
                  />
                </>
              )}
            </Tabs.Content>
          ) : null}

          {/* View 5: Révocations */}
          {canGrantsRead || canRevokeEgress ? (
            <Tabs.Content value="revocations" className="scroll-mt-20 sm:scroll-mt-24">
              {!canGrantsRead ? (
                <Card
                  data-testid="egress-revocations-read-unavailable"
                  className="p-5 text-sm text-[var(--ink-secondary)] space-y-1.5"
                >
                  <p className="font-semibold text-[var(--ink)]">
                    {locale === "fr"
                      ? "Consultation de l’inventaire des autorisations indisponible"
                      : "Grant inventory consultation unavailable"}
                  </p>
                  <p>
                    {locale === "fr"
                      ? "Votre contexte autorise la révocation, mais ne dispose pas du droit de lecture des autorisations pour afficher la liste des règles actives ou en cours de révocation."
                      : "Your context permits revocation, but lacks grants read permission to list active or revoking authorizations."}
                  </p>
                </Card>
              ) : tabLoading && !grantsLoadedAt ? (
                <TableSkeleton rows={3} />
              ) : activeTabError && !grantsLoadedAt ? null : (
                <>
                  {renderTabStaleNotice(grantsLoadedAt)}
                  <EgressGrantsPanel
                    mode="revocations"
                    grants={grants}
                    canApprove={canApproveEgress}
                    canRevoke={canRevokeEgress}
                    statusFilter={effectiveTabGrantStatus}
                    onStatusFilterChange={handleGrantsStatusChange}
                    serverLimit={GRANTS_PAGE_LIMIT}
                    loadedAt={grantsLoadedAt}
                    refreshing={tabLoading}
                    onRefresh={() => void loadTab("revocations", effectiveTabGrantStatus)}
                    onOpenWizard={() =>
                      openWizardModal({
                        selector: "tenant",
                        destinations: [],
                        ttlHours: 4,
                        intent: "temporary_grant",
                      })
                    }
                    onRevokeGrant={handleRevokeGrant}
                    onInspectGrant={(item) => openInspectDetail({ kind: "grant", item })}
                  />
                </>
              )}
            </Tabs.Content>
          ) : null}

          {/* View 6: Journal des décisions & connexions corrélées */}
          {canAttemptsRead ? (
            <Tabs.Content value="attempts" className="scroll-mt-20 sm:scroll-mt-24">
              {tabLoading && !attemptsByTab.attempts.loadedAt ? (
                <TableSkeleton rows={4} />
              ) : activeTabError && !attemptsByTab.attempts.loadedAt ? null : (
                <>
                  {renderTabStaleNotice(attemptsByTab.attempts.loadedAt)}
                  <EgressAttemptsPanel
                    mode="journal"
                    attempts={attemptsByTab.attempts.items}
                    hasMore={attemptsByTab.attempts.hasMore}
                    loadingMore={loadingMoreAttempts || loading || tabLoading}
                    canApprove={canApproveEgress}
                    dismissedPendingIds={EMPTY_PENDING_SET}
                    search={journalSearch}
                    onSearchChange={setJournalSearch}
                    outcomeFilter={journalOutcome}
                    onOutcomeFilterChange={setJournalOutcome}
                    connFilter={journalConn}
                    onConnFilterChange={setJournalConn}
                    onLoadMore={() => void handleLoadMoreAttempts("attempts")}
                    onApproveAttempt={handleApproveAttempt}
                    onKeepDenied={handleKeepDenied}
                    onInspectAttempt={(item) => openInspectDetail({ kind: "attempt", item })}
                  />
                </>
              )}
            </Tabs.Content>
          ) : null}

          {/* View 7: Tentatives refusées & blocages */}
          {canAttemptsRead ? (
            <Tabs.Content value="denied" className="scroll-mt-20 sm:scroll-mt-24">
              {tabLoading && !attemptsByTab.denied.loadedAt ? (
                <TableSkeleton rows={3} />
              ) : activeTabError && !attemptsByTab.denied.loadedAt ? null : (
                <>
                  {renderTabStaleNotice(attemptsByTab.denied.loadedAt)}
                  <EgressAttemptsPanel
                    mode="denied"
                    attempts={attemptsByTab.denied.items}
                    hasMore={attemptsByTab.denied.hasMore}
                    loadingMore={loadingMoreAttempts || loading || tabLoading}
                    canApprove={canApproveEgress}
                    dismissedPendingIds={EMPTY_PENDING_SET}
                    search={deniedSearch}
                    onSearchChange={setDeniedSearch}
                    onLoadMore={() => void handleLoadMoreAttempts("denied")}
                    onApproveAttempt={handleApproveAttempt}
                    onKeepDenied={handleKeepDenied}
                    onInspectAttempt={(item) => openInspectDetail({ kind: "attempt", item })}
                  />
                </>
              )}
            </Tabs.Content>
          ) : null}
        </Tabs.Root>
      ) : null}

      {/* Structured Inspection Drawer for Policies, Grants & Attempts */}
      <InspectionDrawer
        open={drawerProps !== null}
        onClose={closeInspectDetail}
        title={drawerProps?.title ?? t("egressTitle")}
        subtitle={drawerProps?.subtitle}
        dataTestId="egress-inspection-drawer"
        summary={
          drawerProps?.summary ?? {
            who: "",
            what: "",
            decisionLabel: "",
            decisionTone: "neutral",
            reason: "",
          }
        }
        timeline={drawerProps?.timeline}
        techEntries={drawerProps?.techEntries ?? []}
        rawJson={drawerProps?.rawJson}
      />

      <ConfirmDialog
        open={revokeTarget !== null}
        onClose={() => {
          revokeDialogSeqRef.current += 1;
          reloadingRevokeDestinationsRef.current = false;
          setReloadingRevokeDestinations(false);
          setRevokeError(null);
          setRevokeUncertain(false);
          setRevokeTarget(null);
        }}
        onConfirm={() => void handleRevoke()}
        loading={mutating}
        confirmDisabled={reloadingRevokeDestinations}
        dataTestId="egress-revoke-dialog"
        title={t("confirmRevokeTitle")}
        body={revokeDialogBody}
        confirmLabel={
          revokeTarget?.refreshedInspection
            ? locale === "fr"
              ? `Confirmer la révocation (${formatRevision(revokeTarget.refreshedInspection.revision, "fr")})`
              : `Confirm revocation (${formatRevision(revokeTarget.refreshedInspection.revision, "en")})`
            : t("revokePolicy")
        }
        confirmVariant="danger"
      >
        {revokeTarget ? (
          <div className="space-y-3">
            <dl
              data-testid="egress-revoke-target-summary"
              className="rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] p-3 text-xs space-y-1.5"
            >
              <div className="flex items-start justify-between gap-2">
                <dt className="text-[var(--ink-secondary)]">{t("scope")}</dt>
                <dd className="font-semibold text-[var(--ink)] text-right break-words">
                  {revokeTarget.label} (
                  {revokeTarget.scopeKind === "tenant"
                    ? locale === "fr"
                      ? "Organisation"
                      : "Organization"
                    : "Session"}
                  )
                </dd>
              </div>
              <div className="flex items-start justify-between gap-2">
                <dt className="text-[var(--ink-secondary)]">{t("revisionLabel")}</dt>
                <dd className="font-semibold text-[var(--ink)] tabular-nums">
                  {revokeEffectiveRev !== null
                    ? formatRevision(revokeEffectiveRev, locale)
                    : locale === "fr"
                      ? "Vérifiée au contrôle"
                      : "Verified on control plane"}
                </dd>
              </div>
              <div className="flex items-start justify-between gap-2">
                <dt className="text-[var(--ink-secondary)]">
                  {locale === "fr" ? "Destinations visées" : "Affected destinations"}
                </dt>
                <dd className="text-[var(--ink)] text-right break-all">
                  {revokeTarget.destinationsSummary}
                </dd>
              </div>
            </dl>

            {revokeTarget.refreshedInspection ? (
              <div
                role="alert"
                data-testid="egress-revoke-revision-changed"
                className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)] space-y-2"
              >
                <p>
                  {locale === "fr"
                    ? `La règle a changé entre l’affichage (${revokeTarget.displayedRevision ? formatRevision(revokeTarget.displayedRevision, "fr") : "version antérieure"}) et la vérification serveur (${formatRevision(revokeTarget.refreshedInspection.revision, "fr")}). Relisez la cible mise à jour puis confirmez à nouveau pour révoquer cette nouvelle révision.`
                    : `The rule changed between display (${revokeTarget.displayedRevision ? formatRevision(revokeTarget.displayedRevision, "en") : "previous version"}) and server verification (${formatRevision(revokeTarget.refreshedInspection.revision, "en")}). Review the updated target and confirm again to revoke this new revision.`}
                </p>
                {revokeTarget.refreshedDestinationsState === "unavailable" ? (
                  <div
                    data-testid="egress-revoke-destinations-unavailable"
                    className="space-y-2 border-t border-[var(--amber-border)] pt-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {locale === "fr"
                          ? "Les destinations effectives de cette nouvelle révision n’ont pas pu être relues."
                          : "Effective destinations for this new revision could not be reloaded."}
                      </span>
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={reloadingRevokeDestinations}
                        disabled={mutating || reloadingRevokeDestinations}
                        data-testid="egress-revoke-reload-destinations-btn"
                        onClick={() => void handleReloadRevokeDestinations()}
                      >
                        {locale === "fr" ? "Recharger les destinations" : "Reload destinations"}
                      </Button>
                    </div>
                    {revokeTarget.lastReloadFailedAt ? (
                      <p
                        role="status"
                        aria-live="polite"
                        data-testid="egress-revoke-reload-failed-status"
                        className="text-[11px] font-medium text-[var(--amber-ink)]"
                      >
                        {locale === "fr"
                          ? `Nouvelle tentative de relecture (${revokeTarget.reloadAttemptCount ?? 1}) : les destinations de ${formatRevision(revokeTarget.refreshedInspection.revision, "fr")} n’ont toujours pas été retrouvées (`
                          : `Reload retry (${revokeTarget.reloadAttemptCount ?? 1}): destinations for ${formatRevision(revokeTarget.refreshedInspection.revision, "en")} could still not be retrieved (`}
                        <RelativeTime iso={revokeTarget.lastReloadFailedAt} />
                        {")."}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {revokeUncertain ? (
              <div
                role="status"
                data-testid="egress-revoke-uncertain-notice"
                className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
              >
                {locale === "fr"
                  ? "Le résultat de la tentative précédente est incertain (la demande a peut-être été enregistrée). Une nouvelle tentative sur cette cible et révision exactes réutilisera la même référence d’opération de façon idempotente."
                  : "The previous attempt outcome is uncertain (the request may have been recorded). Retrying this exact target and revision safely reuses the same idempotent operation reference."}
              </div>
            ) : null}

            {revokeError ? (
              <div
                role="alert"
                data-testid="egress-revoke-error"
                className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)]"
              >
                {revokeError}
              </div>
            ) : null}
          </div>
        ) : null}
      </ConfirmDialog>

      <EgressPolicyWizardModal
        open={wizardOpen}
        onClose={closeWizardModal}
        onSaveDraftOnClose={(draft) => setSavedWizardDraft(draft)}
        onDiscardDraft={() => setSavedWizardDraft(null)}
        hasSavedDraft={Boolean(savedWizardDraft)}
        editingSavedDraft={wizardDraftOrigin === "resumed"}
        api={api}
        capabilities={capabilities}
        existingPolicies={items}
        availableSessions={sessions}
        sessionsStatus={sessionsStatus}
        sessionsHasMore={sessionsHasMore}
        sessionsLoadingMore={sessionsLoadingMore}
        sessionsError={sessionsError}
        sessionsLoadedAt={sessionsLoadedAt}
        onLoadMoreSessions={() => void handleLoadMoreSessions()}
        onRetrySessions={() => void loadSessions()}
        initialDraft={wizardDraft}
        onCommitted={reloadAll}
        onRefreshPolicies={loadCore}
      />
    </div>
  );
}
