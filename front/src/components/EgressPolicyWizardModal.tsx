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
import { translateControlError } from "../human-messages.ts";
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_DRAFT_DESTINATIONS = 128;
const STANDARD_TTL_HOURS: readonly number[] = [1, 4, 24, 168];

function formatTtlOptionLabel(hours: number, locale: "fr" | "en"): string {
  if (hours === 1) return locale === "fr" ? "Temporaire · 1 heure" : "Temporary · 1 hour";
  if (hours === 168) return locale === "fr" ? "Temporaire · 7 jours" : "Temporary · 7 days";
  return locale === "fr" ? `Temporaire · ${hours} heures` : `Temporary · ${hours} hours`;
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
): string {
  return JSON.stringify({
    selector,
    sessionId: selector === "session" ? sessionId.trim().toLowerCase() : "",
    ttlHours,
    destinations: destinations.map((d) => `${d.host.trim().toLowerCase()}:${d.port}:${d.protocol}`),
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
  });
}

function headSignature(head: EgressPolicyInspectionV1["head"]): string {
  if (head.presence === "absent") return "absent";
  return `present:${head.revision}:${head.epoch}:${head.state}`;
}

function describeHead(head: EgressPolicyInspectionV1["head"], locale: "fr" | "en"): string {
  if (head.presence === "absent") {
    return locale === "fr" ? "aucune règle active" : "no active rule";
  }
  const stateTxt =
    head.state === "revoke_requested"
      ? locale === "fr"
        ? "révocation en cours"
        : "revoking"
      : locale === "fr"
        ? "active"
        : "active";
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
}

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
  const [hostFieldError, setHostFieldError] = useState<string | null>(null);
  const [portFieldError, setPortFieldError] = useState<string | null>(null);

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
    setHostFieldError(null);
    setPortFieldError(null);
    setHostPick("");
    setPortPick("443");
    setBulkOpen(false);
    setBulkText("");
    setBulkPendingIssues([]);
    setDraftFilter("");
    setPresetUndo(null);
    setTtlLocallyModified(false);
    if (initialDraft) {
      const nextTtl = initialDraft.ttlHours > 0 ? initialDraft.ttlHours : 24;
      const nextSid = initialDraft.sessionId ?? "";
      const nextDests = initialDraft.destinations.map((d) => ({ ...d }));
      setWizardIntent(initialDraft.intent ?? "policy_rule");
      setSelectedPresetId(initialDraft.presetId ?? null);
      setTargetScope(initialDraft.selector);
      setSessionId(nextSid);
      setDestinations(nextDests);
      setTtlHours(nextTtl);
      initialSnapshotRef.current = serializeDraftSnapshot(initialDraft.selector, nextSid, nextTtl, nextDests);
    } else {
      setWizardIntent("policy_rule");
      setSelectedPresetId(null);
      setTargetScope("tenant");
      setSessionId("");
      setDestinations([]);
      setTtlHours(24);
      initialSnapshotRef.current = serializeDraftSnapshot("tenant", "", 24, []);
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
    () => serializeDraftSnapshot(targetScope, sessionId, ttlHours, destinations),
    [destinations, sessionId, targetScope, ttlHours],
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
        hint: `${locale === "fr" ? h.label_fr : h.label_en} · :${h.port}`,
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
          ? locale === "fr"
            ? `${s.label} · réf. ${shortRef}`
            : `${s.label} · ref. ${shortRef}`
          : s.label,
        hint:
          locale === "fr"
            ? `Session du registre · réf. ${shortRef}`
            : `Registry session · ref. ${shortRef}`,
        keywords: `${s.label} ${s.id}`,
      };
    });
  }, [availableSessions, locale]);

  const clearStep1Errors = () => {
    setModalError(null);
    setSessionFieldError(null);
    setHostFieldError(null);
    setPortFieldError(null);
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
        presetLabel: locale === "fr" ? preset.label_fr : preset.label_en,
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
      setHostFieldError(hostCheck.message);
      setPortFieldError(portCheck.valid ? null : portCheck.message);
      focusHostControl();
      return;
    }
    setHostFieldError(null);
    if (!portCheck.valid) {
      setPortFieldError(portCheck.message);
      portInputRef.current?.focus();
      return;
    }
    setPortFieldError(null);

    if (destinations.length >= MAX_DRAFT_DESTINATIONS) {
      const msg =
        locale === "fr"
          ? `Limite maximale atteinte : un brouillon ne peut pas dépasser ${MAX_DRAFT_DESTINATIONS} destinations.`
          : `Maximum capacity reached: a draft cannot exceed ${MAX_DRAFT_DESTINATIONS} destinations.`;
      setHostFieldError(msg);
      focusHostControl();
      return;
    }

    const duplicate = destinations.some(
      (d) => d.host.toLowerCase() === hostCheck.normalized.toLowerCase() && d.port === portCheck.port,
    );
    if (duplicate) {
      const msg =
        locale === "fr"
          ? `La destination ${hostCheck.normalized}:${portCheck.port} figure déjà dans ce brouillon.`
          : `Destination ${hostCheck.normalized}:${portCheck.port} is already in this draft.`;
      setHostFieldError(msg);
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
    setHostFieldError(null);
    setPortFieldError(null);
    // AUI-1774: Validate both hosts (anti-SSRF) and explicit ports (never silently coerce invalid ports to 443).
    const { valid: validated, rejected } = parseAndValidateBulkDestinations(bulkText, locale);
    if (validated.length === 0 && rejected.length === 0) {
      setModalError(
        locale === "fr"
          ? "Aucune destination valide détectée dans le texte collé."
          : "No valid destination detected in pasted text.",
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
          locale === "fr"
            ? `${formatCount(rejected.length, "fr", { fr: ["destination refusée", "destinations refusées"], en: ["destination rejected", "destinations rejected"] })} : ${rejected.slice(0, 3).join(" · ")}`
            : `${formatCount(rejected.length, "en", { fr: ["destination refusée", "destinations refusées"], en: ["destination rejected", "destinations rejected"] })}: ${rejected.slice(0, 3).join(" · ")}`,
        );
      } else {
        setBulkPendingIssues([]);
        setModalError(null);
        toast.info(
          locale === "fr"
            ? "Toutes ces destinations figurent déjà dans le brouillon."
            : "All pasted destinations are already in the draft.",
        );
      }
      return;
    }

    // AUI-1773: Enforce the 128-destination contract ceiling before simulation.
    const remainingSlots = Math.max(0, MAX_DRAFT_DESTINATIONS - destinations.length);
    if (remainingSlots === 0) {
      setModalError(
        locale === "fr"
          ? `Capacité maximale atteinte (${MAX_DRAFT_DESTINATIONS} destinations) : ${formatCount(fresh.length, "fr", { fr: ["entrée non ajoutée", "entrées non ajoutées"], en: ["entry not added", "entries not added"] })} (${fresh.slice(0, 3).map((d) => `${d.host}:${d.port}`).join(", ")}).`
          : `Maximum capacity reached (${MAX_DRAFT_DESTINATIONS} destinations): ${formatCount(fresh.length, "en", { fr: ["entrée non ajoutée", "entrées non ajoutées"], en: ["entry not added", "entries not added"] })} (${fresh.slice(0, 3).map((d) => `${d.host}:${d.port}`).join(", ")}).`,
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
        locale === "fr"
          ? `Au-delà du plafond de ${MAX_DRAFT_DESTINATIONS} destinations`
          : `Beyond the ${MAX_DRAFT_DESTINATIONS}-destination cap`,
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
        locale === "fr"
          ? `${formatCount(rejected.length, "fr", { fr: ["ignorée (invalide/interdite)", "ignorées (invalides/interdites)"], en: ["skipped (invalid/blocked)", "skipped (invalid/blocked)"] })} : ${rejected.slice(0, 2).join(" · ")}`
          : `${formatCount(rejected.length, "en", { fr: ["ignorée", "ignorées"], en: ["skipped (invalid/blocked)", "skipped (invalid/blocked)"] })}: ${rejected.slice(0, 2).join(" · ")}`,
      );
    }
    if (overflow.length > 0) {
      issues.push(
        locale === "fr"
          ? `${formatCount(overflow.length, "fr", { fr: ["écartée au-delà du plafond de 128", "écartées au-delà du plafond de 128"], en: ["omitted beyond 128 limit", "omitted beyond 128 limit"] })} (${overflow.slice(0, 2).map((d) => `${d.host}:${d.port}`).join(", ")})`
          : `${formatCount(overflow.length, "en", { fr: ["écartée", "écartées"], en: ["omitted beyond 128 cap", "omitted beyond 128 cap"] })} (${overflow.slice(0, 2).map((d) => `${d.host}:${d.port}`).join(", ")})`,
      );
    }

    if (issues.length > 0) {
      setModalError(
        locale === "fr"
          ? `${formatCount(accepted.length, "fr", { fr: ["ajoutée", "ajoutées"], en: ["added", "added"] })} · ${issues.join(" · ")}`
          : `${formatCount(accepted.length, "en", { fr: ["ajoutée", "ajoutées"], en: ["added", "added"] })} · ${issues.join(" · ")}`,
      );
    } else {
      setModalError(null);
      toast.success(
        locale === "fr"
          ? `${formatCount(accepted.length, "fr", { fr: ["destination ajoutée", "destinations ajoutées"], en: ["destination added", "destinations added"] })} au brouillon.`
          : `${formatCount(accepted.length, "en", { fr: ["destination ajoutée", "destinations ajoutées"], en: ["destination added", "destinations added"] })} to draft.`,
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
    setHostFieldError(null);
    setPortFieldError(null);

    if (targetScope === "session" && (!UUID_RE.test(sessionId.trim()) || sessionId.trim() === NIL_UUID)) {
      const msg =
        locale === "fr"
          ? "Sélectionnez une session cible valide (identifiant complet) avant de simuler."
          : "Select a valid target session before simulating.";
      setSessionFieldError(msg);
      focusSessionControl();
      return;
    }
    setSessionFieldError(null);

    if (destinations.length > MAX_DRAFT_DESTINATIONS) {
      setModalError(
        locale === "fr"
          ? `Le brouillon contient ${destinations.length} destinations, au-delà de la limite de ${MAX_DRAFT_DESTINATIONS}. Retirez des entrées avant de simuler.`
          : `The draft has ${destinations.length} destinations, exceeding the ${MAX_DRAFT_DESTINATIONS} limit. Remove entries before simulating.`,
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
          locale === "fr"
            ? "Secret ou identifiant sensible détecté et refusé (zéro-secret)."
            : "Sensitive secret detected and refused (zero-secret policy).",
        );
      } else {
        setSimError(locale === "fr" ? translateControlError(err) : err instanceof Error ? err.message : t("unavailable"));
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
            (simulation ? (locale === "fr" ? simulation.summary_fr : simulation.summary_en) : undefined),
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
      setExplainError(locale === "fr" ? translateControlError(err) : err instanceof Error ? err.message : t("unavailable"));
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
      locale === "fr"
        ? "Proposition appliquée au brouillon · vérification en cours…"
        : "Proposal applied to draft · re-validating…",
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
      setSimError(locale === "fr" ? translateControlError(err) : err instanceof Error ? err.message : t("unavailable"));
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
      setModalError(locale === "fr" ? translateControlError(err) : err instanceof Error ? err.message : t("unavailable"));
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
      return locale === "fr"
        ? `${matched.label} (réf. ${shortRef})`
        : `${matched.label} (ref. ${shortRef})`;
    }
    return locale === "fr"
      ? `Session saisie manuellement (réf. ${shortRef})`
      : `Manually entered session (ref. ${shortRef})`;
  }, [availableSessions, locale, sessionId, targetScope]);

  const handleCommit = async () => {
    if (committingRef.current || committing || discardPromptOpen) return;
    if (simulatedDraftVersion !== draftVersionRef.current) {
      setModalError(
        locale === "fr"
          ? "Le brouillon a été modifié après la simulation. Relancez une simulation avant de confirmer."
          : "The draft changed after simulation. Run a fresh simulation before confirming.",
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
          locale === "fr"
            ? `La politique cible a changé entre l’aperçu (${beforeDesc}) et la confirmation (${afterDesc}). Relisez le récapitulatif actualisé puis confirmez à nouveau.`
            : `The target policy changed between preview (${beforeDesc}) and confirmation (${afterDesc}). Review the updated summary and confirm again.`,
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
              locale === "fr"
                ? "Demande de révocation enregistrée et auditée (en cours d’application — effet final en attente d’observation)."
                : "Revocation request recorded and audited (enforcement in progress — final effect awaiting observation).",
            );
          } else {
            toast.success(
              locale === "fr"
                ? "Profil Strict appliqué : révocation confirmée et auditée."
                : "Strict preset applied: revocation confirmed and audited.",
            );
          }
        } else if (inspection.head.presence === "present" && inspection.head.state === "revoke_requested") {
          // AUI-4418: Never claim default-deny is already active when revocation is still in progress.
          toast.info(
            locale === "fr"
              ? "Une révocation est déjà en cours d’application sur ce périmètre (effet final en attente d’observation)."
              : "A revocation is already being enforced on this scope (final effect awaiting observation).",
          );
        } else {
          toast.info(
            locale === "fr"
              ? "Le refus par défaut est déjà actif (aucune destination externe)."
              : "Default-deny is already active (zero external destinations).",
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
            locale === "fr"
              ? "Définissez d’abord un plafond organisation actif avant d’autoriser une session."
              : "Configure an active organization ceiling before adding a session rule.",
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
          ? locale === "fr"
            ? "Règle d’accès réseau remplacée et enregistrée dans l’audit."
            : "Network access rule replaced and recorded in durable audit."
          : locale === "fr"
            ? "Règle d’accès réseau créée et enregistrée dans l’audit."
            : "Network access rule created and recorded in durable audit.",
      );
      // AUI-4416: Release commit tracking BEFORE closing & firing asynchronous parent refresh.
      committingRef.current = false;
      setCommitting(false);
      if (!hasDistinctSavedDraft) onDiscardDraft?.();
      onClose();
      void Promise.resolve(onCommitted()).catch(() => {});
    } catch (err) {
      if (epoch !== openEpochRef.current) return;
      setModalError(locale === "fr" ? translateControlError(err) : err instanceof Error ? err.message : t("unavailable"));
    } finally {
      if (epoch === openEpochRef.current) {
        committingRef.current = false;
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
      ? locale === "fr"
        ? "Révoquer la règle réseau active"
        : "Revoke active network rule"
      : isReplacingOnScope
        ? wizardIntent === "temporary_grant"
          ? locale === "fr"
            ? "Remplacer la règle active (autorisation temporaire)"
            : "Replace active rule (temporary authorization)"
          : locale === "fr"
            ? "Remplacer la règle réseau active"
            : "Replace active network rule"
        : wizardIntent === "temporary_grant"
          ? locale === "fr"
            ? "Nouvelle autorisation temporaire"
            : "New temporary authorization"
          : t("addRule");

  const modalSubtitle =
    wizardIntent === "temporary_grant"
      ? locale === "fr"
        ? `${t("defaultDenyBadge")} · prépare une règle de périmètre bornée dans le temps`
        : `${t("defaultDenyBadge")} · prepares a time-bounded scope rule`
      : t("defaultDenyBadge");

  // AUI-1770 / AUI-4418: Explicit confirm button verb & danger styling when revoking.
  const confirmButtonLabel =
    operationKind === "revoke"
      ? locale === "fr"
        ? "Révoquer la règle active"
        : "Revoke active rule"
      : operationKind === "revoking_pending"
        ? locale === "fr"
          ? "Fermer (révocation en cours)"
          : "Close (revocation in progress)"
        : operationKind === "noop"
          ? locale === "fr"
            ? "Confirmer (aucun changement)"
            : "Confirm (no change)"
          : operationKind === "replace"
            ? locale === "fr"
              ? "Remplacer la règle active"
              : "Replace active rule"
            : locale === "fr"
              ? "Créer et enregistrer"
              : "Create & save";

  // AUI-1780: Match explain CTA & engine hint to the actually available engine.
  const aiAssistantEnabled = capabilities?.features.ai_assistant_enabled;
  const explainButtonLabel =
    aiAssistantEnabled === true
      ? t("aiExplainCta")
      : aiAssistantEnabled === false
        ? locale === "fr"
          ? "Analyser le blocage (analyseur déterministe)"
          : "Analyze issue (deterministic analyzer)"
        : locale === "fr"
          ? "Analyser le blocage et proposer une correction"
          : "Analyze issue and propose a fix";
  const explainEngineHint =
    aiAssistantEnabled === true
      ? locale === "fr"
        ? "Moteur disponible : assistant IA avec validation serveur obligatoire."
        : "Available engine: AI assistant with mandatory server validation."
      : aiAssistantEnabled === false
        ? locale === "fr"
          ? "Moteur disponible : analyseur déterministe hors-ligne (assistant IA désactivé)."
          : "Available engine: offline deterministic analyzer (AI assistant disabled)."
        : locale === "fr"
          ? "Origine du moteur d’analyse non confirmée (chaque proposition est validée par le serveur)."
          : "Analysis engine origin unconfirmed (every proposal is server-validated).";

  const currentDraftForSave = (): EgressWizardInitialDraft => ({
    selector: targetScope,
    sessionId: targetScope === "session" && sessionId.trim() ? sessionId.trim() : undefined,
    destinations: destinations.map((d) => ({ ...d })),
    ttlHours,
    intent: wizardIntent,
    presetId: selectedPresetId,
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
      ? locale === "fr"
        ? "Organisation"
        : "Organization"
      : locale === "fr"
        ? "Session"
        : "Session";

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
              <Button
                variant="primary"
                loading={simulating}
                disabled={discardPromptOpen || isBusy}
                onClick={() => void runSimulation()}
                data-testid="egress-wizard-simulate-btn"
              >
                <TestTube2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t("simulateRuleBtn")}</span>
              </Button>
            ) : step === 2 ? (
              <Button
                variant="primary"
                loading={inspectingStep3}
                disabled={hasErrors || isBusy || !simulationFresh || discardPromptOpen}
                onClick={() => void enterStep3()}
                data-testid="egress-wizard-next-btn"
              >
                <span>{locale === "fr" ? "Aperçu & confirmer" : "Preview & confirm"}</span>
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
            { num: 1, label: locale === "fr" ? "Profil & destinations" : "Preset & hosts" },
            { num: 2, label: locale === "fr" ? "Simulation" : "Live check" },
            { num: 3, label: locale === "fr" ? "Confirmation" : "Confirm" },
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
              {locale === "fr"
                ? "Des modifications locales ne sont pas encore enregistrées."
                : "You have unsaved local draft changes."}
            </p>
            {hasDistinctSavedDraft ? (
              <p className="text-[11px]" data-testid="egress-wizard-discard-distinct-notice">
                {locale === "fr"
                  ? "Conserver ce brouillon remplacera le brouillon précédent gardé en mémoire. Abandonner ce brouillon laissera le brouillon précédent intact."
                  : "Keeping this draft will replace the previously retained draft in memory. Discarding this draft will leave the previously retained draft intact."}
              </p>
            ) : editingSavedDraft && hasSavedDraft ? (
              <p className="text-[11px]" data-testid="egress-wizard-discard-resumed-notice">
                {locale === "fr"
                  ? "Abandonner ce brouillon supprimera le brouillon gardé en mémoire."
                  : "Discarding this draft will remove the retained draft from memory."}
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
                {locale === "fr" ? "Continuer l’édition" : "Keep editing"}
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
                    ? locale === "fr"
                      ? "Fermer et remplacer le brouillon conservé"
                      : "Close & replace retained draft"
                    : locale === "fr"
                      ? "Fermer et conserver le brouillon"
                      : "Close & keep draft"}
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
                  ? locale === "fr"
                    ? "Abandonner ce brouillon (garder le précédent)"
                    : "Discard this draft (keep previous)"
                  : locale === "fr"
                    ? "Abandonner le brouillon"
                    : "Discard draft"}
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
                ? locale === "fr"
                  ? `Parcours autorisation temporaire : prépare une règle de périmètre bornée dans le temps (${step1FooterScopeLabel}, durée actuelle : ${formatEgressTtlBadgeLabel(ttlHours, "fr")}).`
                  : `Temporary authorization flow: prepares a time-bounded scope rule (${step1FooterScopeLabel}, current duration: ${formatEgressTtlBadgeLabel(ttlHours, "en")}).`
                : locale === "fr"
                  ? `Parcours règle réseau : prépare la politique de périmètre (${step1FooterScopeLabel}, durée actuelle : ${formatEgressTtlBadgeLabel(ttlHours, "fr")}).`
                  : `Network rule flow: prepares the scope policy (${step1FooterScopeLabel}, current duration: ${formatEgressTtlBadgeLabel(ttlHours, "en")}).`}
            </div>

            {currentActivePolicy ? (
              <div
                data-testid="egress-wizard-existing-policy-notice"
                className="flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {locale === "fr"
                    ? `Une règle active existe déjà sur ce périmètre (${formatRevision(currentActivePolicy.revision, "fr")}, ${formatCount(currentActivePolicy.destinations.length, "fr", { fr: ["destination", "destinations"], en: ["destination", "destinations"] })}). L’enregistrement la remplacera ou la révoquera si le brouillon est vide.`
                    : `An active rule already exists on this scope (${formatRevision(currentActivePolicy.revision, "en")}, ${formatCount(currentActivePolicy.destinations.length, "en", { fr: ["destination", "destinations"], en: ["destination", "destinations"] })}). Saving will replace it, or revoke it if the draft is empty.`}
                </span>
              </div>
            ) : currentRevokingPolicy ? (
              <div
                data-testid="egress-wizard-revoking-policy-notice"
                className="flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {locale === "fr"
                    ? `Une révocation est déjà en cours sur ce périmètre (${formatRevision(currentRevokingPolicy.revision, "fr")}, effet final en attente d’observation).`
                    : `A revocation is already in progress on this scope (${formatRevision(currentRevokingPolicy.revision, "en")}, final effect awaiting observation).`}
                </span>
              </div>
            ) : null}

            {/* Quick 1-click Presets (AUI-4652 / AUI-4654 / AUI-4655 / AUI-4658) */}
            <div className="space-y-2">
              <span className="block text-xs font-semibold text-[var(--ink)]">
                {locale === "fr" ? "Profils prêts à l’emploi" : "Ready-to-use presets"}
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
                          {locale === "fr" ? preset.label_fr : preset.label_en}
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
                        {locale === "fr" ? preset.description_fr : preset.description_en}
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
                  {locale === "fr"
                    ? `Les profils à 0 hôte (${zeroHostPresets.map((p) => `${p.label_fr} : ${formatEgressTtlBadgeLabel(p.ttl_hours > 0 ? p.ttl_hours : 24, "fr")}`).join(" · ")}) appliquent tous deux le refus externe total et se distinguent par leur durée par défaut.`
                    : `Zero-host presets (${zeroHostPresets.map((p) => `${p.label_en}: ${formatEgressTtlBadgeLabel(p.ttl_hours > 0 ? p.ttl_hours : 24, "en")}`).join(" · ")}) both enforce full external deny-all and differ by default duration.`}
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
                      ? locale === "fr"
                        ? `Brouillon vidé (${formatCount(presetUndo.replacedCount, "fr", { fr: ["destination retirée", "destinations retirées"], en: ["destination removed", "destinations removed"] })}).`
                        : `Draft cleared (${formatCount(presetUndo.replacedCount, "en", { fr: ["destination retirée", "destinations retirées"], en: ["destination removed", "destinations removed"] })}).`
                      : presetUndo.replacedCount === 0
                        ? locale === "fr"
                          ? `Profil « ${presetUndo.presetLabel} » appliqué (durée personnalisée remplacée : ${formatEgressTtlBadgeLabel(presetUndo.ttlHours, "fr")}).`
                          : `Preset "${presetUndo.presetLabel}" applied (custom duration replaced: ${formatEgressTtlBadgeLabel(presetUndo.ttlHours, "en")}).`
                        : locale === "fr"
                          ? `Profil « ${presetUndo.presetLabel} » appliqué (${formatCount(presetUndo.replacedCount, "fr", { fr: ["destination précédente remplacée", "destinations précédentes remplacées"], en: ["previous destination replaced", "previous destinations replaced"] })}).`
                          : `Preset "${presetUndo.presetLabel}" applied (${formatCount(presetUndo.replacedCount, "en", { fr: ["destination", "destinations"], en: ["previous destination replaced", "previous destinations replaced"] })}).`}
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
                        ? locale === "fr"
                          ? "Annuler la suppression"
                          : "Undo clear"
                        : locale === "fr"
                          ? "Annuler la modification"
                          : "Undo change"}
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
                    {locale === "fr" ? "Plafond organisation (global)" : "Organization ceiling (global)"}
                  </option>
                  <option value="session">
                    {locale === "fr" ? "Session spécifique" : "Specific session"}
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
                  placeholder={locale === "fr" ? "Sélectionner une session…" : "Select a session…"}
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
                          {locale === "fr"
                            ? `Liste partielle (${formatCount(availableSessions.length, "fr", { fr: ["session chargée", "sessions chargées"], en: ["session loaded", "sessions loaded"] })}) · d’autres ressources existent.`
                            : `Partial list (${formatCount(availableSessions.length, "en", { fr: ["session chargée", "sessions chargées"], en: ["session loaded", "sessions loaded"] })}) · more resources exist.`}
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
                              ? locale === "fr"
                                ? "Chargement…"
                                : "Loading…"
                              : locale === "fr"
                                ? "Charger plus de sessions"
                                : "Load more sessions"}
                          </button>
                        ) : null}
                      </>
                    ) : sessionsStatus === "error" ? (
                      <>
                        <span className="text-[var(--rose-ink)]">
                          {locale === "fr"
                            ? `Impossible de lire les sessions${sessionsError ? ` (${sessionsError})` : ""} · saisie manuelle disponible.`
                            : `Unable to read sessions${sessionsError ? ` (${sessionsError})` : ""} · manual entry remains available.`}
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
                          {locale === "fr" ? "Liste des sessions périmée" : "Sessions list stale"}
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
                        {locale === "fr"
                          ? "Inventaire des sessions non accessible dans ce contexte · saisie manuelle possible."
                          : "Session inventory unavailable in this context · manual entry allowed."}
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
                  {locale === "fr" ? "Ajouter une destination autorisée" : "Add an allowed destination"}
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
                    <span>{locale === "fr" ? "Import en masse / JSON" : "Bulk / JSON import"}</span>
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
                      locale === "fr"
                        ? "Collez un hôte par ligne (ex. api.github.com:443) ou un JSON exporté…"
                        : "Paste one host per line (e.g. api.github.com:443) or an exported JSON…"
                    }
                    aria-label={locale === "fr" ? "Import en masse de destinations" : "Bulk destination import"}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] p-2.5 text-xs font-mono text-[var(--ink)] placeholder:text-[var(--ink-muted)] disabled:opacity-60"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-[var(--ink-secondary)]">
                      {locale === "fr"
                        ? "Formats acceptés : host, host:port, URL ou JSON (ports invalides refusés)."
                        : "Accepted formats: host, host:port, URL, or JSON (invalid ports rejected)."}
                    </span>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!bulkText.trim() || controlsLocked}
                      data-testid="egress-wizard-bulk-apply"
                      onClick={applyBulkImport}
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{locale === "fr" ? "Importer dans le brouillon" : "Import into draft"}</span>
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
                      {locale === "fr"
                        ? `${formatCount(bulkPendingIssues.length, "fr", { fr: ["entrée conservée à corriger", "entrées conservées à corriger"], en: ["entry kept to fix", "entries kept to fix"] })}`
                        : `${formatCount(bulkPendingIssues.length, "en", { fr: ["entrée conservée à corriger", "entrées conservées à corriger"], en: ["entry kept to fix", "entries kept to fix"] })}`}
                    </span>
                    {!bulkOpen ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={controlsLocked}
                        data-testid="egress-wizard-bulk-reopen-fix"
                        onClick={() => setBulkOpen(true)}
                      >
                        {locale === "fr" ? "Modifier dans l’import" : "Edit in bulk import"}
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
                      if (hostFieldError) setHostFieldError(null);
                      const matched = knownHosts.find((h) => h.host === val);
                      if (matched) {
                        setPortPick(String(matched.port));
                        if (portFieldError) setPortFieldError(null);
                      }
                    }}
                    options={hostOptions}
                    allowCustom
                    placeholder={locale === "fr" ? "Choisir un domaine (ex. api.github.com)…" : "Pick a host (e.g. api.github.com)…"}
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
                      if (portFieldError) setPortFieldError(null);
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
                    <span>{locale === "fr" ? "Ajouter" : "Add"}</span>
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
                  {locale === "fr"
                    ? `Destinations dans ce brouillon (${destinations.length} / ${MAX_DRAFT_DESTINATIONS} · ${remainingCapacity} restante${remainingCapacity > 1 ? "s" : ""})`
                    : `Destinations in this draft (${destinations.length} / ${MAX_DRAFT_DESTINATIONS} · ${remainingCapacity} remaining)`}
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
                    <span>{locale === "fr" ? "Tout vider" : "Clear all"}</span>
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
                      placeholder={locale === "fr" ? "Filtrer le brouillon…" : "Filter draft hosts…"}
                      aria-label={locale === "fr" ? "Filtrer le brouillon" : "Filter draft hosts"}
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
                    {locale === "fr"
                      ? "Aucune destination externe (refus par défaut total)."
                      : "No external destinations (strict default-deny)."}
                  </span>
                </p>
              ) : filteredDraftDestinations.length === 0 ? (
                <div
                  data-testid="egress-wizard-draft-filter-empty"
                  className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-secondary)]"
                >
                  <span>
                    {locale === "fr"
                      ? `Aucune des ${destinations.length} destinations ne correspond au filtre « ${draftFilter.trim()} ».`
                      : `None of the ${destinations.length} draft destinations match "${draftFilter.trim()}".`}
                  </span>
                  <button
                    type="button"
                    data-testid="egress-wizard-clear-filter-btn"
                    onClick={() => setDraftFilter("")}
                    className="font-semibold text-[var(--primary)] underline-offset-2 hover:underline cursor-pointer"
                  >
                    {locale === "fr" ? "Effacer le filtre" : "Clear filter"}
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
                        aria-label={`${locale === "fr" ? "Retirer" : "Remove"} ${dest.host}:${dest.port}`}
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
                {locale === "fr"
                  ? "Vérification de la règle en cours côté contrôle…"
                  : "Validating rule against the control plane…"}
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
                          ? locale === "fr"
                            ? "Règle valide — prête à être appliquée"
                            : "Rule valid — ready to apply"
                          : locale === "fr"
                            ? "Conflit ou anomalie détectée avant enregistrement"
                            : "Conflict or issue detected before saving"}
                      </span>
                    </span>
                    <Badge tone={simulation.valid ? "emerald" : "rose"}>
                      {locale === "fr" ? "Simulation sans effet" : "Dry run"}
                    </Badge>
                  </div>
                  <p className="text-xs leading-relaxed">
                    {locale === "fr" ? simulation.summary_fr : simulation.summary_en}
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
                            {locale === "fr" ? c.message_fr : c.message_en}
                          </span>
                          <Badge tone={c.severity === "error" ? "rose" : "amber"}>
                            {c.severity === "error"
                              ? locale === "fr"
                                ? "Bloquant"
                                : "Blocking"
                              : locale === "fr"
                                ? "Avertissement"
                                : "Warning"}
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
                            · {locale === "fr" ? chk.message_fr : chk.message_en}
                          </span>
                        </div>
                        <Badge tone={chk.outcome === "pass" ? "emerald" : chk.outcome === "deny" ? "rose" : "amber"}>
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
                      {locale === "fr"
                        ? "Analyser le problème et préparer une correction validée"
                        : "Analyze the issue and prepare a server-validated fix"}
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
                      <Badge tone={explanation.source === "ai_assistant" ? "indigo" : "neutral"}>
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
                      {locale === "fr" ? explanation.explanation_fr : explanation.explanation_en}
                    </p>

                    {explanation.proposed_patch ? (
                      <div className="rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] p-3 space-y-2">
                        <p className="font-semibold text-[var(--ink)]">
                          {locale === "fr"
                            ? explanation.proposed_patch.summary_fr
                            : explanation.proposed_patch.summary_en}
                        </p>
                        {explanation.proposed_patch.remove_hosts.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {explanation.proposed_patch.remove_hosts.map((h) => (
                              <Badge key={h} tone="rose" className="max-w-full whitespace-normal break-all text-left">
                                − {h}
                              </Badge>
                            ))}
                          </div>
                        ) : null}
                        {explanation.proposed_patch.add_destinations.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {explanation.proposed_patch.add_destinations.map((d) => (
                              <Badge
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
                      ? locale === "fr"
                        ? `Attention : le serveur signale ${formatRevision(step3Inspection.head.revision, "fr")} alors que la liste locale affichait ${formatRevision(currentActivePolicy.revision, "fr")}. Les écarts de destinations ci-dessous reflètent le dernier chargement local.`
                        : `Notice: the server reports ${formatRevision(step3Inspection.head.revision, "en")} while the local list showed ${formatRevision(currentActivePolicy.revision, "en")}. Destination diffs below reflect the last local list load.`
                      : locale === "fr"
                        ? `Attention : le serveur signale une règle active (${formatRevision(step3Inspection.head.revision, "fr")}) absente du cache local. Les écarts de destinations ci-dessous ne reflètent pas son contenu actuel.`
                        : `Notice: the server reports an active rule (${formatRevision(step3Inspection.head.revision, "en")}) absent from the local cache. Destination diffs below do not reflect its current entries.`
                    : locale === "fr"
                      ? `Attention : aucune règle active côté serveur alors que la liste locale affichait ${formatRevision(currentActivePolicy!.revision, "fr")}. Les écarts de destinations ci-dessous reflètent le dernier chargement local.`
                      : `Notice: the server reports no active rule while the local list showed ${formatRevision(currentActivePolicy!.revision, "en")}. Destination diffs below reflect the last local list load.`}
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
                        ? locale === "fr"
                          ? "Plafond organisation (global)"
                          : "Organization ceiling (global)"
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
                        ? locale === "fr"
                          ? "Révocation de règle active"
                          : "Revoke active rule"
                        : operationKind === "revoking_pending"
                          ? locale === "fr"
                            ? "Révocation déjà en cours"
                            : "Revocation already in progress"
                          : operationKind === "replace"
                            ? locale === "fr"
                              ? "Remplacement de règle"
                              : "Replace rule"
                            : operationKind === "create"
                              ? locale === "fr"
                                ? "Nouvelle règle"
                                : "New rule"
                              : locale === "fr"
                                ? "Aucun changement"
                                : "No change"}
                    </Badge>
                  </div>
                  <p
                    data-testid="egress-wizard-step3-revision"
                    className="text-[11px] text-[var(--ink-secondary)]"
                  >
                    {step3Inspection
                      ? step3Inspection.head.presence === "present"
                        ? locale === "fr"
                          ? `État inspecté côté serveur : ${formatRevision(step3Inspection.head.revision, "fr")} (époque ${step3Inspection.head.epoch}${step3Inspection.head.state === "revoke_requested" ? ", révocation en cours" : ""})`
                          : `Server-inspected state: ${formatRevision(step3Inspection.head.revision, "en")} (epoch ${step3Inspection.head.epoch}${step3Inspection.head.state === "revoke_requested" ? ", revocation in progress" : ""})`
                        : locale === "fr"
                          ? "État inspecté côté serveur : aucune règle active sur ce périmètre"
                          : "Server-inspected state: no active rule on this scope"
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
                    {locale === "fr" ? "Destinations ajoutées" : "Added destinations"}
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
                    {locale === "fr" ? "Destinations conservées" : "Kept destinations"}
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
                    {locale === "fr" ? "Destinations retirées" : "Removed destinations"}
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
                    ? locale === "fr"
                      ? "Brouillon vide sur une règle active : cette confirmation enregistre une demande de révocation dans l’audit durable afin de rétablir le refus total par défaut (sans durée)."
                      : "Empty draft on an active rule: confirming records a revocation request in durable audit to restore strict default-deny (no duration applies)."
                    : operationKind === "revoking_pending"
                      ? locale === "fr"
                        ? "Une révocation est déjà en cours d’application sur ce périmètre (effet final en attente d’observation). Aucune nouvelle demande n’est nécessaire pour rétablir le refus total par défaut."
                        : "A revocation is already being enforced on this scope (final effect awaiting observation). No new request is required to restore strict default-deny."
                      : locale === "fr"
                        ? "Aucune règle active et aucune destination externe : le refus total par défaut est déjà actif, aucune modification ne sera enregistrée."
                        : "No active rule and zero external destinations: strict default-deny is already active; no change will be recorded."}
                </p>
              ) : null}
            </div>

            <p className="text-xs text-[var(--ink-secondary)]">
              {locale === "fr"
                ? "Trafic sortant vérifié hors de la session, journalisé avant application et révocable à tout moment."
                : "Outbound traffic is verified outside the session, audited before taking effect, and revocable at any time."}
            </p>
          </div>
        ) : null}
      </div>
    </NativeDialog>
  );
}
