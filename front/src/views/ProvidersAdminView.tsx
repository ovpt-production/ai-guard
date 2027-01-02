import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type {
  EnterpriseModelItemV1,
  EnterpriseModelsResponseV1,
  EnterpriseProviderRecordV1,
  EnterpriseProvidersListResponseV1,
  HumanApiClient,
} from "../human-api.ts";
import {
  HumanApiError,
  HumanSuperseded,
  PROVIDER_ID_MAX_LEN,
  validProviderId,
} from "../human-api.ts";
import { translateControlError, formatControlErrorForLocale } from "../human-messages.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog, NativeDialog } from "../ui/Dialog.tsx";
import { RadixSelect, ToggleSwitch } from "../ui/RadixPrimitives.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { useToast } from "../ui/Toast.tsx";
import { isLoopbackHostname } from "../router.ts";
import { translateMessage } from "../i18n/locales/index.ts";
import { PROVIDER_TEMPLATE_PRESETS, XAI_DEFAULT_ENDPOINT } from "../m321-suite-model.ts";

export const PROVIDER_NAME_MAX_BYTES = 128;

export type ProviderFieldKey = "id" | "name" | "endpoint" | "secretRef" | "apiKey";

export type ProviderEditorUrlTarget =
  | { mode: "create" }
  | { mode: "edit"; providerId: string }
  | null;

export interface ProviderFormValues {
  id: string;
  name: string;
  kind: string;
  endpoint: string;
  placement: string;
  source: string;
  secretRef: string;
  writeOnlyKey: string;
  enabled: boolean;
}

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

function providerKindLabel(kind: string, locale: "fr" | "en"): string {
  switch (kind) {
    case "aifm_c14_relay":
      return translateMessage(locale, "ProvidersAdminView.sovereign_c14_aifm_relay_c52166");
    case "openai_compatible":
      return translateMessage(locale, "ProvidersAdminView.openai_compatible_api_d4dd92");
    case "anthropic":
      return "Anthropic";
    case "xai":
      return translateMessage(locale, "ProvidersAdminView.xai_grok_a1b2c3");
    case "local_openai":
      return translateMessage(locale, "ProvidersAdminView.internal_local_inference_a4a097");
    default:
      return kind;
  }
}

function placementLabel(placement: string, locale: "fr" | "en"): string {
  switch (placement) {
    case "sovereign_c14":
      return translateMessage(locale, "ProvidersAdminView.sovereign_c14_65d5af");
    case "internal_inference":
      return translateMessage(locale, "ProvidersAdminView.internal_inference_5a320b");
    case "cloud_external":
      return translateMessage(locale, "ProvidersAdminView.external_cloud_e1f504");
    case "local_confined":
      return translateMessage(locale, "ProvidersAdminView.confined_local_e242ef");
    default:
      return placement;
  }
}

function secretSourceLabel(source: string, locale: "fr" | "en"): string {
  switch (source) {
    case "openbao":
      return "OpenBao";
    case "k8s_secret":
      return translateMessage(locale, "ProvidersAdminView.kubernetes_secret_577e8c");
    case "managed_relay":
      return translateMessage(locale, "ProvidersAdminView.ovpt_managed_relay_52d544");
    default:
      return source;
  }
}

export function healthTone(health: string): BadgeTone {
  if (health === "healthy") return "emerald";
  if (health === "disabled") return "neutral";
  return "amber";
}

/**
 * AUI-3570: `health === "healthy"` reflects configuration readiness (enabled + secret configured),
 * never a live network availability probe.
 */
export function healthLabel(health: string, locale: "fr" | "en"): string {
  if (health === "healthy") return translateMessage(locale, "egress.EgressCoveragePanel.configured_150595");
  if (health === "disabled") return translateMessage(locale, "ProvidersAdminView.disabled_8f0b1f");
  return translateMessage(locale, "ProvidersAdminView.unconfigured_6054ee");
}

/** AUI-3240 & AUI-3571: Explicitly classify catalog source without calling fallback "verified/live". */
export function describeCatalogSource(
  source: string,
  mixedWithBuiltin: boolean,
  locale: "fr" | "en",
): { label: string; tone: BadgeTone } {
  if (source === "c14_gateway_live") {
    if (mixedWithBuiltin) {
      return {
        label:
          translateMessage(locale, "ProvidersAdminView.mixed_source_c14_gateway_bui_4c898b"),
        tone: "amber",
      };
    }
    return {
      label:
        translateMessage(locale, "ProvidersAdminView.live_discovery_c14_gateway_922f39"),
      tone: "emerald",
    };
  }
  if (source === "xai_gateway_live") {
    if (mixedWithBuiltin) {
      return {
        label: translateMessage(locale, "ProvidersAdminView.mixed_source_xai_grok_builtin"),
        tone: "amber",
      };
    }
    return {
      label: translateMessage(locale, "ProvidersAdminView.live_discovery_xai_grok_d4e5f6"),
      tone: "emerald",
    };
  }
  if (source === "sovereign_catalog_fallback") {
    return {
      label:
        translateMessage(locale, "ProvidersAdminView.built_in_fallback_catalog_c1_8f95f9"),
      tone: "amber",
    };
  }
  return {
    label: translateMessage(locale, "ProvidersAdminView.unknown_source_a2d1b0", { v0: source }),
    tone: "neutral",
  };
}

/** AUI-3571: Per-model provenance badge distinct from catalog-level fallback. */
export function modelProvenanceMeta(
  model: EnterpriseModelItemV1,
  catalogSource: string | undefined,
  locale: "fr" | "en",
): { label: string; tone: BadgeTone } {
  if (model.model_source === "live_discovered") {
    return {
      label: translateMessage(locale, "ProvidersAdminView.live_discovered_4f7936"),
      tone: "emerald",
    };
  }
  if (model.model_source === "builtin_sovereign") {
    return {
      label: translateMessage(locale, "ProvidersAdminView.built_in_catalog_dcc1cc"),
      tone: "amber",
    };
  }
  if (catalogSource === "sovereign_catalog_fallback") {
    return {
      label: translateMessage(locale, "ProvidersAdminView.built_in_catalog_dcc1cc"),
      tone: "amber",
    };
  }
  return {
    label: translateMessage(locale, "ProvidersAdminView.origin_unspecified_7e96da"),
    tone: "neutral",
  };
}

/** AUI-3241: Model lifecycle status distinct from policy allowlist status. */
export function modelStatusMeta(
  status: string,
  locale: "fr" | "en",
): { label: string; tone: BadgeTone } {
  switch (status.toLowerCase()) {
    case "active":
      return { label: translateMessage(locale, "active"), tone: "emerald" };
    case "preview":
      return { label: translateMessage(locale, "ProvidersAdminView.preview_ed1bfe"), tone: "indigo" };
    case "deprecated":
      return { label: translateMessage(locale, "ProvidersAdminView.deprecated_5d3f97"), tone: "rose" };
    default:
      return { label: status, tone: "neutral" };
  }
}

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

function capabilityLabel(cap: string, locale: "fr" | "en"): string {
  switch (cap.toLowerCase()) {
    case "text":
      return translateMessage(locale, "ProvidersAdminView.text_d9ff06");
    case "streaming":
      return "Streaming";
    case "tools":
      return translateMessage(locale, "ProvidersAdminView.tools_40a2f4");
    case "reasoning":
      return translateMessage(locale, "ProvidersAdminView.reasoning_9a7fea");
    case "vision":
      return "Vision";
    default:
      return cap;
  }
}

export function isValidEndpoint(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    return (
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))
    );
  } catch {
    return false;
  }
}

/**
 * AUI-3247 / AUI-3248 / AUI-3574: Shared client-aligned validation producing per-field errors
 * and identifying the first invalid field for keyboard focus management.
 */
