import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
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
import { HumanSuperseded } from "../human-api.ts";
import { translateControlError } from "../human-messages.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { NativeDialog } from "../ui/Dialog.tsx";
import { RadixSelect, ToggleSwitch } from "../ui/RadixPrimitives.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { useToast } from "../ui/Toast.tsx";
import { isLoopbackHostname } from "../router.ts";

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

function healthTone(health: string): BadgeTone {
  if (health === "healthy") return "emerald";
  if (health === "disabled") return "neutral";
  return "amber";
}

function healthLabel(health: string, locale: "fr" | "en"): string {
  if (health === "healthy") return locale === "fr" ? "Opérationnel" : "Healthy";
  if (health === "disabled") return locale === "fr" ? "Désactivé" : "Disabled";
  return locale === "fr" ? "À configurer" : "Unconfigured";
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

function isValidEndpoint(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    return parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname));
  } catch {
    return false;
  }
}

/**
 * UX-26: Enterprise AI Providers & Dynamic Model Discovery Governance (`/providers`).
 * Lists dynamic active models from `c14-gateway` (highlighting `Astra 6.3`) and manages
 * enterprise providers with write-only secret vault handoff (zero plaintext secrets ever read back).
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

  const [providersData, setProvidersData] = useState<EnterpriseProvidersListResponseV1 | null>(null);
  const [modelsData, setModelsData] = useState<EnterpriseModelsResponseV1 | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<EnterpriseProviderRecordV1 | null>(null);
  const [formId, setFormId] = useState("");
  const [formName, setFormName] = useState("");
  const [formKind, setFormKind] = useState("openai_compatible");
  const [formEndpoint, setFormEndpoint] = useState("");
  const [formPlacement, setFormPlacement] = useState("internal_inference");
  const [formSource, setFormSource] = useState("openbao");
  const [formSecretRef, setFormSecretRef] = useState("");
  const [formWriteOnlyKey, setFormWriteOnlyKey] = useState("");
  const [formEnabled, setFormEnabled] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const [provRes, modRes] = await Promise.allSettled([
        api.enterpriseProviders(controller.signal),
        api.enterpriseModels(controller.signal),
      ]);
      if (controller.signal.aborted) return;
      if (provRes.status === "fulfilled") {
        setProvidersData(provRes.value);
      } else if (!(provRes.reason instanceof HumanSuperseded)) {
        setError(locale === "fr" ? translateControlError(provRes.reason) : String(provRes.reason));
      }
      if (modRes.status === "fulfilled") {
        setModelsData(modRes.value);
      } else if (provRes.status === "fulfilled" && !(modRes.reason instanceof HumanSuperseded)) {
        setError(locale === "fr" ? translateControlError(modRes.reason) : String(modRes.reason));
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [api, locale]);

  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load, refreshSignal]);

  const canManage = providersData?.can_manage === true;

  const openCreateModal = () => {
    setEditing(null);
    setFormId("");
    setFormName("");
    setFormKind("openai_compatible");
    setFormEndpoint("");
    setFormPlacement("internal_inference");
    setFormSource("openbao");
    setFormSecretRef("");
    setFormWriteOnlyKey("");
    setFormEnabled(true);
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (rec: EnterpriseProviderRecordV1) => {
    setEditing(rec);
    setFormId(rec.id);
    setFormName(rec.display_name);
    setFormKind(rec.provider_kind);
    setFormEndpoint(rec.endpoint);
    setFormPlacement(rec.placement_class);
    setFormSource(rec.source);
    setFormSecretRef(rec.secret_ref ?? "");
    setFormWriteOnlyKey("");
    setFormEnabled(rec.enabled);
    setFormError(null);
    setModalOpen(true);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || savingRef.current || !canManage) return;
    setFormError(null);

    const cleanId = formId.trim().toLowerCase();
    const cleanName = formName.trim();
    const cleanEndpoint = formEndpoint.trim();
    const cleanSecretRef = formSecretRef.trim();
    const cleanKey = formWriteOnlyKey;

    if (!editing && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(cleanId)) {
      setFormError(
        locale === "fr"
          ? "Identifiant invalide : utilisez uniquement des minuscules, chiffres, tirets ou points."
          : "Invalid provider ID: use lowercase letters, digits, hyphens, or dots.",
      );
      return;
    }
    if (!cleanName) {
      setFormError(locale === "fr" ? "Saisissez un nom de fournisseur." : "Enter a provider display name.");
      return;
    }
    if (!isValidEndpoint(cleanEndpoint)) {
      setFormError(
        locale === "fr"
          ? "Adresse de terminaison HTTPS valide requise (sans identifiants ni paramètres)."
          : "A valid HTTPS endpoint URL is required (without credentials or query parameters).",
      );
      return;
    }
    if (
      cleanSecretRef &&
      !(cleanSecretRef.startsWith("openbao://") || cleanSecretRef.startsWith("k8s://") || cleanSecretRef.startsWith("vault://"))
    ) {
      setFormError(
        locale === "fr"
          ? "La référence coffre doit commencer par openbao://, k8s:// ou vault://."
          : "Secret reference must start with openbao://, k8s://, or vault://.",
      );
      return;
    }
    if (cleanKey && cleanKey.length < 8) {
      setFormError(
        locale === "fr"
          ? "La clé API écriture seule doit contenir au moins 8 caractères."
          : "Write-only API key must be at least 8 characters long.",
      );
      return;
    }

    savingRef.current = true;
    setSaving(true);
    // Clear write-only key from React state immediately before network handoff
    setFormWriteOnlyKey("");
    try {
      if (editing) {
        await api.patchEnterpriseProvider(editing.id, {
          display_name: cleanName,
          provider_kind: formKind,
          endpoint: cleanEndpoint,
          placement_class: formPlacement,
          enabled: formEnabled,
          source: formSource,
          secret_ref: cleanSecretRef || undefined,
          ...(cleanKey ? { api_key_write_only: cleanKey } : {}),
        });
      } else {
        await api.createEnterpriseProvider({
          id: cleanId,
          display_name: cleanName,
          provider_kind: formKind,
          endpoint: cleanEndpoint,
          placement_class: formPlacement,
          enabled: formEnabled,
          source: formSource,
          ...(cleanSecretRef ? { secret_ref: cleanSecretRef } : {}),
          ...(cleanKey ? { api_key_write_only: cleanKey } : {}),
        });
      }
      setModalOpen(false);
      toast.success(
        locale === "fr" ? "Fournisseur enregistré et audité" : "Provider saved and audited",
        locale === "fr"
          ? "Les clés restent isolées côté coffre et ne sont jamais exposées aux espaces."
          : "Secrets remain isolated in the backend vault and are never exposed to workspaces.",
      );
      await load();
    } catch (err) {
      setFormError(locale === "fr" ? translateControlError(err) : err instanceof Error ? err.message : t("unavailable"));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (rec: EnterpriseProviderRecordV1) => {
    if (!canManage || savingRef.current) return;
    savingRef.current = true;
    try {
      await api.patchEnterpriseProvider(rec.id, { enabled: !rec.enabled });
      toast.success(
        rec.enabled
          ? locale === "fr"
            ? "Fournisseur désactivé"
            : "Provider disabled"
          : locale === "fr"
            ? "Fournisseur activé"
            : "Provider enabled",
      );
      await load();
    } catch (err) {
      toast.error(locale === "fr" ? translateControlError(err) : String(err));
    } finally {
      savingRef.current = false;
    }
  };

  const models: EnterpriseModelItemV1[] = modelsData?.models ?? [];
  const providers: EnterpriseProviderRecordV1[] = providersData?.items ?? [];

  return (
    <div className="space-y-6" data-testid="providers-admin-view">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)]">
            {locale === "fr" ? "Fournisseurs IA & modèles actifs" : "AI Providers & Active Models"}
          </h1>
          <p className="text-sm text-[var(--ovpt-text-secondary)]">
            {locale === "fr"
              ? "Catalogue découvert dynamiquement depuis la passerelle C14 et gouvernance centralisée des fournisseurs (zéro secret dans Unleash)."
              : "Dynamically discovered model catalog from C14 gateway and centralized provider governance (zero secrets in Unleash)."}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => void load()} loading={loading}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("refresh")}</span>
          </Button>
          {canManage ? (
            <Button variant="primary" size="sm" onClick={openCreateModal} data-testid="providers-add-btn">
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

      {error ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs text-[var(--ovpt-danger-ink)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      {/* Dynamic Models Catalog */}
      <Card data-testid="providers-models-card">
        <CardHeader
          icon={<Sparkles className="h-4 w-4" aria-hidden="true" />}
          title={locale === "fr" ? "Modèles actifs découverts dynamiquement" : "Dynamically discovered active models"}
          subtitle={
            modelsData ? (
              <span className="inline-flex flex-wrap items-center gap-2">
                <span>
                  {modelsData.source === "c14_gateway_live"
                    ? locale === "fr"
                      ? "Source temps réel · Passerelle C14"
                      : "Live source · C14 Gateway"
                    : locale === "fr"
                      ? "Catalogue souverain vérifié"
                      : "Verified sovereign catalog"}
                </span>
                <span className="hidden sm:inline" aria-hidden="true">·</span>
                <RelativeTime iso={modelsData.fetched_at} />
              </span>
            ) : undefined
          }
          action={
            modelsData ? (
              <Badge tone="indigo">
                {locale === "fr" ? "Défaut : " : "Default: "}
                {modelsData.default_model_id}
              </Badge>
            ) : undefined
          }
        />

        <div className="px-5 pb-5">
          {loading && models.length === 0 ? (
            <TableSkeleton rows={2} />
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {models.map((model) => (
                <div
                  key={model.id}
                  data-testid={`model-card-${model.id}`}
                  className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-[var(--ovpt-text-primary)]">{model.display_name}</h3>
                        {model.is_default ? (
                          <Badge tone="accent">{locale === "fr" ? "Modèle par défaut" : "Default model"}</Badge>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-xs text-[var(--ovpt-text-secondary)]">
                        {model.provider} · <span className="font-mono">{model.id}</span>
                      </p>
                    </div>
                    <Badge tone={model.allowed_by_policy ? "emerald" : "amber"} dot>
                      {model.allowed_by_policy
                        ? locale === "fr"
                          ? "Autorisé"
                          : "Allowed"
                        : locale === "fr"
                          ? "Restreint"
                          : "Restricted"}
                    </Badge>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <Badge tone="neutral">
                      <Cpu className="h-3 w-3" aria-hidden="true" />
                      <span>
                        {locale === "fr" ? "Contexte " : "Context "}
                        {formatContextWindow(model.context_window)}
                      </span>
                    </Badge>
                    {model.capabilities.map((cap) => (
                      <Badge key={cap} tone="neutral">
                        {capabilityLabel(cap, locale)}
                      </Badge>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      {/* Enterprise Providers Inventory */}
      <Card data-testid="providers-list-card">
        <CardHeader
          icon={<Server className="h-4 w-4" aria-hidden="true" />}
          title={locale === "fr" ? "Fournisseurs IA configurés" : "Configured AI providers"}
          subtitle={
            locale === "fr"
              ? "Aucune clé secrète n’est jamais renvoyée au navigateur ni injectée dans les espaces Unleash."
              : "No secret key is ever returned to the browser or injected into Unleash workspaces."
          }
        />

        <div className="px-5 pb-5">
          {loading && providers.length === 0 ? (
            <TableSkeleton rows={2} />
          ) : (
            <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={locale === "fr" ? "Fournisseurs IA" : "AI providers"}>
              <table className="ag-table ag-table-stack">
                <thead>
                  <tr>
                    <th>{locale === "fr" ? "Fournisseur" : "Provider"}</th>
                    <th>{locale === "fr" ? "Placement" : "Placement"}</th>
                    <th>{locale === "fr" ? "Coffre de secrets" : "Secret vault"}</th>
                    <th>{t("status")}</th>
                    {canManage ? <th className="text-right">{t("actions")}</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {providers.map((rec) => (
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
                          <Badge tone={rec.secret_status === "configured_in_vault" ? "emerald" : "amber"} dot>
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
                      <td data-label={t("status")}>
                        <Badge tone={healthTone(rec.health)} dot>
                          {healthLabel(rec.health, locale)}
                        </Badge>
                      </td>
                      {canManage ? (
                        <td data-label={t("actions")} className="text-right">
                          <div className="inline-flex items-center justify-end gap-2">
                            <ToggleSwitch
                              checked={rec.enabled}
                              onCheckedChange={() => void handleToggleEnabled(rec)}
                              aria-label={`${rec.display_name} (${rec.enabled ? t("active") : t("inactive")})`}
                            />
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => openEditModal(rec)}
                              data-testid={`provider-edit-${rec.id}`}
                            >
                              {locale === "fr" ? "Modifier" : "Edit"}
                            </Button>
                          </div>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>

      {/* Add / Edit Provider Modal (org-admin only) */}
      <NativeDialog
        open={modalOpen}
        onClose={() => !saving && setModalOpen(false)}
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
            <Button variant="secondary" onClick={() => setModalOpen(false)} disabled={saving}>
              {t("cancel")}
            </Button>
            <Button
              type="submit"
              form="provider-editor-form"
              variant="primary"
              loading={saving}
              data-testid="provider-save-btn"
            >
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              <span>{t("saveChanges")}</span>
            </Button>
          </>
        }
      >
        <form id="provider-editor-form" onSubmit={(e) => void handleSave(e)} className="space-y-4">
          {formError ? (
            <div
              role="alert"
              className="rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-3.5 py-2.5 text-xs text-[var(--ovpt-danger-ink)]"
            >
              {formError}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="ovpt-field">
              <label htmlFor="provider-id-input" className="ovpt-label">
                {locale === "fr" ? "Identifiant technique" : "Provider ID"}
              </label>
              <input
                id="provider-id-input"
                type="text"
                value={formId}
                disabled={Boolean(editing)}
                onChange={(e) => setFormId(e.target.value)}
                required
                placeholder="ex. internal-vllm"
                className="ovpt-input h-10 min-h-10 text-sm"
              />
            </div>

            <div className="ovpt-field">
              <label htmlFor="provider-name-input" className="ovpt-label">
                {locale === "fr" ? "Nom affiché" : "Display name"}
              </label>
              <input
                id="provider-name-input"
                type="text"
                value={formName}
                onChange={(e) => setFormName(e.target.value)}
                required
                placeholder="ex. Inférence interne GPU"
                className="ovpt-input h-10 min-h-10 text-sm"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="ovpt-field">
              <label htmlFor="provider-kind-select" className="ovpt-label">
                {locale === "fr" ? "Protocole fournisseur" : "Provider protocol"}
              </label>
              <RadixSelect
                id="provider-kind-select"
                value={formKind}
                onValueChange={setFormKind}
                placeholder="OpenAI"
                className="w-full h-10"
                options={[
                  { value: "aifm_c14_relay", label: providerKindLabel("aifm_c14_relay", locale) },
                  { value: "openai_compatible", label: providerKindLabel("openai_compatible", locale) },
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
                value={formPlacement}
                onValueChange={setFormPlacement}
                placeholder="Souverain C14"
                className="w-full h-10"
                options={[
                  { value: "sovereign_c14", label: placementLabel("sovereign_c14", locale) },
                  { value: "internal_inference", label: placementLabel("internal_inference", locale) },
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
              id="provider-endpoint-input"
              type="url"
              value={formEndpoint}
              onChange={(e) => setFormEndpoint(e.target.value)}
              required
              autoComplete="off"
              spellCheck={false}
              placeholder={locale === "fr" ? "URL HTTPS du relais ou fournisseur" : "HTTPS URL of relay or provider"}
              className="ovpt-input h-10 min-h-10 text-sm font-mono"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="ovpt-field">
              <label htmlFor="provider-source-select" className="ovpt-label">
                {locale === "fr" ? "Source du secret" : "Secret source"}
              </label>
              <RadixSelect
                id="provider-source-select"
                value={formSource}
                onValueChange={setFormSource}
                placeholder="OpenBao"
                className="w-full h-10"
                options={[
                  { value: "openbao", label: "OpenBao" },
                  { value: "k8s_secret", label: locale === "fr" ? "Secret Kubernetes" : "Kubernetes Secret" },
                  { value: "managed_relay", label: locale === "fr" ? "Relais managé OVPT" : "OVPT Managed Relay" },
                ]}
              />
            </div>

            <div className="ovpt-field">
              <label htmlFor="provider-secret-ref-input" className="ovpt-label">
                {locale === "fr" ? "Référence coffre (optionnel)" : "Vault reference (optional)"}
              </label>
              <input
                id="provider-secret-ref-input"
                type="text"
                value={formSecretRef}
                onChange={(e) => setFormSecretRef(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                placeholder="openbao://secret/ovpt/..."
                className="ovpt-input h-10 min-h-10 text-sm font-mono"
              />
            </div>
          </div>

          <div className="ovpt-field">
            <label htmlFor="provider-api-key-input" className="ovpt-label inline-flex items-center gap-1.5">
              <KeyRound className="h-3.5 w-3.5 text-[var(--ovpt-text-secondary)]" aria-hidden="true" />
              <span>
                {locale === "fr"
                  ? "Clé API (écriture seule — jamais relue)"
                  : "API key (write-only — never read back)"}
              </span>
            </label>
            <input
              id="provider-api-key-input"
              type="password"
              value={formWriteOnlyKey}
              onChange={(e) => setFormWriteOnlyKey(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              placeholder={
                editing
                  ? locale === "fr"
                    ? "Laisser vide pour conserver le secret existant"
                    : "Leave blank to keep existing secret"
                  : "••••••••••••"
              }
              className="ovpt-input h-10 min-h-10 text-sm"
            />
            <p className="ovpt-help flex items-center gap-1.5">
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
              {locale === "fr" ? "Fournisseur actif pour l’organisation" : "Provider enabled for organization"}
            </span>
            <ToggleSwitch
              checked={formEnabled}
              onCheckedChange={setFormEnabled}
              aria-label={locale === "fr" ? "Activer le fournisseur" : "Enable provider"}
            />
          </div>
        </form>
      </NativeDialog>
    </div>
  );
}
