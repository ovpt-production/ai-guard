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
import { translateControlError } from "../human-messages.ts";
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
      return locale === "fr" ? "Relais souverain C14 / AIFM" : "Sovereign C14 / AIFM Relay";
    case "openai_compatible":
      return locale === "fr" ? "API compatible OpenAI" : "OpenAI-compatible API";
    case "anthropic":
      return "Anthropic";
    case "local_openai":
      return locale === "fr" ? "Inférence locale interne" : "Internal local inference";
    default:
      return kind;
  }
}

function placementLabel(placement: string, locale: "fr" | "en"): string {
  switch (placement) {
    case "sovereign_c14":
      return locale === "fr" ? "Souverain C14" : "Sovereign C14";
    case "internal_inference":
      return locale === "fr" ? "Inférence interne" : "Internal inference";
    case "cloud_external":
      return locale === "fr" ? "Cloud externe" : "External cloud";
    case "local_confined":
      return locale === "fr" ? "Local confiné" : "Confined local";
    default:
      return placement;
  }
}

function secretSourceLabel(source: string, locale: "fr" | "en"): string {
  switch (source) {
    case "openbao":
      return "OpenBao";
    case "k8s_secret":
      return locale === "fr" ? "Secret Kubernetes" : "Kubernetes Secret";
    case "managed_relay":
      return locale === "fr" ? "Relais managé OVPT" : "OVPT Managed Relay";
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
  if (health === "healthy") return locale === "fr" ? "Configuré" : "Configured";
  if (health === "disabled") return locale === "fr" ? "Désactivé" : "Disabled";
  return locale === "fr" ? "À configurer" : "Unconfigured";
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
          locale === "fr"
            ? "Source mixte · Passerelle C14 + catalogue intégré"
            : "Mixed source · C14 Gateway + built-in catalog",
        tone: "amber",
      };
    }
    return {
      label:
        locale === "fr"
          ? "Découverte en direct · Passerelle C14"
          : "Live discovery · C14 Gateway",
      tone: "emerald",
    };
  }
  if (source === "sovereign_catalog_fallback") {
    return {
      label:
        locale === "fr"
          ? "Repli catalogue intégré (passerelle C14 indisponible)"
          : "Built-in fallback catalog (C14 gateway unavailable)",
      tone: "amber",
    };
  }
  return {
    label: locale === "fr" ? `Source inconnue (${source})` : `Unknown source (${source})`,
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
      label: locale === "fr" ? "Découvert en direct" : "Live discovered",
      tone: "emerald",
    };
  }
  if (model.model_source === "builtin_sovereign") {
    return {
      label: locale === "fr" ? "Catalogue intégré" : "Built-in catalog",
      tone: "amber",
    };
  }
  if (catalogSource === "sovereign_catalog_fallback") {
    return {
      label: locale === "fr" ? "Catalogue intégré" : "Built-in catalog",
      tone: "amber",
    };
  }
  return {
    label: locale === "fr" ? "Origine non précisée" : "Origin unspecified",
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
      return { label: locale === "fr" ? "Actif" : "Active", tone: "emerald" };
    case "preview":
      return { label: locale === "fr" ? "Préversion" : "Preview", tone: "indigo" };
    case "deprecated":
      return { label: locale === "fr" ? "Déprécié" : "Deprecated", tone: "rose" };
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
      return locale === "fr" ? "Texte" : "Text";
    case "streaming":
      return "Streaming";
    case "tools":
      return locale === "fr" ? "Outils" : "Tools";
    case "reasoning":
      return locale === "fr" ? "Raisonnement" : "Reasoning";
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
      locale === "fr"
        ? `Identifiant invalide : 1 à ${PROVIDER_ID_MAX_LEN} caractères (minuscules, chiffres, « - », « _ » ou « . »), commençant par une lettre ou un chiffre, sans « .. » consécutifs.`
        : `Invalid provider ID: 1 to ${PROVIDER_ID_MAX_LEN} characters (lowercase letters, digits, “-”, “_”, or “.”), starting with a letter or digit, without consecutive “..”.`;
  }

  const nameBytes = utf8ByteLength(cleanName);
  if (!cleanName) {
    errors.name =
      locale === "fr" ? "Saisissez un nom de fournisseur." : "Enter a provider display name.";
  } else if (nameBytes > PROVIDER_NAME_MAX_BYTES) {
    errors.name =
      locale === "fr"
        ? `Le nom affiché dépasse le plafond de ${PROVIDER_NAME_MAX_BYTES} octets UTF-8 (${nameBytes} octets saisis).`
        : `Display name exceeds the ${PROVIDER_NAME_MAX_BYTES} UTF-8 byte limit (${nameBytes} bytes entered).`;
  }

  if (!isValidEndpoint(cleanEndpoint)) {
    errors.endpoint =
      locale === "fr"
        ? "Adresse de terminaison HTTPS valide requise (sans identifiants, paramètres ni fragment)."
        : "A valid HTTPS endpoint URL is required (without credentials, query parameters, or fragment).";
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
      locale === "fr"
        ? "La référence coffre doit commencer par openbao://, k8s:// ou vault://."
        : "Secret reference must start with openbao://, k8s://, or vault://.";
  }

  if (cleanKey && cleanKey.length < 8) {
    errors.apiKey =
      locale === "fr"
        ? "La clé API écriture seule doit contenir au moins 8 caractères."
        : "Write-only API key must be at least 8 characters long.";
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
      return locale === "fr"
        ? "Inventaire des fournisseurs indisponible avec le backend de stockage actuel (MySQL) — la gouvernance des fournisseurs requiert un stockage SQLite natif."
        : "Providers inventory is unavailable with the current storage backend (MySQL) — provider governance requires native SQLite storage.";
    }
    return locale === "fr"
      ? "Catalogue des modèles indisponible avec le backend de stockage actuel (MySQL) — cette lecture requiert un stockage SQLite natif."
      : "Model catalog is unavailable with the current storage backend (MySQL) — this endpoint requires native SQLite storage.";
  }
  if (locale === "fr") return translateControlError(err);
  if (err instanceof Error && err.message.trim()) return err.message;
  return fallback;
}