export function validateProviderFormFields(
  values: {
    id: string;
    name: string;
    endpoint: string;
    secretRef: string;
    writeOnlyKey: string;
  },
  options: { editing: boolean; locale: "fr" | "en" },
): {
  errors: Partial<Record<ProviderFieldKey, string>>;
  firstInvalidField: ProviderFieldKey | null;
} {
  const { editing, locale } = options;
  const errors: Partial<Record<ProviderFieldKey, string>> = {};
  const cleanId = values.id.trim().toLowerCase();
  const cleanName = values.name.trim();
  const cleanEndpoint = values.endpoint.trim();
  const cleanSecretRef = values.secretRef.trim();
  const cleanKey = values.writeOnlyKey;

  if (!editing && !validProviderId(cleanId)) {
    errors.id =
      translateMessage(locale, "ProvidersAdminView.invalid_provider_id_1_to_cha_cad3f3", { v0: PROVIDER_ID_MAX_LEN });
  }

  const nameBytes = utf8ByteLength(cleanName);
  if (!cleanName) {
    errors.name =
      translateMessage(locale, "ProvidersAdminView.enter_a_provider_display_nam_769f16");
  } else if (nameBytes > PROVIDER_NAME_MAX_BYTES) {
    errors.name =
      translateMessage(locale, "ProvidersAdminView.display_name_exceeds_the_utf_0780ab", { v0: PROVIDER_NAME_MAX_BYTES, v1: nameBytes });
  }

  if (!isValidEndpoint(cleanEndpoint)) {
    errors.endpoint =
      translateMessage(locale, "ProvidersAdminView.a_valid_https_endpoint_url_i_e8b2ed");
  }

  if (
    cleanSecretRef &&
    !(
      cleanSecretRef.startsWith("openbao://") ||
      cleanSecretRef.startsWith("k8s://") ||
      cleanSecretRef.startsWith("vault://")
    )
  ) {
    errors.secretRef =
      translateMessage(locale, "ProvidersAdminView.secret_reference_must_start_d20ea2");
  }

  if (cleanKey && cleanKey.length < 8) {
    errors.apiKey =
      translateMessage(locale, "ProvidersAdminView.write_only_api_key_must_be_a_87d89a");
  }

  const order: ProviderFieldKey[] = ["id", "name", "endpoint", "secretRef", "apiKey"];
  const firstInvalidField = order.find((k) => Boolean(errors[k])) ?? null;
  return { errors, firstInvalidField };
}

/** AUI-3250: Parse navigable editor query params (`?create=1` or `?edit=<providerId>`), never form data. */
export function parseProviderEditorUrl(search: string): ProviderEditorUrlTarget {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  if (params.get("create") === "1") {
    return { mode: "create" };
  }
  const edit = params.get("edit")?.trim();
  if (edit && validProviderId(edit)) {
    return { mode: "edit", providerId: edit };
  }
  return null;
}

/** AUI-3250: Build URL preserving unrelated query params (e.g. `lang`) while setting/clearing editor state. */
export function buildProviderEditorUrl(
  pathname: string,
  currentSearch: string,
  target: ProviderEditorUrlTarget,
): string {
  const params = new URLSearchParams(
    currentSearch.startsWith("?") ? currentSearch.slice(1) : currentSearch,
  );
  params.delete("create");
  params.delete("edit");
  if (target?.mode === "create") {
    params.set("create", "1");
  } else if (target?.mode === "edit") {
    params.set("edit", target.providerId);
  }
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

function emptyCreateFormValues(): ProviderFormValues {
  return {
    id: "",
    name: "",
    kind: "openai_compatible",
    endpoint: "",
    placement: "internal_inference",
    source: "openbao",
    secretRef: "",
    writeOnlyKey: "",
    enabled: true,
  };
}

function recordToFormValues(rec: EnterpriseProviderRecordV1): ProviderFormValues {
  return {
    id: rec.id,
    name: rec.display_name,
    kind: rec.provider_kind,
    endpoint: rec.endpoint,
    placement: rec.placement_class,
    source: rec.source,
    secretRef: rec.secret_ref ?? "",
    writeOnlyKey: "",
    enabled: rec.enabled,
  };
}

function areProviderFormValuesEqual(a: ProviderFormValues, b: ProviderFormValues): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.kind === b.kind &&
    a.endpoint === b.endpoint &&
    a.placement === b.placement &&
    a.source === b.source &&
    a.secretRef === b.secretRef &&
    a.writeOnlyKey === b.writeOnlyKey &&
    a.enabled === b.enabled
  );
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

function formatErrorForLocale(
  err: unknown,
  locale: "fr" | "en",
  fallback: string,
  subject: "providers" | "models",
): string {
  if (isStorageUnavailableError(err)) {
    if (subject === "providers") {
      return translateMessage(locale, "ProvidersAdminView.providers_inventory_is_unava_3c6671");
    }
    return translateMessage(locale, "ProvidersAdminView.model_catalog_is_unavailable_b194b9");
  }
  return formatControlErrorForLocale(
    err,
    locale,
    err instanceof Error && err.message.trim() ? err.message : fallback,
  );
}

/**
 * UX-26: Enterprise AI Providers & Model Catalog Governance (`/providers`).
 * Lists models from C14 live discovery or built-in fallback with explicit provenance and status,
 * and manages enterprise providers with write-only secret vault handoff.
 */
