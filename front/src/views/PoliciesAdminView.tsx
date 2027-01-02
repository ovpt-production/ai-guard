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
import { formatControlErrorForLocale } from "../human-messages.ts";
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
import { getLocaleDefinition, pickLocalizedValue, translateMessage } from "../i18n/locales/index.ts";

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
  const base = pickLocalizedValue(locale, { fr: IDLE_SLEEP_OPTIONS_FR, en: IDLE_SLEEP_OPTIONS_EN });
  if ((STANDARD_IDLE_SLEEP_SECS as readonly number[]).includes(currentSecs)) {
    return base;
  }
  const mins = Math.floor(currentSecs / 60);
  const remSecs = currentSecs % 60;
  const formattedSecs = currentSecs.toLocaleString(getLocaleDefinition(locale).intlTag);
  const customLabel =
    (remSecs === 0 ? translateMessage(locale, "PoliciesAdminView.minutes_s_custom_value_9a2347", { v0: mins, v1: formattedSecs }) : translateMessage(locale, "PoliciesAdminView.m_s_s_custom_value_4fdd4d", { v0: mins, v1: remSecs, v2: formattedSecs }));
  return [{ value: String(currentSecs), label: customLabel }, ...base];
}

export function workspaceStateMeta(
  state: PersistentWorkspaceStateV1,
  locale: "fr" | "en",
): { label: string; tone: BadgeTone; dot: boolean; pulse: boolean } {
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

export function describeSkillsSyncOutcome(
  status: string,
  locale: "fr" | "en",
): { badgeLabel: string; toastTitle: string; toastBody: string } {
  if (status === "scheduled_for_running_workspace") {
    return {
      badgeLabel: translateMessage(locale, "PoliciesAdminView.syncScheduledBadge"),
      toastTitle: translateMessage(locale, "PoliciesAdminView.syncScheduledTitle"),
      toastBody: translateMessage(locale, "PoliciesAdminView.syncScheduledBody"),
    };
  }
  if (status === "queued_for_next_start") {
    return {
      badgeLabel: translateMessage(locale, "PoliciesAdminView.syncQueuedBadge"),
      toastTitle: translateMessage(locale, "PoliciesAdminView.syncQueuedTitle"),
      toastBody: translateMessage(locale, "PoliciesAdminView.syncQueuedBody"),
    };
  }
  return {
    badgeLabel: translateMessage(locale, "PoliciesAdminView.syncRecordedBadge", { v0: status }),
    toastTitle: translateMessage(locale, "PoliciesAdminView.syncRecordedTitle"),
    toastBody: translateMessage(locale, "PoliciesAdminView.syncRecordedBody", { v0: status }),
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
    return translateMessage(locale, "PoliciesAdminView.enterprise_workspace_policy_0d04e9");
  }
  return formatControlErrorForLocale(
    err,
    locale,
    err instanceof Error && err.message.trim() ? err.message : fallback,
  );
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
  const policyMutationEpochRef = useRef(0);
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
      const startEpoch = policyMutationEpochRef.current;
      setPolicyLoading(true);
      setPolicyError(null);
      try {
        const res = await api.enterpriseWorkspacePolicy(controller.signal);
        if (controller.signal.aborted || startEpoch !== policyMutationEpochRef.current) return;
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
        if (
          controller.signal.aborted ||
          startEpoch !== policyMutationEpochRef.current ||
          err instanceof HumanSuperseded
        ) {
          return;
        }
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
        if (
          policyAbortRef.current === controller &&
          !controller.signal.aborted &&
          startEpoch === policyMutationEpochRef.current
        ) {
          policyAbortRef.current = null;
          setPolicyLoading(false);
        }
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
      ? t("PoliciesAdminView.configured_catalog_unavailab_33550f", { v0: draft.defaultModelId })
      : t("PoliciesAdminView.not_in_current_catalog_3c4f2d", { v0: draft.defaultModelId });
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
          translateMessage(localeRef.current, "PoliciesAdminView.storage_size_must_be_an_inte_96a0f5", { v0: MIN_STORAGE_MIB, v1: MAX_STORAGE_MIB }),
        ),
      );
      return;
    }

    if (defaultModelMissingFromCatalog && !confirmKeepMissingDefault) {
      setSaveError(
        new Error(
          translateMessage(localeRef.current, "PoliciesAdminView.default_model_is_not_in_the_288a62", { v0: draft.defaultModelId }),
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
          translateMessage(localeRef.current, "PoliciesAdminView.policy_cannot_contain_more_t_811581", { v0: MAX_ALLOWED_MODELS }),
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
      policyMutationEpochRef.current += 1;
      if (policyAbortRef.current) {
        policyAbortRef.current.abort();
        policyAbortRef.current = null;
      }
      setPolicyLoading(false);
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
        translateMessage(localeRef.current, "PoliciesAdminView.enterprise_policy_saved_b1fd91"),
        translateMessage(localeRef.current, "PoliciesAdminView.committed_to_the_durable_aud_128107"),
      );
    } catch (err) {
      setSaveError(err);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleForceSkillsSync = async (
    workspaceId: string,
  ): Promise<"scheduled" | "queued" | "recorded" | "busy" | "failed"> => {
    if (!canForceSkillsSync || syncingWsIdsRef.current.has(workspaceId)) return "busy";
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
      if (res.status === "scheduled_for_running_workspace") return "scheduled";
      if (res.status === "queued_for_next_start") return "queued";
      return "recorded";
    } catch (err) {
      toast.error(formatErrorForLocale(err, localeRef.current, t("unavailable")));
      return "failed";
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
            {t("PoliciesAdminView.enterprise_policy_workspaces_f5f704")}
          </h1>
          <p className="text-sm text-[var(--ovpt-text-secondary)]">
            {t("PoliciesAdminView.configure_default_lifecycle_a7b627")}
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
            {t("PoliciesAdminView.read_only_mode_auditor_modif_56f484")}
          </span>
        </div>
      ) : null}

      {/* Policy Card: never render a prefilled form when initial policy read failed (AUI-3229 / AUI-3575) */}
      {policyLoading && !policyResp ? (
        <TableSkeleton data-testid="policies-admin-loading" rows={4} />
      ) : !policyResp || !draft ? (
        <Card data-testid="policy-load-error">
          <CardHeader
            icon={<Sliders className="h-4 w-4" aria-hidden="true" />}
            title={
              t("PoliciesAdminView.default_policy_for_unleash_w_80cab5")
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
                    ? t("PoliciesAdminView.storage_capability_unavailab_9711cb")
                    : t("PoliciesAdminView.unable_to_load_enterprise_po_6734c1")}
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
                <span>{t("retry")}</span>
              </Button>
            </div>
          </div>
        </Card>
      ) : (
        <form data-testid="policies-admin-form-default-policy-for" onSubmit={(e) => void handleSavePolicy(e)} className="space-y-6" noValidate>
          <Card data-testid="policy-form-card">
            <CardHeader
              icon={<Sliders className="h-4 w-4" aria-hidden="true" />}
              title={
                t("PoliciesAdminView.default_policy_for_unleash_w_80cab5")
              }
              subtitle={
                <span data-testid="policy-timestamp-meta">
                  {isDefaultPolicy ? (
                    <>
                      {t("PoliciesAdminView.default_values_never_publish_968f6d")}
                      <RelativeTime iso={policyResp.updated_at} />
                    </>
                  ) : (
                    <>
                      {t("PoliciesAdminView.last_updated_59390f")}
                      <RelativeTime iso={policyResp.updated_at} />
                      {policyResp.updated_by ? ` · ${policyResp.updated_by}` : ""}
                    </>
                  )}
                </span>
              }
              action={
                isDirty ? (
                  <Badge tone="amber" data-testid="policy-dirty-badge">
                    {t("PoliciesAdminView.unsaved_changes_ec8850")}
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
                      {t("PoliciesAdminView.refresh_failed_displayed_pol_0415a3")}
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
                    {t("retry")}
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
                    {t("PoliciesAdminView.the_server_policy_changed_wh_676bc6")}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={saving}
                    onClick={() => hydrateDraftFromPolicy(policyResp.policy)}
                    data-testid="policy-apply-server-btn"
                  >
                    {t("PoliciesAdminView.load_server_version_2a9555")}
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
                  {t("PoliciesAdminView.workspace_lifecycle_mode_6e4f14")}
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
                        <input data-testid={`policies-admin-input-instance-lifecycle-mode-item-${mode}`}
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
                              ? t("PoliciesAdminView.persistent_recommended_69d2d2")
                              : t("PoliciesAdminView.ephemeral_0b980f")}
                          </span>
                          <p className="text-xs text-[var(--ovpt-text-secondary)]">
                            {mode === "persistent"
                              ? t("PoliciesAdminView.preserves_workspace_work_and_5762fb")
                              : t("PoliciesAdminView.provisions_a_clean_environme_d4bf53")}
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
                        {t("PoliciesAdminView.default_storage_size_256_512_8240e8")}
                      </span>
                    </label>
                    <Badge tone="indigo" data-testid="policy-storage-badge">
                      {draft.storageMib} {t("PersistentSessionWizardModal.mib_d9e091")}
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
                        {t("PoliciesAdminView.exact_storage_size_in_mib_25_78e21e")}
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
                        {t("PersistentSessionWizardModal.mib_d9e091")}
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
                        {preset} {t("PersistentSessionWizardModal.mib_d9e091")}
                      </Button>
                    ))}
                  </div>
                  {storageInputOutOfRange ? (
                    <p data-testid="policies-admin-alert-enter-an-integer-between" role="alert" className="text-xs text-[var(--ovpt-danger-ink)]">
                      {t("PoliciesAdminView.enter_an_integer_between_and_f0323b", { v0: MIN_STORAGE_MIB, v1: MAX_STORAGE_MIB })}
                    </p>
                  ) : null}
                </div>

                <div className="space-y-2">
                  <label
                    htmlFor="policy-idle-sleep"
                    className="block text-xs font-semibold text-[var(--ovpt-text-primary)]"
                  >
                    {t("PoliciesAdminView.auto_sleep_idle_timeout_564217")}
                  </label>
                  <RadixSelect
                    id="policy-idle-sleep"
                    value={String(draft.idleSleepSecs)}
                    disabled={formDisabled}
                    onValueChange={(v) =>
                      setDraft((prev) => (prev ? { ...prev, idleSleepSecs: Number(v) } : prev))
                    }
                    placeholder={t("PoliciesAdminView.select_timeout_6ce891")}
                    className="w-full h-10"
                    dataTestId="policy-idle-sleep-select"
                    options={idleSleepOptions}
                  />
                  <p className="text-xs text-[var(--ovpt-text-secondary)]">
                    {t("PoliciesAdminView.puts_idle_spaces_to_sleep_wh_1b9d0b")}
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
                      {t("PoliciesAdminView.model_catalog_unavailable_5ffca4", { v0: modelsErrorText })}
                      {modelsStale && modelsResp
                        ? t("PoliciesAdminView.retaining_last_read_catalog_9b8476")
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
                      {t("PoliciesAdminView.retry_catalog_45b284")}
                    </Button>
                  </div>
                ) : null}

                {modelsResp?.truncated ? (
                  <div
                    role="status"
                    data-testid="policy-models-truncated-notice"
                    className="rounded-lg border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3 py-2 text-xs text-[var(--amber-ink)]"
                  >
                    {t("PoliciesAdminView.partial_catalog_discovery_is_61d3b2", { v0: modelsResp.discovery_limit ?? 128 })}
                  </div>
                ) : null}

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="policy-default-model"
                      className="block text-xs font-semibold text-[var(--ovpt-text-primary)]"
                    >
                      {t("PoliciesAdminView.default_ai_model_8eb0f3")}
                    </label>
                    <RadixSelect
                      id="policy-default-model"
                      value={selectedDefaultValue}
                      disabled={formDisabled}
                      onValueChange={handleDefaultModelChange}
                      placeholder={t("PoliciesAdminView.select_a_model_775b78")}
                      className="w-full h-10"
                      dataTestId="policy-default-model-select"
                      options={modelSelectOptions}
                    />
                    {defaultModelMissingFromCatalog ? (
                      <div className="space-y-1.5" data-testid="policy-default-model-missing">
                        <p data-testid="policies-admin-status-configured-model-is-not" role="status" className="text-xs text-[var(--amber-ink)]">
                          {t("PoliciesAdminView.configured_model_is_not_pres_cf6c3b", { v0: draft.defaultModelId })}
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
                              {t("PoliciesAdminView.explicitly_keep_not_in_catal_cf98a9", { v0: draft.defaultModelId })}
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
                        {t("PoliciesAdminView.no_models_discovered_by_the_077464")}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-3.5 py-2.5 self-end min-h-10">
                    <span className="text-xs font-medium text-[var(--ovpt-text-primary)]">
                      {t("PoliciesAdminView.allow_all_catalog_models_a74de1")}
                    </span>
                    <ToggleSwitch data-testid="policies-admin-switch-allow-all-catalog-models"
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
                        t("PoliciesAdminView.allow_all_catalog_models_8b2bdd")
                      }
                    />
                  </div>
                </div>

                {/* Restricted mode selection — ALWAYS shown when !allowAllModels, even if catalog is empty/unavailable (AUI-3230 / AUI-3568 / AUI-3578) */}
                {!draft.allowAllModels ? (
                  <div className="space-y-3" data-testid="policy-restricted-models-section">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-[var(--ovpt-text-secondary)]">
                        {t("PoliciesAdminView.select_allowed_models_e0b10f")}
                      </p>
                      <Badge
                        tone={effectiveAllowedModels.length >= MAX_ALLOWED_MODELS ? "amber" : "neutral"}
                        data-testid="policy-allowed-models-count"
                      >
                        {t("PoliciesAdminView.default_model_included_b51a83", { v0: effectiveAllowedModels.length, v1: MAX_ALLOWED_MODELS })}
                      </Badge>
                    </div>

                    {selectionLimitNotice || effectiveAllowedModels.length >= MAX_ALLOWED_MODELS ? (
                      <p
                        role="status"
                        data-testid="policy-allowed-models-limit-notice"
                        className="text-xs text-[var(--amber-ink)]"
                      >
                        {t("PoliciesAdminView.limit_reached_policy_allows_0c1ac6", { v0: MAX_ALLOWED_MODELS })}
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
                                  ({t("PoliciesAdminView.default_fd949b")})
                                </span>
                              ) : null}
                            </label>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-xs text-[var(--ovpt-text-secondary)]">
                        {modelsErrorText
                          ? t("PoliciesAdminView.no_discovered_models_availab_03fe8a")
                          : t("PoliciesAdminView.no_discovered_models_in_the_448724")}
                      </p>
                    )}

                    {/* Out-of-catalog configured models with explicit Remove action (AUI-3578) */}
                    {missingAllowedModels.length > 0 ? (
                      <div
                        data-testid="policy-missing-allowed-models"
                        className="space-y-2 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-bg)] p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs font-semibold text-[var(--amber-ink)]">
                            {t("PoliciesAdminView.allowed_models_not_in_curren_c405ec")}
                          </p>
                          {canManage && missingAllowedModels.some((id) => !modelIdEquals(id, draft.defaultModelId)) ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              disabled={formDisabled}
                              data-testid="m321-policy-clean-obsolete"
                              onClick={() => {
                                const removable = missingAllowedModels.filter(
                                  (id) => !modelIdEquals(id, draft.defaultModelId),
                                );
                                for (const id of removable) removeMissingAllowedModel(id);
                                toast.success(
                                  t("m321.gov.cleanObsoleteDone", { count: String(removable.length) }),
                                );
                              }}
                            >
                              {t("m321.gov.cleanObsoleteModels", {
                                count: String(
                                  missingAllowedModels.filter((id) => !modelIdEquals(id, draft.defaultModelId)).length,
                                ),
                              })}
                            </Button>
                          ) : null}
                        </div>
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
                                    ? t("PoliciesAdminView.default_9a3bcc")
                                    : t("PoliciesAdminView.not_in_catalog_618761")}
                                </span>
                                {!isDefault && canManage ? (
                                  <button
                                    type="button"
                                    disabled={formDisabled}
                                    onClick={() => removeMissingAllowedModel(id)}
                                    data-testid={`policy-remove-missing-model-${id}`}
                                    aria-label={
                                      t("PoliciesAdminView.remove_from_allowed_models_cf1a68", { v0: id })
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
                      {t("PoliciesAdminView.automatic_aifm_skills_synchr_3a8bed")}
                    </span>
                  </p>
                  <p className="text-xs text-[var(--ovpt-text-secondary)]">
                    {t("PoliciesAdminView.enables_automatic_synchroniz_eef29e")}
                  </p>
                </div>
                <ToggleSwitch data-testid="policies-admin-switch-automatic-aifm-skills-sync"
                  checked={draft.autoSyncSkills}
                  disabled={formDisabled}
                  onCheckedChange={(checked) =>
                    setDraft((prev) => (prev ? { ...prev, autoSyncSkills: checked } : prev))
                  }
                  aria-label={
                    t("PoliciesAdminView.automatic_aifm_skills_sync_53384b")
                  }
                />
              </div>

              {/* Honest scope note (AUI-3565) */}
              <p
                data-testid="policy-scope-note"
                className="text-xs text-[var(--ovpt-text-secondary)]"
              >
                {t("PoliciesAdminView.scope_the_saved_policy_gover_7b2ab0")}
              </p>

              {canManage ? (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-[var(--ovpt-border)]">
                  <span className="inline-flex items-start sm:items-center gap-2 text-xs text-[var(--ovpt-text-secondary)]">
                    <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--ovpt-ok-solid)] mt-0.5 sm:mt-0" aria-hidden="true" />
                    <span>
                      {t("PoliciesAdminView.every_policy_change_is_audit_7c165e")}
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
                        <span>{t("PoliciesAdminView.reset_draft_04a798")}</span>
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
            t("PoliciesAdminView.aifm_synchronization_per_unl_79ac18")
          }
          subtitle={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>
                {t("PoliciesAdminView.schedule_a_sync_of_published_001bd8")}
              </span>
              {workspacesFetchedAt ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {t("egress.EgressGrantsPanel.last_read_b954d0")}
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
                    ? t("PoliciesAdminView.auto_sync_option_enabled_0b7b75")
                    : t("PoliciesAdminView.auto_sync_option_disabled_9e0a00")}
                </Badge>
              ) : null}
              {canForceSkillsSync && workspaces && workspaces.some((w) => w.state !== "KILLED") ? (
                <Button
                  variant="accent"
                  size="sm"
                  data-testid="m321-policy-sync-all-aifm"
                  onClick={async () => {
                    const targets = workspaces.filter((w) => w.state !== "KILLED");
                    let ok = 0;
                    let failed = 0;
                    for (const ws of targets) {
                      const outcome = await handleForceSkillsSync(ws.workspace_id);
                      if (outcome === "failed") {
                        failed += 1;
                      } else if (outcome !== "busy") {
                        ok += 1;
                      }
                    }
                    const summary = t("m321.gov.bulkDone", { ok: String(ok), failed: String(failed) });
                    if (failed > 0) {
                      toast.error(summary);
                    } else {
                      toast.success(summary);
                    }
                  }}
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t("m321.gov.syncAllAifmPolicy")}</span>
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadWorkspaces()}
                loading={workspacesLoading}
                data-testid="policy-workspaces-retry-btn"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("PoliciesAdminView.reload_98670d")}</span>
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
                {t("PoliciesAdminView.forcing_skills_synchronizati_662fc5")}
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
                {t("PoliciesAdminView.workspace_list_refresh_faile_0c14bc", { v0: workspacesErrorText })}
              </span>
              <Button data-testid="policies-admin-btn-retry"
                variant="secondary"
                size="sm"
                onClick={() => void loadWorkspaces()}
                loading={workspacesLoading}
              >
                {t("retry")}
              </Button>
            </div>
          ) : null}

          {workspacesLoading && workspaces === null ? (
            <div data-testid="policy-workspaces-loading">
              <TableSkeleton data-testid="policies-admin-loading-2" rows={2} />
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
                  {t("PoliciesAdminView.unable_to_load_workspaces_li_217252", { v0: workspacesErrorText ?? t("unavailable") })}
                </span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadWorkspaces()}
                loading={workspacesLoading}
                data-testid="policy-workspaces-error-retry-btn"
              >
                {t("retry")}
              </Button>
            </div>
          ) : workspaces.length === 0 ? (
            <p
              data-testid="policy-workspaces-empty"
              className="text-xs text-[var(--ovpt-text-secondary)] py-2"
            >
              {t("PoliciesAdminView.no_persistent_unleash_worksp_842b50")}
            </p>
          ) : (
            <div
              className="ag-table-wrap"
              tabIndex={0}
              role="region"
              aria-label={t("PoliciesAdminView.aifm_sync_bbd9c2")}
            >
              <table className="ag-table ag-table-stack">
                <thead>
                  <tr>
                    <th>{t("PoliciesAdminView.space_aeb02f")}</th>
                    <th>{t("ownerColumn")}</th>
                    <th>{t("status")}</th>
                    <th>{t("PoliciesAdminView.last_observed_sync_16cf65")}</th>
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
                          data-label={t("PoliciesAdminView.space_aeb02f")}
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
                          data-label={t("PoliciesAdminView.last_observed_sync_16cf65")}
                          className="text-xs text-[var(--ovpt-text-secondary)]"
                          data-testid={`policy-sync-status-${ws.workspace_id}`}
                        >
                          {outcome ? (
                            <span className="inline-flex flex-wrap items-center gap-1.5">
                              <Badge data-testid={`policies-admin-badge-item-${ws.workspace_id}`} tone={outcome.status === "scheduled_for_running_workspace" ? "indigo" : "amber"}>
                                {describeSkillsSyncOutcome(outcome.status, locale).badgeLabel}
                              </Badge>
                              <RelativeTime iso={outcome.syncedAt} />
                            </span>
                          ) : (
                            <span>
                              {t("PoliciesAdminView.no_synchronization_observed_868089")}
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
                              {t("PoliciesAdminView.force_aifm_sync_b713d0")}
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
          t("PoliciesAdminView.discard_unsaved_policy_chang_db87aa")
        }
        body={
          t("PoliciesAdminView.refreshing_will_replace_your_6292d2")
        }
        confirmLabel={t("PoliciesAdminView.refresh_and_discard_e9b307")}
        confirmVariant="danger"
        dataTestId="policy-discard-confirm"
      />
    </div>
  );
}
