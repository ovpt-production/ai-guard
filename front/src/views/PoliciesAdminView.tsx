import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sliders,
  Sparkles,
  X,
} from "lucide-react";
import type {
  EnterpriseModelItemV1,
  EnterpriseModelsResponseV1,
  EnterpriseWorkspacePolicyGetResponseV1,
  EnterpriseWorkspacePolicyV1,
  HumanApiClient,
} from "../human-api.ts";
import { HumanApiError, HumanSuperseded } from "../human-api.ts";
import type { HumanContext } from "../human-model.ts";
import {
  canSyncPersistentWorkspaceSkills,
  type PersistentWorkspaceRecordV1,
  type PersistentWorkspaceStateV1,
} from "../persistent-workspaces-model.ts";
import { translateControlError } from "../human-messages.ts";
import { stripBidiControls } from "../human-display.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/Dialog.tsx";
import { RadixSelect, ToggleSwitch } from "../ui/RadixPrimitives.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { useToast } from "../ui/Toast.tsx";
import { cn } from "../ui/cn.ts";

export const MIN_STORAGE_MIB = 256;
export const MAX_STORAGE_MIB = 512;
export const MAX_ALLOWED_MODELS = 64;

const STORAGE_PRESETS_MIB = [256, 384, 512] as const;

const STANDARD_IDLE_SLEEP_SECS = [900, 1800, 3600, 7200, 14400] as const;

const IDLE_SLEEP_OPTIONS_FR = [
  { value: "900", label: "15 minutes (900 s)" },
  { value: "1800", label: "30 minutes (1 800 s)" },
  { value: "3600", label: "1 heure (3 600 s)" },
  { value: "7200", label: "2 heures (7 200 s)" },
  { value: "14400", label: "4 heures (14 400 s)" },
];

const IDLE_SLEEP_OPTIONS_EN = [
  { value: "900", label: "15 minutes (900s)" },
  { value: "1800", label: "30 minutes (1,800s)" },
  { value: "3600", label: "1 hour (3,600s)" },
  { value: "7200", label: "2 hours (7,200s)" },
  { value: "14400", label: "4 hours (14,400s)" },
];

export interface PolicyDraftState {
  lifecycleMode: "persistent" | "ephemeral";
  storageMib: number;
  idleSleepSecs: number;
  defaultModelId: string;
  allowAllModels: boolean;
  selectedModelIds: string[];
  autoSyncSkills: boolean;
}

interface SyncOutcomeRecord {
  status: string;
  syncedAt: string;
}

export function normalizeModelId(id: string): string {
  return id.trim().toLowerCase();
}

export function modelIdEquals(a: string, b: string): boolean {
  return normalizeModelId(a) === normalizeModelId(b);
}

export function hasModelId(list: readonly string[], target: string): boolean {
  const norm = normalizeModelId(target);
  return list.some((item) => normalizeModelId(item) === norm);
}