export function ProvidersAdminView({
  api,
  refreshSignal,
  inboundQuery = null,
  onSuiteResolved,
}: {
  api: HumanApiClient;
  refreshSignal: number;
  inboundQuery?: string | null;
  onSuiteResolved?: (reason: string, ref?: string) => void;
}) {
  const { locale, t } = useI18n();
  const toast = useToast();

  // Independent source states: Providers vs Models (AUI-3242 / AUI-3243 / AUI-3575)
  const [providersData, setProvidersData] = useState<EnterpriseProvidersListResponseV1 | null>(null);
  const [providersLoading, setProvidersLoading] = useState(true);
  const [providersError, setProvidersError] = useState<unknown>(null);
  const [providersStale, setProvidersStale] = useState(false);

  const [modelsData, setModelsData] = useState<EnterpriseModelsResponseV1 | null>(null);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState<unknown>(null);
  const [modelsStale, setModelsStale] = useState(false);

  // Editor modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<EnterpriseProviderRecordV1 | null>(null);
  const [formValues, setFormValues] = useState<ProviderFormValues>(emptyCreateFormValues);
  const [initialFormValues, setInitialFormValues] = useState<ProviderFormValues>(emptyCreateFormValues);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<ProviderFieldKey, string>>>({});
  // AUI-5166: Keep server-side save errors strictly distinct from client validation summary (derived from fieldErrors).
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deepLinkNotice, setDeepLinkNotice] = useState<string | null>(null);

  // Pending states (AUI-3245 / AUI-3246)
  const [saving, setSaving] = useState(false);
  const [togglingProviderId, setTogglingProviderId] = useState<string | null>(null);
  const [togglingModelId, setTogglingModelId] = useState<string | null>(null);
  const [modelSearch, setModelSearch] = useState<string>(() => {
    if (inboundQuery?.trim()) return inboundQuery.trim();
    if (typeof window !== "undefined") {
      return new URLSearchParams(window.location.search).get("q")?.trim() ?? "";
    }
    return "";
  });
  const prevInboundQueryRef = useRef<string>(inboundQuery?.trim() ?? "");
  useEffect(() => {
    const next = inboundQuery?.trim() ?? "";
    if (next !== prevInboundQueryRef.current) {
      prevInboundQueryRef.current = next;
      setModelSearch(next);
    }
  }, [inboundQuery]);
  const [confirmDisableTarget, setConfirmDisableTarget] =
    useState<EnterpriseProviderRecordV1 | null>(null);

  // Dirty-discard confirmation for editor close / browser Back (AUI-3250 / AUI-5164 / AUI-5165)
  const [discardPromptReason, setDiscardPromptReason] = useState<"close" | "popstate" | null>(null);
  const discardPromptReasonRef = useRef<"close" | "popstate" | null>(null);
  discardPromptReasonRef.current = discardPromptReason;
  const openedFromListRef = useRef(false);
  const closingViaHistoryBackRef = useRef(false);
  const pendingPopTargetRef = useRef<ProviderEditorUrlTarget>(null);

  const savingRef = useRef(false);
  const togglingRef = useRef(false);
  const providersAbortRef = useRef<AbortController | null>(null);
  const modelsAbortRef = useRef<AbortController | null>(null);
  const modelsMutationEpochRef = useRef(0);
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const initialUrlSyncedRef = useRef(false);

  const idInputRef = useRef<HTMLInputElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const endpointInputRef = useRef<HTMLInputElement>(null);
  const secretRefInputRef = useRef<HTMLInputElement>(null);
  const apiKeyInputRef = useRef<HTMLInputElement>(null);

  const isEditorDirty = useMemo(
    () => (modalOpen || discardPromptReason !== null) && !areProviderFormValuesEqual(formValues, initialFormValues),
    [discardPromptReason, formValues, initialFormValues, modalOpen],
  );
  const isEditorDirtyRef = useRef(false);
  isEditorDirtyRef.current = isEditorDirty;
  const modalOpenRef = useRef(false);
  modalOpenRef.current = modalOpen;
  const editingRef = useRef<EnterpriseProviderRecordV1 | null>(null);
  editingRef.current = editing;
  const providersDataRef = useRef<EnterpriseProvidersListResponseV1 | null>(null);
  providersDataRef.current = providersData;

  const readHistoryFromListFlag = useCallback((): boolean | undefined => {
    if (typeof window === "undefined" || !window.history || !("state" in window.history)) {
      return undefined;
    }
    const raw = window.history.state as { agProviderEditorFromList?: unknown } | null;
    return Boolean(raw?.agProviderEditorFromList);
  }, []);

  const syncHistoryUrl = useCallback(
    (
      target: ProviderEditorUrlTarget,
      mode: "push" | "replace",
      options?: { fromList?: boolean },
    ) => {
      if (typeof window === "undefined" || !window.history || !window.location) return;
      try {
        const nextUrl = buildProviderEditorUrl(
          window.location.pathname || "/providers",
          window.location.search || "",
          target,
        );
        const currentUrl = `${window.location.pathname || "/providers"}${window.location.search || ""}`;
        if (nextUrl === currentUrl) return;
        const baseState =
          window.history.state && typeof window.history.state === "object"
            ? { ...(window.history.state as Record<string, unknown>) }
            : {};
        delete baseState.providerEditor;
        delete baseState.providerId;
        delete baseState.agProviderEditorFromList;
        const state = target
          ? {
              ...baseState,
              providerEditor: target.mode,
              ...(target.mode === "edit" ? { providerId: target.providerId } : {}),
              ...(options?.fromList ? { agProviderEditorFromList: true } : {}),
            }
          : { ...baseState, view: "providers" };
        if (mode === "push") {
          window.history.pushState(state, "", nextUrl);
        } else {
          window.history.replaceState(state, "", nextUrl);
        }
      } catch {
        // Ignore restricted history API environments
      }
    },
    [],
  );

  const loadProviders = useCallback(async () => {
    providersAbortRef.current?.abort();
    const controller = new AbortController();
    providersAbortRef.current = controller;
    setProvidersLoading(true);
    setProvidersError(null);
    try {
      const res = await api.enterpriseProviders(controller.signal);
      if (controller.signal.aborted) return;
      setProvidersData(res);
      setProvidersStale(false);
    } catch (err) {
      if (controller.signal.aborted || err instanceof HumanSuperseded) return;
      setProvidersError(err);
      if (isAccessRevokedError(err) || isStorageUnavailableError(err)) {
        setProvidersData(null);
        setProvidersStale(false);
      } else {
        setProvidersStale(true);
      }
    } finally {
      if (!controller.signal.aborted) setProvidersLoading(false);
    }
  }, [api]);

  const loadModels = useCallback(async () => {
    modelsAbortRef.current?.abort();
    const controller = new AbortController();
    modelsAbortRef.current = controller;
    const startEpoch = modelsMutationEpochRef.current;
    setModelsLoading(true);
    setModelsError(null);
    try {
      const res = await api.enterpriseModels(controller.signal);
      if (controller.signal.aborted || startEpoch !== modelsMutationEpochRef.current) return;
      setModelsData(res);
      setModelsStale(false);
    } catch (err) {
      if (
        controller.signal.aborted ||
        startEpoch !== modelsMutationEpochRef.current ||
        err instanceof HumanSuperseded
      ) {
        return;
      }
      setModelsError(err);
      if (isAccessRevokedError(err) || isStorageUnavailableError(err)) {
        setModelsData(null);
        setModelsStale(false);
      } else {
        setModelsStale(true);
      }
    } finally {
      if (
        modelsAbortRef.current === controller &&
        !controller.signal.aborted &&
        startEpoch === modelsMutationEpochRef.current
      ) {
        modelsAbortRef.current = null;
        setModelsLoading(false);
      }
    }
  }, [api]);

  const loadAll = useCallback(async () => {
    await Promise.allSettled([loadProviders(), loadModels()]);
  }, [loadModels, loadProviders]);

  useEffect(() => {
    void loadAll();
    return () => {
      providersAbortRef.current?.abort();
      modelsAbortRef.current?.abort();
    };
  }, [loadAll, refreshSignal]);

  const canManage = providersData?.can_manage === true;
  const mutationBusy = saving || togglingProviderId !== null;
  const anyLoading = providersLoading || modelsLoading;

  const openCreateModal = useCallback(
    (historyMode: "push" | "none" = "push", fromListOverride?: boolean) => {
      const fresh = emptyCreateFormValues();
      closingViaHistoryBackRef.current = false;
      pendingPopTargetRef.current = null;
      discardPromptReasonRef.current = null;
      editingRef.current = null;
      modalOpenRef.current = true;
      isEditorDirtyRef.current = false;
      openedFromListRef.current = historyMode === "push" ? true : Boolean(fromListOverride);
      setDiscardPromptReason(null);
      setEditing(null);
      setFormValues(fresh);
      setInitialFormValues(fresh);
      setFieldErrors({});
      setSaveError(null);
      setDeepLinkNotice(null);
      setModalOpen(true);
      if (historyMode === "push") {
        syncHistoryUrl({ mode: "create" }, "push", { fromList: true });
      }
    },
    [syncHistoryUrl],
  );

  const openEditModal = useCallback(
    (
      rec: EnterpriseProviderRecordV1,
      historyMode: "push" | "none" = "push",
      fromListOverride?: boolean,
    ) => {
      const values = recordToFormValues(rec);
      closingViaHistoryBackRef.current = false;
      pendingPopTargetRef.current = null;
      discardPromptReasonRef.current = null;
      editingRef.current = rec;
      modalOpenRef.current = true;
      isEditorDirtyRef.current = false;
      openedFromListRef.current = historyMode === "push" ? true : Boolean(fromListOverride);
      setDiscardPromptReason(null);
      setEditing(rec);
      setFormValues(values);
      setInitialFormValues(values);
      setFieldErrors({});
      setSaveError(null);
      setDeepLinkNotice(null);
      setModalOpen(true);
      if (historyMode === "push") {
        syncHistoryUrl({ mode: "edit", providerId: rec.id }, "push", { fromList: true });
      }
    },
    [syncHistoryUrl],
  );

  const applyPopTarget = useCallback(
    (target: ProviderEditorUrlTarget) => {
      if (!target) return;
      const data = providersDataRef.current;
      if (!data?.can_manage) {
        syncHistoryUrl(null, "replace");
        return;
      }
      const fromListFlag = readHistoryFromListFlag() === true;
      if (target.mode === "create") {
        openCreateModal("none", fromListFlag);
        return;
      }
      const found = data.items.find((item) => item.id === target.providerId);
      if (found) {
        openEditModal(found, "none", fromListFlag);
      } else {
        setDeepLinkNotice(
          translateMessage(localeRef.current, "ProvidersAdminView.the_requested_provider_was_n_0be29d", { v0: target.providerId }),
        );
        syncHistoryUrl(null, "replace");
      }
    },
    [openCreateModal, openEditModal, readHistoryFromListFlag, syncHistoryUrl],
  );

  const closeEditorImmediately = useCallback(
    (updateUrl: boolean) => {
      // AUI-5164: Return via history.back() when opened locally from the list so we never leave two identical list entries.
      const wasOpenedFromList = openedFromListRef.current;
      const stateFlag = readHistoryFromListFlag();
      const isMarkedFromList = stateFlag !== undefined ? stateFlag : true;
      openedFromListRef.current = false;
      pendingPopTargetRef.current = null;
      discardPromptReasonRef.current = null;
      modalOpenRef.current = false;
      isEditorDirtyRef.current = false;
      editingRef.current = null;
      setDiscardPromptReason(null);
      setModalOpen(false);
      setEditing(null);
      setFieldErrors({});
      setSaveError(null);
      setFormValues(emptyCreateFormValues());
      setInitialFormValues(emptyCreateFormValues());
      if (updateUrl) {
        const canGoBack =
          wasOpenedFromList &&
          isMarkedFromList &&
          typeof window !== "undefined" &&
          typeof window.history?.back === "function" &&
          (window.history.length === undefined || window.history.length > 1);
        if (canGoBack) {
          closingViaHistoryBackRef.current = true;
          try {
            window.history.back();
          } catch {
            closingViaHistoryBackRef.current = false;
            syncHistoryUrl(null, "replace");
          }
        } else {
          syncHistoryUrl(null, "replace");
        }
      }
    },
    [readHistoryFromListFlag, syncHistoryUrl],
  );

  const requestCloseEditor = useCallback(() => {
    if (saving || savingRef.current) return;
    if (isEditorDirtyRef.current) {
      modalOpenRef.current = false;
      setModalOpen(false);
      discardPromptReasonRef.current = "close";
      setDiscardPromptReason("close");
      return;
    }
    closeEditorImmediately(true);
  }, [closeEditorImmediately, saving]);

  // AUI-3250: Hydrate navigable editor URL state on initial data load
  useEffect(() => {
    if (initialUrlSyncedRef.current || !providersData) return;
    initialUrlSyncedRef.current = true;
    if (typeof window === "undefined" || !window.location) return;
    const target = parseProviderEditorUrl(window.location.search || "");
    if (!target) return;
    if (!providersData.can_manage) {
      syncHistoryUrl(null, "replace");
      return;
    }
    if (target.mode === "create") {
      openCreateModal("none", false);
      return;
    }
    const found = providersData.items.find((item) => item.id === target.providerId);
    if (found) {
      openEditModal(found, "none", false);
    } else {
      setDeepLinkNotice(
        translateMessage(localeRef.current, "ProvidersAdminView.the_requested_provider_was_n_0be29d", { v0: target.providerId }),
      );
      syncHistoryUrl(null, "replace");
    }
  }, [openCreateModal, openEditModal, providersData, syncHistoryUrl]);

  // AUI-3250 / AUI-5164 / AUI-5165: Sync browser Back / Forward (`popstate`) while preserving dirty drafts under arbitration
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const isSameTarget = (
      currentEditing: EnterpriseProviderRecordV1 | null,
      target: ProviderEditorUrlTarget,
    ): boolean => {
      if (!target) return false;
      if (target.mode === "create") return currentEditing === null;
      return currentEditing !== null && currentEditing.id === target.providerId;
    };
    const onPopState = () => {
      if (savingRef.current) return;
      const target = parseProviderEditorUrl(window.location?.search || "");
      if (closingViaHistoryBackRef.current) {
        closingViaHistoryBackRef.current = false;
        if (!target) return;
      }

      const hasActiveDiscardPrompt = discardPromptReasonRef.current !== null;
      const hasDirtyDraft =
        hasActiveDiscardPrompt || (modalOpenRef.current && isEditorDirtyRef.current);

      if (hasDirtyDraft) {
        if (isSameTarget(editingRef.current, target)) {
          // AUI-5165: Returning to the exact same editor during discard arbitration restores the draft without resetting.
          if (hasActiveDiscardPrompt) {
            pendingPopTargetRef.current = null;
            discardPromptReasonRef.current = null;
            setDiscardPromptReason(null);
            const stateFlag = readHistoryFromListFlag();
            if (stateFlag !== undefined) {
              openedFromListRef.current = stateFlag;
            }
            modalOpenRef.current = true;
            setModalOpen(true);
          }
          return;
        }
        // Record pending target without overwriting the active draft until the user confirms discard.
        pendingPopTargetRef.current = target;
        modalOpenRef.current = false;
        setModalOpen(false);
        discardPromptReasonRef.current = "popstate";
        setDiscardPromptReason("popstate");
        return;
      }

      if (!target) {
        if (modalOpenRef.current) {
          closeEditorImmediately(false);
        }
        return;
      }
      applyPopTarget(target);
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("popstate", onPopState);
      }
    };
  }, [applyPopTarget, closeEditorImmediately, readHistoryFromListFlag]);

  const updateField = <K extends keyof ProviderFormValues>(
    key: K,
    value: ProviderFormValues[K],
    errorKey?: ProviderFieldKey,
  ) => {
    setFormValues((prev) => ({ ...prev, [key]: value }));
    if (errorKey) {
      setFieldErrors((prev) => {
        if (!prev[errorKey]) return prev;
        const next = { ...prev };
        delete next[errorKey];
        return next;
      });
    }
  };

  const focusField = (field: ProviderFieldKey) => {
    const map: Record<ProviderFieldKey, HTMLInputElement | null> = {
      id: idInputRef.current,
      name: nameInputRef.current,
      endpoint: endpointInputRef.current,
      secretRef: secretRefInputRef.current,
      apiKey: apiKeyInputRef.current,
    };
    map[field]?.focus();
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || savingRef.current || togglingRef.current || !canManage) return;
    setSaveError(null);

    const { errors, firstInvalidField } = validateProviderFormFields(formValues, {
      editing: Boolean(editing),
      locale: localeRef.current,
    });
    setFieldErrors(errors);
    if (firstInvalidField) {
      focusField(firstInvalidField);
      return;
    }

    const cleanId = formValues.id.trim().toLowerCase();
    const cleanName = formValues.name.trim();
    const cleanEndpoint = formValues.endpoint.trim();
    const cleanSecretRef = formValues.secretRef.trim();
    const cleanKey = formValues.writeOnlyKey;

    savingRef.current = true;
    setSaving(true);
    // Clear write-only key from React state immediately before network handoff
    setFormValues((prev) => ({ ...prev, writeOnlyKey: "" }));
    try {
      let savedAuditId = "";
      if (editing) {
        const res = await api.patchEnterpriseProvider(editing.id, {
          display_name: cleanName,
          provider_kind: formValues.kind,
          endpoint: cleanEndpoint,
          placement_class: formValues.placement,
          enabled: formValues.enabled,
          source: formValues.source,
          secret_ref: cleanSecretRef || undefined,
          ...(cleanKey ? { api_key_write_only: cleanKey } : {}),
        });
        savedAuditId = res.audit_event_id;
      } else {
        const res = await api.createEnterpriseProvider({
          id: cleanId,
          display_name: cleanName,
          provider_kind: formValues.kind,
          endpoint: cleanEndpoint,
          placement_class: formValues.placement,
          enabled: formValues.enabled,
          source: formValues.source,
          ...(cleanSecretRef ? { secret_ref: cleanSecretRef } : {}),
          ...(cleanKey ? { api_key_write_only: cleanKey } : {}),
        });
        savedAuditId = res.audit_event_id;
      }
      closeEditorImmediately(true);
      if (cleanKey && savedAuditId) {
        toast.success(t("m321.gov.vaultCredUpdated", { auditId: savedAuditId }));
      } else {
        toast.success(
          translateMessage(localeRef.current, "ProvidersAdminView.provider_saved_and_audited_75a751"),
          translateMessage(localeRef.current, "ProvidersAdminView.secrets_remain_isolated_in_t_702afb"),
        );
      }
      onSuiteResolved?.("provider_updated", editing?.id ?? cleanId);
      await loadAll();
    } catch (err) {
      setSaveError(
        formatControlErrorForLocale(err, localeRef.current, t("unavailable")),
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const executeToggleEnabled = async (rec: EnterpriseProviderRecordV1, nextEnabled: boolean) => {
    if (!canManage || savingRef.current || togglingRef.current) return;
    togglingRef.current = true;
    setTogglingProviderId(rec.id);
    try {
      await api.patchEnterpriseProvider(rec.id, { enabled: nextEnabled });
      setConfirmDisableTarget(null);
      toast.success(
        nextEnabled
          ? translateMessage(localeRef.current, "ProvidersAdminView.provider_enabled_organizatio_7bb03f", { v0: rec.display_name })
          : translateMessage(localeRef.current, "ProvidersAdminView.provider_disabled_organizati_67e4fe", { v0: rec.display_name }),
      );
      await loadAll();
    } catch (err) {
      toast.error(
        formatControlErrorForLocale(err, localeRef.current, String(err)),
      );
    } finally {
      togglingRef.current = false;
      setTogglingProviderId(null);
    }
  };

  /** AUI-3244: Disabling an org-wide provider always requires explicit confirmation naming the provider. */
  const handleRequestToggleEnabled = (rec: EnterpriseProviderRecordV1) => {
    if (!canManage || mutationBusy) return;
    if (rec.enabled) {
      setConfirmDisableTarget(rec);
      return;
    }
    void executeToggleEnabled(rec, true);
  };

  const handleToggleModelInPolicy = useCallback(
    async (model: EnterpriseModelItemV1, nextAllowed: boolean, setAsDefault = false) => {
      if (!canManage || togglingModelId || typeof api.togglePolicyModel !== "function") return;
      setTogglingModelId(model.id);
      try {
        const res = await api.togglePolicyModel({
          model_id: model.id,
          provider_id: model.provider,
          allowed: nextAllowed,
          set_as_default: setAsDefault,
        });
        modelsMutationEpochRef.current += 1;
        if (modelsAbortRef.current) {
          modelsAbortRef.current.abort();
          modelsAbortRef.current = null;
        }
        setModelsLoading(false);
        setModelsData((prev) =>
          prev
            ? {
                ...prev,
                default_model_id: res.policy.default_model_id,
                policy_allowed_model_ids: res.policy.allowed_model_ids,
                models: prev.models.map((item) => ({
                  ...item,
                  is_default: item.id === res.policy.default_model_id,
                  allowed_by_policy:
                    res.policy.allowed_model_ids.includes("*") ||
                    res.policy.allowed_model_ids.includes(item.id),
                })),
              }
            : prev,
        );
        if (setAsDefault) {
          toast.success(t("m321.gov.modelSetDefault", { model: model.display_name, auditId: res.audit_event_id }));
        } else {
          toast.success(
            t(nextAllowed ? "m321.gov.modelToggledOn" : "m321.gov.modelToggledOff", {
              model: model.display_name,
              auditId: res.audit_event_id,
            }),
          );
        }
        onSuiteResolved?.("model_policy_updated", model.id);
      } catch (err) {
        toast.error(formatControlErrorForLocale(err, localeRef.current, String(err)));
      } finally {
        setTogglingModelId(null);
      }
    },
    [api, canManage, onSuiteResolved, t, toast, togglingModelId],
  );

  const models: EnterpriseModelItemV1[] = modelsData?.models ?? [];
  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.display_name.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q),
    );
  }, [modelSearch, models]);
  const providers: EnterpriseProviderRecordV1[] = providersData?.items ?? [];

  const isMixedCatalog = useMemo(() => {
    if (!modelsData) return false;
    if (modelsData.mixed_with_builtin === true) return true;
    return (
      modelsData.source === "c14_gateway_live" &&
      models.some((m) => m.model_source === "builtin_sovereign")
    );
  }, [models, modelsData]);

  const catalogSourceMeta = modelsData
    ? describeCatalogSource(modelsData.source, isMixedCatalog, locale)
    : null;

  const providersErrorText = providersError
    ? formatErrorForLocale(providersError, locale, t("unavailable"), "providers")
    : null;
  const modelsErrorText = modelsError
    ? formatErrorForLocale(modelsError, locale, t("unavailable"), "models")
    : null;

  const nameByteLength = utf8ByteLength(formValues.name.trim());
  const idCleanLength = formValues.id.trim().length;
  // AUI-5166: Derive client validation summary dynamically from remaining per-field errors.
  const validationSummary =
    Object.keys(fieldErrors).length > 0
      ? t("ProvidersAdminView.fix_the_highlighted_fields_b_239824")
      : null;

  return (
    <div className="space-y-6" data-testid="providers-admin-view">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1
            data-view-heading
            tabIndex={-1}
            className="text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
          >
            {t("ProvidersAdminView.ai_providers_model_catalog_243522")}
          </h1>
          <p className="text-sm text-[var(--ovpt-text-secondary)]">
            {t("ProvidersAdminView.ai_model_catalog_c14_live_di_463743")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void loadAll()}
            loading={anyLoading}
            data-testid="providers-refresh-btn"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("ProvidersAdminView.refresh_all_a34fb7")}</span>
          </Button>
          {canManage ? (
            <Button
              variant="primary"
              size="sm"
              disabled={mutationBusy}
              onClick={() => openCreateModal("push")}
              data-testid="providers-add-btn"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t("ProvidersAdminView.add_provider_56bc64")}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {providersData && !canManage ? (
        <div
          role="status"
          data-testid="providers-readonly-banner"
          className="flex items-center gap-2.5 rounded-xl border border-[var(--ovpt-info-border)] bg-[var(--ovpt-info-bg)] px-4 py-3 text-xs font-medium text-[var(--ovpt-info-ink)]"
        >
          <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            {t("ProvidersAdminView.read_only_mode_auditor_modif_b5b1e4")}
          </span>
        </div>
      ) : null}

      {deepLinkNotice ? (
        <div
          role="status"
          data-testid="providers-deeplink-notice"
          className="flex items-center justify-between gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-4 py-2.5 text-xs text-[var(--amber-ink)]"
        >
          <span>{deepLinkNotice}</span>
          <Button data-testid="providers-admin-btn-close" variant="ghost" size="sm" onClick={() => setDeepLinkNotice(null)}>
            {t("close")}
          </Button>
        </div>
      ) : null}

      {/* Models Catalog Card (AUI-3240 / AUI-3241 / AUI-3242 / AUI-3243 / AUI-3571 / AUI-3572 / AUI-3573) */}
      <Card data-testid="providers-models-card">
        <CardHeader
          icon={<Sparkles className="h-4 w-4" aria-hidden="true" />}
          title={t("ProvidersAdminView.model_catalog_8a6970")}
          subtitle={
            modelsData && catalogSourceMeta ? (
              <span className="inline-flex flex-wrap items-center gap-2" data-testid="models-source-meta">
                <Badge tone={catalogSourceMeta.tone} data-testid="models-source-badge">
                  {catalogSourceMeta.label}
                </Badge>
                <span className="hidden sm:inline" aria-hidden="true">·</span>
                <span>
                  {t("egress.EgressGrantsPanel.last_read_b954d0")}
                  <RelativeTime iso={modelsData.fetched_at} />
                </span>
              </span>
            ) : undefined
          }
          action={
            <div className="flex flex-wrap items-center gap-2">
              {modelsData ? (
                <Badge data-testid="providers-admin-badge-default" tone="indigo">
                  {t("ProvidersAdminView.default_9a2681")}
                  {modelsData.default_model_id}
                </Badge>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadModels()}
                loading={modelsLoading}
                data-testid="models-retry-btn"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("ProvidersAdminView.refresh_models_bc67a0")}</span>
              </Button>
            </div>
          }
        />

        <div className="px-5 pb-5 space-y-3">
          {modelsStale && modelsErrorText && modelsData ? (
            <div
              role="alert"
              data-testid="models-stale-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
            >
              <span>
                {t("ProvidersAdminView.catalog_refresh_failed_showi_020c86")}
                <RelativeTime iso={modelsData.fetched_at} />
                {`) : ${modelsErrorText}`}
              </span>
              <Button data-testid="providers-admin-btn-retry"
                variant="secondary"
                size="sm"
                onClick={() => void loadModels()}
                loading={modelsLoading}
              >
                {t("retry")}
              </Button>
            </div>
          ) : null}

          {isMixedCatalog ? (
            <div
              role="status"
              data-testid="models-mixed-catalog-notice"
              className="flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
            >
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                {t("ProvidersAdminView.mixed_catalog_built_in_fallb_f3f48e")}
              </span>
            </div>
          ) : null}

          {modelsData?.truncated ? (
            <div
              role="status"
              data-testid="models-truncated-alert"
              className="flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
            >
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                {modelsData.total_discovered
                  ? t("ProvidersAdminView.partialCoverageTotal", {
                      v0: modelsData.discovery_limit ?? 128,
                      v1: modelsData.total_discovered,
                    })
                  : t("ProvidersAdminView.partialCoverage", {
                      v0: modelsData.discovery_limit ?? 128,
                    })}
              </span>
            </div>
          ) : null}

          {modelsLoading && !modelsData ? (
            <TableSkeleton data-testid="providers-admin-loading" rows={2} />
          ) : !modelsData ? (
            <div
              role="alert"
              data-testid="models-error-state"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs text-[var(--ovpt-danger-ink)]"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {modelsErrorText ??
                    (t("ProvidersAdminView.model_catalog_unavailable_67a2c0"))}
                </span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadModels()}
                loading={modelsLoading}
                data-testid="models-error-retry-btn"
              >
                {t("retry")}
              </Button>
            </div>
          ) : models.length === 0 ? (
            <div
              data-testid="models-empty-state"
              className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-4 text-xs text-[var(--ovpt-text-secondary)]"
            >
              {t("ProvidersAdminView.no_models_were_returned_by_t_a7335d")}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                  placeholder={t("m321.gov.searchModelsPlaceholder")}
                  data-testid="m321-models-search"
                  className="min-h-[38px] w-full max-w-sm rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 text-xs text-[var(--ovpt-text-primary)]"
                />
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {filteredModels.map((model) => {
                const statusMeta = modelStatusMeta(model.status, locale);
                const provMeta = modelProvenanceMeta(model, modelsData.source, locale);
                const isModelBusy = togglingModelId === model.id;
                return (
                  <div
                    key={model.id}
                    data-testid={`model-card-${model.id}`}
                    className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-4 space-y-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-semibold text-[var(--ovpt-text-primary)]">
                            {model.display_name}
                          </h3>
                          {model.is_default ? (
                            <Badge data-testid={`providers-admin-badge-default-model-item-${model.id}`} tone="accent">
                              {t("ProvidersAdminView.default_model_a87811")}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="mt-0.5 text-xs text-[var(--ovpt-text-secondary)]">
                          {model.provider} · <span className="font-mono">{model.id}</span>
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          tone={statusMeta.tone}
                          data-testid={`model-status-${model.id}`}
                        >
                          {statusMeta.label}
                        </Badge>
                        <Badge
                          tone={model.allowed_by_policy ? "emerald" : "amber"}
                          dot
                          data-testid={`model-policy-${model.id}`}
                        >
                          {model.allowed_by_policy
                            ? t("ProvidersAdminView.allowed_by_policy_37cbcf")
                            : t("ProvidersAdminView.restricted_by_policy_310a77")}
                        </Badge>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <Badge
                        tone={provMeta.tone}
                        data-testid={`model-source-${model.id}`}
                      >
                        {provMeta.label}
                      </Badge>

                      {/* AUI-3572: Context window declared vs assumed default */}
                      {model.context_window_declared === false ? (
                        <Badge
                          tone="amber"
                          data-testid={`model-context-${model.id}`}
                        >
                          <Cpu className="h-3 w-3" aria-hidden="true" />
                          <span>
                            {t("ProvidersAdminView.context_undeclared_assumed_d_b74393", { v0: formatContextWindow(model.context_window) })}
                          </span>
                        </Badge>
                      ) : (
                        <Badge tone="neutral" data-testid={`model-context-${model.id}`}>
                          <Cpu className="h-3 w-3" aria-hidden="true" />
                          <span>
                            {t("ProvidersAdminView.context_677a8a")}
                            {formatContextWindow(model.context_window)}
                          </span>
                        </Badge>
                      )}

                      {/* AUI-3572: Capabilities declared vs undeclared */}
                      {model.capabilities_declared === false ? (
                        <Badge
                          tone="amber"
                          data-testid={`model-caps-undeclared-${model.id}`}
                        >
                          {t("ProvidersAdminView.capabilities_not_declared_by_3edd7a")}
                        </Badge>
                      ) : model.capabilities.length === 0 ? (
                        <Badge data-testid={`providers-admin-badge-no-capabilities-declared-item-${model.id}`} tone="neutral">
                          {t("ProvidersAdminView.no_capabilities_declared_5bbe3f")}
                        </Badge>
                      ) : (
                        model.capabilities.map((cap) => (
                          <Badge data-testid={`providers-admin-badge-item-${cap}`} key={cap} tone="neutral">
                            {capabilityLabel(cap, locale)}
                          </Badge>
                        ))
                      )}
                    </div>

                    {/* M321 (LEV-09 / LEV-18): Inline policy allow switch & 1-click failover/default without leaving /providers */}
                    {canManage ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--ovpt-border)] pt-2.5 text-xs">
                        <label className="inline-flex items-center gap-2 text-[var(--ovpt-text-primary)] font-medium">
                          <ToggleSwitch
                            checked={model.allowed_by_policy}
                            disabled={togglingModelId !== null || model.is_default || togglingProviderId !== null || saving}
                            onCheckedChange={(checked) => void handleToggleModelInPolicy(model, checked, false)}
                            aria-label={`${t("m321.gov.allowInPolicy")} — ${model.display_name}`}
                            data-testid={`m321-model-toggle-${model.id}`}
                          />
                          <span>{t("m321.gov.allowInPolicy")}</span>
                        </label>
                        {!model.is_default ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={isModelBusy}
                            disabled={togglingModelId !== null || togglingProviderId !== null || saving}
                            data-testid={`m321-model-default-${model.id}`}
                            onClick={() => void handleToggleModelInPolicy(model, true, true)}
                          >
                            {t("m321.gov.failoverFallback")}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
              </div>
            </div>
          )}
        </div>
      </Card>

      {/* Enterprise Providers Inventory Card (AUI-3242 / AUI-3243 / AUI-3244 / AUI-3245 / AUI-3570 / AUI-3575) */}
      <Card data-testid="providers-list-card">
        <CardHeader
          icon={<Server className="h-4 w-4" aria-hidden="true" />}
          title={t("ProvidersAdminView.configured_ai_providers_7ead2d")}
          subtitle={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>
                {t("ProvidersAdminView.no_secret_key_is_ever_return_110402")}
              </span>
              {providersData?.evaluated_at ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span data-testid="providers-last-read">
                    {t("egress.EgressGrantsPanel.last_read_b954d0")}
                    <RelativeTime iso={providersData.evaluated_at} />
                  </span>
                </>
              ) : null}
            </span>
          }
          action={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadProviders()}
              loading={providersLoading}
              data-testid="providers-retry-btn"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("ProvidersAdminView.refresh_providers_3b2fbc")}</span>
            </Button>
          }
        />

        <div className="px-5 pb-5 space-y-3">
          {providersStale && providersErrorText && providersData ? (
            <div
              role="alert"
              data-testid="providers-stale-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
            >
              <span>
                {t("ProvidersAdminView.providers_refresh_failed_inv_3ea887")}
                <RelativeTime iso={providersData.evaluated_at} />
                {`) : ${providersErrorText}`}
              </span>
              <Button data-testid="providers-admin-btn-retry-2"
                variant="secondary"
                size="sm"
                onClick={() => void loadProviders()}
                loading={providersLoading}
              >
                {t("retry")}
              </Button>
            </div>
          ) : null}

          {providersLoading && !providersData ? (
            <TableSkeleton data-testid="providers-admin-loading-2" rows={2} />
          ) : !providersData ? (
            <div
              role="alert"
              data-testid={
                isStorageUnavailableError(providersError)
                  ? "providers-storage-unavailable-alert"
                  : "providers-error-state"
              }
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs text-[var(--ovpt-danger-ink)]"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {providersErrorText ??
                    (t("ProvidersAdminView.providers_inventory_unavaila_59956a"))}
                </span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadProviders()}
                loading={providersLoading}
                data-testid="providers-error-retry-btn"
              >
                {t("retry")}
              </Button>
            </div>
          ) : providers.length === 0 ? (
            <div
              data-testid="providers-empty-state"
              className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-4 text-xs text-[var(--ovpt-text-secondary)]"
            >
              {t("ProvidersAdminView.no_ai_providers_are_configur_f38bc3")}
            </div>
          ) : (
            <div
              className="ag-table-wrap"
              tabIndex={0}
              role="region"
              aria-label={t("ProvidersAdminView.ai_providers_0ffaa3")}
            >
              <table className="ag-table ag-table-stack">
                <thead>
                  <tr>
                    <th>{t("ProvidersAdminView.provider_83ed1e")}</th>
                    <th>{t("ProvidersAdminView.placement_859208")}</th>
                    <th>{t("ProvidersAdminView.secret_vault_2e116b")}</th>
                    <th>
                      <span>
                        {t("ProvidersAdminView.configuration_state_dd284a")}
                      </span>
                    </th>
                    {canManage ? (
                      <th className="text-right">
                        {t("ProvidersAdminView.actions_organization_fb830c")}
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {providers.map((rec) => {
                    const isRowToggling = togglingProviderId === rec.id;
                    return (
                      <tr key={rec.id} data-testid={`provider-row-${rec.id}`}>
                        <td data-label={t("ProvidersAdminView.provider_83ed1e")}>
                          <div className="flex flex-col items-end sm:items-start min-w-0 flex-1 max-w-full text-right sm:text-left gap-0.5">
                            <p className="font-semibold text-[var(--ovpt-text-primary)] break-words max-w-full">
                              {rec.display_name}
                            </p>
                            <p className="text-xs text-[var(--ovpt-text-secondary)] break-words max-w-full">
                              {providerKindLabel(rec.provider_kind, locale)}
                            </p>
                            <p
                              className="text-xs font-mono text-[var(--ovpt-text-secondary)] break-all max-w-full"
                              title={rec.endpoint}
                            >
                              {rec.endpoint}
                            </p>
                          </div>
                        </td>
                        <td data-label={t("ProvidersAdminView.placement_859208")}>
                          <Badge data-testid={`providers-admin-badge-item-2-${rec.id}`} tone="neutral">{placementLabel(rec.placement_class, locale)}</Badge>
                        </td>
                        <td data-label={t("ProvidersAdminView.secret_vault_2e116b")}>
                          <div className="flex flex-col items-end sm:items-start gap-1 min-w-0 flex-1 max-w-full text-right sm:text-left">
                            <Badge data-testid={`providers-admin-badge-configured-in-vault-item-${rec.id}`}
                              tone={rec.secret_status === "configured_in_vault" ? "emerald" : "amber"}
                              dot
                            >
                              {rec.secret_status === "configured_in_vault"
                                ? t("ProvidersAdminView.configured_in_vault_4e2e83")
                                : t("ProvidersAdminView.missing_0aa525")}
                            </Badge>
                            <p className="text-xs text-[var(--ovpt-text-secondary)] break-all max-w-full">
                              {secretSourceLabel(rec.source, locale)}
                              {rec.secret_ref ? ` · ${rec.secret_ref}` : ""}
                            </p>
                          </div>
                        </td>
                        <td
                          data-label={
                            t("ProvidersAdminView.configuration_state_dd284a")
                          }
                        >
                          <div className="flex flex-col items-end sm:items-start gap-0.5">
                            <Badge
                              tone={healthTone(rec.health)}
                              dot
                              data-testid={`provider-health-${rec.id}`}
                              title={
                                t("ProvidersAdminView.derived_from_configuration_n_45a82f")
                              }
                            >
                              {healthLabel(rec.health, locale)}
                            </Badge>
                            <span className="text-[11px] text-[var(--ovpt-text-secondary)]">
                              {t("ProvidersAdminView.config_state_only_d7ee5e")}
                            </span>
                          </div>
                        </td>
                        {canManage ? (
                          <td
                            data-label={
                              t("ProvidersAdminView.actions_organization_fb830c")
                            }
                            className="text-right"
                          >
                            <div className="inline-flex items-center justify-end gap-2">
                              {isRowToggling ? (
                                <Badge tone="indigo" data-testid={`provider-toggling-${rec.id}`}>
                                  {t("ProvidersAdminView.updating_2ed5d6")}
                                </Badge>
                              ) : null}
                              <ToggleSwitch data-testid={`providers-admin-switch-organization-wide-item-${rec.id}`}
                                checked={rec.enabled}
                                disabled={mutationBusy}
                                onCheckedChange={() => handleRequestToggleEnabled(rec)}
                                aria-label={
                                  t("ProvidersAdminView.organization_wide_d83fe2", { v0: rec.display_name, v1: rec.enabled ? t("active") : t("inactive") })
                                }
                              />
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={mutationBusy}
                                onClick={() => {
                                  openEditModal(rec, "push");
                                  setTimeout(() => apiKeyInputRef.current?.focus(), 60);
                                }}
                                data-testid={`m321-provider-rotate-${rec.id}`}
                              >
                                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{t("m321.gov.rotateVaultCred")}</span>
                              </Button>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={mutationBusy}
                                onClick={() => openEditModal(rec, "push")}
                                data-testid={`provider-edit-${rec.id}`}
                              >
                                {t("ProvidersAdminView.edit_0fd8e3")}
                              </Button>
                            </div>
                          </td>
                        ) : null}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>

      {/* Add / Edit Provider Modal (org-admin only, AUI-3246 / AUI-3247 / AUI-3248 / AUI-3249 / AUI-3250 / AUI-3574) */}
      <NativeDialog
        open={modalOpen}
        busy={saving}
        onClose={requestCloseEditor}
        title={
          editing
            ? t("ProvidersAdminView.edit_4b3a83", { v0: editing.display_name })
            : t("ProvidersAdminView.add_ai_provider_337e26")
        }
        subtitle={
          t("ProvidersAdminView.audited_before_effect_secret_40492e")
        }
        dataTestId="provider-editor-dialog"
        footer={
          <>
            <Button
              variant="secondary"
              onClick={requestCloseEditor}
              disabled={saving}
              data-testid="provider-cancel-btn"
            >
              {t("cancel")}
            </Button>
            <Button
              type="submit"
              form="provider-editor-form"
              variant="primary"
              loading={saving}
              disabled={mutationBusy}
              data-testid="provider-save-btn"
            >
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              <span>{t("saveChanges")}</span>
            </Button>
          </>
        }
      >
        <form data-testid="providers-admin-form-provider-editor-form"
          id="provider-editor-form"
          onSubmit={(e) => void handleSave(e)}
          className="space-y-4"
          noValidate
        >
          {validationSummary ? (
            <div
              role="alert"
              data-testid="provider-validation-summary"
              className="rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-3.5 py-2.5 text-xs text-[var(--ovpt-danger-ink)]"
            >
              {validationSummary}
            </div>
          ) : null}

          {saveError ? (
            <div
              role="alert"
              data-testid="provider-form-error"
              className="rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-3.5 py-2.5 text-xs text-[var(--ovpt-danger-ink)]"
            >
              {saveError}
            </div>
          ) : null}

          {/* M321 (LEV-12): Pre-filled AI provider templates */}
          {!editing ? (
            <div className="space-y-1.5" data-testid="m321-provider-templates">
              <span className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                {t("m321.providers.templatesLabel")}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {PROVIDER_TEMPLATE_PRESETS.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    data-testid={`m321-provider-tpl-${tpl.id}`}
                    onClick={() => {
                      setFormValues((prev) => ({
                        ...prev,
                        id: tpl.providerId,
                        name: tpl.displayName,
                        kind: tpl.kind,
                        endpoint: tpl.endpoint,
                        placement: tpl.placement,
                        source: tpl.source,
                      }));
                      setFieldErrors({});
                    }}
                    className="rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--ovpt-text-primary)] hover:border-[var(--ovpt-control-border-hover)] cursor-pointer"
                  >
                    {t(tpl.labelKey)}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="ovpt-field">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="provider-id-input" className="ovpt-label">
                  {t("ProvidersAdminView.provider_id_186b99")}
                </label>
                {!editing ? (
                  <span className="text-[11px] font-mono text-[var(--ovpt-text-secondary)]">
                    {idCleanLength}/{PROVIDER_ID_MAX_LEN}
                  </span>
                ) : null}
              </div>
              <input data-testid="providers-admin-input-provider-id-input"
                ref={idInputRef}
                id="provider-id-input"
                type="text"
                value={formValues.id}
                disabled={Boolean(editing) || saving}
                maxLength={PROVIDER_ID_MAX_LEN}
                onChange={(e) => updateField("id", e.target.value, "id")}
                required
                aria-invalid={Boolean(fieldErrors.id) || undefined}
                aria-describedby={
                  fieldErrors.id ? "provider-id-help provider-id-error" : "provider-id-help"
                }
                placeholder={t("ProvidersAdminView.e_g_internal_vllm_1b24d0")}
                className="ovpt-input h-10 min-h-10 text-sm"
              />
              <p id="provider-id-help" className="ovpt-help">
                {t("ProvidersAdminView.1_to_chars_lowercase_digits_f1a864", { v0: PROVIDER_ID_MAX_LEN })}
              </p>
              {fieldErrors.id ? (
                <p
                  id="provider-id-error"
                  role="alert"
                  data-testid="provider-id-error"
                  className="text-xs text-[var(--ovpt-danger-ink)]"
                >
                  {fieldErrors.id}
                </p>
              ) : null}
            </div>

            <div className="ovpt-field">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="provider-name-input" className="ovpt-label">
                  {t("ProvidersAdminView.display_name_1311ab")}
                </label>
                <span
                  data-testid="provider-name-bytes"
                  className={
                    nameByteLength > PROVIDER_NAME_MAX_BYTES
                      ? "text-[11px] font-mono font-semibold text-[var(--ovpt-danger-ink)]"
                      : "text-[11px] font-mono text-[var(--ovpt-text-secondary)]"
                  }
                >
                  {t("ProvidersAdminView.bytes_8ca129", { v0: nameByteLength, v1: PROVIDER_NAME_MAX_BYTES })}
                </span>
              </div>
              <input data-testid="providers-admin-input-provider-name-input"
                ref={nameInputRef}
                id="provider-name-input"
                type="text"
                value={formValues.name}
                disabled={saving}
                onChange={(e) => updateField("name", e.target.value, "name")}
                required
                aria-invalid={Boolean(fieldErrors.name) || undefined}
                aria-describedby={
                  fieldErrors.name ? "provider-name-help provider-name-error" : "provider-name-help"
                }
                placeholder={
                  t("ProvidersAdminView.e_g_internal_gpu_inference_3513ff")
                }
                className="ovpt-input h-10 min-h-10 text-sm"
              />
              <p id="provider-name-help" className="ovpt-help">
                {t("ProvidersAdminView.maximum_utf_8_bytes_multi_by_aa81e0", { v0: PROVIDER_NAME_MAX_BYTES })}
              </p>
              {fieldErrors.name ? (
                <p
                  id="provider-name-error"
                  role="alert"
                  data-testid="provider-name-error"
                  className="text-xs text-[var(--ovpt-danger-ink)]"
                >
                  {fieldErrors.name}
                </p>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="ovpt-field">
              <label htmlFor="provider-kind-select" className="ovpt-label">
                {t("ProvidersAdminView.provider_protocol_b00308")}
              </label>
              <RadixSelect dataTestId="providers-admin-select-provider-kind-select"
                id="provider-kind-select"
                value={formValues.kind}
                disabled={saving}
                onValueChange={(v) => {
                  const prev = formValues;
                  const leavingXai = prev.kind === "xai";
                  const staleXaiEndpoint =
                    prev.endpoint.trim() === XAI_DEFAULT_ENDPOINT;
                  const nextValues: ProviderFormValues =
                    v === "xai"
                      ? {
                          ...prev,
                          kind: v,
                          endpoint: XAI_DEFAULT_ENDPOINT,
                          placement: "cloud_external",
                        }
                      : {
                          ...prev,
                          kind: v,
                          endpoint:
                            leavingXai && staleXaiEndpoint ? "" : prev.endpoint,
                          placement:
                            v === "local_openai"
                              ? "internal_inference"
                              : v === "aifm_c14_relay"
                                ? "sovereign_c14"
                                : leavingXai
                                  ? "cloud_external"
                                  : prev.placement,
                        };
                  setFormValues(nextValues);
                  if (nextValues.endpoint !== prev.endpoint) {
                    const endpointCheck = validateProviderFormFields(nextValues, {
                      editing: Boolean(editing),
                      locale: localeRef.current,
                    }).errors.endpoint;
                    setFieldErrors((errs) => {
                      if (!endpointCheck) {
                        if (!errs.endpoint) return errs;
                        const next = { ...errs };
                        delete next.endpoint;
                        return next;
                      }
                      if (!errs.endpoint) return errs;
                      return { ...errs, endpoint: endpointCheck };
                    });
                  }
                }}
                placeholder={
                  t("ProvidersAdminView.openai_compatible_api_d4dd92")
                }
                className="w-full h-10"
                options={[
                  { value: "aifm_c14_relay", label: providerKindLabel("aifm_c14_relay", locale) },
                  {
                    value: "openai_compatible",
                    label: providerKindLabel("openai_compatible", locale),
                  },
                  { value: "anthropic", label: "Anthropic" },
                  { value: "xai", label: providerKindLabel("xai", locale) },
                  { value: "local_openai", label: providerKindLabel("local_openai", locale) },
                ]}
              />
            </div>

            <div className="ovpt-field">
              <label htmlFor="provider-placement-select" className="ovpt-label">
                {t("ProvidersAdminView.placement_class_342843")}
              </label>
              <RadixSelect dataTestId="providers-admin-select-provider-placement-select"
                id="provider-placement-select"
                value={formValues.placement}
                disabled={saving}
                onValueChange={(v) => updateField("placement", v)}
                placeholder={t("ProvidersAdminView.sovereign_c14_65d5af")}
                className="w-full h-10"
                options={[
                  { value: "sovereign_c14", label: placementLabel("sovereign_c14", locale) },
                  {
                    value: "internal_inference",
                    label: placementLabel("internal_inference", locale),
                  },
                  { value: "cloud_external", label: placementLabel("cloud_external", locale) },
                  { value: "local_confined", label: placementLabel("local_confined", locale) },
                ]}
              />
            </div>
          </div>

          <div className="ovpt-field">
            <label htmlFor="provider-endpoint-input" className="ovpt-label">
              {t("ProvidersAdminView.secure_endpoint_url_683b76")}
            </label>
            <input data-testid="providers-admin-input-provider-endpoint-input"
              ref={endpointInputRef}
              id="provider-endpoint-input"
              type="url"
              value={formValues.endpoint}
              disabled={saving}
              onChange={(e) => updateField("endpoint", e.target.value, "endpoint")}
              required
              autoComplete="off"
              spellCheck={false}
              aria-invalid={Boolean(fieldErrors.endpoint) || undefined}
              aria-describedby={fieldErrors.endpoint ? "provider-endpoint-error" : undefined}
              placeholder={
                t("ProvidersAdminView.https_url_of_relay_or_provid_5ee7a7")
              }
              className="ovpt-input h-10 min-h-10 text-sm font-mono"
            />
            {fieldErrors.endpoint ? (
              <p
                id="provider-endpoint-error"
                role="alert"
                data-testid="provider-endpoint-error"
                className="text-xs text-[var(--ovpt-danger-ink)]"
              >
                {fieldErrors.endpoint}
              </p>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="ovpt-field">
              <label htmlFor="provider-source-select" className="ovpt-label">
                {t("ProvidersAdminView.secret_source_a4d17c")}
              </label>
              <RadixSelect dataTestId="providers-admin-select-provider-source-select"
                id="provider-source-select"
                value={formValues.source}
                disabled={saving}
                onValueChange={(v) => updateField("source", v)}
                placeholder="OpenBao"
                className="w-full h-10"
                options={[
                  { value: "openbao", label: "OpenBao" },
                  {
                    value: "k8s_secret",
                    label: t("ProvidersAdminView.kubernetes_secret_577e8c"),
                  },
                  {
                    value: "managed_relay",
                    label: t("ProvidersAdminView.ovpt_managed_relay_52d544"),
                  },
                ]}
              />
            </div>

            <div className="ovpt-field">
              <label htmlFor="provider-secret-ref-input" className="ovpt-label">
                {t("ProvidersAdminView.vault_reference_optional_92f3bc")}
              </label>
              <input data-testid="providers-admin-input-provider-secret-ref-input"
                ref={secretRefInputRef}
                id="provider-secret-ref-input"
                type="text"
                value={formValues.secretRef}
                disabled={saving}
                onChange={(e) => updateField("secretRef", e.target.value, "secretRef")}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={Boolean(fieldErrors.secretRef) || undefined}
                aria-describedby={fieldErrors.secretRef ? "provider-secret-ref-error" : undefined}
                placeholder="openbao://secret/ovpt/…"
                className="ovpt-input h-10 min-h-10 text-sm font-mono"
              />
              {fieldErrors.secretRef ? (
                <p
                  id="provider-secret-ref-error"
                  role="alert"
                  data-testid="provider-secret-ref-error"
                  className="text-xs text-[var(--ovpt-danger-ink)]"
                >
                  {fieldErrors.secretRef}
                </p>
              ) : null}
            </div>
          </div>

          <div className="ovpt-field">
            <label
              htmlFor="provider-api-key-input"
              className="ovpt-label inline-flex items-center gap-1.5"
            >
              <KeyRound className="h-3.5 w-3.5 text-[var(--ovpt-text-secondary)]" aria-hidden="true" />
              <span>
                {t("ProvidersAdminView.api_key_write_only_never_rea_b0577b")}
              </span>
            </label>
            <input data-testid="providers-admin-input-provider-api-key-input"
              ref={apiKeyInputRef}
              id="provider-api-key-input"
              type="password"
              value={formValues.writeOnlyKey}
              disabled={saving}
              onChange={(e) => updateField("writeOnlyKey", e.target.value, "apiKey")}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={Boolean(fieldErrors.apiKey) || undefined}
              aria-describedby={
                fieldErrors.apiKey ? "provider-api-key-help provider-api-key-error" : "provider-api-key-help"
              }
              placeholder={
                editing
                  ? t("ProvidersAdminView.leave_blank_to_keep_existing_bc4d0b")
                  : "••••••••••••"
              }
              className="ovpt-input h-10 min-h-10 text-sm"
            />
            {fieldErrors.apiKey ? (
              <p
                id="provider-api-key-error"
                role="alert"
                data-testid="provider-api-key-error"
                className="text-xs text-[var(--ovpt-danger-ink)]"
              >
                {fieldErrors.apiKey}
              </p>
            ) : null}
            <p id="provider-api-key-help" className="ovpt-help flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--ovpt-ok-solid)] shrink-0" aria-hidden="true" />
              <span>
                {t("ProvidersAdminView.sent_directly_to_the_secure_39fc24")}
              </span>
            </p>
          </div>

          <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5">
            <span className="text-xs font-medium text-[var(--ovpt-text-primary)]">
              {t("ProvidersAdminView.provider_enabled_for_the_ent_d610a4")}
            </span>
            <ToggleSwitch data-testid="providers-admin-switch-enable-provider"
              checked={formValues.enabled}
              disabled={mutationBusy}
              onCheckedChange={(checked) => updateField("enabled", checked)}
              aria-label={t("ProvidersAdminView.enable_provider_18c4cb")}
            />
          </div>
        </form>
      </NativeDialog>

      {/* Confirm disabling an org-wide provider (AUI-3244) */}
      <ConfirmDialog
        open={confirmDisableTarget !== null}
        onClose={() => {
          if (!togglingProviderId) setConfirmDisableTarget(null);
        }}
        onConfirm={() => {
          if (confirmDisableTarget) {
            void executeToggleEnabled(confirmDisableTarget, false);
          }
        }}
        loading={
          confirmDisableTarget !== null && togglingProviderId === confirmDisableTarget.id
        }
        title={
          confirmDisableTarget
            ? t("ProvidersAdminView.disable_0e3724", { v0: confirmDisableTarget.display_name })
            : ""
        }
        body={
          confirmDisableTarget
            ? t("ProvidersAdminView.this_disables_provider_for_t_59dd04", { v0: confirmDisableTarget.display_name, v1: confirmDisableTarget.id })
            : ""
        }
        confirmLabel={
          t("ProvidersAdminView.disable_organization_wide_bedb6f")
        }
        confirmVariant="danger"
        dataTestId="provider-disable-confirm"
      />

      {/* Confirm abandoning unsaved editor changes (AUI-3250 / AUI-5164 / AUI-5165) */}
      <ConfirmDialog
        open={discardPromptReason !== null}
        onClose={() => {
          const reason = discardPromptReasonRef.current ?? discardPromptReason;
          const currentEditing = editingRef.current;
          pendingPopTargetRef.current = null;
          discardPromptReasonRef.current = null;
          setDiscardPromptReason(null);
          modalOpenRef.current = true;
          setModalOpen(true);
          if (reason === "popstate") {
            const currentUrlTarget =
              typeof window !== "undefined" && window.location
                ? parseProviderEditorUrl(window.location.search || "")
                : null;
            const fromList = currentUrlTarget === null;
            openedFromListRef.current = fromList;
            syncHistoryUrl(
              currentEditing ? { mode: "edit", providerId: currentEditing.id } : { mode: "create" },
              "push",
              { fromList },
            );
          }
        }}
        onConfirm={() => {
          const reason = discardPromptReasonRef.current ?? discardPromptReason;
          const pendingTarget = pendingPopTargetRef.current;
          if (reason === "close") {
            closeEditorImmediately(true);
            return;
          }
          closeEditorImmediately(false);
          if (pendingTarget) {
            applyPopTarget(pendingTarget);
          }
        }}
        title={
          t("ProvidersAdminView.discard_unsaved_provider_cha_0ab300")
        }
        body={
          t("ProvidersAdminView.unsaved_changes_in_the_provi_756301")
        }
        confirmLabel={t("ProvidersAdminView.discard_changes_107474")}
        confirmVariant="danger"
        dataTestId="provider-discard-confirm"
      />
    </div>
  );
}
