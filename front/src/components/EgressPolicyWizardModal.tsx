import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bot,
  CheckCircle2,
  Cpu,
  FileUp,
  Globe,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  TestTube2,
  Trash2,
  X,
} from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanApiError, HumanSuperseded } from "../human-api.ts";
import type {
  CatalogDestinationV1,
  HumanCapabilitiesV1,
  PolicyExplanationResultV1,
  PolicySimulationResultV1,
  SecurityPresetV1,
} from "../capabilities-model.ts";
import type {
  EgressPolicyDestinationInputV1,
  EgressPolicyInspectionV1,
  EgressPolicyItem,
  EgressPolicySelectorV1,
} from "../guard-telemetry-model.ts";
import {
  formatCount,
  formatRevision,
  humanHostCategoryLabel,
  humanSimulationLayerLabel,
} from "../human-display.ts";
import {
  parseAndValidateBulkDestinations,
  validateEgressPortInput,
  validateEgressTargetInput,
} from "../egress-input-validation.ts";
import { translateControlError, formatControlErrorForLocale } from "../human-messages.ts";
import { useI18n } from "../i18n/index.tsx";
import { NativeDialog } from "../ui/Dialog.tsx";
import { Combobox, type ComboboxOption } from "../ui/Combobox.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { useToast } from "../ui/Toast.tsx";
import { cn } from "../ui/cn.ts";
import type { EgressSessionsSourceStatus } from "./egress/EgressSimulatorCard.tsx";
import { formatEgressTtlBadgeLabel, resolveEgressPresets } from "./egress/egress-ui-helpers.ts";
import { pickLocalizedValue, translateMessage } from "../i18n/locales/index.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_DRAFT_DESTINATIONS = 128;
const STANDARD_TTL_HOURS: readonly number[] = [1, 4, 24, 168];

function formatTtlOptionLabel(hours: number, locale: "fr" | "en"): string {
  if (hours === 1) return translateMessage(locale, "EgressPolicyWizardModal.temporary_1_hour_c83199");
  if (hours === 168) return translateMessage(locale, "EgressPolicyWizardModal.temporary_7_days_625f9b");
  return translateMessage(locale, "EgressPolicyWizardModal.temporary_hours_6fb8fa", { v0: hours });
}

function splitRejectedEntry(entry: string): { target: string; reason: string } {
  const idx = entry.indexOf(" (");
  if (idx > 0 && entry.endsWith(")")) {
    return { target: entry.slice(0, idx).trim(), reason: entry.slice(idx + 2, -1).trim() };
  }
  return { target: entry.trim(), reason: "" };
}

function serializeDraftSnapshot(
  selector: "tenant" | "session",
  sessionId: string,
  ttlHours: number,
  destinations: readonly CatalogDestinationV1[],
  bulkText = "",
): string {
  return JSON.stringify({
    selector,
    sessionId: selector === "session" ? sessionId.trim().toLowerCase() : "",
    ttlHours,
    destinations: destinations.map((d) => `${d.host.trim().toLowerCase()}:${d.port}:${d.protocol}`),
    bulkText,
  });
}

function serializeInitialDraftKey(draft: EgressWizardInitialDraft | null | undefined): string {
  if (!draft) return "null";
  return JSON.stringify({
    selector: draft.selector,
    sessionId: draft.sessionId?.trim().toLowerCase() ?? "",
    ttlHours: draft.ttlHours > 0 ? draft.ttlHours : 24,
    intent: draft.intent ?? "policy_rule",
    presetId: draft.presetId ?? null,
    destinations: draft.destinations.map((d) => `${d.host.trim().toLowerCase()}:${d.port}:${d.protocol}`),
    bulkText: draft.bulkText ?? "",
  });
}

function headSignature(head: EgressPolicyInspectionV1["head"]): string {
  if (head.presence === "absent") return "absent";
  return `present:${head.revision}:${head.epoch}:${head.state}`;
}

function describeHead(head: EgressPolicyInspectionV1["head"], locale: "fr" | "en"): string {
  if (head.presence === "absent") {
    return translateMessage(locale, "EgressPolicyWizardModal.no_active_rule_fe84a9");
  }
  const stateTxt =
    head.state === "revoke_requested"
      ? translateMessage(locale, "EgressPolicyWizardModal.revoking_30e622")
      : translateMessage(locale, "EgressPolicyWizardModal.active_fd2fea");
  return `${formatRevision(head.revision, locale)} (${stateTxt})`;
}

function writeWizardStepUrlParam(step: 1 | 2 | 3 | null): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (step !== null) params.set("wstep", String(step));
    else params.delete("wstep");
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

/** Parses newline/comma host lists (`host`, `host:port`, URLs) or JSON exports. */
// Bulk destination parser lives in `../egress-input-validation.ts` (`AUD-P5-AIGUARD-023`, `AUI-1774`).

export interface EgressWizardInitialDraft {
  selector: "tenant" | "session";
  sessionId?: string;
  destinations: CatalogDestinationV1[];
  ttlHours: number;
  intent?: "policy_rule" | "temporary_grant";
  presetId?: string | null;
  bulkText?: string;
}

type HostFieldErrorState =
  | { kind: "target"; raw: string }
  | { kind: "max_capacity" }
  | { kind: "duplicate"; host: string; port: number }
  | null;

interface PresetUndoSnapshot {
  kind: "preset" | "clear_all";
  presetLabel: string;
  replacedCount: number;
  destinations: CatalogDestinationV1[];
  ttlHours: number;
  ttlLocallyModified: boolean;
  selectedPresetId: string | null;
  draftFilter: string;
}

interface BulkImportIssue {
  target: string;
  reason: string;
}

export function EgressPolicyWizardModal({
  open,
  onClose,
  onSaveDraftOnClose,
  onDiscardDraft,
  hasSavedDraft = false,
  editingSavedDraft = false,
  api,
  capabilities,
  existingPolicies,
  availableSessions,
  sessionsStatus = "ready",
  sessionsHasMore = false,
  sessionsLoadingMore = false,
  sessionsError = null,
  sessionsLoadedAt = null,
  onLoadMoreSessions,
  onRetrySessions,
  initialDraft,
  onCommitted,
  onRefreshPolicies,
}: {
  open: boolean;
  onClose: () => void;
  onSaveDraftOnClose?: (draft: EgressWizardInitialDraft) => void;
  onDiscardDraft?: () => void;
  hasSavedDraft?: boolean;
  editingSavedDraft?: boolean;
  api: HumanApiClient;
  capabilities: HumanCapabilitiesV1 | null;
  existingPolicies: EgressPolicyItem[];
  availableSessions: { id: string; label: string }[];
  sessionsStatus?: EgressSessionsSourceStatus;
  sessionsHasMore?: boolean;
  sessionsLoadingMore?: boolean;
  sessionsError?: string | null;
  sessionsLoadedAt?: string | null;
  onLoadMoreSessions?: () => void;
  onRetrySessions?: () => void;
  initialDraft?: EgressWizardInitialDraft | null;
  onCommitted: () => Promise<void> | void;
  onRefreshPolicies?: () => Promise<void> | void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();

  const presets = useMemo(() => resolveEgressPresets(capabilities), [capabilities]);
  const knownHosts = useMemo(() => capabilities?.catalog.known_hosts ?? [], [capabilities]);

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [wizardIntent, setWizardIntent] = useState<"policy_rule" | "temporary_grant">("policy_rule");
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [targetScope, setTargetScope] = useState<"tenant" | "session">("tenant");
  const [sessionId, setSessionId] = useState("");
  const [destinations, setDestinations] = useState<CatalogDestinationV1[]>([]);
  const [hostPick, setHostPick] = useState("");
  const [portPick, setPortPick] = useState("443");
  const [ttlHours, setTtlHours] = useState<number>(24);
  const [ttlLocallyModified, setTtlLocallyModified] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkText, setBulkText] = useState("");
  const [bulkPendingIssues, setBulkPendingIssues] = useState<BulkImportIssue[]>([]);
  const [draftFilter, setDraftFilter] = useState("");
  const [presetUndo, setPresetUndo] = useState<PresetUndoSnapshot | null>(null);
  const [discardPromptOpen, setDiscardPromptOpen] = useState(false);

  const [simulating, setSimulating] = useState(false);
  const [simulation, setSimulation] = useState<PolicySimulationResultV1 | null>(null);
  const [simulatedDraftVersion, setSimulatedDraftVersion] = useState<number | null>(null);
  const [simError, setSimError] = useState<string | null>(null);

  const [explaining, setExplaining] = useState(false);
  const [explanation, setExplanation] = useState<PolicyExplanationResultV1 | null>(null);
  const [explainError, setExplainError] = useState<string | null>(null);

  const [inspectingStep3, setInspectingStep3] = useState(false);
  const [step3Inspection, setStep3Inspection] = useState<EgressPolicyInspectionV1 | null>(null);
  const [revisionDriftNotice, setRevisionDriftNotice] = useState<string | null>(null);

  const [committing, setCommitting] = useState(false);
  // UX-17 / AUI-1784: Field-scoped errors + inline modal error inside <dialog> (zero toast.error).
  const [modalError, setModalError] = useState<string | null>(null);
  const [sessionFieldError, setSessionFieldError] = useState<string | null>(null);
  const [hostFieldErrorState, setHostFieldErrorState] = useState<HostFieldErrorState>(null);
  const [portFieldErrorRaw, setPortFieldErrorRaw] = useState<string | null>(null);

  const hostFieldError = useMemo(() => {
    if (!hostFieldErrorState) return null;
    if (hostFieldErrorState.kind === "max_capacity") {
      return translateMessage(locale, "EgressPolicyWizardModal.maximum_capacity_reached_a_d_f5c002", {
        v0: MAX_DRAFT_DESTINATIONS,
      });
    }
    if (hostFieldErrorState.kind === "duplicate") {
      return translateMessage(locale, "EgressPolicyWizardModal.destination_is_already_in_th_415f2f", {
        v0: hostFieldErrorState.host,
        v1: hostFieldErrorState.port,
      });
    }
    const check = validateEgressTargetInput(hostFieldErrorState.raw, locale);
    return check.valid ? null : check.message;
  }, [hostFieldErrorState, locale]);

  const portFieldError = useMemo(() => {
    if (portFieldErrorRaw === null) return null;
    const check = validateEgressPortInput(portFieldErrorRaw, locale);
    return check.valid ? null : check.message;
  }, [portFieldErrorRaw, locale]);

  const openEpochRef = useRef(0);
  const draftVersionRef = useRef(0);
  const simRequestSeqRef = useRef(0);
  const explainRequestSeqRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);
  const initialSnapshotRef = useRef<string>("");
  const prevOpenRef = useRef(false);
  const appliedInitialDraftRef = useRef<EgressWizardInitialDraft | null | undefined>(undefined);

  const sessionFieldRef = useRef<HTMLDivElement>(null);
  const hostFieldRef = useRef<HTMLDivElement>(null);
  const portInputRef = useRef<HTMLInputElement>(null);
  const bulkToggleRef = useRef<HTMLDivElement>(null);

  const simulatingRef = useRef(false);
  const explainingRef = useRef(false);
  const inspectingRef = useRef(false);
  const committingRef = useRef(false);

  const bumpDraftVersion = () => {
    draftVersionRef.current += 1;
    setSimulation(null);
    setSimulatedDraftVersion(null);
    setStep3Inspection(null);
    setRevisionDriftNotice(null);
    setExplanation(null);
    setExplainError(null);
  };

  useEffect(() => {
    if (!open) {
      prevOpenRef.current = false;
      appliedInitialDraftRef.current = undefined;
      openEpochRef.current += 1;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      simulatingRef.current = false;
      explainingRef.current = false;
      inspectingRef.current = false;
      // AUI-4416: Always reset committing guards on every open/close cycle so reopening
      // during a slow parent refresh can never inherit a locked wizard.
      committingRef.current = false;
      setSimulating(false);
      setExplaining(false);
      setInspectingStep3(false);
      setCommitting(false);
      setDiscardPromptOpen(false);
      writeWizardStepUrlParam(null);
      return;
    }

    const isOpeningTransition = !prevOpenRef.current;
    prevOpenRef.current = true;

    // AUI-5158: Only initialize local wizard state on an open transition (`!prevOpen && open`)
    // or when `initialDraft` changes to a genuinely distinct explicit non-null draft (never wipe
    // local edits or a loaded proposal when a parent re-renders or clears `initialDraft` to null/empty).
    if (!isOpeningTransition) {
      if (initialDraft == null) return;
      const prevApplied = appliedInitialDraftRef.current;
      if (
        prevApplied &&
        prevApplied.destinations.length > 0 &&
        initialDraft.destinations.length === 0
      ) {
        return;
      }
      if (serializeInitialDraftKey(initialDraft) === serializeInitialDraftKey(prevApplied)) {
        return;
      }
    }

    appliedInitialDraftRef.current = initialDraft ?? null;
    openEpochRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    simulatingRef.current = false;
    explainingRef.current = false;
    inspectingRef.current = false;
    committingRef.current = false;
    setSimulating(false);
    setExplaining(false);
    setInspectingStep3(false);
    setCommitting(false);
    setDiscardPromptOpen(false);

    draftVersionRef.current += 1;
    setStep(1);
    setSimulation(null);
    setSimulatedDraftVersion(null);
    setSimError(null);
    setExplanation(null);
    setExplainError(null);
    setStep3Inspection(null);
    setRevisionDriftNotice(null);
    setModalError(null);
    setSessionFieldError(null);
    setHostFieldErrorState(null);
    setPortFieldErrorRaw(null);
    setHostPick("");
    setPortPick("443");
    setBulkPendingIssues([]);
    setDraftFilter("");
    setPresetUndo(null);
    setTtlLocallyModified(false);
    if (initialDraft) {
      const nextTtl = initialDraft.ttlHours > 0 ? initialDraft.ttlHours : 24;
      const nextSid = initialDraft.sessionId ?? "";
      const nextDests = initialDraft.destinations.map((d) => ({ ...d }));
      const nextBulkText = initialDraft.bulkText ?? "";
      setWizardIntent(initialDraft.intent ?? "policy_rule");
      setSelectedPresetId(initialDraft.presetId ?? null);
      setTargetScope(initialDraft.selector);
      setSessionId(nextSid);
      setDestinations(nextDests);
      setTtlHours(nextTtl);
      setBulkText(nextBulkText);
      setBulkOpen(nextBulkText.trim().length > 0);
      initialSnapshotRef.current = serializeDraftSnapshot(initialDraft.selector, nextSid, nextTtl, nextDests, nextBulkText);
    } else {
      setWizardIntent("policy_rule");
      setSelectedPresetId(null);
      setTargetScope("tenant");
      setSessionId("");
      setDestinations([]);
      setTtlHours(24);
      setBulkText("");
      setBulkOpen(false);
      initialSnapshotRef.current = serializeDraftSnapshot("tenant", "", 24, [], "");
    }
  }, [initialDraft, open]);

  useEffect(() => {
    if (open) writeWizardStepUrlParam(step);
  }, [open, step]);

  useEffect(() => {
    return () => {
      openEpochRef.current += 1;
      activeAbortRef.current?.abort();
    };
  }, []);

  const currentSnapshot = useMemo(
    () => serializeDraftSnapshot(targetScope, sessionId, ttlHours, destinations, bulkText),
    [bulkText, destinations, sessionId, targetScope, ttlHours],
  );
  const isDirty =
    open &&
    (currentSnapshot !== initialSnapshotRef.current ||
      bulkText.trim().length > 0 ||
      hostPick.trim().length > 0 ||
      step > 1);

  const isBusy = simulating || committing || explaining || inspectingStep3;
  // AUI-4417 / AUI-5183: Lock controls while any async operation OR the inline discard/exit prompt is active.
  const controlsLocked = isBusy || discardPromptOpen;
  // AUI-5182: True when a separate retained draft A exists in memory while the user is editing a distinct draft B.
  const hasDistinctSavedDraft = hasSavedDraft && !editingSavedDraft;

  const ttlOptions = useMemo(() => {
    const vals = new Set<number>(STANDARD_TTL_HOURS);
    if (Number.isInteger(ttlHours) && ttlHours > 0) vals.add(ttlHours);
    return Array.from(vals).sort((a, b) => a - b);
  }, [ttlHours]);

  const hostOptions = useMemo<ComboboxOption[]>(
    () =>
      knownHosts.map((h) => ({
        value: h.host,
        label: h.host,
        hint: `${pickLocalizedValue(locale, { fr: h.label_fr, en: h.label_en })} · :${h.port}`,
        badge: humanHostCategoryLabel(h.category, locale),
        keywords: `${h.host} ${h.category} ${h.port}`,
      })),
    [knownHosts, locale],
  );