/**
 * UX-26: Enterprise AI Providers & Model Catalog Governance (`/providers`).
 * Lists models from C14 live discovery or built-in fallback with explicit provenance and status,
 * and manages enterprise providers with write-only secret vault handoff.
 */
export function ProvidersAdminView({
  api,
  refreshSignal,
}: {
  api: HumanApiClient;
  refreshSignal: number;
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
    setModelsLoading(true);
    setModelsError(null);
    try {
      const res = await api.enterpriseModels(controller.signal);
      if (controller.signal.aborted) return;
      setModelsData(res);
      setModelsStale(false);
    } catch (err) {
      if (controller.signal.aborted || err instanceof HumanSuperseded) return;
      setModelsError(err);
      if (isAccessRevokedError(err) || isStorageUnavailableError(err)) {
        setModelsData(null);
        setModelsStale(false);
      } else {
        setModelsStale(true);
      }
    } finally {
      if (!controller.signal.aborted) setModelsLoading(false);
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
          localeRef.current === "fr"
            ? `Le fournisseur demandé (« ${target.providerId} ») est introuvable dans cet inventaire.`
            : `The requested provider (“${target.providerId}”) was not found in this inventory.`,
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
        localeRef.current === "fr"
          ? `Le fournisseur demandé (« ${target.providerId} ») est introuvable dans cet inventaire.`
          : `The requested provider (“${target.providerId}”) was not found in this inventory.`,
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
      if (editing) {
        await api.patchEnterpriseProvider(editing.id, {
          display_name: cleanName,
          provider_kind: formValues.kind,
          endpoint: cleanEndpoint,
          placement_class: formValues.placement,
          enabled: formValues.enabled,
          source: formValues.source,
          secret_ref: cleanSecretRef || undefined,
          ...(cleanKey ? { api_key_write_only: cleanKey } : {}),
        });
      } else {
        await api.createEnterpriseProvider({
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
      }
      closeEditorImmediately(true);
      toast.success(
        localeRef.current === "fr" ? "Fournisseur enregistré et audité" : "Provider saved and audited",
        localeRef.current === "fr"
          ? "Les clés restent isolées côté coffre et ne sont jamais exposées aux espaces."
          : "Secrets remain isolated in the backend vault and are never exposed to workspaces.",
      );
      await loadAll();
    } catch (err) {
      setSaveError(
        localeRef.current === "fr"
          ? translateControlError(err)
          : err instanceof Error
            ? err.message
            : t("unavailable"),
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
          ? localeRef.current === "fr"
            ? `Fournisseur « ${rec.display_name} » activé pour l’organisation`
            : `Provider “${rec.display_name}” enabled organization-wide`
          : localeRef.current === "fr"
            ? `Fournisseur « ${rec.display_name} » désactivé pour l’organisation`
            : `Provider “${rec.display_name}” disabled organization-wide`,
      );
      await loadAll();
    } catch (err) {
      toast.error(
        localeRef.current === "fr"
          ? translateControlError(err)
          : err instanceof Error
            ? err.message
            : String(err),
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

  const models: EnterpriseModelItemV1[] = modelsData?.models ?? [];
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
      ? locale === "fr"
        ? "Corrigez les champs signalés avant d’enregistrer le fournisseur."
        : "Fix the highlighted fields before saving the provider."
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
            {locale === "fr"
              ? "Fournisseurs IA & catalogue des modèles"
              : "AI Providers & Model Catalog"}
          </h1>
          <p className="text-sm text-[var(--ovpt-text-secondary)]">
            {locale === "fr"
              ? "Catalogue des modèles IA (découverte C14 ou repli intégré) et gouvernance centralisée des fournisseurs (zéro secret dans Unleash)."
              : "AI model catalog (C14 live discovery or built-in fallback) and centralized provider governance (zero secrets in Unleash)."}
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
            <span>{locale === "fr" ? "Actualiser tout" : "Refresh all"}</span>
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
              <span>{locale === "fr" ? "Ajouter un fournisseur" : "Add provider"}</span>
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
            {locale === "fr"
              ? "Mode lecture seule (Auditeur) — la modification des fournisseurs et du coffre de secrets est réservée aux administrateurs d’organisation."
              : "Read-only mode (Auditor) — modifying AI providers and vault secrets requires organization administrator privileges."}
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
          <Button variant="ghost" size="sm" onClick={() => setDeepLinkNotice(null)}>
            {t("close")}
          </Button>
        </div>
      ) : null}

      {/* Models Catalog Card (AUI-3240 / AUI-3241 / AUI-3242 / AUI-3243 / AUI-3571 / AUI-3572 / AUI-3573) */}
      <Card data-testid="providers-models-card">
        <CardHeader
          icon={<Sparkles className="h-4 w-4" aria-hidden="true" />}
          title={locale === "fr" ? "Catalogue des modèles" : "Model catalog"}
          subtitle={
            modelsData && catalogSourceMeta ? (
              <span className="inline-flex flex-wrap items-center gap-2" data-testid="models-source-meta">
                <Badge tone={catalogSourceMeta.tone} data-testid="models-source-badge">
                  {catalogSourceMeta.label}
                </Badge>
                <span className="hidden sm:inline" aria-hidden="true">·</span>
                <span>
                  {locale === "fr" ? "Dernière lecture : " : "Last read: "}
                  <RelativeTime iso={modelsData.fetched_at} />
                </span>
              </span>
            ) : undefined
          }
          action={
            <div className="flex flex-wrap items-center gap-2">
              {modelsData ? (
                <Badge tone="indigo">
                  {locale === "fr" ? "Défaut : " : "Default: "}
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
                <span>{locale === "fr" ? "Actualiser les modèles" : "Refresh models"}</span>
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
                {locale === "fr"
                  ? "Actualisation du catalogue échouée — affichage de la dernière lecture ("
                  : "Catalog refresh failed — showing last read ("}
                <RelativeTime iso={modelsData.fetched_at} />
                {`) : ${modelsErrorText}`}
              </span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadModels()}
                loading={modelsLoading}
              >
                {locale === "fr" ? "Réessayer" : "Retry"}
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
                {locale === "fr"
                  ? "Catalogue mixte : des entrées du catalogue intégré coexistent avec les modèles découverts en direct (voir la provenance indiquée sur chaque carte)."
                  : "Mixed catalog: built-in fallback entries coexist with live-discovered models (check the provenance badge on each card)."}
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
                {locale === "fr"
                  ? `Couverture partielle : le catalogue affiché est tronqué à la limite de découverte de ${modelsData.discovery_limit ?? 128} entrées${modelsData.total_discovered ? ` (${modelsData.total_discovered} détectées au total)` : ""}. Les modèles au-delà de cette limite n’apparaissent pas.`
                  : `Partial coverage: the displayed catalog is truncated at the discovery limit of ${modelsData.discovery_limit ?? 128} entries${modelsData.total_discovered ? ` (${modelsData.total_discovered} total detected)` : ""}. Models beyond this limit do not appear.`}
              </span>
            </div>
          ) : null}

          {modelsLoading && !modelsData ? (
            <TableSkeleton rows={2} />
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
                    (locale === "fr"
                      ? "Catalogue des modèles indisponible."
                      : "Model catalog unavailable.")}
                </span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadModels()}
                loading={modelsLoading}
                data-testid="models-error-retry-btn"
              >
                {locale === "fr" ? "Réessayer" : "Retry"}
              </Button>
            </div>
          ) : models.length === 0 ? (
            <div
              data-testid="models-empty-state"
              className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-4 text-xs text-[var(--ovpt-text-secondary)]"
            >
              {locale === "fr"
                ? "Aucun modèle n’a été retourné par la source pour cette organisation."
                : "No models were returned by the source for this organization."}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {models.map((model) => {
                const statusMeta = modelStatusMeta(model.status, locale);
                const provMeta = modelProvenanceMeta(model, modelsData.source, locale);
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
                            <Badge tone="accent">
                              {locale === "fr" ? "Modèle par défaut" : "Default model"}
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
                            ? locale === "fr"
                              ? "Autorisé par politique"
                              : "Allowed by policy"
                            : locale === "fr"
                              ? "Restreint par politique"
                              : "Restricted by policy"}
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
                            {locale === "fr"
                              ? `Contexte : non déclaré (valeur par défaut supposée ${formatContextWindow(model.context_window)})`
                              : `Context: undeclared (assumed default ${formatContextWindow(model.context_window)})`}
                          </span>
                        </Badge>
                      ) : (
                        <Badge tone="neutral" data-testid={`model-context-${model.id}`}>
                          <Cpu className="h-3 w-3" aria-hidden="true" />
                          <span>
                            {locale === "fr" ? "Contexte " : "Context "}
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
                          {locale === "fr"
                            ? "Capacités : non déclarées par la source"
                            : "Capabilities: not declared by source"}
                        </Badge>
                      ) : model.capabilities.length === 0 ? (
                        <Badge tone="neutral">
                          {locale === "fr" ? "Aucune capacité déclarée" : "No capabilities declared"}
                        </Badge>
                      ) : (
                        model.capabilities.map((cap) => (
                          <Badge key={cap} tone="neutral">
                            {capabilityLabel(cap, locale)}
                          </Badge>
                        ))
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Card>

      {/* Enterprise Providers Inventory Card (AUI-3242 / AUI-3243 / AUI-3244 / AUI-3245 / AUI-3570 / AUI-3575) */}
      <Card data-testid="providers-list-card">
        <CardHeader
          icon={<Server className="h-4 w-4" aria-hidden="true" />}
          title={locale === "fr" ? "Fournisseurs IA configurés" : "Configured AI providers"}
          subtitle={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>
                {locale === "fr"
                  ? "Aucune clé secrète n’est jamais renvoyée au navigateur ni injectée dans les espaces Unleash. L’activation s’applique à toute l’organisation."
                  : "No secret key is ever returned to the browser or injected into Unleash workspaces. Enable/disable applies organization-wide."}
              </span>
              {providersData?.evaluated_at ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span data-testid="providers-last-read">
                    {locale === "fr" ? "Dernière lecture : " : "Last read: "}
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
              <span>{locale === "fr" ? "Actualiser les fournisseurs" : "Refresh providers"}</span>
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
                {locale === "fr"
                  ? "Actualisation des fournisseurs échouée — inventaire potentiellement périmé ("
                  : "Providers refresh failed — inventory may be stale ("}
                <RelativeTime iso={providersData.evaluated_at} />
                {`) : ${providersErrorText}`}
              </span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadProviders()}
                loading={providersLoading}
              >
                {locale === "fr" ? "Réessayer" : "Retry"}
              </Button>
            </div>
          ) : null}

          {providersLoading && !providersData ? (
            <TableSkeleton rows={2} />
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
                    (locale === "fr"
                      ? "Inventaire des fournisseurs indisponible."
                      : "Providers inventory unavailable.")}
                </span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadProviders()}
                loading={providersLoading}
                data-testid="providers-error-retry-btn"
              >
                {locale === "fr" ? "Réessayer" : "Retry"}
              </Button>
            </div>
          ) : providers.length === 0 ? (
            <div
              data-testid="providers-empty-state"
              className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-4 text-xs text-[var(--ovpt-text-secondary)]"
            >
              {locale === "fr"
                ? "Aucun fournisseur IA n’est encore configuré pour cette organisation."
                : "No AI providers are configured yet for this organization."}
            </div>
          ) : (
            <div
              className="ag-table-wrap"
              tabIndex={0}
              role="region"
              aria-label={locale === "fr" ? "Fournisseurs IA" : "AI providers"}
            >
              <table className="ag-table ag-table-stack">
                <thead>
                  <tr>
                    <th>{locale === "fr" ? "Fournisseur" : "Provider"}</th>
                    <th>{locale === "fr" ? "Placement" : "Placement"}</th>
                    <th>{locale === "fr" ? "Coffre de secrets" : "Secret vault"}</th>
                    <th>
                      <span>
                        {locale === "fr" ? "État de configuration" : "Configuration state"}
                      </span>
                    </th>
                    {canManage ? (
                      <th className="text-right">
                        {locale === "fr" ? "Actions (organisation)" : "Actions (organization)"}
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {providers.map((rec) => {
                    const isRowToggling = togglingProviderId === rec.id;
                    return (
                      <tr key={rec.id} data-testid={`provider-row-${rec.id}`}>
                        <td data-label={locale === "fr" ? "Fournisseur" : "Provider"}>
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
                        <td data-label={locale === "fr" ? "Placement" : "Placement"}>
                          <Badge tone="neutral">{placementLabel(rec.placement_class, locale)}</Badge>
                        </td>
                        <td data-label={locale === "fr" ? "Coffre de secrets" : "Secret vault"}>
                          <div className="flex flex-col items-end sm:items-start gap-1 min-w-0 flex-1 max-w-full text-right sm:text-left">
                            <Badge
                              tone={rec.secret_status === "configured_in_vault" ? "emerald" : "amber"}
                              dot
                            >
                              {rec.secret_status === "configured_in_vault"
                                ? locale === "fr"
                                  ? "Configuré dans le coffre"
                                  : "Configured in vault"
                                : locale === "fr"
                                  ? "Manquant"
                                  : "Missing"}
                            </Badge>
                            <p className="text-xs text-[var(--ovpt-text-secondary)] break-all max-w-full">
                              {secretSourceLabel(rec.source, locale)}
                              {rec.secret_ref ? ` · ${rec.secret_ref}` : ""}
                            </p>
                          </div>
                        </td>
                        <td
                          data-label={
                            locale === "fr" ? "État de configuration" : "Configuration state"
                          }
                        >
                          <div className="flex flex-col items-end sm:items-start gap-0.5">
                            <Badge
                              tone={healthTone(rec.health)}
                              dot
                              data-testid={`provider-health-${rec.id}`}
                              title={
                                locale === "fr"
                                  ? "État déduit de la configuration (aucune sonde réseau temps réel)"
                                  : "Derived from configuration (no live network probe)"
                              }
                            >
                              {healthLabel(rec.health, locale)}
                            </Badge>
                            <span className="text-[11px] text-[var(--ovpt-text-secondary)]">
                              {locale === "fr" ? "Configuration seule" : "Config state only"}
                            </span>
                          </div>
                        </td>
                        {canManage ? (
                          <td
                            data-label={
                              locale === "fr" ? "Actions (organisation)" : "Actions (organization)"
                            }
                            className="text-right"
                          >
                            <div className="inline-flex items-center justify-end gap-2">
                              {isRowToggling ? (
                                <Badge tone="indigo" data-testid={`provider-toggling-${rec.id}`}>
                                  {locale === "fr" ? "Mise à jour…" : "Updating…"}
                                </Badge>
                              ) : null}
                              <ToggleSwitch
                                checked={rec.enabled}
                                disabled={mutationBusy}
                                onCheckedChange={() => handleRequestToggleEnabled(rec)}
                                aria-label={
                                  locale === "fr"
                                    ? `${rec.display_name} (${rec.enabled ? t("active") : t("inactive")}) — portée organisation`
                                    : `${rec.display_name} (${rec.enabled ? t("active") : t("inactive")}) — organization-wide`
                                }
                              />
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={mutationBusy}
                                onClick={() => openEditModal(rec, "push")}
                                data-testid={`provider-edit-${rec.id}`}
                              >
                                {locale === "fr" ? "Modifier" : "Edit"}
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
            ? locale === "fr"
              ? `Modifier ${editing.display_name}`
              : `Edit ${editing.display_name}`
            : locale === "fr"
              ? "Ajouter un fournisseur IA"
              : "Add AI provider"
        }
        subtitle={
          locale === "fr"
            ? "Configuration auditée avant effet · secrets stockés en écriture seule dans le coffre sécurisé."
            : "Audited before effect · secrets stored write-only in the secure vault."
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
        <form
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

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="ovpt-field">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="provider-id-input" className="ovpt-label">
                  {locale === "fr" ? "Identifiant technique" : "Provider ID"}
                </label>
                {!editing ? (
                  <span className="text-[11px] font-mono text-[var(--ovpt-text-secondary)]">
                    {idCleanLength}/{PROVIDER_ID_MAX_LEN}
                  </span>
                ) : null}
              </div>
              <input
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
                placeholder={locale === "fr" ? "ex. internal-vllm" : "e.g. internal-vllm"}
                className="ovpt-input h-10 min-h-10 text-sm"
              />
              <p id="provider-id-help" className="ovpt-help">
                {locale === "fr"
                  ? `1 à ${PROVIDER_ID_MAX_LEN} car. : minuscules, chiffres, « - », « _ » ou « . », sans « .. ».`
                  : `1 to ${PROVIDER_ID_MAX_LEN} chars: lowercase, digits, “-”, “_”, or “.”, without “..”.`}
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
                  {locale === "fr" ? "Nom affiché" : "Display name"}
                </label>
                <span
                  data-testid="provider-name-bytes"
                  className={
                    nameByteLength > PROVIDER_NAME_MAX_BYTES
                      ? "text-[11px] font-mono font-semibold text-[var(--ovpt-danger-ink)]"
                      : "text-[11px] font-mono text-[var(--ovpt-text-secondary)]"
                  }
                >
                  {locale === "fr"
                    ? `${nameByteLength}/${PROVIDER_NAME_MAX_BYTES} octets`
                    : `${nameByteLength}/${PROVIDER_NAME_MAX_BYTES} bytes`}
                </span>
              </div>
              <input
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
                  locale === "fr" ? "ex. Inférence interne GPU" : "e.g. Internal GPU inference"
                }
                className="ovpt-input h-10 min-h-10 text-sm"
              />
              <p id="provider-name-help" className="ovpt-help">
                {locale === "fr"
                  ? `Maximum ${PROVIDER_NAME_MAX_BYTES} octets UTF-8 (les caractères accentués comptent pour plusieurs octets).`
                  : `Maximum ${PROVIDER_NAME_MAX_BYTES} UTF-8 bytes (multi-byte characters use more than 1 byte).`}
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
                {locale === "fr" ? "Protocole fournisseur" : "Provider protocol"}
              </label>
              <RadixSelect
                id="provider-kind-select"
                value={formValues.kind}
                disabled={saving}
                onValueChange={(v) => updateField("kind", v)}
                placeholder={
                  locale === "fr" ? "API compatible OpenAI" : "OpenAI-compatible API"
                }
                className="w-full h-10"
                options={[
                  { value: "aifm_c14_relay", label: providerKindLabel("aifm_c14_relay", locale) },
                  {
                    value: "openai_compatible",
                    label: providerKindLabel("openai_compatible", locale),
                  },
                  { value: "anthropic", label: "Anthropic" },
                  { value: "local_openai", label: providerKindLabel("local_openai", locale) },
                ]}
              />
            </div>

            <div className="ovpt-field">
              <label htmlFor="provider-placement-select" className="ovpt-label">
                {locale === "fr" ? "Classe d’hébergement" : "Placement class"}
              </label>
              <RadixSelect
                id="provider-placement-select"
                value={formValues.placement}
                disabled={saving}
                onValueChange={(v) => updateField("placement", v)}
                placeholder={locale === "fr" ? "Souverain C14" : "Sovereign C14"}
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
              {locale === "fr" ? "URL sécurisée du point de terminaison" : "Secure endpoint URL"}
            </label>
            <input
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
                locale === "fr"
                  ? "URL HTTPS du relais ou fournisseur"
                  : "HTTPS URL of relay or provider"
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
                {locale === "fr" ? "Source du secret" : "Secret source"}
              </label>
              <RadixSelect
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
                    label: locale === "fr" ? "Secret Kubernetes" : "Kubernetes Secret",
                  },
                  {
                    value: "managed_relay",
                    label: locale === "fr" ? "Relais managé OVPT" : "OVPT Managed Relay",
                  },
                ]}
              />
            </div>

            <div className="ovpt-field">
              <label htmlFor="provider-secret-ref-input" className="ovpt-label">
                {locale === "fr" ? "Référence coffre (optionnel)" : "Vault reference (optional)"}
              </label>
              <input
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
                {locale === "fr"
                  ? "Clé API (écriture seule — jamais relue)"
                  : "API key (write-only — never read back)"}
              </span>
            </label>
            <input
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
                  ? locale === "fr"
                    ? "Laisser vide pour conserver le secret existant"
                    : "Leave blank to keep existing secret"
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
                {locale === "fr"
                  ? "Transmise directement au coffre sécurisé et immédiatement effacée de la mémoire navigateur."
                  : "Sent directly to the secure vault and immediately cleared from browser memory."}
              </span>
            </p>
          </div>

          <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5">
            <span className="text-xs font-medium text-[var(--ovpt-text-primary)]">
              {locale === "fr"
                ? "Fournisseur actif pour toute l’organisation"
                : "Provider enabled for the entire organization"}
            </span>
            <ToggleSwitch
              checked={formValues.enabled}
              disabled={mutationBusy}
              onCheckedChange={(checked) => updateField("enabled", checked)}
              aria-label={locale === "fr" ? "Activer le fournisseur" : "Enable provider"}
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
            ? locale === "fr"
              ? `Désactiver « ${confirmDisableTarget.display_name} » ?`
              : `Disable “${confirmDisableTarget.display_name}”?`
            : ""
        }
        body={
          confirmDisableTarget
            ? locale === "fr"
              ? `Cette action désactive le fournisseur « ${confirmDisableTarget.display_name} » (${confirmDisableTarget.id}) pour toute l’organisation. Les nouveaux appels vers ce fournisseur seront refusés jusqu’à réactivation.`
              : `This disables provider “${confirmDisableTarget.display_name}” (${confirmDisableTarget.id}) for the entire organization. New requests to this provider will be rejected until re-enabled.`
            : ""
        }
        confirmLabel={
          locale === "fr" ? "Désactiver pour l’organisation" : "Disable organization-wide"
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
          locale === "fr"
            ? "Abandonner les modifications du fournisseur ?"
            : "Discard unsaved provider changes?"
        }
        body={
          locale === "fr"
            ? "Les champs modifiés dans l’éditeur de fournisseur ne sont pas enregistrés et seront perdus."
            : "Unsaved changes in the provider editor will be discarded."
        }
        confirmLabel={locale === "fr" ? "Abandonner les modifications" : "Discard changes"}
        confirmVariant="danger"
        dataTestId="provider-discard-confirm"
      />
    </div>
  );
}