export function dedupeModelIdsCaseInsensitive(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Shared server/operation-based availability check for Force AIFM skills sync (AUI-3562).
 * Honors server `can_sync_skills` when provided, otherwise derives strictly from `context.operations`
 * (never inspecting `context.capabilities` and never granting via `egress_grant_approve` alone).
 */
export function hasWorkspaceSkillsSyncCapability(
  context: HumanContext | null | undefined,
  serverCanSyncSkills?: boolean,
): boolean {
  return canSyncPersistentWorkspaceSkills(context, serverCanSyncSkills);
}

export function formatIdleSleepOptions(
  currentSecs: number,
  locale: "fr" | "en",
): Array<{ value: string; label: string }> {
  const base = locale === "fr" ? IDLE_SLEEP_OPTIONS_FR : IDLE_SLEEP_OPTIONS_EN;
  if ((STANDARD_IDLE_SLEEP_SECS as readonly number[]).includes(currentSecs)) {
    return base;
  }
  const mins = Math.floor(currentSecs / 60);
  const remSecs = currentSecs % 60;
  const formattedSecs = currentSecs.toLocaleString(locale === "fr" ? "fr-FR" : "en-US");
  const customLabel =
    locale === "fr"
      ? remSecs === 0
        ? `${mins} minutes (${formattedSecs} s) — Valeur personnalisée`
        : `${mins} min ${remSecs} s (${formattedSecs} s) — Valeur personnalisée`
      : remSecs === 0
        ? `${mins} minutes (${formattedSecs}s) — Custom value`
        : `${mins}m ${remSecs}s (${formattedSecs}s) — Custom value`;
  return [{ value: String(currentSecs), label: customLabel }, ...base];
}

export function workspaceStateMeta(
  state: PersistentWorkspaceStateV1,
  locale: "fr" | "en",
): { label: string; tone: BadgeTone; dot: boolean; pulse: boolean } {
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

export function describeSkillsSyncOutcome(
  status: string,
  locale: "fr" | "en",
): { badgeLabel: string; toastTitle: string; toastBody: string } {
  if (status === "scheduled_for_running_workspace") {
    return locale === "fr"
      ? {
          badgeLabel: "Demande planifiée (espace actif)",
          toastTitle: "Synchronisation AIFM planifiée",
          toastBody:
            "Demande enregistrée et auditée pour cet espace actif (l’application effective est exécutée de façon asynchrone).",
        }
      : {
          badgeLabel: "Sync scheduled (running workspace)",
          toastTitle: "AIFM sync scheduled",
          toastBody:
            "Request recorded and audited for this running workspace (delivery runs asynchronously).",
        };
  }
  if (status === "queued_for_next_start") {
    return locale === "fr"
      ? {
          badgeLabel: "En file d’attente (prochain démarrage)",
          toastTitle: "Synchronisation AIFM mise en file d’attente",
          toastBody: "Demande enregistrée : la synchronisation sera déclenchée au prochain démarrage de l’espace.",
        }
      : {
          badgeLabel: "Queued for next start",
          toastTitle: "AIFM sync queued",
          toastBody: "Request recorded: synchronization will run on the workspace’s next start.",
        };
  }
  return locale === "fr"
    ? {
        badgeLabel: `Demande enregistrée (${status})`,
        toastTitle: "Demande de synchronisation AIFM enregistrée",
        toastBody: `Statut retourné par le contrôle : ${status}.`,
      }
    : {
        badgeLabel: `Request recorded (${status})`,
        toastTitle: "AIFM sync request recorded",
        toastBody: `Status returned by control plane: ${status}.`,
      };
}

export function policyToDraft(policy: EnterpriseWorkspacePolicyV1): PolicyDraftState {
  const wildcard = policy.allowed_model_ids.some((id) => id.trim() === "*");
  const selected = wildcard
    ? [policy.default_model_id]
    : dedupeModelIdsCaseInsensitive(policy.allowed_model_ids);
  return {
    lifecycleMode: policy.instance_lifecycle_mode,
    storageMib: Math.min(MAX_STORAGE_MIB, Math.max(MIN_STORAGE_MIB, Math.round(policy.default_storage_mib))),
    idleSleepSecs: policy.default_idle_sleep_secs,
    defaultModelId: policy.default_model_id,
    allowAllModels: wildcard,
    selectedModelIds: selected,
    autoSyncSkills: policy.aifm_skills_auto_sync,
  };
}

export function isPolicyDraftDirty(
  draft: PolicyDraftState | null,
  serverPolicy: EnterpriseWorkspacePolicyV1 | null,
): boolean {
  if (!draft || !serverPolicy) return false;
  const baseline = policyToDraft(serverPolicy);
  if (
    draft.lifecycleMode !== baseline.lifecycleMode ||
    draft.storageMib !== baseline.storageMib ||
    draft.idleSleepSecs !== baseline.idleSleepSecs ||
    !modelIdEquals(draft.defaultModelId, baseline.defaultModelId) ||
    draft.allowAllModels !== baseline.allowAllModels ||
    draft.autoSyncSkills !== baseline.autoSyncSkills
  ) {
    return true;
  }
  if (!draft.allowAllModels) {
    const a = dedupeModelIdsCaseInsensitive([...draft.selectedModelIds, draft.defaultModelId])
      .map(normalizeModelId)
      .sort();
    const b = dedupeModelIdsCaseInsensitive([...baseline.selectedModelIds, baseline.defaultModelId])
      .map(normalizeModelId)
      .sort();
    if (a.length !== b.length) return true;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return true;
    }
  }
  return false;
}

function isStorageUnavailableError(err: unknown): boolean {
  return err instanceof HumanApiError && err.code === "storage_capability_unavailable";
}

function isAccessRevokedError(err: unknown): boolean {
  if (!(err instanceof HumanApiError)) return false;
  return (
    err.status === 401 ||
    err.status === 403 ||
    err.code === "permission_denied" ||
    err.code === "context_revoked" ||
    err.code === "context_expired" ||
    err.code === "context_invalid"
  );
}

function formatErrorForLocale(err: unknown, locale: "fr" | "en", fallback: string): string {
  if (isStorageUnavailableError(err)) {
    return locale === "fr"
      ? "Politique d’entreprise indisponible avec le backend de stockage actuel (MySQL) — la gouvernance des politiques requiert un stockage SQLite natif."
      : "Enterprise workspace policy is unavailable with the current storage backend (MySQL) — policy governance requires native SQLite storage.";
  }
  if (locale === "fr") return translateControlError(err);
  if (err instanceof Error && err.message.trim()) return err.message;
  return fallback;
}

/**
 * UX-26 / UX-27: Enterprise Workspace Policy & PVC Governance (`/policies`).
 * Controls organization-wide persistent vs ephemeral lifecycle, PVC capacity (256–512 MiB),
 * auto-sleep idle delay, dynamic allowed models, and AIFM skills sync requests.
 */
export function PoliciesAdminView({
  api,
  refreshSignal,
}: {
  api: HumanApiClient;
  refreshSignal: number;
}) {
  const { locale, t } = useI18n();
  const toast = useToast();

  // Independent source states: Policy, Models catalog, Workspaces list
  const [policyResp, setPolicyResp] = useState<EnterpriseWorkspacePolicyGetResponseV1 | null>(null);
  const [policyLoading, setPolicyLoading] = useState(true);
  const [policyError, setPolicyError] = useState<unknown>(null);
  const [policyFetchedAt, setPolicyFetchedAt] = useState<string | null>(null);
  const [policyStale, setPolicyStale] = useState(false);

  const [modelsResp, setModelsResp] = useState<EnterpriseModelsResponseV1 | null>(null);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState<unknown>(null);
  const [modelsStale, setModelsStale] = useState(false);

  const [workspaces, setWorkspaces] = useState<
    (PersistentWorkspaceRecordV1 & { storage_mib?: number })[] | null
  >(null);
  const [workspacesLoading, setWorkspacesLoading] = useState(true);
  const [workspacesError, setWorkspacesError] = useState<unknown>(null);
  const [workspacesFetchedAt, setWorkspacesFetchedAt] = useState<string | null>(null);
  const [workspacesStale, setWorkspacesStale] = useState(false);

  // Separated editable draft state (AUI-3233)
  const [draft, setDraft] = useState<PolicyDraftState | null>(null);
  const [storageInputText, setStorageInputText] = useState<string>("");
  const [confirmKeepMissingDefault, setConfirmKeepMissingDefault] = useState(false);
  const [serverUpdatedNotice, setServerUpdatedNotice] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [selectionLimitNotice, setSelectionLimitNotice] = useState(false);

  // Per-workspace in-flight sync tracking (AUI-3237) and honest sync outcomes (AUI-3225 / AUI-3232)
  const [syncingWsIds, setSyncingWsIds] = useState<Record<string, boolean>>({});
  const [syncOutcomeMap, setSyncOutcomeMap] = useState<Record<string, SyncOutcomeRecord>>({});

  const savingRef = useRef(false);
  const syncingWsIdsRef = useRef<Set<string>>(new Set());
  const policyAbortRef = useRef<AbortController | null>(null);
  const modelsAbortRef = useRef<AbortController | null>(null);
  const workspacesAbortRef = useRef<AbortController | null>(null);
  const isDirtyRef = useRef(false);
  const prevServerPolicyRef = useRef<EnterpriseWorkspacePolicyV1 | null>(null);
  const localeRef = useRef(locale);
  localeRef.current = locale;

  const isDirty = useMemo(
    () => isPolicyDraftDirty(draft, policyResp?.policy ?? null),
    [draft, policyResp],
  );
  isDirtyRef.current = isDirty;

  const hydrateDraftFromPolicy = useCallback((policy: EnterpriseWorkspacePolicyV1) => {
    const next = policyToDraft(policy);
    setDraft(next);
    setStorageInputText(String(next.storageMib));
    setConfirmKeepMissingDefault(false);
    setSelectionLimitNotice(false);
    setServerUpdatedNotice(false);
  }, []);

  const loadPolicy = useCallback(
    async (options?: { forceRehydrate?: boolean }) => {
      policyAbortRef.current?.abort();
      const controller = new AbortController();
      policyAbortRef.current = controller;
      setPolicyLoading(true);
      setPolicyError(null);
      try {
        const res = await api.enterpriseWorkspacePolicy(controller.signal);
        if (controller.signal.aborted) return;
        const previousPolicy = prevServerPolicyRef.current;
        prevServerPolicyRef.current = res.policy;
        setPolicyResp(res);
        setPolicyFetchedAt(new Date().toISOString());
        setPolicyStale(false);
        if (options?.forceRehydrate || !isDirtyRef.current) {
          hydrateDraftFromPolicy(res.policy);
        } else if (
          previousPolicy &&
          JSON.stringify(previousPolicy) !== JSON.stringify(res.policy)
        ) {
          setServerUpdatedNotice(true);
        }
      } catch (err) {
        if (controller.signal.aborted || err instanceof HumanSuperseded) return;
        setPolicyError(err);
        if (isAccessRevokedError(err) || isStorageUnavailableError(err)) {
          prevServerPolicyRef.current = null;
          setPolicyResp(null);
          setDraft(null);
          setPolicyStale(false);
        } else {
          setPolicyStale(true);
        }
      } finally {
        if (!controller.signal.aborted) setPolicyLoading(false);
      }
    },
    [api, hydrateDraftFromPolicy],
  );

  const loadModels = useCallback(async () => {
    modelsAbortRef.current?.abort();
    const controller = new AbortController();
    modelsAbortRef.current = controller;
    setModelsLoading(true);
    setModelsError(null);
    try {
      const res = await api.enterpriseModels(controller.signal);
      if (controller.signal.aborted) return;
      setModelsResp(res);
      setModelsStale(false);
    } catch (err) {
      if (controller.signal.aborted || err instanceof HumanSuperseded) return;
      setModelsError(err);
      if (isAccessRevokedError(err) || isStorageUnavailableError(err)) {
        setModelsResp(null);
        setModelsStale(false);
      } else {
        setModelsStale(true);
      }
    } finally {
      if (!controller.signal.aborted) setModelsLoading(false);
    }
  }, [api]);

  const loadWorkspaces = useCallback(async () => {
    workspacesAbortRef.current?.abort();
    const controller = new AbortController();
    workspacesAbortRef.current = controller;
    setWorkspacesLoading(true);
    setWorkspacesError(null);
    try {
      const list = await api.listPersistentWorkspaces(controller.signal);
      if (controller.signal.aborted) return;
      setWorkspaces(list);
      setWorkspacesFetchedAt(new Date().toISOString());
      setWorkspacesStale(false);
    } catch (err) {
      if (controller.signal.aborted || err instanceof HumanSuperseded) return;
      setWorkspacesError(err);
      if (isAccessRevokedError(err)) {
        setWorkspaces(null);
        setWorkspacesStale(false);
      } else {
        setWorkspacesStale(true);
      }
    } finally {
      if (!controller.signal.aborted) setWorkspacesLoading(false);
    }
  }, [api]);

  const loadAll = useCallback(
    async (options?: { forceRehydrate?: boolean }) => {
      await Promise.allSettled([
        loadPolicy(options),
        loadModels(),
        loadWorkspaces(),
      ]);
    },
    [loadModels, loadPolicy, loadWorkspaces],
  );

  useEffect(() => {
    void loadAll();
    return () => {
      policyAbortRef.current?.abort();
      modelsAbortRef.current?.abort();
      workspacesAbortRef.current?.abort();
    };
  }, [loadAll, refreshSignal]);

  const handleManualRefresh = () => {
    if (isDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    void loadAll({ forceRehydrate: true });
  };

  const canManage = policyResp?.can_manage === true;
  const canForceSkillsSync = hasWorkspaceSkillsSyncCapability(api.context, policyResp?.can_sync_skills);
  const formDisabled = !canManage || saving;
  const anyLoading = policyLoading || modelsLoading || workspacesLoading;

  const models: EnterpriseModelItemV1[] = modelsResp?.models ?? [];

  const matchedDefaultModel = useMemo(() => {
    if (!draft) return undefined;
    return models.find((m) => modelIdEquals(m.id, draft.defaultModelId));
  }, [draft, models]);

  const effectiveAllowedModels = useMemo(() => {
    if (!draft) return [];
    return dedupeModelIdsCaseInsensitive([...draft.selectedModelIds, draft.defaultModelId]);
  }, [draft]);

  const missingAllowedModels = useMemo(() => {
    if (!draft || draft.allowAllModels) return [];
    return effectiveAllowedModels.filter(
      (id) => !models.some((m) => modelIdEquals(m.id, id)),
    );
  }, [draft, effectiveAllowedModels, models]);

  const defaultModelMissingFromCatalog = Boolean(
    draft && !modelsLoading && !modelsError && !matchedDefaultModel,
  );

  // Build default model select options strictly from discovered models + explicit configured entry if missing (AUI-3230 / AUI-3236)
  const modelSelectOptions = useMemo(() => {
    const discovered = models.map((m) => ({
      value: m.id,
      label: `${m.display_name} (${m.provider})`,
    }));
    if (!draft) return discovered;
    if (matchedDefaultModel) return discovered;
    const configuredLabel = modelsError
      ? locale === "fr"
        ? `${draft.defaultModelId} — Configuré (catalogue indisponible)`
        : `${draft.defaultModelId} — Configured (catalog unavailable)`
      : locale === "fr"
        ? `${draft.defaultModelId} — Hors catalogue actuel`
        : `${draft.defaultModelId} — Not in current catalog`;
    return [{ value: draft.defaultModelId, label: configuredLabel }, ...discovered];
  }, [draft, locale, matchedDefaultModel, models, modelsError]);

  const selectedDefaultValue = draft
    ? (matchedDefaultModel ? matchedDefaultModel.id : draft.defaultModelId)
    : "";

  const idleSleepOptions = useMemo(
    () => formatIdleSleepOptions(draft?.idleSleepSecs ?? 3600, locale),
    [draft?.idleSleepSecs, locale],
  );

  const toggleAllowedModel = (modelId: string) => {
    if (!draft || formDisabled) return;
    setSelectionLimitNotice(false);
    setDraft((prev) => {
      if (!prev) return prev;
      if (hasModelId(prev.selectedModelIds, modelId)) {
        if (modelIdEquals(modelId, prev.defaultModelId)) return prev;
        const nextList = prev.selectedModelIds.filter((id) => !modelIdEquals(id, modelId));
        if (nextList.length === 0) return prev;
        return { ...prev, selectedModelIds: nextList };
      }
      const nextEffective = dedupeModelIdsCaseInsensitive([
        ...prev.selectedModelIds,
        prev.defaultModelId,
        modelId,
      ]);
      if (nextEffective.length > MAX_ALLOWED_MODELS) {
        setSelectionLimitNotice(true);
        return prev;
      }
      return {
        ...prev,
        selectedModelIds: dedupeModelIdsCaseInsensitive([...prev.selectedModelIds, modelId]),
      };
    });
  };

  const removeMissingAllowedModel = (modelId: string) => {
    if (!draft || formDisabled) return;
    if (modelIdEquals(modelId, draft.defaultModelId)) return;
    setSelectionLimitNotice(false);
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        selectedModelIds: prev.selectedModelIds.filter((id) => !modelIdEquals(id, modelId)),
      };
    });
  };

  const handleDefaultModelChange = (nextDefault: string) => {
    if (!draft || formDisabled) return;
    setSelectionLimitNotice(false);
    setConfirmKeepMissingDefault(false);
    setDraft((prev) => {
      if (!prev) return prev;
      if (prev.allowAllModels) {
        return { ...prev, defaultModelId: nextDefault };
      }
      if (hasModelId(prev.selectedModelIds, nextDefault)) {
        return { ...prev, defaultModelId: nextDefault };
      }
      const combined = dedupeModelIdsCaseInsensitive([...prev.selectedModelIds, nextDefault]);
      if (combined.length > MAX_ALLOWED_MODELS) {
        setSelectionLimitNotice(true);
        return prev;
      }
      return { ...prev, defaultModelId: nextDefault, selectedModelIds: combined };
    });
  };

  const handleStorageSliderChange = (value: number) => {
    if (!draft || formDisabled) return;
    const clamped = Math.min(MAX_STORAGE_MIB, Math.max(MIN_STORAGE_MIB, Math.round(value)));
    setDraft((prev) => (prev ? { ...prev, storageMib: clamped } : prev));
    setStorageInputText(String(clamped));
  };

  const handleStorageNumberChange = (raw: string) => {
    if (!draft || formDisabled) return;
    setStorageInputText(raw);
    if (raw.trim() === "") return;
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= MIN_STORAGE_MIB && parsed <= MAX_STORAGE_MIB) {
      setDraft((prev) => (prev ? { ...prev, storageMib: parsed } : prev));
    }
  };

  const handleStorageNumberBlur = () => {
    if (!draft) return;
    const parsed = Number(storageInputText);
    if (!Number.isFinite(parsed) || storageInputText.trim() === "") {
      setStorageInputText(String(draft.storageMib));
      return;
    }
    const clamped = Math.min(MAX_STORAGE_MIB, Math.max(MIN_STORAGE_MIB, Math.round(parsed)));
    setDraft((prev) => (prev ? { ...prev, storageMib: clamped } : prev));
    setStorageInputText(String(clamped));
  };

  const storageInputOutOfRange = useMemo(() => {
    if (!draft || storageInputText.trim() === "") return false;
    const parsed = Number(storageInputText);
    return !Number.isInteger(parsed) || parsed < MIN_STORAGE_MIB || parsed > MAX_STORAGE_MIB;
  }, [draft, storageInputText]);

  const handleSavePolicy = async (e: FormEvent) => {
    e.preventDefault();
    if (!canManage || !draft || saving || savingRef.current) return;
    setSaveError(null);

    if (storageInputOutOfRange) {
      setSaveError(
        new Error(
          localeRef.current === "fr"
            ? `La taille PVC doit être un entier compris entre ${MIN_STORAGE_MIB} et ${MAX_STORAGE_MIB} Mio.`
            : `PVC size must be an integer between ${MIN_STORAGE_MIB} and ${MAX_STORAGE_MIB} MiB.`,
        ),
      );
      return;
    }

    if (defaultModelMissingFromCatalog && !confirmKeepMissingDefault) {
      setSaveError(
        new Error(
          localeRef.current === "fr"
            ? `Le modèle par défaut « ${draft.defaultModelId} » est absent du catalogue actuel : choisissez un modèle découvert ou cochez la confirmation pour le reconduire explicitement.`
            : `Default model “${draft.defaultModelId}” is not in the current catalog: choose a discovered model or check the confirmation box to explicitly keep it.`,
        ),
      );
      return;
    }

    const clampedStorage = Math.min(MAX_STORAGE_MIB, Math.max(MIN_STORAGE_MIB, Math.round(draft.storageMib)));
    const allowed = draft.allowAllModels
      ? ["*"]
      : dedupeModelIdsCaseInsensitive([...draft.selectedModelIds, draft.defaultModelId]);

    if (!draft.allowAllModels && allowed.length > MAX_ALLOWED_MODELS) {
      setSelectionLimitNotice(true);
      setSaveError(
        new Error(
          localeRef.current === "fr"
            ? `La politique ne peut pas contenir plus de ${MAX_ALLOWED_MODELS} modèles autorisés.`
            : `Policy cannot contain more than ${MAX_ALLOWED_MODELS} allowed models.`,
        ),
      );
      return;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      const res = await api.updateEnterpriseWorkspacePolicy({
        instance_lifecycle_mode: draft.lifecycleMode,
        default_storage_mib: clampedStorage,
        default_idle_sleep_secs: draft.idleSleepSecs,
        allowed_model_ids: allowed,
        default_model_id: draft.defaultModelId,
        aifm_skills_auto_sync: draft.autoSyncSkills,
      });
      prevServerPolicyRef.current = res.policy;
      setPolicyResp((prev) =>
        prev
          ? {
              ...prev,
              policy: res.policy,
              updated_at: res.updated_at,
              updated_by: res.updated_by,
              is_default: false,
            }
          : prev,
      );
      setPolicyFetchedAt(new Date().toISOString());
      setPolicyStale(false);
      hydrateDraftFromPolicy(res.policy);
      // AUI-3565: Report saved policy honestly — never claim retroactive application to existing spaces
      toast.success(
        localeRef.current === "fr" ? "Politique d’entreprise enregistrée" : "Enterprise policy saved",
        localeRef.current === "fr"
          ? "Enregistrée dans la chaîne d’audit durable. S’applique aux nouveaux espaces et au prochain cycle."
          : "Committed to the durable audit chain. Applies to new workspaces and the next cycle.",
      );
    } catch (err) {
      setSaveError(err);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleForceSkillsSync = async (workspaceId: string) => {
    if (!canForceSkillsSync || syncingWsIdsRef.current.has(workspaceId)) return;
    syncingWsIdsRef.current.add(workspaceId);
    setSyncingWsIds((prev) => ({ ...prev, [workspaceId]: true }));
    try {
      const res = await api.syncPersistentWorkspaceSkills(workspaceId, "admin_policy_force_sync");
      setSyncOutcomeMap((prev) => ({
        ...prev,
        [workspaceId]: { status: res.status, syncedAt: res.synced_at },
      }));
      const outcome = describeSkillsSyncOutcome(res.status, localeRef.current);
      toast.success(outcome.toastTitle, outcome.toastBody);
    } catch (err) {
      toast.error(formatErrorForLocale(err, localeRef.current, t("unavailable")));
    } finally {
      syncingWsIdsRef.current.delete(workspaceId);
      setSyncingWsIds((prev) => {
        const next = { ...prev };
        delete next[workspaceId];
        return next;
      });
    }
  };

  const isDefaultPolicy = policyResp ? policyResp.is_default === true || !policyResp.updated_by : false;
  const policyErrorText = policyError ? formatErrorForLocale(policyError, locale, t("unavailable")) : null;
  const modelsErrorText = modelsError ? formatErrorForLocale(modelsError, locale, t("unavailable")) : null;
  const workspacesErrorText = workspacesError
    ? formatErrorForLocale(workspacesError, locale, t("unavailable"))
    : null;
  const saveErrorText = saveError ? formatErrorForLocale(saveError, locale, t("unavailable")) : null;

  return (
    <div className="space-y-6" data-testid="policies-admin-view">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)]">
            {locale === "fr" ? "Politique entreprise · Espaces & PVC" : "Enterprise Policy · Workspaces & PVC"}
          </h1>
          <p className="text-sm text-[var(--ovpt-text-secondary)]">
            {locale === "fr"
              ? "Définissez la persistance par défaut, la taille des volumes persistants (256–512 Mio), les modèles autorisés et la synchronisation AIFM pour l’organisation."
              : "Configure default lifecycle persistence, PVC sizing (256–512 MiB), allowed models, and AIFM skills sync organization-wide."}
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={handleManualRefresh}
          loading={anyLoading}
          data-testid="policies-refresh-btn"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("refresh")}</span>
        </Button>
      </div>

      {policyResp && !canManage ? (
        <div
          role="status"
          data-testid="policies-readonly-banner"
          className="flex items-center gap-2.5 rounded-xl border border-[var(--ovpt-info-border)] bg-[var(--ovpt-info-bg)] px-4 py-3 text-xs font-medium text-[var(--ovpt-info-ink)]"
        >
          <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            {locale === "fr"
              ? "Mode lecture seule (Auditeur) — la modification de la politique globale est réservée aux administrateurs d’organisation."
              : "Read-only mode (Auditor) — modifying enterprise workspace policy requires organization administrator privileges."}
          </span>
        </div>
      ) : null}

      {/* Policy Card: never render a prefilled form when initial policy read failed (AUI-3229 / AUI-3575) */}
      {policyLoading && !policyResp ? (
        <TableSkeleton rows={4} />
      ) : !policyResp || !draft ? (
        <Card data-testid="policy-load-error">
          <CardHeader
            icon={<Sliders className="h-4 w-4" aria-hidden="true" />}
            title={
              locale === "fr"
                ? "Politique par défaut des espaces Unleash"
                : "Default policy for Unleash workspaces"
            }
          />
          <div className="px-5 pb-5 space-y-4">
            <div
              role="alert"
              data-testid={
                isStorageUnavailableError(policyError)
                  ? "policy-storage-unavailable-alert"
                  : "policy-error-alert"
              }
              className="flex items-start gap-2.5 rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs text-[var(--ovpt-danger-ink)]"
            >
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1">
                <p className="font-semibold">
                  {isStorageUnavailableError(policyError)
                    ? locale === "fr"
                      ? "Capacité de stockage non prise en charge"
                      : "Storage capability unavailable"
                    : locale === "fr"
                      ? "Lecture de la politique impossible"
                      : "Unable to load enterprise policy"}
                </p>
                <p>{policyErrorText ?? t("unavailable")}</p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadPolicy({ forceRehydrate: true })}
                loading={policyLoading}
                data-testid="policy-retry-btn"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{locale === "fr" ? "Réessayer" : "Retry"}</span>
              </Button>
            </div>
          </div>
        </Card>
      ) : (
        <form onSubmit={(e) => void handleSavePolicy(e)} className="space-y-6" noValidate>
          <Card data-testid="policy-form-card">
            <CardHeader
              icon={<Sliders className="h-4 w-4" aria-hidden="true" />}
              title={
                locale === "fr"
                  ? "Politique par défaut des espaces Unleash"
                  : "Default policy for Unleash workspaces"
              }
              subtitle={
                <span data-testid="policy-timestamp-meta">
                  {isDefaultPolicy ? (
                    <>
                      {locale === "fr"
                        ? "Valeurs par défaut (jamais publiée) · Consulté "
                        : "Default values (never published) · Viewed "}
                      <RelativeTime iso={policyResp.updated_at} />
                    </>
                  ) : (
                    <>
                      {locale === "fr" ? "Dernière mise à jour : " : "Last updated: "}
                      <RelativeTime iso={policyResp.updated_at} />
                      {policyResp.updated_by ? ` · ${policyResp.updated_by}` : ""}
                    </>
                  )}
                </span>
              }
              action={
                isDirty ? (
                  <Badge tone="amber" data-testid="policy-dirty-badge">
                    {locale === "fr" ? "Modifications non enregistrées" : "Unsaved changes"}
                  </Badge>
                ) : undefined
              }
            />

            <div className="px-5 pb-5 space-y-6">
              {policyStale && policyErrorText ? (
                <div
                  role="alert"
                  data-testid="policy-stale-banner"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-4 py-3 text-xs text-[var(--amber-ink)]"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>
                      {locale === "fr"
                        ? "Actualisation échouée — valeurs potentiellement périmées"
                        : "Refresh failed — displayed policy may be stale"}
                      {policyFetchedAt ? (
                        <>
                          {" ("}
                          <RelativeTime iso={policyFetchedAt} />
                          {")"}
                        </>
                      ) : null}
                      {` : ${policyErrorText}`}
                    </span>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void loadPolicy()}
                    loading={policyLoading}
                    data-testid="policy-stale-retry-btn"
                  >
                    {locale === "fr" ? "Réessayer" : "Retry"}
                  </Button>
                </div>
              ) : null}

              {serverUpdatedNotice ? (
                <div
                  role="status"
                  data-testid="policy-server-updated-banner"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-info-border)] bg-[var(--ovpt-info-bg)] px-4 py-3 text-xs text-[var(--ovpt-info-ink)]"
                >
                  <span>
                    {locale === "fr"
                      ? "La politique serveur a changé pendant votre édition. Votre brouillon local a été conservé."
                      : "The server policy changed while you were editing. Your local draft was preserved."}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={saving}
                    onClick={() => hydrateDraftFromPolicy(policyResp.policy)}
                    data-testid="policy-apply-server-btn"
                  >
                    {locale === "fr" ? "Charger la version serveur" : "Load server version"}
                  </Button>
                </div>
              ) : null}

              {saveErrorText ? (
                <div
                  role="alert"
                  data-testid="policy-save-error"
                  className="rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs text-[var(--ovpt-danger-ink)]"
                >
                  {saveErrorText}
                </div>
              ) : null}

              {/* Lifecycle mode */}
              <fieldset className="space-y-2.5" disabled={formDisabled}>
                <legend className="text-xs font-semibold text-[var(--ovpt-text-primary)]">
                  {locale === "fr" ? "Mode de cycle de vie des espaces" : "Workspace lifecycle mode"}
                </legend>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {(["persistent", "ephemeral"] as const).map((mode) => {
                    const active = draft.lifecycleMode === mode;
                    return (
                      <label
                        key={mode}
                        className={cn(
                          "flex items-start gap-3 rounded-xl border p-4 cursor-pointer transition-colors",
                          active
                            ? "border-[var(--ovpt-accent)] bg-[var(--ovpt-accent-subtle)]"
                            : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)]",
                          formDisabled && "opacity-75 cursor-not-allowed",
                        )}
                      >
                        <input
                          type="radio"
                          name="instance_lifecycle_mode"
                          value={mode}
                          checked={active}
                          disabled={formDisabled}
                          onChange={() => setDraft((prev) => (prev ? { ...prev, lifecycleMode: mode } : prev))}
                          className="mt-0.5"
                        />
                        <div className="space-y-0.5">
                          <span className="text-sm font-semibold text-[var(--ovpt-text-primary)]">
                            {mode === "persistent"
                              ? locale === "fr"
                                ? "Persistant (recommandé)"
                                : "Persistent (recommended)"
                              : locale === "fr"
                                ? "Éphémère"
                                : "Ephemeral"}
                          </span>
                          <p className="text-xs text-[var(--ovpt-text-secondary)]">
                            {mode === "persistent"
                              ? locale === "fr"
                                ? "Conserve /workspace/work et les compétences synchronisées au redémarrage."
                                : "Preserves /workspace/work and synchronized skills across restarts."
                              : locale === "fr"
                                ? "Recrée un environnement vierge à chaque nouvelle session."
                                : "Provisions a clean environment on every new session."}
                          </p>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </fieldset>

              {/* PVC Size 256-512 MiB (slider + exact integer input, AUI-3567) & Auto-Sleep (AUI-3235) */}
              <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="policy-storage-mib"
                      className="text-xs font-semibold text-[var(--ovpt-text-primary)] inline-flex items-center gap-1.5"
                    >
                      <HardDrive className="h-3.5 w-3.5 text-[var(--ovpt-accent)]" aria-hidden="true" />
                      <span>
                        {locale === "fr"
                          ? "Taille PVC par défaut (256–512 Mio)"
                          : "Default PVC size (256–512 MiB)"}
                      </span>
                    </label>
                    <Badge tone="indigo" data-testid="policy-storage-badge">
                      {draft.storageMib} {locale === "fr" ? "Mio" : "MiB"}
                    </Badge>
                  </div>
                  <input
                    id="policy-storage-mib"
                    type="range"
                    min={MIN_STORAGE_MIB}
                    max={MAX_STORAGE_MIB}
                    step={1}
                    value={draft.storageMib}
                    disabled={formDisabled}
                    onChange={(e) => handleStorageSliderChange(Number(e.target.value))}
                    data-testid="policy-storage-slider"
                    className="h-7 min-h-[28px] w-full cursor-pointer disabled:cursor-not-allowed"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center gap-1.5">
                      <label htmlFor="policy-storage-mib-number" className="sr-only">
                        {locale === "fr"
                          ? "Taille PVC exacte en Mio (256 à 512)"
                          : "Exact PVC size in MiB (256 to 512)"}
                      </label>
                      <input
                        id="policy-storage-mib-number"
                        type="number"
                        min={MIN_STORAGE_MIB}
                        max={MAX_STORAGE_MIB}
                        step={1}
                        value={storageInputText}
                        disabled={formDisabled}
                        aria-invalid={storageInputOutOfRange || undefined}
                        onChange={(e) => handleStorageNumberChange(e.target.value)}
                        onBlur={handleStorageNumberBlur}
                        data-testid="policy-storage-number-input"
                        className="ovpt-input h-9 w-24 text-sm font-mono"
                      />
                      <span className="text-xs text-[var(--ovpt-text-secondary)]">
                        {locale === "fr" ? "Mio" : "MiB"}
                      </span>
                    </div>
                    {STORAGE_PRESETS_MIB.map((preset) => (
                      <Button
                        key={preset}
                        type="button"
                        size="sm"
                        variant={draft.storageMib === preset ? "primary" : "secondary"}
                        disabled={formDisabled}
                        onClick={() => handleStorageSliderChange(preset)}
                        data-testid={`policy-storage-preset-${preset}`}
                      >
                        {preset} {locale === "fr" ? "Mio" : "MiB"}
                      </Button>
                    ))}
                  </div>
                  {storageInputOutOfRange ? (
                    <p role="alert" className="text-xs text-[var(--ovpt-danger-ink)]">
                      {locale === "fr"
                        ? `Saisissez un entier entre ${MIN_STORAGE_MIB} et ${MAX_STORAGE_MIB} Mio.`
                        : `Enter an integer between ${MIN_STORAGE_MIB} and ${MAX_STORAGE_MIB} MiB.`}
                    </p>
                  ) : null}
                </div>

                <div className="space-y-2">
                  <label
                    htmlFor="policy-idle-sleep"
                    className="block text-xs font-semibold text-[var(--ovpt-text-primary)]"
                  >
                    {locale === "fr" ? "Délai d’auto-veille" : "Auto-sleep idle timeout"}
                  </label>
                  <RadixSelect
                    id="policy-idle-sleep"
                    value={String(draft.idleSleepSecs)}
                    disabled={formDisabled}
                    onValueChange={(v) =>
                      setDraft((prev) => (prev ? { ...prev, idleSleepSecs: Number(v) } : prev))
                    }
                    placeholder={locale === "fr" ? "Choisir un délai" : "Select timeout"}
                    className="w-full h-10"
                    dataTestId="policy-idle-sleep-select"
                    options={idleSleepOptions}
                  />
                  <p className="text-xs text-[var(--ovpt-text-secondary)]">
                    {locale === "fr"
                      ? "Met l’espace en veille après inactivité tout en conservant le volume PVC."
                      : "Puts idle spaces to sleep while keeping the PVC volume intact."}
                  </p>
                </div>
              </div>

              {/* Dynamic Models & Default Model (AUI-3230 / AUI-3236 / AUI-3568 / AUI-3569 / AUI-3578) */}
              <div className="space-y-4 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-4">
                {modelsErrorText ? (
                  <div
                    role="alert"
                    data-testid="policy-models-error"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3 py-2 text-xs text-[var(--amber-ink)]"
                  >
                    <span>
                      {locale === "fr"
                        ? `Catalogue des modèles indisponible : ${modelsErrorText}`
                        : `Model catalog unavailable: ${modelsErrorText}`}
                      {modelsStale && modelsResp
                        ? locale === "fr"
                          ? " (dernier catalogue lu conservé)"
                          : " (retaining last read catalog)"
                        : ""}
                    </span>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => void loadModels()}
                      loading={modelsLoading}
                      data-testid="policy-models-retry-btn"
                    >
                      {locale === "fr" ? "Réessayer le catalogue" : "Retry catalog"}
                    </Button>
                  </div>
                ) : null}

                {modelsResp?.truncated ? (
                  <div
                    role="status"
                    data-testid="policy-models-truncated-notice"
                    className="rounded-lg border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3 py-2 text-xs text-[var(--amber-ink)]"
                  >
                    {locale === "fr"
                      ? `Catalogue partiel : la découverte est limitée aux ${modelsResp.discovery_limit ?? 128} premières entrées.`
                      : `Partial catalog: discovery is limited to the first ${modelsResp.discovery_limit ?? 128} entries.`}
                  </div>
                ) : null}

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="policy-default-model"
                      className="block text-xs font-semibold text-[var(--ovpt-text-primary)]"
                    >
                      {locale === "fr" ? "Modèle IA par défaut" : "Default AI model"}
                    </label>
                    <RadixSelect
                      id="policy-default-model"
                      value={selectedDefaultValue}
                      disabled={formDisabled}
                      onValueChange={handleDefaultModelChange}
                      placeholder={locale === "fr" ? "Sélectionner un modèle" : "Select a model"}
                      className="w-full h-10"
                      dataTestId="policy-default-model-select"
                      options={modelSelectOptions}
                    />
                    {defaultModelMissingFromCatalog ? (
                      <div className="space-y-1.5" data-testid="policy-default-model-missing">
                        <p role="status" className="text-xs text-[var(--amber-ink)]">
                          {locale === "fr"
                            ? `Le modèle configuré « ${draft.defaultModelId} » est absent du catalogue actuel. Choisissez un modèle découvert ou confirmez explicitement son maintien.`
                            : `Configured model “${draft.defaultModelId}” is not present in the current catalog. Select a discovered model or explicitly confirm keeping it.`}
                        </p>
                        {canManage ? (
                          <label className="inline-flex items-center gap-2 text-xs text-[var(--ovpt-text-primary)] cursor-pointer">
                            <input
                              type="checkbox"
                              checked={confirmKeepMissingDefault}
                              disabled={formDisabled}
                              onChange={(e) => setConfirmKeepMissingDefault(e.target.checked)}
                              data-testid="policy-confirm-missing-default"
                            />
                            <span>
                              {locale === "fr"
                                ? `Reconduire explicitement « ${draft.defaultModelId} » (hors catalogue)`
                                : `Explicitly keep “${draft.defaultModelId}” (not in catalog)`}
                            </span>
                          </label>
                        ) : null}
                      </div>
                    ) : null}
                    {!modelsLoading && !modelsError && modelsResp && models.length === 0 ? (
                      <p
                        data-testid="policy-models-empty-notice"
                        className="text-xs text-[var(--ovpt-text-secondary)]"
                      >
                        {locale === "fr"
                          ? "Aucun modèle découvert par la source — seul l’identifiant configuré est affiché sans fournisseur supposé."
                          : "No models discovered by the source — only the configured identifier is shown without an assumed provider."}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-3.5 py-2.5 self-end min-h-10">
                    <span className="text-xs font-medium text-[var(--ovpt-text-primary)]">
                      {locale === "fr"
                        ? "Autoriser tous les modèles du catalogue (*)"
                        : "Allow all catalog models (*)"}
                    </span>
                    <ToggleSwitch
                      checked={draft.allowAllModels}
                      disabled={formDisabled}
                      onCheckedChange={(checked) => {
                        setSelectionLimitNotice(false);
                        setDraft((prev) => {
                          if (!prev) return prev;
                          if (checked) return { ...prev, allowAllModels: true };
                          const nextSelected = hasModelId(prev.selectedModelIds, prev.defaultModelId)
                            ? prev.selectedModelIds
                            : dedupeModelIdsCaseInsensitive([...prev.selectedModelIds, prev.defaultModelId]);
                          return {
                            ...prev,
                            allowAllModels: false,
                            selectedModelIds: nextSelected,
                          };
                        });
                      }}
                      aria-label={
                        locale === "fr"
                          ? "Autoriser tous les modèles du catalogue"
                          : "Allow all catalog models"
                      }
                    />
                  </div>
                </div>

                {/* Restricted mode selection — ALWAYS shown when !allowAllModels, even if catalog is empty/unavailable (AUI-3230 / AUI-3568 / AUI-3578) */}
                {!draft.allowAllModels ? (
                  <div className="space-y-3" data-testid="policy-restricted-models-section">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-[var(--ovpt-text-secondary)]">
                        {locale === "fr" ? "Sélection des modèles autorisés" : "Select allowed models"}
                      </p>
                      <Badge
                        tone={effectiveAllowedModels.length >= MAX_ALLOWED_MODELS ? "amber" : "neutral"}
                        data-testid="policy-allowed-models-count"
                      >
                        {locale === "fr"
                          ? `${effectiveAllowedModels.length} / ${MAX_ALLOWED_MODELS} (modèle par défaut inclus)`
                          : `${effectiveAllowedModels.length} / ${MAX_ALLOWED_MODELS} (default model included)`}
                      </Badge>
                    </div>

                    {selectionLimitNotice || effectiveAllowedModels.length >= MAX_ALLOWED_MODELS ? (
                      <p
                        role="status"
                        data-testid="policy-allowed-models-limit-notice"
                        className="text-xs text-[var(--amber-ink)]"
                      >
                        {locale === "fr"
                          ? `Plafond atteint : la politique accepte au maximum ${MAX_ALLOWED_MODELS} modèles autorisés (modèle par défaut inclus).`
                          : `Limit reached: policy allows at most ${MAX_ALLOWED_MODELS} models (including the default model).`}
                      </p>
                    ) : null}

                    {models.length > 0 ? (
                      <div className="flex flex-wrap gap-2">
                        {models.map((m) => {
                          const checked = hasModelId(effectiveAllowedModels, m.id);
                          const isDefault = modelIdEquals(m.id, draft.defaultModelId);
                          const atLimit = !checked && effectiveAllowedModels.length >= MAX_ALLOWED_MODELS;
                          return (
                            <label
                              key={m.id}
                              className={cn(
                                "inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium",
                                formDisabled || isDefault || atLimit
                                  ? "cursor-not-allowed opacity-75"
                                  : "cursor-pointer",
                                checked
                                  ? "border-[var(--ovpt-accent)] bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                                  : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)]",
                              )}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={formDisabled || isDefault || atLimit}
                                onChange={() => toggleAllowedModel(m.id)}
                                data-testid={`policy-model-checkbox-${m.id}`}
                              />
                              <span>{m.display_name}</span>
                              {isDefault ? (
                                <span className="text-[11px] opacity-75">
                                  ({locale === "fr" ? "défaut" : "default"})
                                </span>
                              ) : null}
                            </label>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-xs text-[var(--ovpt-text-secondary)]">
                        {modelsErrorText
                          ? locale === "fr"
                            ? "Aucun modèle découvert disponible pour l’ajout tant que le catalogue est indisponible."
                            : "No discovered models available to add while the catalog is unavailable."
                          : locale === "fr"
                            ? "Aucun modèle découvert dans le catalogue actuel."
                            : "No discovered models in the current catalog."}
                      </p>
                    )}

                    {/* Out-of-catalog configured models with explicit Remove action (AUI-3578) */}
                    {missingAllowedModels.length > 0 ? (
                      <div
                        data-testid="policy-missing-allowed-models"
                        className="space-y-2 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-bg)] p-3"
                      >
                        <p className="text-xs font-semibold text-[var(--amber-ink)]">
                          {locale === "fr"
                            ? "Modèles autorisés hors catalogue actuel"
                            : "Allowed models not in current catalog"}
                        </p>
                        <div className="flex flex-wrap gap-2">
                          {missingAllowedModels.map((id) => {
                            const isDefault = modelIdEquals(id, draft.defaultModelId);
                            return (
                              <span
                                key={id}
                                data-testid={`policy-missing-model-${id}`}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--amber-border)] bg-[var(--ovpt-surface)] px-2.5 py-1 text-xs text-[var(--ovpt-text-primary)]"
                              >
                                <span className="font-mono">{id}</span>
                                <span className="text-[11px] text-[var(--ovpt-text-secondary)]">
                                  {isDefault
                                    ? locale === "fr"
                                      ? "(défaut)"
                                      : "(default)"
                                    : locale === "fr"
                                      ? "(hors catalogue)"
                                      : "(not in catalog)"}
                                </span>
                                {!isDefault && canManage ? (
                                  <button
                                    type="button"
                                    disabled={formDisabled}
                                    onClick={() => removeMissingAllowedModel(id)}
                                    data-testid={`policy-remove-missing-model-${id}`}
                                    aria-label={
                                      locale === "fr"
                                        ? `Retirer ${id} des modèles autorisés`
                                        : `Remove ${id} from allowed models`
                                    }
                                    className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--ovpt-surface-elevated)] disabled:cursor-not-allowed disabled:opacity-50"
                                  >
                                    <X className="h-3 w-3" aria-hidden="true" />
                                  </button>
                                ) : null}
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* AIFM Skills Auto-Sync */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-3.5">
                <div className="space-y-0.5">
                  <p className="text-sm font-semibold text-[var(--ovpt-text-primary)] inline-flex items-center gap-1.5">
                    <Sparkles className="h-4 w-4 text-[var(--ovpt-accent)]" aria-hidden="true" />
                    <span>
                      {locale === "fr"
                        ? "Synchronisation automatique des compétences AIFM"
                        : "Automatic AIFM skills synchronization"}
                    </span>
                  </p>
                  <p className="text-xs text-[var(--ovpt-text-secondary)]">
                    {locale === "fr"
                      ? "Active la synchronisation automatique des compétences publiées dans l’Atelier AIFM vers /workspace/.unleash/skills/ au démarrage et par cycle."
                      : "Enables automatic synchronization of published AIFM Studio skills into /workspace/.unleash/skills/ at boot and per cycle."}
                  </p>
                </div>
                <ToggleSwitch
                  checked={draft.autoSyncSkills}
                  disabled={formDisabled}
                  onCheckedChange={(checked) =>
                    setDraft((prev) => (prev ? { ...prev, autoSyncSkills: checked } : prev))
                  }
                  aria-label={
                    locale === "fr"
                      ? "Synchronisation automatique des compétences AIFM"
                      : "Automatic AIFM skills sync"
                  }
                />
              </div>

              {/* Honest scope note (AUI-3565) */}
              <p
                data-testid="policy-scope-note"
                className="text-xs text-[var(--ovpt-text-secondary)]"
              >
                {locale === "fr"
                  ? "Portée : la politique enregistrée s’applique aux nouveaux espaces créés et aux prochains cycles. Les volumes et paramètres des espaces déjà démarrés ne sont pas modifiés rétroactivement."
                  : "Scope: the saved policy governs newly provisioned workspaces and subsequent cycles. Already-running workspace volumes and settings are not modified retroactively."}
              </p>

              {canManage ? (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-[var(--ovpt-border)]">
                  <span className="inline-flex items-start sm:items-center gap-2 text-xs text-[var(--ovpt-text-secondary)]">
                    <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--ovpt-ok-solid)] mt-0.5 sm:mt-0" aria-hidden="true" />
                    <span>
                      {locale === "fr"
                        ? "Chaque changement est audité avant effet."
                        : "Every policy change is audited before effect."}
                    </span>
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {isDirty ? (
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={saving}
                        onClick={() => hydrateDraftFromPolicy(policyResp.policy)}
                        data-testid="policy-reset-draft-btn"
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{locale === "fr" ? "Réinitialiser" : "Reset draft"}</span>
                      </Button>
                    ) : null}
                    <Button
                      type="submit"
                      variant="primary"
                      loading={saving}
                      disabled={storageInputOutOfRange}
                      data-testid="policy-save-btn"
                      className="w-full sm:w-auto shrink-0"
                    >
                      <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>{t("saveChanges")}</span>
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </Card>
        </form>
      )}

      {/* Workspace AIFM Skills Sync Status & Force Trigger (AUI-3231 / AUI-3232 / AUI-3225 / AUI-3237 / AUI-3238 / AUI-3562) */}
      <Card data-testid="policy-workspaces-sync-card">
        <CardHeader
          icon={<Sparkles className="h-4 w-4" aria-hidden="true" />}
          title={
            locale === "fr"
              ? "Synchronisation AIFM par espace Unleash"
              : "AIFM synchronization per Unleash workspace"
          }
          subtitle={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>
                {locale === "fr"
                  ? "Planifiez une synchronisation des compétences publiées sur un espace persistant."
                  : "Schedule a sync of published AIFM skills onto a persistent workspace."}
              </span>
              {workspacesFetchedAt ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {locale === "fr" ? "Dernière lecture : " : "Last read: "}
                    <RelativeTime iso={workspacesFetchedAt} />
                  </span>
                </>
              ) : null}
            </span>
          }
          action={
            <div className="flex flex-wrap items-center gap-2">
              {policyResp ? (
                <Badge
                  tone={policyResp.policy.aifm_skills_auto_sync ? "emerald" : "neutral"}
                  data-testid="policy-autosync-option-badge"
                >
                  {policyResp.policy.aifm_skills_auto_sync
                    ? locale === "fr"
                      ? "Option auto-sync : activée"
                      : "Auto-sync option: enabled"
                    : locale === "fr"
                      ? "Option auto-sync : désactivée"
                      : "Auto-sync option: disabled"}
                </Badge>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadWorkspaces()}
                loading={workspacesLoading}
                data-testid="policy-workspaces-retry-btn"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{locale === "fr" ? "Recharger" : "Reload"}</span>
              </Button>
            </div>
          }
        />

        <div className="px-5 pb-5 space-y-3">
          {policyResp && canManage && !canForceSkillsSync ? (
            <div
              role="status"
              data-testid="policy-sync-capability-notice"
              className="flex items-center gap-2 rounded-xl border border-[var(--ovpt-info-border)] bg-[var(--ovpt-info-bg)] px-3.5 py-2.5 text-xs text-[var(--ovpt-info-ink)]"
            >
              <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                {locale === "fr"
                  ? "Le déclenchement manuel de synchronisation requiert un droit de contrôle d’espace (manage_memberships, manage_grants, stop_session ou settle_execution)."
                  : "Forcing skills synchronization requires a workspace control capability (manage_memberships, manage_grants, stop_session, or settle_execution)."}
              </span>
            </div>
          ) : null}

          {workspacesStale && workspacesErrorText && workspaces !== null ? (
            <div
              role="alert"
              data-testid="policy-workspaces-stale-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
            >
              <span>
                {locale === "fr"
                  ? `Actualisation de la liste échouée (données potentiellement périmées) : ${workspacesErrorText}`
                  : `Workspace list refresh failed (data may be stale): ${workspacesErrorText}`}
              </span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadWorkspaces()}
                loading={workspacesLoading}
              >
                {locale === "fr" ? "Réessayer" : "Retry"}
              </Button>
            </div>
          ) : null}

          {workspacesLoading && workspaces === null ? (
            <div data-testid="policy-workspaces-loading">
              <TableSkeleton rows={2} />
            </div>
          ) : workspaces === null ? (
            <div
              role="alert"
              data-testid="policy-workspaces-error"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs text-[var(--ovpt-danger-ink)]"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {locale === "fr"
                    ? `Impossible de charger la liste des espaces : ${workspacesErrorText ?? t("unavailable")}`
                    : `Unable to load workspaces list: ${workspacesErrorText ?? t("unavailable")}`}
                </span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadWorkspaces()}
                loading={workspacesLoading}
                data-testid="policy-workspaces-error-retry-btn"
              >
                {locale === "fr" ? "Réessayer" : "Retry"}
              </Button>
            </div>
          ) : workspaces.length === 0 ? (
            <p
              data-testid="policy-workspaces-empty"
              className="text-xs text-[var(--ovpt-text-secondary)] py-2"
            >
              {locale === "fr"
                ? "Aucun espace Unleash persistant enregistré sur cette organisation."
                : "No persistent Unleash workspaces registered for this organization."}
            </p>
          ) : (
            <div
              className="ag-table-wrap"
              tabIndex={0}
              role="region"
              aria-label={locale === "fr" ? "Synchronisation AIFM" : "AIFM sync"}
            >
              <table className="ag-table ag-table-stack">
                <thead>
                  <tr>
                    <th>{locale === "fr" ? "Espace" : "Space"}</th>
                    <th>{t("ownerColumn")}</th>
                    <th>{t("status")}</th>
                    <th>{locale === "fr" ? "Dernière sync observée" : "Last observed sync"}</th>
                    <th className="text-right">{t("actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {workspaces.map((ws) => {
                    const st = workspaceStateMeta(ws.state, locale);
                    const outcome = syncOutcomeMap[ws.workspace_id];
                    const isRowSyncing = Boolean(syncingWsIds[ws.workspace_id]);
                    return (
                      <tr key={ws.workspace_id} data-testid={`policy-ws-row-${ws.workspace_id}`}>
                        <td
                          data-label={locale === "fr" ? "Espace" : "Space"}
                          className="font-semibold text-[var(--ovpt-text-primary)]"
                        >
                          {stripBidiControls(ws.label)}
                        </td>
                        <td data-label={t("ownerColumn")} className="text-[var(--ovpt-text-secondary)]">
                          {stripBidiControls(ws.owner_display_name)}
                        </td>
                        <td data-label={t("status")}>
                          <Badge
                            tone={st.tone}
                            dot={st.dot}
                            pulse={st.pulse}
                            data-testid={`policy-ws-state-${ws.workspace_id}`}
                          >
                            {st.label}
                          </Badge>
                        </td>
                        <td
                          data-label={locale === "fr" ? "Dernière sync observée" : "Last observed sync"}
                          className="text-xs text-[var(--ovpt-text-secondary)]"
                          data-testid={`policy-sync-status-${ws.workspace_id}`}
                        >
                          {outcome ? (
                            <span className="inline-flex flex-wrap items-center gap-1.5">
                              <Badge tone={outcome.status === "scheduled_for_running_workspace" ? "indigo" : "amber"}>
                                {describeSkillsSyncOutcome(outcome.status, locale).badgeLabel}
                              </Badge>
                              <RelativeTime iso={outcome.syncedAt} />
                            </span>
                          ) : (
                            <span>
                              {locale === "fr"
                                ? "Aucune synchronisation observée"
                                : "No synchronization observed"}
                            </span>
                          )}
                        </td>
                        <td data-label={t("actions")} className="text-right">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={!canForceSkillsSync || ws.state === "KILLED"}
                            loading={isRowSyncing}
                            onClick={() => void handleForceSkillsSync(ws.workspace_id)}
                            data-testid={`policy-sync-skills-btn-${ws.workspace_id}`}
                          >
                            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>
                              {locale === "fr" ? "Forcer la synchronisation AIFM" : "Force AIFM sync"}
                            </span>
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>

      {/* Confirm discarding unsaved policy draft on manual refresh (AUI-3233) */}
      <ConfirmDialog
        open={discardConfirmOpen}
        onClose={() => setDiscardConfirmOpen(false)}
        onConfirm={() => {
          setDiscardConfirmOpen(false);
          void loadAll({ forceRehydrate: true });
        }}
        title={
          locale === "fr"
            ? "Abandonner les modifications non enregistrées ?"
            : "Discard unsaved policy changes?"
        }
        body={
          locale === "fr"
            ? "L’actualisation remplacera votre brouillon de politique par les valeurs actuelles du serveur."
            : "Refreshing will replace your local policy draft with the current server values."
        }
        confirmLabel={locale === "fr" ? "Actualiser et abandonner" : "Refresh and discard"}
        confirmVariant="danger"
        dataTestId="policy-discard-confirm"
      />
    </div>
  );
}