function compactSessionRef(id: string): string {
  const clean = id.trim();
  if (clean.length <= 12) return clean;
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`;
}

// AUI-1772: Never attribute unverified "active" runtime status to registry-listed sessions.
  const sessionOptions = useMemo<ComboboxOption[]>(() => {
    const labelCounts = new Map<string, number>();
    for (const s of availableSessions) {
      labelCounts.set(s.label, (labelCounts.get(s.label) ?? 0) + 1);
    }
    return availableSessions.map((s) => {
      const shortRef = compactSessionRef(s.id);
      const isHomonym = (labelCounts.get(s.label) ?? 0) > 1;
      return {
        value: s.id,
        label: isHomonym
          ? t("EgressPolicyWizardModal.ref_7eb74a", { v0: s.label, v1: shortRef })
          : s.label,
        hint:
          t("EgressPolicyWizardModal.registry_session_ref_cd8c32", { v0: shortRef }),
        keywords: `${s.label} ${s.id}`,
      };
    });
  }, [availableSessions, locale]);

  const clearStep1Errors = () => {
    setModalError(null);
    setSessionFieldError(null);
    setHostFieldErrorState(null);
    setPortFieldErrorRaw(null);
    setSimError(null);
  };

  const applyPreset = (preset: SecurityPresetV1) => {
    if (controlsLocked) return;
    const presetDests = preset.destinations.map((d) => ({ ...d }));
    const nextTtl = preset.ttl_hours > 0 ? preset.ttl_hours : ttlHours;
    const hasCustomDraft =
      (destinations.length > 0 || ttlLocallyModified) &&
      (selectedPresetId === null || selectedPresetId !== preset.id);
    if (hasCustomDraft) {
      setPresetUndo({
        kind: "preset",
        presetLabel: pickLocalizedValue(locale, { fr: preset.label_fr, en: preset.label_en }),
        replacedCount: destinations.length,
        destinations: destinations.map((d) => ({ ...d })),
        ttlHours,
        ttlLocallyModified,
        selectedPresetId,
        draftFilter,
      });
    } else {
      setPresetUndo(null);
    }
    setSelectedPresetId(preset.id);
    setDestinations(presetDests);
    setTtlHours(nextTtl);
    setTtlLocallyModified(false);
    setDraftFilter("");
    clearStep1Errors();
    bumpDraftVersion();
  };

  const undoPresetReplacement = () => {
    if (controlsLocked || !presetUndo) return;
    setDestinations(presetUndo.destinations.map((d) => ({ ...d })));
    setTtlHours(presetUndo.ttlHours);
    setTtlLocallyModified(presetUndo.ttlLocallyModified);
    setSelectedPresetId(presetUndo.selectedPresetId);
    setDraftFilter(presetUndo.draftFilter);
    setPresetUndo(null);
    clearStep1Errors();
    bumpDraftVersion();
  };

  const focusHostControl = () => {
    const target = hostFieldRef.current?.querySelector<HTMLElement>('[role="combobox"], button.ag-combobox-trigger');
    target?.focus();
  };

  const focusSessionControl = () => {
    const target = sessionFieldRef.current?.querySelector<HTMLElement>('[role="combobox"], button.ag-combobox-trigger');
    target?.focus();
  };

  const addDestination = () => {
    if (controlsLocked) return;
    setModalError(null);
    const hostCheck = validateEgressTargetInput(hostPick, locale);
    const portCheck = validateEgressPortInput(portPick, locale);
    if (!hostCheck.valid) {
      setHostFieldErrorState({ kind: "target", raw: hostPick });
      setPortFieldErrorRaw(portCheck.valid ? null : portPick);
      focusHostControl();
      return;
    }
    setHostFieldErrorState(null);
    if (!portCheck.valid) {
      setPortFieldErrorRaw(portPick);
      portInputRef.current?.focus();
      return;
    }
    setPortFieldErrorRaw(null);

    if (destinations.length >= MAX_DRAFT_DESTINATIONS) {
      setHostFieldErrorState({ kind: "max_capacity" });
      focusHostControl();
      return;
    }

    const duplicate = destinations.some(
      (d) => d.host.toLowerCase() === hostCheck.normalized.toLowerCase() && d.port === portCheck.port,
    );
    if (duplicate) {
      setHostFieldErrorState({ kind: "duplicate", host: hostCheck.normalized, port: portCheck.port });
      focusHostControl();
      return;
    }

    const portNum = portCheck.port;
    const protocol: CatalogDestinationV1["protocol"] = portNum === 80 ? "http" : portNum === 443 ? "https" : "tcp";
    setDestinations((prev) => [...prev, { host: hostCheck.normalized, port: portNum, protocol }]);
    setHostPick("");
    setSelectedPresetId(null);
    setPresetUndo(null);
    setSimError(null);
    bumpDraftVersion();
  };

  const removeDestinationAt = (index: number) => {
    if (controlsLocked) return;
    setDestinations((prev) => {
      const next = prev.filter((_, idx) => idx !== index);
      if (next.length === 0) setDraftFilter("");
      return next;
    });
    setSelectedPresetId(null);
    setPresetUndo(null);
    clearStep1Errors();
    bumpDraftVersion();
  };

  const applyBulkImport = () => {
    if (controlsLocked) return;
    setHostFieldErrorState(null);
    setPortFieldErrorRaw(null);
    // AUI-1774: Validate both hosts (anti-SSRF) and explicit ports (never silently coerce invalid ports to 443).
    const { valid: validated, rejected } = parseAndValidateBulkDestinations(bulkText, locale);
    if (validated.length === 0 && rejected.length === 0) {
      setModalError(
        t("EgressPolicyWizardModal.no_valid_destination_detecte_293132"),
      );
      return;
    }
    const existingKeys = new Set(destinations.map((d) => `${d.host.toLowerCase()}:${d.port}`));
    const fresh: CatalogDestinationV1[] = [];
    for (const d of validated) {
      const k = `${d.host}:${d.port}`;
      if (!existingKeys.has(k)) {
        existingKeys.add(k);
        fresh.push(d);
      }
    }
    if (fresh.length === 0) {
      if (rejected.length > 0) {
        setBulkPendingIssues(rejected.map(splitRejectedEntry));
        setModalError(
          t("EgressPolicyWizardModal.msg_6d6afd", { v0: formatCount(rejected.length, locale, { fr: ["destination refusée", "destinations refusées"], en: ["destination rejected", "destinations rejected"] }), v1: rejected.slice(0, 3).join(" · ") }),
        );
      } else {
        setBulkPendingIssues([]);
        setModalError(null);
        toast.info(
          t("EgressPolicyWizardModal.all_pasted_destinations_are_3242be"),
        );
      }
      return;
    }

    // AUI-1773: Enforce the 128-destination contract ceiling before simulation.
    const remainingSlots = Math.max(0, MAX_DRAFT_DESTINATIONS - destinations.length);
    if (remainingSlots === 0) {
      setModalError(
        t("EgressPolicyWizardModal.maximum_capacity_reached_des_a75367", { v0: MAX_DRAFT_DESTINATIONS, v1: formatCount(fresh.length, locale, { fr: ["entrée non ajoutée", "entrées non ajoutées"], en: ["entry not added", "entries not added"] }), v2: fresh.slice(0, 3).map((d) => `${d.host}:${d.port}`).join(", ") }),
      );
      return;
    }
    const accepted = fresh.slice(0, remainingSlots);
    const overflow = fresh.slice(remainingSlots);

    setDestinations((prev) => [...prev, ...accepted]);
    // AUI-4420: Preserve every rejected/overflow line in `bulkText` and expose full editable issue list.
    const rejectedIssues: BulkImportIssue[] = rejected.map(splitRejectedEntry);
    const overflowIssues: BulkImportIssue[] = overflow.map((d) => ({
      target: `${d.host}:${d.port}`,
      reason:
        t("EgressPolicyWizardModal.beyond_the_destination_cap_61c1ce", { v0: MAX_DRAFT_DESTINATIONS }),
    }));
    const allPendingIssues = [...rejectedIssues, ...overflowIssues];
    setBulkPendingIssues(allPendingIssues);
    if (allPendingIssues.length > 0) {
      setBulkText(allPendingIssues.map((item) => item.target).join("\n"));
    } else {
      setBulkText("");
    }
    setBulkOpen(false);
    bulkToggleRef.current?.querySelector<HTMLElement>("button")?.focus();
    setSelectedPresetId(null);
    setPresetUndo(null);
    setSimError(null);
    bumpDraftVersion();

    const issues: string[] = [];
    if (rejected.length > 0) {
      issues.push(
        t("EgressPolicyWizardModal.rejectedJoin", {
          v0: formatCount(rejected.length, locale, {
            fr: ["ignorée (invalide/interdite)", "ignorées (invalides/interdites)"],
            en: ["skipped (invalid/blocked)", "skipped (invalid/blocked)"],
          }),
          v1: rejected.slice(0, 2).join(" · "),
        }),
      );
    }
    if (overflow.length > 0) {
      issues.push(
        t("EgressPolicyWizardModal.overflowJoin", {
          v0: formatCount(overflow.length, locale, {
            fr: ["écartée au-delà du plafond de 128", "écartées au-delà du plafond de 128"],
            en: ["omitted beyond 128 cap", "omitted beyond 128 cap"],
          }),
          v1: overflow.slice(0, 2).map((d) => `${d.host}:${d.port}`).join(", "),
        }),
      );
    }

    if (issues.length > 0) {
      setModalError(
        t("EgressPolicyWizardModal.msg_1a3ae6", { v0: formatCount(accepted.length, locale, { fr: ["ajoutée", "ajoutées"], en: ["added", "added"] }), v1: issues.join(" · ") }),
      );
    } else {
      setModalError(null);
      toast.success(
        t("EgressPolicyWizardModal.to_draft_f6dd4e", { v0: formatCount(accepted.length, locale, { fr: ["destination ajoutée", "destinations ajoutées"], en: ["destination added", "destinations added"] }) }),
      );
    }
  };

  const filteredDraftDestinations = useMemo(() => {
    const q = draftFilter.trim().toLowerCase();
    return destinations
      .map((dest, idx) => ({ dest, idx }))
      .filter(({ dest }) => !q || `${dest.host}:${dest.port} ${dest.protocol}`.toLowerCase().includes(q));
  }, [destinations, draftFilter]);

  const showDraftFilterBar = destinations.length > 6 || draftFilter.trim().length > 0;

  const runSimulation = async () => {
    if (simulating || simulatingRef.current || committing || discardPromptOpen) return;
    // AUI-1783: Clear stale Step 1 destination errors before validating/simulating.
    setModalError(null);
    setHostFieldErrorState(null);
    setPortFieldErrorRaw(null);

    if (targetScope === "session" && (!UUID_RE.test(sessionId.trim()) || sessionId.trim() === NIL_UUID)) {
      const msg =
        t("EgressPolicyWizardModal.select_a_valid_target_sessio_5b7804");
      setSessionFieldError(msg);
      focusSessionControl();
      return;
    }
    setSessionFieldError(null);

    if (destinations.length > MAX_DRAFT_DESTINATIONS) {
      setModalError(
        t("EgressPolicyWizardModal.the_draft_has_destinations_e_b1e86a", { v0: destinations.length, v1: MAX_DRAFT_DESTINATIONS }),
      );
      return;
    }

    simulatingRef.current = true;
    const epoch = openEpochRef.current;
    const capturedDraftVersion = draftVersionRef.current;
    const seq = ++simRequestSeqRef.current;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    setSimulating(true);
    setSimulation(null);
    setSimulatedDraftVersion(null);
    setStep3Inspection(null);
    setRevisionDriftNotice(null);
    setSimError(null);
    setExplanation(null);
    setExplainError(null);
    try {
      const res = await api.simulatePolicy(
        {
          kind: "egress_policy_preview",
          selector: targetScope,
          session_id: targetScope === "session" ? sessionId.trim() : null,
          ttl_hours: ttlHours,
          destinations,
        },
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        epoch !== openEpochRef.current ||
        capturedDraftVersion !== draftVersionRef.current ||
        seq !== simRequestSeqRef.current
      ) {
        return;
      }
      setSimulation(res);
      setSimulatedDraftVersion(capturedDraftVersion);
      setStep(2);
    } catch (err) {
      if (
        controller.signal.aborted ||
        epoch !== openEpochRef.current ||
        capturedDraftVersion !== draftVersionRef.current ||
        seq !== simRequestSeqRef.current ||
        err instanceof HumanSuperseded
      ) {
        return;
      }
      setSimulation(null);
      setSimulatedDraftVersion(null);
      if (err instanceof HumanApiError && err.code === "secret_rejected") {
        setSimError(
          t("EgressPolicyWizardModal.sensitive_secret_detected_an_e3debd"),
        );
      } else {
        setSimError(formatControlErrorForLocale(err, locale, t("unavailable")));
      }
      setStep(2);
    } finally {
      if (epoch === openEpochRef.current && seq === simRequestSeqRef.current) {
        simulatingRef.current = false;
        setSimulating(false);
      }
    }
  };

  const runOptInAiExplain = async () => {
    if (
      explaining ||
      explainingRef.current ||
      simulating ||
      simulatingRef.current ||
      committing ||
      committingRef.current ||
      inspectingStep3 ||
      inspectingRef.current ||
      discardPromptOpen
    ) {
      return;
    }
    explainingRef.current = true;
    const epoch = openEpochRef.current;
    const capturedDraftVersion = draftVersionRef.current;
    const seq = ++explainRequestSeqRef.current;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    // AUI-1781: Immediately clear prior proposal so a failed retry can never leave an old proposal clickable.
    setExplaining(true);
    setExplanation(null);
    setExplainError(null);
    try {
      const res = await api.explainPolicy(
        {
          locale,
          mode: "egress_policy",
          error_code: simulation?.conflicts[0]?.code ?? simulation?.reason_code,
          error_message:
            simError ??
            (simulation ? (pickLocalizedValue(locale, { fr: simulation.summary_fr, en: simulation.summary_en })) : undefined),
          selector: targetScope,
          session_id: targetScope === "session" && UUID_RE.test(sessionId.trim()) ? sessionId.trim() : null,
          destinations,
          ttl_hours: ttlHours,
        },
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        epoch !== openEpochRef.current ||
        capturedDraftVersion !== draftVersionRef.current ||
        seq !== explainRequestSeqRef.current
      ) {
        return;
      }
      setExplanation(res);
    } catch (err) {
      if (
        controller.signal.aborted ||
        epoch !== openEpochRef.current ||
        capturedDraftVersion !== draftVersionRef.current ||
        seq !== explainRequestSeqRef.current ||
        err instanceof HumanSuperseded
      ) {
        return;
      }
      setExplanation(null);
      setExplainError(formatControlErrorForLocale(err, locale, t("unavailable")));
    } finally {
      if (epoch === openEpochRef.current && seq === explainRequestSeqRef.current) {
        explainingRef.current = false;
        setExplaining(false);
      }
    }
  };

  const applyAiProposal = async () => {
    if (
      !explanation ||
      !explanation.server_validation.valid ||
      simulating ||
      simulatingRef.current ||
      committing ||
      committingRef.current ||
      explaining ||
      explainingRef.current ||
      inspectingStep3 ||
      inspectingRef.current ||
      discardPromptOpen
    ) {
      return;
    }
    const nextDests = explanation.proposed_destinations.map((d) => ({ ...d }));
    const nextTtl = explanation.proposed_patch?.recommended_ttl_hours ?? ttlHours;

    // AUI-1767: Immediately invalidate previous simulation result before running re-validation!
    draftVersionRef.current += 1;
    const capturedDraftVersion = draftVersionRef.current;
    const epoch = openEpochRef.current;
    const seq = ++simRequestSeqRef.current;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    simulatingRef.current = true;
    setDestinations(nextDests);
    setTtlHours(nextTtl);
    setSelectedPresetId(null);
    setPresetUndo(null);
    setSimulation(null);
    setSimulatedDraftVersion(null);
    setStep3Inspection(null);
    setRevisionDriftNotice(null);
    setExplanation(null);
    setExplainError(null);
    setSimError(null);
    setSimulating(true);
    toast.info(
      t("EgressPolicyWizardModal.proposal_applied_to_draft_re_1f3d01"),
    );
    try {
      const res = await api.simulatePolicy(
        {
          kind: "egress_policy_preview",
          selector: targetScope,
          session_id: targetScope === "session" ? sessionId.trim() : null,
          ttl_hours: nextTtl,
          destinations: nextDests,
        },
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        epoch !== openEpochRef.current ||
        capturedDraftVersion !== draftVersionRef.current ||
        seq !== simRequestSeqRef.current
      ) {
        return;
      }
      setSimulation(res);
      setSimulatedDraftVersion(capturedDraftVersion);
    } catch (err) {
      if (
        controller.signal.aborted ||
        epoch !== openEpochRef.current ||
        capturedDraftVersion !== draftVersionRef.current ||
        seq !== simRequestSeqRef.current ||
        err instanceof HumanSuperseded
      ) {
        return;
      }
      setSimulation(null);
      setSimulatedDraftVersion(null);
      setSimError(formatControlErrorForLocale(err, locale, t("unavailable")));
    } finally {
      if (epoch === openEpochRef.current && seq === simRequestSeqRef.current) {
        simulatingRef.current = false;
        setSimulating(false);
      }
    }
  };

  // Compute current active or revoking policy from parent cache for Step 1 banner & Step 3 diff
  const currentActivePolicy = useMemo(
    () =>
      existingPolicies.find((p) =>
        targetScope === "tenant"
          ? p.session_id === "tenant" && p.status === "active"
          : p.session_id === sessionId.trim() && p.status === "active",
      ) ?? null,
    [existingPolicies, sessionId, targetScope],
  );

  const currentRevokingPolicy = useMemo(
    () =>
      existingPolicies.find((p) =>
        targetScope === "tenant"
          ? p.session_id === "tenant" && p.status === "revoke_requested"
          : p.session_id === sessionId.trim() && p.status === "revoke_requested",
      ) ?? null,
    [existingPolicies, sessionId, targetScope],
  );

  const effectiveDestinations = simulation?.normalized_destinations ?? destinations;

  const diffPreview = useMemo(() => {
    const oldKeys = new Set(
      (currentActivePolicy?.destinations ?? []).map((d) => `${d.host.toLowerCase()}:${d.port}`),
    );
    const newKeys = new Set(effectiveDestinations.map((d) => `${d.host.toLowerCase()}:${d.port}`));
    const added = effectiveDestinations.filter((d) => !oldKeys.has(`${d.host.toLowerCase()}:${d.port}`));
    const kept = effectiveDestinations.filter((d) => oldKeys.has(`${d.host.toLowerCase()}:${d.port}`));
    const removed = (currentActivePolicy?.destinations ?? []).filter(
      (d) => !newKeys.has(`${d.host.toLowerCase()}:${d.port}`),
    );
    return { added, kept, removed };
  }, [currentActivePolicy, effectiveDestinations]);

  // AUI-1769: Inspect live server policy revision BEFORE showing Step 3 so preview & commit share the exact same revision.
  const enterStep3 = async () => {
    if (
      inspectingRef.current ||
      inspectingStep3 ||
      simulating ||
      simulatingRef.current ||
      explaining ||
      explainingRef.current ||
      committing ||
      committingRef.current ||
      discardPromptOpen ||
      simulation === null ||
      simulatedDraftVersion !== draftVersionRef.current
    ) {
      return;
    }
    const selector: EgressPolicySelectorV1 =
      targetScope === "tenant" ? { kind: "tenant" } : { kind: "session", session_id: sessionId.trim() };

    inspectingRef.current = true;
    const epoch = openEpochRef.current;
    const capturedDraftVersion = draftVersionRef.current;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    setInspectingStep3(true);
    setModalError(null);
    setRevisionDriftNotice(null);
    try {
      const inspection = await api.inspectEgressPolicy(selector, controller.signal);
      if (
        controller.signal.aborted ||
        epoch !== openEpochRef.current ||
        capturedDraftVersion !== draftVersionRef.current
      ) {
        return;
      }
      setStep3Inspection(inspection);
      setStep(3);
    } catch (err) {
      if (controller.signal.aborted || epoch !== openEpochRef.current || err instanceof HumanSuperseded) return;
      setModalError(formatControlErrorForLocale(err, locale, t("unavailable")));
    } finally {
      if (epoch === openEpochRef.current) {
        inspectingRef.current = false;
        setInspectingStep3(false);
      }
    }
  };

  const step3HasActivePolicy = step3Inspection
    ? step3Inspection.head.presence === "present" && step3Inspection.head.state === "active"
    : currentActivePolicy !== null;

  // AUI-4418: Distinguish `revoke_requested` (in-progress revocation) from `absent` (default-deny active).
  const step3RevokeInProgress = step3Inspection
    ? step3Inspection.head.presence === "present" && step3Inspection.head.state === "revoke_requested"
    : currentActivePolicy === null && currentRevokingPolicy !== null;

  const operationKind: "create" | "replace" | "revoke" | "noop" | "revoking_pending" =
    effectiveDestinations.length === 0
      ? step3HasActivePolicy
        ? "revoke"
        : step3RevokeInProgress
          ? "revoking_pending"
          : "noop"
      : step3HasActivePolicy || step3RevokeInProgress
        ? "replace"
        : "create";

  const serverPreviewRevision =
    step3Inspection?.head.presence === "present" ? step3Inspection.head.revision : null;
  const cachedActiveRevision =
    currentActivePolicy !== null ? Number(currentActivePolicy.revision) : null;
  const previewCacheRevisionMismatch = Boolean(
    step3Inspection && serverPreviewRevision !== cachedActiveRevision,
  );

  // AUI-1768: Resolve explicit session display label + distinct reference for Step 3 confirmation.
  const selectedSessionDisplay = useMemo(() => {
    if (targetScope !== "session") return null;
    const sid = sessionId.trim();
    const shortRef = compactSessionRef(sid);
    const matched = availableSessions.find((s) => s.id === sid);
    if (matched) {
      return t("EgressPolicyWizardModal.ref_411cc6", { v0: matched.label, v1: shortRef });
    }
    return t("EgressPolicyWizardModal.manually_entered_session_ref_fdcbc9", { v0: shortRef });
  }, [availableSessions, locale, sessionId, targetScope]);

  const handleCommit = async () => {
    if (committingRef.current || committing || discardPromptOpen) return;
    if (simulatedDraftVersion !== draftVersionRef.current) {
      setModalError(
        t("EgressPolicyWizardModal.the_draft_changed_after_simu_b992a3"),
      );
      return;
    }
    committingRef.current = true;
    const epoch = openEpochRef.current;
    const selector: EgressPolicySelectorV1 =
      targetScope === "tenant" ? { kind: "tenant" } : { kind: "session", session_id: sessionId.trim() };

    setCommitting(true);
    setModalError(null);
    setRevisionDriftNotice(null);
    try {
      const inspection = await api.inspectEgressPolicy(selector);
      if (epoch !== openEpochRef.current) return;

      // AUI-1769: Refuse silent commit if live head revision/epoch/state changed since Step 3 preview!
      if (step3Inspection && headSignature(inspection.head) !== headSignature(step3Inspection.head)) {
        const beforeDesc = describeHead(step3Inspection.head, locale);
        const afterDesc = describeHead(inspection.head, locale);
        setStep3Inspection(inspection);
        setRevisionDriftNotice(
          t("EgressPolicyWizardModal.the_target_policy_changed_be_3b1890", { v0: beforeDesc, v1: afterDesc }),
        );
        if (onRefreshPolicies) {
          void Promise.resolve(onRefreshPolicies()).catch(() => {});
        }
        return;
      }

      // Strict / 0 destinations -> revoke existing active policy, report pending revocation, or confirm default-deny no-op
      if (effectiveDestinations.length === 0) {
        if (inspection.head.presence === "present" && inspection.head.state === "active") {
          const receipt = await api.revokeEgressPolicy({
            operation_id: crypto.randomUUID(),
            expected_scope: inspection.scope,
            selector,
            expected_revision: inspection.head.revision,
            expected_epoch: inspection.head.epoch,
          });
          if (epoch !== openEpochRef.current) return;
          // AUI-1771: Report exact receipt state (`revoke_requested` vs terminal) honestly.
          if (receipt.state === "revoke_requested") {
            toast.success(
              t("EgressPolicyWizardModal.revocation_request_recorded_00f6d4"),
            );
          } else {
            toast.success(
              t("EgressPolicyWizardModal.strict_preset_applied_revoca_1ffbb3"),
            );
          }
        } else if (inspection.head.presence === "present" && inspection.head.state === "revoke_requested") {
          // AUI-4418: Never claim default-deny is already active when revocation is still in progress.
          toast.info(
            t("EgressPolicyWizardModal.a_revocation_is_already_bein_fda2cb"),
          );
        } else {
          toast.info(
            t("EgressPolicyWizardModal.default_deny_is_already_acti_b92bf2"),
          );
        }
        // AUI-4416: Release commit tracking BEFORE closing & firing asynchronous parent refresh.
        committingRef.current = false;
        setCommitting(false);
        if (!hasDistinctSavedDraft) onDiscardDraft?.();
        onClose();
        void Promise.resolve(onCommitted()).catch(() => {});
        return;
      }

      let tenantCeiling: { revision: number; epoch: number; digest: string } | null = null;
      if (selector.kind === "session") {
        if (inspection.tenant_ceiling.status !== "active") {
          setModalError(
            t("EgressPolicyWizardModal.configure_an_active_organiza_b18da8"),
          );
          return;
        }
        tenantCeiling = {
          revision: inspection.tenant_ceiling.revision,
          epoch: inspection.tenant_ceiling.epoch,
          digest: inspection.tenant_ceiling.digest,
        };
      }

      const uniqueMap = new Map<string, EgressPolicyDestinationInputV1>();
      for (const d of effectiveDestinations) {
        const cleanHost = d.host.trim().toLowerCase();
        uniqueMap.set(`${cleanHost}:${d.port}`, {
          name: cleanHost,
          port: d.port,
          transport: "connect_tcp_opaque",
        });
      }
      const wireDestinations = Array.from(uniqueMap.values());
      const nowMs = Date.now();
      const ttlMs = Math.max(1, ttlHours) * 3_600_000;
      const expectedRevision = inspection.head.presence === "present" ? inspection.head.revision : 0;
      const expectedEpoch = inspection.head.presence === "present" ? inspection.head.epoch : 0;

      await api.replaceEgressPolicy({
        operation_id: crypto.randomUUID(),
        expected_scope: inspection.scope,
        selector,
        expected_revision: expectedRevision,
        expected_epoch: expectedEpoch,
        policy: {
          not_before_ms: nowMs,
          expires_at_ms: nowMs + ttlMs,
          destinations: wireDestinations,
          max_destinations: Math.max(16, wireDestinations.length),
          max_resolution_ips: 8,
        },
        tenant_ceiling: tenantCeiling,
      });
      if (epoch !== openEpochRef.current) return;

      toast.success(
        operationKind === "replace"
          ? t("EgressPolicyWizardModal.network_access_rule_replaced_40fd27")
          : t("EgressPolicyWizardModal.network_access_rule_created_30d09f"),
      );
      // AUI-4416: Release commit tracking BEFORE closing & firing asynchronous parent refresh.
      committingRef.current = false;
      setCommitting(false);
      if (!hasDistinctSavedDraft) onDiscardDraft?.();
      onClose();
      void Promise.resolve(onCommitted()).catch(() => {});
    } catch (err) {
      if (epoch !== openEpochRef.current) return;
      setModalError(formatControlErrorForLocale(err, locale, t("unavailable")));
    } finally {
      if (epoch === openEpochRef.current) {
        committingRef.current = false;
        setCommitting(false);
      }
    }
  };

  // M321 LEV-12: 1-screen fast mode (validates via live server simulation + revision inspect,
  // drops to Step 2 on any conflict/error, or commits cleanly in one action when valid).
  const runQuickFastApply = async () => {
    if (
      simulating ||
      simulatingRef.current ||
      committing ||
      committingRef.current ||
      inspectingStep3 ||
      inspectingRef.current ||
      discardPromptOpen ||
      destinations.length === 0
    ) {
      return;
    }
    setModalError(null);
    setHostFieldErrorState(null);
    setPortFieldErrorRaw(null);
    if (targetScope === "session" && (!UUID_RE.test(sessionId.trim()) || sessionId.trim() === NIL_UUID)) {
      const msg = t("EgressPolicyWizardModal.select_a_valid_target_sessio_5b7804");
      setSessionFieldError(msg);
      focusSessionControl();
      return;
    }
    setSessionFieldError(null);
    if (destinations.length > MAX_DRAFT_DESTINATIONS) {
      setModalError(
        t("EgressPolicyWizardModal.the_draft_has_destinations_e_b1e86a", {
          v0: destinations.length,
          v1: MAX_DRAFT_DESTINATIONS,
        }),
      );
      return;
    }

    simulatingRef.current = true;
    committingRef.current = true;
    const epoch = openEpochRef.current;
    const capturedDraftVersion = draftVersionRef.current;
    const seq = ++simRequestSeqRef.current;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    setSimulating(true);
    setCommitting(true);
    setSimError(null);
    setRevisionDriftNotice(null);
    try {
      const simRes = await api.simulatePolicy(
        {
          kind: "egress_policy_preview",
          selector: targetScope,
          session_id: targetScope === "session" ? sessionId.trim() : null,
          ttl_hours: ttlHours,
          destinations,
        },
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        epoch !== openEpochRef.current ||
        capturedDraftVersion !== draftVersionRef.current ||
        seq !== simRequestSeqRef.current
      ) {
        return;
      }
      setSimulation(simRes);
      setSimulatedDraftVersion(capturedDraftVersion);
      const simHasErrors = !simRes.valid || simRes.conflicts.some((c) => c.severity === "error");
      if (simHasErrors) {
        setStep(2);
        return;
      }
      const selector: EgressPolicySelectorV1 =
        targetScope === "tenant" ? { kind: "tenant" } : { kind: "session", session_id: sessionId.trim() };
      const inspection = await api.inspectEgressPolicy(selector, controller.signal);
      if (controller.signal.aborted || epoch !== openEpochRef.current) return;
      setStep3Inspection(inspection);

      let tenantCeiling: { revision: number; epoch: number; digest: string } | null = null;
      if (selector.kind === "session") {
        if (inspection.tenant_ceiling.status !== "active") {
          setModalError(t("EgressPolicyWizardModal.configure_an_active_organiza_b18da8"));
          setStep(3);
          return;
        }
        tenantCeiling = {
          revision: inspection.tenant_ceiling.revision,
          epoch: inspection.tenant_ceiling.epoch,
          digest: inspection.tenant_ceiling.digest,
        };
      }

      const normalized = simRes.normalized_destinations ?? destinations;
      const uniqueMap = new Map<string, EgressPolicyDestinationInputV1>();
      for (const d of normalized) {
        const cleanHost = d.host.trim().toLowerCase();
        uniqueMap.set(`${cleanHost}:${d.port}`, {
          name: cleanHost,
          port: d.port,
          transport: "connect_tcp_opaque",
        });
      }
      const wireDestinations = Array.from(uniqueMap.values());
      const nowMs = Date.now();
      const ttlMs = Math.max(1, ttlHours) * 3_600_000;
      const expectedRevision = inspection.head.presence === "present" ? inspection.head.revision : 0;
      const expectedEpoch = inspection.head.presence === "present" ? inspection.head.epoch : 0;

      await api.replaceEgressPolicy({
        operation_id: crypto.randomUUID(),
        expected_scope: inspection.scope,
        selector,
        expected_revision: expectedRevision,
        expected_epoch: expectedEpoch,
        policy: {
          not_before_ms: nowMs,
          expires_at_ms: nowMs + ttlMs,
          destinations: wireDestinations,
          max_destinations: Math.max(16, wireDestinations.length),
          max_resolution_ips: 8,
        },
        tenant_ceiling: tenantCeiling,
      });
      if (epoch !== openEpochRef.current) return;

      toast.success(
        inspection.head.presence === "present" && inspection.head.state === "active"
          ? t("EgressPolicyWizardModal.network_access_rule_replaced_40fd27")
          : t("EgressPolicyWizardModal.network_access_rule_created_30d09f"),
      );
      simulatingRef.current = false;
      committingRef.current = false;
      setSimulating(false);
      setCommitting(false);
      if (!hasDistinctSavedDraft) onDiscardDraft?.();
      onClose();
      void Promise.resolve(onCommitted()).catch(() => {});
    } catch (err) {
      if (controller.signal.aborted || epoch !== openEpochRef.current || err instanceof HumanSuperseded) return;
      setModalError(formatControlErrorForLocale(err, locale, t("unavailable")));
    } finally {
      if (epoch === openEpochRef.current) {
        simulatingRef.current = false;
        committingRef.current = false;
        setSimulating(false);
        setCommitting(false);
      }
    }
  };

  const hasErrors =
    simError !== null || (simulation !== null && (!simulation.valid || simulation.conflicts.some((c) => c.severity === "error")));
  const simulationFresh = simulation !== null && simulatedDraftVersion === draftVersionRef.current;

  const isReplacingOnScope = Boolean(
    step3Inspection
      ? step3Inspection.head.presence === "present" && step3Inspection.head.state === "active"
      : currentActivePolicy,
  );

  // AUI-1775 / AUI-3606: Distinguish creating vs replacing vs revoking AND temporary authorization vs policy rule intent.
  const modalTitle =
    isReplacingOnScope && destinations.length === 0
      ? t("EgressPolicyWizardModal.revoke_active_network_rule_d689ab")
      : isReplacingOnScope
        ? wizardIntent === "temporary_grant"
          ? t("EgressPolicyWizardModal.replace_active_rule_temporar_2b64f4")
          : t("EgressPolicyWizardModal.replace_active_network_rule_9158b9")
        : wizardIntent === "temporary_grant"
          ? t("EgressPolicyWizardModal.new_temporary_authorization_2c3c8e")
          : t("addRule");

  const modalSubtitle =
    wizardIntent === "temporary_grant"
      ? t("EgressPolicyWizardModal.prepares_a_time_bounded_scop_992e96", { v0: t("defaultDenyBadge") })
      : t("defaultDenyBadge");

  // AUI-1770 / AUI-4418: Explicit confirm button verb & danger styling when revoking.
  const confirmButtonLabel =
    operationKind === "revoke"
      ? t("EgressPolicyWizardModal.revoke_active_rule_fc5395")
      : operationKind === "revoking_pending"
        ? t("EgressPolicyWizardModal.close_revocation_in_progress_f68b3e")
        : operationKind === "noop"
          ? t("EgressPolicyWizardModal.confirm_no_change_fdf2f0")
          : operationKind === "replace"
            ? t("EgressPolicyWizardModal.replace_active_rule_cf2961")
            : t("EgressPolicyWizardModal.create_save_70202d");

  // AUI-1780: Match explain CTA & engine hint to the actually available engine.
  const aiAssistantEnabled = capabilities?.features.ai_assistant_enabled;
  const explainButtonLabel =
    aiAssistantEnabled === true
      ? t("aiExplainCta")
      : aiAssistantEnabled === false
        ? t("EgressPolicyWizardModal.analyze_issue_deterministic_f23da4")
        : t("EgressPolicyWizardModal.analyze_issue_and_propose_a_55d643");
  const explainEngineHint =
    aiAssistantEnabled === true
      ? t("EgressPolicyWizardModal.available_engine_ai_assistan_d3d1dc")
      : aiAssistantEnabled === false
        ? t("EgressPolicyWizardModal.available_engine_offline_det_2974cd")
        : t("EgressPolicyWizardModal.analysis_engine_origin_uncon_819ece");

  const currentDraftForSave = (): EgressWizardInitialDraft => ({
    selector: targetScope,
    sessionId: targetScope === "session" && sessionId.trim() ? sessionId.trim() : undefined,
    destinations: destinations.map((d) => ({ ...d })),
    ttlHours,
    intent: wizardIntent,
    presetId: selectedPresetId,
    bulkText: bulkText.length > 0 ? bulkText : undefined,
  });

  // AUI-1782 / AUI-4417 / AUI-5182:
  // - When editing a distinct draft B while another draft A is retained in memory (`hasDistinctSavedDraft`),
  //   native close (Escape/X/backdrop) on a dirty B MUST NOT silently overwrite A: open the explicit choice prompt.
  // - When resuming A (`editingSavedDraft`) or when no separate draft A exists, native close saves dirty draft cleanly.
  const guardNativeClose = isDirty && hasDistinctSavedDraft;

  const handleDialogClose = () => {
    if (isBusy || committingRef.current || simulatingRef.current || explainingRef.current || inspectingRef.current) return;
    if (isDirty && hasDistinctSavedDraft) {
      setDiscardPromptOpen(true);
      return;
    }
    if (isDirty && onSaveDraftOnClose) {
      onSaveDraftOnClose(currentDraftForSave());
    }
    onClose();
  };

  const handleCancelClick = () => {
    if (isBusy || committingRef.current || simulatingRef.current || explainingRef.current || inspectingRef.current) return;
    if (isDirty) {
      setDiscardPromptOpen(true);
      return;
    }
    onClose();
  };

  const remainingCapacity = Math.max(0, MAX_DRAFT_DESTINATIONS - destinations.length);
  const zeroHostPresets = useMemo(() => presets.filter((p) => p.destinations.length === 0), [presets]);
  const step1FooterScopeLabel =
    targetScope === "tenant"
      ? t("organization")
      : t("EgressPolicyWizardModal.session_f014fa");

  return (
    <NativeDialog
      open={open}
      onClose={handleDialogClose}
      busy={isBusy}
      guardClose={guardNativeClose}
      title={modalTitle}
      subtitle={modalSubtitle}
      className="max-w-2xl"
      dataTestId="egress-wizard-modal"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          {/* AUI-4655: Compact visible summary of scope, duration, and destination count before Simulate on portrait */}
          {step === 1 ? (
            <p
              data-testid="egress-wizard-footer-summary"
              className="text-[11px] font-medium text-[var(--ovpt-text-secondary)] tabular-nums"
            >
              {step1FooterScopeLabel} · {formatEgressTtlBadgeLabel(ttlHours, locale)} ·{" "}
              {formatCount(destinations.length, locale, {
                fr: ["destination", "destinations"],
                en: ["destination", "destinations"],
              })}
            </p>
          ) : (
            <span />
          )}
          <div className="flex flex-wrap items-center justify-end gap-2 ml-auto">
            <Button
              variant="secondary"
              onClick={handleCancelClick}
              disabled={isBusy || discardPromptOpen}
              data-testid="egress-wizard-cancel-btn"
            >
              {t("cancel")}
            </Button>

            {step > 1 ? (
              <Button
                variant="secondary"
                disabled={isBusy || discardPromptOpen}
                onClick={() => {
                  if (
                    discardPromptOpen ||
                    isBusy ||
                    committingRef.current ||
                    simulatingRef.current ||
                    explainingRef.current ||
                    inspectingRef.current
                  ) {
                    return;
                  }
                  setModalError(null);
                  setRevisionDriftNotice(null);
                  setStep((s) => (s === 3 ? 2 : 1));
                }}
                data-testid="egress-wizard-back-btn"
              >
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t("back")}</span>
              </Button>
            ) : null}

            {step === 1 ? (
              <>
                {destinations.length > 0 ? (
                  <Button
                    variant="secondary"
                    loading={committing}
                    disabled={discardPromptOpen || isBusy}
                    onClick={() => void runQuickFastApply()}
                    data-testid="m321-egress-wizard-fast-apply"
                    title={t("m321.quick.egressFastMode")}
                  >
                    <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t("m321.quick.egressFastSubmit")}</span>
                  </Button>
                ) : null}
                <Button
                  variant="primary"
                  loading={simulating && !committing}
                  disabled={discardPromptOpen || isBusy}
                  onClick={() => void runSimulation()}
                  data-testid="egress-wizard-simulate-btn"
                >
                  <TestTube2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("simulateRuleBtn")}</span>
                </Button>
              </>
            ) : step === 2 ? (
              <Button
                variant="primary"
                loading={inspectingStep3}
                disabled={hasErrors || isBusy || !simulationFresh || discardPromptOpen}
                onClick={() => void enterStep3()}
                data-testid="egress-wizard-next-btn"
              >
                <span>{t("EgressPolicyWizardModal.preview_confirm_2db872")}</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </Button>
            ) : (
              <Button
                variant={
                  operationKind === "revoke"
                    ? "danger"
                    : operationKind === "noop" || operationKind === "revoking_pending"
                      ? "secondary"
                      : "primary"
                }
                loading={committing}
                disabled={!simulationFresh || discardPromptOpen || committing}
                onClick={() => void handleCommit()}
                data-testid="egress-wizard-confirm-btn"
              >
                {operationKind === "revoke" ? (
                  <ShieldOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{confirmButtonLabel}</span>
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div className="space-y-5">
        {/* AUI-4656: 3-Step Visual Stepper with separated step number badge & label for uniform portrait wrapping */}
        <ol className="grid grid-cols-1 gap-2 sm:grid-cols-3" aria-label={modalTitle}>
          {[
            { num: 1, label: t("EgressPolicyWizardModal.preset_hosts_a8b6bc") },
            { num: 2, label: t("EgressPolicyWizardModal.live_check_3dd12e") },
            { num: 3, label: t("EgressPolicyWizardModal.confirm_64d7f0") },
          ].map((st) => (
            <li
              key={st.num}
              aria-current={step === st.num ? "step" : undefined}
              data-testid={`egress-wizard-stepper-${st.num}`}
              className={cn(
                "flex items-center justify-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium transition-colors",
                step === st.num
                  ? "border-transparent bg-[var(--primary)] text-[var(--primary-ink)] font-semibold"
                  : st.num < step
                    ? "border-[var(--emerald-border)] bg-[var(--emerald-bg)] text-[var(--emerald-ink)]"
                    : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-text-secondary)]",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums",
                  step === st.num
                    ? "bg-[var(--primary-ink)]/15 text-[var(--primary-ink)]"
                    : "bg-[var(--ovpt-surface)] text-current",
                )}
              >
                {st.num}
              </span>
              <span className="leading-tight text-left sm:text-center">{st.label}</span>
            </li>
          ))}
        </ol>

        {discardPromptOpen ? (
          <div
            role="alert"
            data-testid="egress-wizard-discard-confirm"
            className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] p-3.5 text-xs text-[var(--amber-ink)] space-y-2.5"
          >
            <p className="font-semibold">
              {t("EgressPolicyWizardModal.you_have_unsaved_local_draft_b32382")}
            </p>
            {hasDistinctSavedDraft ? (
              <p className="text-[11px]" data-testid="egress-wizard-discard-distinct-notice">
                {t("EgressPolicyWizardModal.keeping_this_draft_will_repl_4f55fe")}
              </p>
            ) : editingSavedDraft && hasSavedDraft ? (
              <p className="text-[11px]" data-testid="egress-wizard-discard-resumed-notice">
                {t("EgressPolicyWizardModal.discarding_this_draft_will_r_1dedd5")}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={isBusy}
                data-testid="egress-wizard-discard-cancel"
                onClick={() => {
                  if (isBusy || committingRef.current || simulatingRef.current || explainingRef.current || inspectingRef.current) return;
                  setDiscardPromptOpen(false);
                }}
              >
                {t("EgressPolicyWizardModal.keep_editing_783bda")}
              </Button>
              {onSaveDraftOnClose ? (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={isBusy}
                  data-testid="egress-wizard-save-draft-close"
                  onClick={() => {
                    if (isBusy || committingRef.current || simulatingRef.current || explainingRef.current || inspectingRef.current) return;
                    setDiscardPromptOpen(false);
                    onSaveDraftOnClose(currentDraftForSave());
                    onClose();
                  }}
                >
                  {hasDistinctSavedDraft
                    ? t("EgressPolicyWizardModal.close_replace_retained_draft_53ae6e")
                    : t("EgressPolicyWizardModal.close_keep_draft_a295b9")}
                </Button>
              ) : null}
              <Button
                variant="danger"
                size="sm"
                disabled={isBusy}
                data-testid="egress-wizard-discard-confirm-btn"
                onClick={() => {
                  if (isBusy || committingRef.current || simulatingRef.current || explainingRef.current || inspectingRef.current) return;
                  setDiscardPromptOpen(false);
                  // AUI-5182: Only clear the retained draft in memory when editing that retained draft (or when none exists).
                  if (!hasDistinctSavedDraft) {
                    onDiscardDraft?.();
                  }
                  onClose();
                }}
              >
                {hasDistinctSavedDraft
                  ? t("EgressPolicyWizardModal.discard_this_draft_keep_prev_eb99ce")
                  : t("EgressPolicyWizardModal.discard_draft_0f669a")}
              </Button>
            </div>
          </div>
        ) : null}

        {modalError ? (
          <div
            role="alert"
            data-testid="egress-wizard-inline-error"
            className="flex items-start gap-2 rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)]"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span className="flex-1">{modalError}</span>
          </div>
        ) : null}

        {/* STEP 1: Presets & Combobox Host Selection */}
        {step === 1 ? (
          <div className="space-y-4" data-testid="egress-wizard-step-1">
            {/* AUI-3606: Explicit scope & resource intent banner */}
            <div
              data-testid="egress-wizard-intent-banner"
              className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2 text-xs text-[var(--ovpt-text-secondary)]"
            >
              {wizardIntent === "temporary_grant"
                ? t("EgressPolicyWizardModal.temporary_authorization_flow_88b491", { v0: step1FooterScopeLabel, v1: formatEgressTtlBadgeLabel(ttlHours, locale) })
                : t("EgressPolicyWizardModal.network_rule_flow_prepares_t_c52ddf", { v0: step1FooterScopeLabel, v1: formatEgressTtlBadgeLabel(ttlHours, locale) })}
            </div>

            {currentActivePolicy ? (
              <div
                data-testid="egress-wizard-existing-policy-notice"
                className="flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {t("EgressPolicyWizardModal.an_active_rule_already_exist_cf6e95", { v0: formatRevision(currentActivePolicy.revision, locale), v1: formatCount(currentActivePolicy.destinations.length, locale, { fr: ["destination", "destinations"], en: ["destination", "destinations"] }) })}
                </span>
              </div>
            ) : currentRevokingPolicy ? (
              <div
                data-testid="egress-wizard-revoking-policy-notice"
                className="flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {t("EgressPolicyWizardModal.a_revocation_is_already_in_p_6b1ae3", { v0: formatRevision(currentRevokingPolicy.revision, locale) })}
                </span>
              </div>
            ) : null}

            {/* Quick 1-click Presets (AUI-4652 / AUI-4654 / AUI-4655 / AUI-4658) */}
            <div className="space-y-2">
              <span className="block text-xs font-semibold text-[var(--ink)]">
                {t("EgressPolicyWizardModal.ready_to_use_presets_044d71")}
              </span>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-2.5">
                {presets.map((preset) => {
                  const active = selectedPresetId === preset.id;
                  const presetTtl = preset.ttl_hours > 0 ? preset.ttl_hours : 24;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={controlsLocked}
                      onClick={() => applyPreset(preset)}
                      data-testid={`egress-preset-${preset.id}`}
                      aria-pressed={active}
                      className={cn(
                        "rounded-xl border p-2.5 sm:p-3 text-left transition-colors cursor-pointer space-y-1.5 disabled:cursor-not-allowed disabled:opacity-60",
                        active
                          ? "border-[var(--ovpt-accent)] bg-[var(--ovpt-accent-subtle)]"
                          : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] hover:border-[var(--ovpt-border-strong)]",
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span className="text-xs font-semibold text-[var(--ink)]">
                          {pickLocalizedValue(locale, { fr: preset.label_fr, en: preset.label_en })}
                        </span>
                      </div>
                      <div className="flex flex-nowrap items-center gap-1 whitespace-nowrap">
                        <Badge
                          tone={preset.destinations.length === 0 ? "neutral" : "emerald"}
                          data-testid={`egress-preset-${preset.id}-hosts`}
                          className="whitespace-nowrap shrink-0"
                        >
                          {formatCount(preset.destinations.length, locale, {
                            fr: ["hôte", "hôtes"],
                            en: ["host", "hosts"],
                          })}
                        </Badge>
                        <Badge
                          tone="indigo"
                          data-testid={`egress-preset-${preset.id}-ttl`}
                          className="whitespace-nowrap shrink-0"
                        >
                          {formatEgressTtlBadgeLabel(presetTtl, locale)}
                        </Badge>
                      </div>
                      <p
                        className={cn(
                          "hidden sm:block text-[11px] leading-snug",
                          active
                            ? "text-[var(--ovpt-text-primary)]"
                            : "text-[var(--ovpt-text-secondary)]",
                        )}
                      >
                        {pickLocalizedValue(locale, { fr: preset.description_fr, en: preset.description_en })}
                      </p>
                    </button>
                  );
                })}
              </div>

              {zeroHostPresets.length >= 2 ? (
                <p
                  data-testid="egress-wizard-zero-host-presets-note"
                  className="text-[11px] text-[var(--ink-secondary)]"
                >
                  {t("EgressPolicyWizardModal.zeroHostNote", {
                    v0: zeroHostPresets
                      .map((p) =>
                        t("EgressPolicyWizardModal.zeroHostItem", {
                          v0: pickLocalizedValue(locale, { fr: p.label_fr, en: p.label_en }),
                          v1: formatEgressTtlBadgeLabel(p.ttl_hours > 0 ? p.ttl_hours : 24, locale),
                        }),
                      )
                      .join(" · "),
                  })}
                </p>
              ) : null}

              {presetUndo ? (
                <div
                  role="status"
                  aria-live="polite"
                  data-testid="egress-wizard-preset-undo-banner"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--indigo-border)] bg-[var(--indigo-bg)] px-3.5 py-2 text-xs text-[var(--indigo-ink)]"
                >
                  <span>
                    {presetUndo.kind === "clear_all"
                      ? t("EgressPolicyWizardModal.draft_cleared_ad0f59", { v0: formatCount(presetUndo.replacedCount, locale, { fr: ["destination retirée", "destinations retirées"], en: ["destination removed", "destinations removed"] }) })
                      : presetUndo.replacedCount === 0
                        ? t("EgressPolicyWizardModal.preset_applied_custom_durati_800547", { v0: presetUndo.presetLabel, v1: formatEgressTtlBadgeLabel(presetUndo.ttlHours, locale) })
                        : t("EgressPolicyWizardModal.presetReplaced", {
                            v0: presetUndo.presetLabel,
                            v1: formatCount(presetUndo.replacedCount, locale, {
                              fr: ["destination précédente remplacée", "destinations précédentes remplacées"],
                              en: ["previous destination replaced", "previous destinations replaced"],
                            }),
                          })}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={controlsLocked}
                    data-testid="egress-wizard-preset-undo-btn"
                    onClick={undoPresetReplacement}
                  >
                    <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {presetUndo.kind === "clear_all"
                        ? t("EgressPolicyWizardModal.undo_clear_f7564d")
                        : t("EgressPolicyWizardModal.undo_change_e4cf6f")}
                    </span>
                  </Button>
                </div>
              ) : null}
            </div>

            {/* Scope + TTL (native Top-Layer-safe selects inside <dialog>) */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1.5">
                <span className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">{t("scope")}</span>
                <select
                  value={targetScope}
                  disabled={controlsLocked}
                  onChange={(e) => {
                    setTargetScope(e.target.value as "tenant" | "session");
                    setSessionFieldError(null);
                    setModalError(null);
                    bumpDraftVersion();
                  }}
                  aria-label={t("scope")}
                  data-testid="egress-wizard-scope-select"
                  className="ovpt-select h-10 w-full rounded-xl border border-[var(--ovpt-control-border)] bg-[var(--ovpt-surface)] px-3 text-sm text-[var(--ovpt-text-primary)] disabled:opacity-60"
                >
                  <option value="tenant">
                    {t("egressSimAllSessions")}
                  </option>
                  <option value="session">
                    {t("EgressPolicyWizardModal.specific_session_e34153")}
                  </option>
                </select>
              </label>

              <label className="space-y-1.5">
                <span className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">{t("expiresAt")}</span>
                <select
                  value={String(ttlHours)}
                  disabled={controlsLocked}
                  onChange={(e) => {
                    setTtlHours(Number(e.target.value));
                    setTtlLocallyModified(true);
                    setSelectedPresetId(null);
                    setPresetUndo(null);
                    bumpDraftVersion();
                  }}
                  aria-label={t("expiresAt")}
                  data-testid="egress-wizard-ttl-select"
                  className="ovpt-select h-10 w-full rounded-xl border border-[var(--ovpt-control-border)] bg-[var(--ovpt-surface)] px-3 text-sm text-[var(--ovpt-text-primary)] disabled:opacity-60"
                >
                  {ttlOptions.map((hours) => (
                    <option key={hours} value={String(hours)}>
                      {formatTtlOptionLabel(hours, locale)}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {targetScope === "session" ? (
              <div
                ref={sessionFieldRef}
                className="space-y-1.5"
              >
                <span className="block text-xs font-semibold text-[var(--ink)]">{t("sessionIdLabel")}</span>
                <Combobox
                  id="egress-wizard-session-combobox"
                  value={sessionId}
                  disabled={controlsLocked}
                  onChange={(val) => {
                    setSessionId(val);
                    setSessionFieldError(null);
                    setModalError(null);
                    bumpDraftVersion();
                  }}
                  options={sessionOptions}
                  allowCustom
                  placeholder={t("EgressPolicyWizardModal.select_a_session_b786c0")}
                  ariaLabel={t("sessionIdLabel")}
                  ariaInvalid={sessionFieldError !== null}
                  ariaErrorMessage={sessionFieldError ? "egress-wizard-session-error" : undefined}
                  dataTestId="egress-wizard-session-combobox"
                />
                {sessionFieldError ? (
                  <p
                    id="egress-wizard-session-error"
                    role="alert"
                    data-testid="egress-wizard-session-error"
                    className="text-xs font-medium text-[var(--rose-ink)]"
                  >
                    {sessionFieldError}
                  </p>
                ) : null}
                {sessionsStatus === "partial" ||
                sessionsStatus === "error" ||
                sessionsStatus === "stale" ||
                sessionsStatus === "unavailable" ? (
                  <div
                    data-testid="egress-wizard-sessions-source-status"
                    className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--ovpt-text-secondary)]"
                  >
                    {sessionsStatus === "partial" ? (
                      <>
                        <span>
                          {t("EgressPolicyWizardModal.partial_list_more_resources_500bd6", { v0: formatCount(availableSessions.length, locale, { fr: ["session chargée", "sessions chargées"], en: ["session loaded", "sessions loaded"] }) })}
                        </span>
                        {sessionsHasMore && onLoadMoreSessions ? (
                          <button
                            type="button"
                            disabled={sessionsLoadingMore || controlsLocked}
                            onClick={onLoadMoreSessions}
                            data-testid="egress-wizard-load-more-sessions"
                            className="font-semibold text-[var(--primary)] underline-offset-2 hover:underline cursor-pointer disabled:opacity-50"
                          >
                            {sessionsLoadingMore
                              ? t("loading")
                              : t("EgressPolicyWizardModal.load_more_sessions_68994f")}
                          </button>
                        ) : null}
                      </>
                    ) : sessionsStatus === "error" ? (
                      <>
                        <span className="text-[var(--rose-ink)]">
                          {t("EgressPolicyWizardModal.unable_to_read_sessions_manu_abd56c", { v0: sessionsError ? ` (${sessionsError})` : "" })}
                        </span>
                        {onRetrySessions ? (
                          <button
                            type="button"
                            disabled={controlsLocked}
                            onClick={onRetrySessions}
                            data-testid="egress-wizard-retry-sessions"
                            className="font-semibold text-[var(--primary)] underline-offset-2 hover:underline cursor-pointer"
                          >
                            {t("retry")}
                          </button>
                        ) : null}
                      </>
                    ) : sessionsStatus === "stale" ? (
                      <>
                        <span className="text-[var(--amber-ink)]">
                          {t("EgressPolicyWizardModal.sessions_list_stale_a58646")}
                          {sessionsLoadedAt ? (
                            <>
                              {" "}
                              (<RelativeTime iso={sessionsLoadedAt} />)
                            </>
                          ) : null}
                          .
                        </span>
                        {onRetrySessions ? (
                          <button
                            type="button"
                            disabled={controlsLocked}
                            onClick={onRetrySessions}
                            data-testid="egress-wizard-retry-sessions"
                            className="font-semibold text-[var(--primary)] underline-offset-2 hover:underline cursor-pointer"
                          >
                            {t("retry")}
                          </button>
                        ) : null}
                      </>
                    ) : (
                      <span>
                        {t("EgressPolicyWizardModal.session_inventory_unavailabl_f26e62")}
                      </span>
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Known Hosts Combobox + Port + Add + Bulk Import */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="block text-xs font-semibold text-[var(--ink)]">
                  {t("EgressPolicyWizardModal.add_an_allowed_destination_1d2153")}
                </span>
                <div ref={bulkToggleRef}>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={controlsLocked}
                    aria-expanded={bulkOpen}
                    aria-controls="egress-wizard-bulk-panel"
                    data-testid="egress-wizard-bulk-toggle"
                    onClick={() => setBulkOpen((v) => !v)}
                  >
                    <FileUp className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("EgressPolicyWizardModal.bulk_json_import_836372")}</span>
                  </Button>
                </div>
              </div>

              {bulkOpen ? (
                <div
                  id="egress-wizard-bulk-panel"
                  className="rounded-xl border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-surface-elevated)] p-3 space-y-2"
                  data-testid="egress-wizard-bulk-panel"
                >
                  <textarea
                    rows={4}
                    value={bulkText}
                    disabled={controlsLocked}
                    onChange={(e) => {
                      const nextText = e.target.value;
                      setBulkText(nextText);
                      // AUI-5184: Invalidate stale rejected/overflow issue reminders as soon as bulkText is edited or cleared.
                      if (bulkPendingIssues.length > 0) {
                        setBulkPendingIssues([]);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        setBulkOpen(false);
                        bulkToggleRef.current?.querySelector<HTMLElement>("button")?.focus();
                      }
                    }}
                    data-testid="egress-wizard-bulk-input"
                    placeholder={
                      t("EgressPolicyWizardModal.paste_one_host_per_line_e_g_49dcc9")
                    }
                    aria-label={t("EgressPolicyWizardModal.bulk_destination_import_c900ae")}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] p-2.5 text-xs font-mono text-[var(--ink)] placeholder:text-[var(--ink-muted)] disabled:opacity-60"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-[var(--ink-secondary)]">
                      {t("EgressPolicyWizardModal.accepted_formats_host_host_p_44c6d8")}
                    </span>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!bulkText.trim() || controlsLocked}
                      data-testid="egress-wizard-bulk-apply"
                      onClick={applyBulkImport}
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("EgressPolicyWizardModal.import_into_draft_d328e6")}</span>
                    </Button>
                  </div>
                </div>
              ) : null}

              {bulkPendingIssues.length > 0 ? (
                <div
                  data-testid="egress-wizard-bulk-issues"
                  className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] p-3 text-xs text-[var(--amber-ink)] space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">
                      {t("EgressPolicyWizardModal.msg_2430b6", { v0: formatCount(bulkPendingIssues.length, locale, { fr: ["entrée conservée à corriger", "entrées conservées à corriger"], en: ["entry kept to fix", "entries kept to fix"] }) })}
                    </span>
                    {!bulkOpen ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={controlsLocked}
                        data-testid="egress-wizard-bulk-reopen-fix"
                        onClick={() => setBulkOpen(true)}
                      >
                        {t("EgressPolicyWizardModal.edit_in_bulk_import_231dda")}
                      </Button>
                    ) : null}
                  </div>
                  <ul className="max-h-32 space-y-1 overflow-y-auto text-[11px]">
                    {bulkPendingIssues.map((issue, idx) => (
                      <li key={`${issue.target}-${idx}`} className="break-all">
                        <span className="font-mono font-semibold">{issue.target}</span>
                        {issue.reason ? ` — ${issue.reason}` : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {/* AUI-4653: Explicit visible labels for both host and port fields in stacked & columnar layouts */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-12 sm:items-start">
                <div
                  ref={hostFieldRef}
                  className="sm:col-span-7 space-y-1"
                >
                  <label
                    htmlFor="egress-wizard-host-combobox"
                    className="block text-[11px] font-semibold text-[var(--ovpt-text-secondary)]"
                  >
                    {t("hostLabel")}
                  </label>
                  <Combobox
                    id="egress-wizard-host-combobox"
                    value={hostPick}
                    disabled={controlsLocked}
                    onChange={(val) => {
                      setHostPick(val);
                      if (hostFieldError) setHostFieldErrorState(null);
                      const matched = knownHosts.find((h) => h.host === val);
                      if (matched) {
                        setPortPick(String(matched.port));
                        if (portFieldError) setPortFieldErrorRaw(null);
                      }
                    }}
                    options={hostOptions}
                    allowCustom
                    placeholder={t("EgressPolicyWizardModal.pick_a_host_e_g_api_github_c_cfa5cc")}
                    ariaLabel={t("hostLabel")}
                    ariaInvalid={hostFieldError !== null}
                    ariaErrorMessage={hostFieldError ? "egress-wizard-host-error" : undefined}
                    dataTestId="egress-wizard-host-combobox"
                  />
                  {hostFieldError ? (
                    <p
                      id="egress-wizard-host-error"
                      role="alert"
                      data-testid="egress-wizard-host-error"
                      className="text-xs font-medium text-[var(--rose-ink)]"
                    >
                      {hostFieldError}
                    </p>
                  ) : null}
                </div>
                <div className="sm:col-span-2 space-y-1">
                  <label
                    htmlFor="egress-wizard-port-input"
                    data-testid="egress-wizard-port-label"
                    className="block text-[11px] font-semibold text-[var(--ovpt-text-secondary)]"
                  >
                    {t("portLabel")}
                  </label>
                  <input
                    id="egress-wizard-port-input"
                    ref={portInputRef}
                    type="text"
                    inputMode="numeric"
                    value={portPick}
                    disabled={controlsLocked}
                    onChange={(e) => {
                      setPortPick(e.target.value);
                      if (portFieldError) setPortFieldErrorRaw(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !controlsLocked) {
                        e.preventDefault();
                        if (hostPick.trim()) {
                          addDestination();
                        } else if (destinations.length > 0) {
                          void runQuickFastApply();
                        }
                      }
                    }}
                    aria-label={t("portLabel")}
                    aria-invalid={portFieldError !== null}
                    aria-describedby={portFieldError ? "egress-wizard-port-error" : undefined}
                    data-testid="egress-wizard-port-input"
                    className="h-10 w-full rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] px-3 text-sm tabular-nums text-[var(--ink)] disabled:opacity-60"
                  />
                  {portFieldError ? (
                    <p
                      id="egress-wizard-port-error"
                      role="alert"
                      data-testid="egress-wizard-port-error"
                      className="text-xs font-medium text-[var(--rose-ink)]"
                    >
                      {portFieldError}
                    </p>
                  ) : null}
                </div>
                <div className="sm:col-span-3 sm:pt-[20px]">
                  <Button
                    variant="secondary"
                    disabled={controlsLocked}
                    className="h-10 w-full"
                    onClick={addDestination}
                    data-testid="egress-wizard-add-dest"
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t("EgressPolicyWizardModal.add_07c7f3")}</span>
                  </Button>
                </div>
              </div>
            </div>

            {/* Selected Destinations List */}
            <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p
                  data-testid="egress-wizard-draft-capacity"
                  className="text-xs font-semibold text-[var(--ink-secondary)] tabular-nums"
                >
                  {t("EgressPolicyWizardModal.draftCount", {
                    v0: destinations.length,
                    v1: MAX_DRAFT_DESTINATIONS,
                    v2: formatCount(remainingCapacity, locale, {
                      fr: ["restante", "restantes"],
                      en: ["remaining", "remaining"],
                    }),
                  })}
                </p>
                {destinations.length > 0 ? (
                  <button
                    type="button"
                    disabled={controlsLocked}
                    data-testid="egress-wizard-clear-all"
                    onClick={() => {
                      if (controlsLocked) return;
                      // AUI-4421: Preserve a full undoable snapshot of ALL destinations (including filtered-out ones).
                      setPresetUndo({
                        kind: "clear_all",
                        presetLabel: "",
                        replacedCount: destinations.length,
                        destinations: destinations.map((d) => ({ ...d })),
                        ttlHours,
                        ttlLocallyModified,
                        selectedPresetId,
                        draftFilter,
                      });
                      setDestinations([]);
                      setDraftFilter("");
                      setSelectedPresetId(null);
                      clearStep1Errors();
                      bumpDraftVersion();
                    }}
                    className="inline-flex min-h-[36px] items-center gap-1 text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--rose-ink)] cursor-pointer disabled:opacity-50"
                  >
                    <Trash2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>{t("EgressPolicyWizardModal.clear_all_6f51db")}</span>
                  </button>
                ) : null}
              </div>

              {showDraftFilterBar ? (
                <div className="flex items-center justify-between gap-2">
                  <div className="relative flex-1">
                    <Search
                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--ink-muted)]"
                      aria-hidden="true"
                    />
                    <input
                      type="search"
                      value={draftFilter}
                      disabled={controlsLocked}
                      onChange={(e) => setDraftFilter(e.target.value)}
                      data-testid="egress-wizard-dest-filter"
                      placeholder={t("EgressPolicyWizardModal.filter_draft_hosts_7b5d42")}
                      aria-label={t("EgressPolicyWizardModal.filter_draft_hosts_815b9a")}
                      className="h-8 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] pl-8 pr-2.5 text-xs text-[var(--ink)] placeholder:text-[var(--ink-muted)] disabled:opacity-60"
                    />
                  </div>
                  <span className="text-[11px] text-[var(--ink-secondary)] tabular-nums">
                    {filteredDraftDestinations.length} / {destinations.length}
                  </span>
                </div>
              ) : null}

              {destinations.length === 0 ? (
                <p className="flex items-center gap-2 text-xs text-[var(--ink-secondary)]">
                  <ShieldOff className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {t("EgressPolicyWizardModal.no_external_destinations_str_135d44")}
                  </span>
                </p>
              ) : filteredDraftDestinations.length === 0 ? (
                <div
                  data-testid="egress-wizard-draft-filter-empty"
                  className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-secondary)]"
                >
                  <span>
                    {t("EgressPolicyWizardModal.none_of_the_draft_destinatio_2165b2", { v0: destinations.length, v1: draftFilter.trim() })}
                  </span>
                  <button
                    type="button"
                    data-testid="egress-wizard-clear-filter-btn"
                    onClick={() => setDraftFilter("")}
                    className="font-semibold text-[var(--primary)] underline-offset-2 hover:underline cursor-pointer"
                  >
                    {t("EgressPolicyWizardModal.clear_filter_01e678")}
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2 max-h-52 overflow-y-auto pr-1">
                  {filteredDraftDestinations.map(({ dest, idx }) => (
                    <span
                      key={`${dest.host}:${dest.port}:${idx}`}
                      className="ag-cv-auto inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] pl-2.5 pr-1 py-0.5 text-xs font-medium text-[var(--ink)]"
                    >
                      <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--emerald-solid)]" aria-hidden="true" />
                      <span className="min-w-0 break-all">
                        {dest.host}:{dest.port}
                      </span>
                      <button
                        type="button"
                        disabled={controlsLocked}
                        onClick={() => removeDestinationAt(idx)}
                        aria-label={`${t("EgressPolicyWizardModal.remove_2b90a2")} ${dest.host}:${dest.port}`}
                        data-testid={`egress-wizard-remove-dest-${idx}`}
                        className="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[28px] sm:min-w-[28px] shrink-0 items-center justify-center rounded-md text-[var(--ovpt-text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ovpt-text-primary)] cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : null}

        {/* STEP 2: Live Simulation & Opt-in Safe AI / Deterministic Explain/Fix */}
        {step === 2 ? (
          <div className="space-y-4" data-testid="egress-wizard-step-2">
            {simulating ? (
              <div
                role="status"
                aria-live="polite"
                data-testid="egress-wizard-simulating-status"
                className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-3 text-xs text-[var(--ovpt-text-secondary)]"
              >
                {t("EgressPolicyWizardModal.validating_rule_against_the_efe159")}
              </div>
            ) : null}

            {simError ? (
              <div
                role="alert"
                data-testid="egress-wizard-sim-error"
                className="flex items-start gap-2.5 rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] p-4 text-xs text-[var(--rose-ink)]"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{simError}</span>
              </div>
            ) : null}

            {simulation && simulationFresh ? (
              <>
                <div
                  data-testid="egress-wizard-sim-summary"
                  className={cn(
                    "rounded-2xl border p-4 space-y-1.5",
                    simulation.valid
                      ? "border-[var(--emerald-border)] bg-[var(--emerald-bg)] text-[var(--emerald-ink)]"
                      : "border-[var(--rose-border)] bg-[var(--rose-bg)] text-[var(--rose-ink)]",
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-sm font-semibold">
                      {simulation.valid ? (
                        <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                      )}
                      <span>
                        {simulation.valid
                          ? t("EgressPolicyWizardModal.rule_valid_ready_to_apply_62de0f")
                          : t("EgressPolicyWizardModal.conflict_or_issue_detected_b_6a24ce")}
                      </span>
                    </span>
                    <Badge data-testid="egress-policy-wizard-badge-dry-run" tone={simulation.valid ? "emerald" : "rose"}>
                      {t("EgressPolicyWizardModal.dry_run_0436f1")}
                    </Badge>
                  </div>
                  <p className="text-xs leading-relaxed">
                    {pickLocalizedValue(locale, { fr: simulation.summary_fr, en: simulation.summary_en })}
                  </p>
                </div>

                {/* Conflicts list */}
                {simulation.conflicts.length > 0 ? (
                  <ul className="space-y-2" data-testid="egress-wizard-conflicts">
                    {simulation.conflicts.map((c, idx) => (
                      <li
                        key={`${c.code}-${idx}`}
                        className={cn(
                          "rounded-xl border px-3.5 py-2.5 text-xs space-y-1",
                          c.severity === "error"
                            ? "border-[var(--rose-border)] bg-[var(--rose-bg)] text-[var(--rose-ink)]"
                            : "border-[var(--amber-border)] bg-[var(--amber-bg)] text-[var(--amber-ink)]",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold">
                            {pickLocalizedValue(locale, { fr: c.message_fr, en: c.message_en })}
                          </span>
                          <Badge data-testid={`egress-policy-wizard-badge-blocking-item-${idx}`} tone={c.severity === "error" ? "rose" : "amber"}>
                            {c.severity === "error"
                              ? t("EgressPolicyWizardModal.blocking_eb0249")
                              : t("EgressPolicyWizardModal.warning_73c143")}
                          </Badge>
                        </div>
                        {c.suggested_fix ? (
                          <p className="text-[11px] font-medium">{c.suggested_fix}</p>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}

                {/* Checks */}
                {simulation.checks.length > 0 ? (
                  <ul className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--surface)]">
                    {simulation.checks.map((chk, idx) => (
                      <li key={`${chk.layer}-${idx}`} className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs">
                        <div>
                          <span className="font-semibold text-[var(--ink)]">
                            {humanSimulationLayerLabel(chk.layer, locale)}
                          </span>
                          <span className="text-[var(--ink-secondary)]">
                            {" "}
                            · {pickLocalizedValue(locale, { fr: chk.message_fr, en: chk.message_en })}
                          </span>
                        </div>
                        <Badge data-testid={`egress-policy-wizard-badge-verdict-deny-single-item-${idx}`} tone={chk.outcome === "pass" ? "emerald" : chk.outcome === "deny" ? "rose" : "amber"}>
                          {chk.outcome === "pass" ? "OK" : chk.outcome === "deny" ? t("verdictDenySingle") : "!"}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : null}

            {/* Opt-in Safe AI / Deterministic Explain & Fix Proposal whenever blocked/conflicts/warnings */}
            {!simulating && (hasErrors || (simulation && simulation.conflicts.length > 0)) ? (
              <div className="rounded-xl border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-surface-elevated)] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <span className="block text-xs font-medium text-[var(--ink)]">
                      {t("EgressPolicyWizardModal.analyze_the_issue_and_prepar_c01aa6")}
                    </span>
                    <span
                      data-testid="egress-wizard-explain-engine-hint"
                      className="block text-[11px] text-[var(--ink-secondary)]"
                    >
                      {explainEngineHint}
                    </span>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={explaining}
                    disabled={simulating || committing || inspectingStep3 || discardPromptOpen}
                    onClick={() => void runOptInAiExplain()}
                    data-testid="egress-wizard-ai-explain-btn"
                  >
                    {aiAssistantEnabled === false ? (
                      <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{explainButtonLabel}</span>
                  </Button>
                </div>

                {explainError ? (
                  <p role="alert" data-testid="egress-wizard-explain-error" className="text-xs text-[var(--rose-ink)]">
                    {explainError}
                  </p>
                ) : null}

                {explanation ? (
                  <div
                    data-testid="egress-wizard-ai-proposal"
                    className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Badge data-testid="egress-policy-wizard-badge-ai-source-assistant" tone={explanation.source === "ai_assistant" ? "indigo" : "neutral"}>
                        {explanation.source === "ai_assistant" ? (
                          <Bot className="h-3 w-3" aria-hidden="true" />
                        ) : (
                          <Cpu className="h-3 w-3" aria-hidden="true" />
                        )}
                        <span>
                          {explanation.source === "ai_assistant"
                            ? `${t("aiSourceAssistant")}${explanation.provider_label ? ` · ${explanation.provider_label}` : ""}`
                            : t("aiSourceDeterministic")}
                        </span>
                      </Badge>
                      <Badge
                        tone={explanation.server_validation.valid ? "emerald" : "rose"}
                        dot
                        data-testid="egress-wizard-ai-validation-badge"
                      >
                        <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                        <span>
                          {explanation.server_validation.valid ? t("aiServerValidated") : t("aiServerInvalid")}
                        </span>
                      </Badge>
                    </div>

                    <p className="text-[var(--ink)] leading-relaxed">
                      {pickLocalizedValue(locale, { fr: explanation.explanation_fr, en: explanation.explanation_en })}
                    </p>

                    {explanation.proposed_patch ? (
                      <div className="rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] p-3 space-y-2">
                        <p className="font-semibold text-[var(--ink)]">
                          {pickLocalizedValue(locale, { fr: explanation.proposed_patch.summary_fr, en: explanation.proposed_patch.summary_en })}
                        </p>
                        {explanation.proposed_patch.remove_hosts.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {explanation.proposed_patch.remove_hosts.map((h, itemIdx) => (
                              <Badge data-testid={`egress-policy-wizard-badge-item-${itemIdx}`} key={h} tone="rose" className="max-w-full whitespace-normal break-all text-left">
                                − {h}
                              </Badge>
                            ))}
                          </div>
                        ) : null}
                        {explanation.proposed_patch.add_destinations.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {explanation.proposed_patch.add_destinations.map((d, itemIdx) => (
                              <Badge data-testid={`egress-policy-wizard-badge-item-2-${itemIdx}`}
                                key={`${d.host}:${d.port}`}
                                tone="emerald"
                                className="max-w-full whitespace-normal break-all text-left"
                              >
                                + {d.host}:{d.port}
                              </Badge>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-3">
                      <span className="text-[11px] text-[var(--ink-secondary)]">{t("aiNoAutoApplyNote")}</span>
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={!explanation.server_validation.valid || isBusy || discardPromptOpen}
                        onClick={() => void applyAiProposal()}
                        data-testid="egress-wizard-apply-ai-btn"
                      >
                        {t("aiApplyProposal")}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* STEP 3: Human Diff Preview & Explicit Confirmation */}
        {step === 3 ? (
          <div className="space-y-4" data-testid="egress-wizard-step-3">
            {revisionDriftNotice ? (
              <div
                role="alert"
                data-testid="egress-wizard-revision-drift"
                className="flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{revisionDriftNotice}</span>
              </div>
            ) : null}

            {previewCacheRevisionMismatch && step3Inspection ? (
              <div
                role="status"
                data-testid="egress-wizard-diff-stale-warning"
                className="flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {step3Inspection.head.presence === "present"
                    ? currentActivePolicy
                      ? t("EgressPolicyWizardModal.notice_the_server_reports_wh_e4f97f", { v0: formatRevision(step3Inspection.head.revision, locale), v1: formatRevision(currentActivePolicy.revision, locale) })
                      : t("EgressPolicyWizardModal.notice_the_server_reports_an_936713", { v0: formatRevision(step3Inspection.head.revision, locale) })
                    : t("EgressPolicyWizardModal.notice_the_server_reports_no_53847d", { v0: formatRevision(currentActivePolicy!.revision, locale) })}
                </span>
              </div>
            ) : null}

            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      data-testid="egress-wizard-step3-target"
                      className="font-semibold text-[var(--ink)] break-words"
                    >
                      {targetScope === "tenant"
                        ? t("egressSimAllSessions")
                        : selectedSessionDisplay}
                    </span>
                    <Badge
                      data-testid="egress-wizard-operation-kind"
                      tone={
                        operationKind === "revoke"
                          ? "rose"
                          : operationKind === "replace" || operationKind === "revoking_pending"
                            ? "amber"
                            : operationKind === "create"
                              ? "emerald"
                              : "neutral"
                      }
                    >
                      {operationKind === "revoke"
                        ? t("EgressPolicyWizardModal.revoke_active_rule_d0d01a")
                        : operationKind === "revoking_pending"
                          ? t("EgressPolicyWizardModal.revocation_already_in_progre_bf2fb2")
                          : operationKind === "replace"
                            ? t("EgressPolicyWizardModal.replace_rule_753f87")
                            : operationKind === "create"
                              ? t("EgressPolicyWizardModal.new_rule_debaf6")
                              : t("EgressPolicyWizardModal.no_change_3f6dc1")}
                    </Badge>
                  </div>
                  <p
                    data-testid="egress-wizard-step3-revision"
                    className="text-[11px] text-[var(--ink-secondary)]"
                  >
                    {step3Inspection
                      ? step3Inspection.head.presence === "present"
                        ? t(
                            step3Inspection.head.state === "revoke_requested"
                              ? "EgressPolicyWizardModal.serverInspectedRevoking"
                              : "EgressPolicyWizardModal.serverInspectedActive",
                            {
                              v0: formatRevision(step3Inspection.head.revision, locale),
                              v1: step3Inspection.head.epoch,
                            },
                          )
                        : t("EgressPolicyWizardModal.server_inspected_state_no_ac_2f22d5")
                      : null}
                  </p>
                </div>

                {/* AUI-1770: Hide duration badge when revoking or when no change applies */}
                {operationKind === "create" || operationKind === "replace" ? (
                  <Badge tone="indigo" data-testid="egress-wizard-step3-ttl">
                    {formatEgressTtlBadgeLabel(ttlHours, locale)}
                  </Badge>
                ) : null}
              </div>

              {diffPreview.added.length > 0 ? (
                <div className="space-y-1">
                  <p className="text-[11px] font-semibold text-[var(--emerald-ink)]">
                    {t("EgressPolicyWizardModal.added_destinations_febd2b")}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {diffPreview.added.map((d) => (
                      <Badge
                        key={`+${d.host}:${d.port}`}
                        tone="emerald"
                        data-testid="egress-wizard-step3-added-pill"
                        className="max-w-full whitespace-normal break-all text-left"
                      >
                        + {d.host}:{d.port}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}

              {diffPreview.kept.length > 0 ? (
                <div className="space-y-1">
                  <p className="text-[11px] font-semibold text-[var(--ink-secondary)]">
                    {t("EgressPolicyWizardModal.kept_destinations_ad8243")}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {diffPreview.kept.map((d) => (
                      <Badge
                        key={`=${d.host}:${d.port}`}
                        tone="neutral"
                        data-testid="egress-wizard-step3-kept-pill"
                        className="max-w-full whitespace-normal break-all text-left"
                      >
                        {d.host}:{d.port}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}

              {diffPreview.removed.length > 0 ? (
                <div className="space-y-1">
                  <p className="text-[11px] font-semibold text-[var(--rose-ink)]">
                    {t("EgressPolicyWizardModal.removed_destinations_05352a")}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {diffPreview.removed.map((d) => (
                      <Badge
                        key={`-${d.host}:${d.port}`}
                        tone="rose"
                        data-testid="egress-wizard-step3-removed-pill"
                        className="max-w-full whitespace-normal break-all text-left"
                      >
                        − {d.host}:{d.port}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}

              {effectiveDestinations.length === 0 ? (
                <p data-testid="egress-wizard-step3-empty-effect" className="text-[var(--ink-secondary)]">
                  {operationKind === "revoke"
                    ? t("EgressPolicyWizardModal.empty_draft_on_an_active_rul_b2f3b8")
                    : operationKind === "revoking_pending"
                      ? t("EgressPolicyWizardModal.a_revocation_is_already_bein_b5a262")
                      : t("EgressPolicyWizardModal.no_active_rule_and_zero_exte_79450f")}
                </p>
              ) : null}
            </div>

            <p className="text-xs text-[var(--ink-secondary)]">
              {t("EgressPolicyWizardModal.outbound_traffic_is_verified_8c3127")}
            </p>
          </div>
        ) : null}
      </div>
    </NativeDialog>
  );
}
