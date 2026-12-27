import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sliders,
  Sparkles,
} from "lucide-react";
import type {
  EnterpriseModelItemV1,
  EnterpriseWorkspacePolicyGetResponseV1,
  EnterpriseWorkspacePolicyV1,
  HumanApiClient,
} from "../human-api.ts";
import { HumanSuperseded } from "../human-api.ts";
import type { PersistentWorkspaceRecordV1 } from "../persistent-workspaces-model.ts";
import { translateControlError } from "../human-messages.ts";
import { stripBidiControls } from "../human-display.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { RadixSelect, ToggleSwitch } from "../ui/RadixPrimitives.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { useToast } from "../ui/Toast.tsx";
import { cn } from "../ui/cn.ts";

const STORAGE_PRESETS_MIB = [256, 384, 512] as const;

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

/**
 * UX-26 / UX-27: Enterprise Workspace Policy & PVC Governance (`/policies`).
 * Controls organization-wide persistent vs ephemeral lifecycle, PVC capacity (256–512 MiB),
 * auto-sleep idle delay, dynamic allowed models (`Astra 6.3`), and AIFM skills sync.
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

  const [policyResp, setPolicyResp] = useState<EnterpriseWorkspacePolicyGetResponseV1 | null>(null);
  const [models, setModels] = useState<EnterpriseModelItemV1[]>([]);
  const [workspaces, setWorkspaces] = useState<(PersistentWorkspaceRecordV1 & { storage_mib?: number })[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [lifecycleMode, setLifecycleMode] = useState<"persistent" | "ephemeral">("persistent");
  const [storageMib, setStorageMib] = useState<number>(512);
  const [idleSleepSecs, setIdleSleepSecs] = useState<number>(3600);
  const [defaultModelId, setDefaultModelId] = useState<string>("astra-6.3");
  const [allowAllModels, setAllowAllModels] = useState<boolean>(true);
  const [selectedModelIds, setSelectedModelIds] = useState<string[]>(["astra-6.3"]);
  const [autoSyncSkills, setAutoSyncSkills] = useState<boolean>(true);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [syncingWsId, setSyncingWsId] = useState<string | null>(null);
  const [lastSyncedMap, setLastSyncedMap] = useState<Record<string, string>>({});
  const savingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const hydrateForm = useCallback((policy: EnterpriseWorkspacePolicyV1) => {
    setLifecycleMode(policy.instance_lifecycle_mode);
    setStorageMib(Math.min(512, Math.max(256, policy.default_storage_mib)));
    setIdleSleepSecs(policy.default_idle_sleep_secs);
    setDefaultModelId(policy.default_model_id);
    const wildcard = policy.allowed_model_ids.includes("*");
    setAllowAllModels(wildcard);
    setSelectedModelIds(wildcard ? [policy.default_model_id] : policy.allowed_model_ids);
    setAutoSyncSkills(policy.aifm_skills_auto_sync);
  }, []);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const [polRes, modRes, wsRes] = await Promise.allSettled([
        api.enterpriseWorkspacePolicy(controller.signal),
        api.enterpriseModels(controller.signal),
        api.listPersistentWorkspaces(controller.signal),
      ]);
      if (controller.signal.aborted) return;
      if (polRes.status === "fulfilled") {
        setPolicyResp(polRes.value);
        hydrateForm(polRes.value.policy);
      } else if (!(polRes.reason instanceof HumanSuperseded)) {
        setError(locale === "fr" ? translateControlError(polRes.reason) : String(polRes.reason));
      }
      if (modRes.status === "fulfilled") {
        setModels(modRes.value.models);
      }
      if (wsRes.status === "fulfilled") {
        setWorkspaces(wsRes.value);
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [api, hydrateForm, locale]);

  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load, refreshSignal]);

  const canManage = policyResp?.can_manage === true;

  const toggleAllowedModel = (modelId: string) => {
    setSelectedModelIds((prev) => {
      if (prev.includes(modelId)) {
        if (modelId === defaultModelId || prev.length <= 1) return prev;
        return prev.filter((id) => id !== modelId);
      }
      return [...prev, modelId];
    });
  };

  const handleDefaultModelChange = (nextDefault: string) => {
    setDefaultModelId(nextDefault);
    if (!allowAllModels) {
      setSelectedModelIds((prev) => (prev.includes(nextDefault) ? prev : [...prev, nextDefault]));
    }
  };

  const handleSavePolicy = async (e: FormEvent) => {
    e.preventDefault();
    if (!canManage || saving || savingRef.current) return;
    setSaveError(null);

    const clampedStorage = Math.min(512, Math.max(256, Math.round(storageMib)));
    const allowed = allowAllModels
      ? ["*"]
      : Array.from(new Set([...selectedModelIds, defaultModelId]));

    savingRef.current = true;
    setSaving(true);
    try {
      const res = await api.updateEnterpriseWorkspacePolicy({
        instance_lifecycle_mode: lifecycleMode,
        default_storage_mib: clampedStorage,
        default_idle_sleep_secs: idleSleepSecs,
        allowed_model_ids: allowed,
        default_model_id: defaultModelId,
        aifm_skills_auto_sync: autoSyncSkills,
      });
      setPolicyResp((prev) =>
        prev
          ? { ...prev, policy: res.policy, updated_at: res.updated_at, updated_by: res.updated_by }
          : prev,
      );
      hydrateForm(res.policy);
      toast.success(
        locale === "fr" ? "Politique d’entreprise enregistrée" : "Enterprise policy saved",
        locale === "fr"
          ? "Appliquée et enregistrée dans la chaîne d’audit durable."
          : "Applied and committed to the durable audit chain.",
      );
    } catch (err) {
      setSaveError(locale === "fr" ? translateControlError(err) : err instanceof Error ? err.message : t("unavailable"));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleForceSkillsSync = async (workspaceId: string) => {
    if (syncingWsId) return;
    setSyncingWsId(workspaceId);
    try {
      const res = await api.syncPersistentWorkspaceSkills(workspaceId, "admin_policy_force_sync");
      setLastSyncedMap((prev) => ({ ...prev, [workspaceId]: res.synced_at }));
      toast.success(
        locale === "fr" ? "Synchronisation AIFM déclenchée" : "AIFM synchronization triggered",
        locale === "fr"
          ? "Compétences publiées mises à jour et journalisées."
          : "Published skills refreshed and audited.",
      );
    } catch (err) {
      toast.error(locale === "fr" ? translateControlError(err) : String(err));
    } finally {
      setSyncingWsId(null);
    }
  };

  const modelSelectOptions = (models.length > 0
    ? models
    : [{ id: defaultModelId, display_name: defaultModelId === "astra-6.3" ? "Astra 6.3" : defaultModelId, provider: "OVPT Cloud (C14)", capabilities: [], context_window: 200_000, status: "active", allowed_by_policy: true, is_default: true }]
  ).map((m) => ({
    value: m.id,
    label: `${m.display_name} (${m.provider})`,
  }));

  return (
    <div className="space-y-6" data-testid="policies-admin-view">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)]">
            {locale === "fr" ? "Politique entreprise · Espaces & PVC" : "Enterprise Policy · Workspaces & PVC"}
          </h1>
          <p className="text-sm text-[var(--ovpt-text-secondary)]">
            {locale === "fr"
              ? "Définissez la persistance, la taille des volumes persistants (256–512 Mio), les modèles autorisés et la synchronisation AIFM pour toute l’organisation."
              : "Configure lifecycle persistence, PVC sizing (256–512 MiB), allowed models, and AIFM skills sync organization-wide."}
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => void load()} loading={loading}>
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

      {error ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs text-[var(--ovpt-danger-ink)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      {loading && !policyResp ? (
        <TableSkeleton rows={4} />
      ) : (
        <form onSubmit={(e) => void handleSavePolicy(e)} className="space-y-6">
          <Card>
            <CardHeader
              icon={<Sliders className="h-4 w-4" aria-hidden="true" />}
              title={locale === "fr" ? "Paramètres globaux imposés aux espaces Unleash" : "Global policy enforced on Unleash spaces"}
              subtitle={
                policyResp ? (
                  <span>
                    {locale === "fr" ? "Dernière mise à jour : " : "Last updated: "}
                    <RelativeTime iso={policyResp.updated_at} />
                    {policyResp.updated_by ? ` · ${policyResp.updated_by}` : ""}
                  </span>
                ) : undefined
              }
            />

            <div className="px-5 pb-5 space-y-6">
              {saveError ? (
                <div
                  role="alert"
                  className="rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs text-[var(--ovpt-danger-ink)]"
                >
                  {saveError}
                </div>
              ) : null}

              {/* Lifecycle mode */}
              <fieldset className="space-y-2.5" disabled={!canManage}>
                <legend className="text-xs font-semibold text-[var(--ovpt-text-primary)]">
                  {locale === "fr" ? "Mode de cycle de vie des espaces" : "Workspace lifecycle mode"}
                </legend>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {(["persistent", "ephemeral"] as const).map((mode) => {
                    const active = lifecycleMode === mode;
                    return (
                      <label
                        key={mode}
                        className={cn(
                          "flex items-start gap-3 rounded-xl border p-4 cursor-pointer transition-colors",
                          active
                            ? "border-[var(--ovpt-accent)] bg-[var(--ovpt-accent-subtle)]"
                            : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)]",
                          !canManage && "opacity-75 cursor-not-allowed",
                        )}
                      >
                        <input
                          type="radio"
                          name="instance_lifecycle_mode"
                          value={mode}
                          checked={active}
                          disabled={!canManage}
                          onChange={() => setLifecycleMode(mode)}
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

              {/* PVC Size 256-512 MiB & Auto-Sleep */}
              <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="policy-storage-mib" className="text-xs font-semibold text-[var(--ovpt-text-primary)] inline-flex items-center gap-1.5">
                      <HardDrive className="h-3.5 w-3.5 text-[var(--ovpt-accent)]" aria-hidden="true" />
                      <span>{locale === "fr" ? "Taille PVC par défaut (256–512 Mio)" : "Default PVC size (256–512 MiB)"}</span>
                    </label>
                    <Badge tone="indigo">
                      {storageMib} {locale === "fr" ? "Mio" : "MiB"}
                    </Badge>
                  </div>
                  <input
                    id="policy-storage-mib"
                    type="range"
                    min={256}
                    max={512}
                    step={32}
                    value={storageMib}
                    disabled={!canManage}
                    onChange={(e) => setStorageMib(Number(e.target.value))}
                    data-testid="policy-storage-slider"
                    className="h-7 min-h-[28px] w-full cursor-pointer disabled:cursor-not-allowed"
                  />
                  <div className="flex items-center gap-2">
                    {STORAGE_PRESETS_MIB.map((preset) => (
                      <Button
                        key={preset}
                        type="button"
                        size="sm"
                        variant={storageMib === preset ? "primary" : "secondary"}
                        disabled={!canManage}
                        onClick={() => setStorageMib(preset)}
                        data-testid={`policy-storage-preset-${preset}`}
                      >
                        {preset} {locale === "fr" ? "Mio" : "MiB"}
                      </Button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <label htmlFor="policy-idle-sleep" className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
                    {locale === "fr" ? "Délai d’auto-veille" : "Auto-sleep idle timeout"}
                  </label>
                  <RadixSelect
                    id="policy-idle-sleep"
                    value={String(idleSleepSecs)}
                    disabled={!canManage}
                    onValueChange={(v) => setIdleSleepSecs(Number(v))}
                    placeholder="3600"
                    className="w-full h-10"
                    dataTestId="policy-idle-sleep-select"
                    options={locale === "fr" ? IDLE_SLEEP_OPTIONS_FR : IDLE_SLEEP_OPTIONS_EN}
                  />
                  <p className="text-xs text-[var(--ovpt-text-secondary)]">
                    {locale === "fr"
                      ? "Met l’espace en veille après inactivité tout en conservant le volume PVC."
                      : "Puts idle spaces to sleep while keeping the PVC volume intact."}
                  </p>
                </div>
              </div>

              {/* Dynamic Models & Default Model */}
              <div className="space-y-4 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label htmlFor="policy-default-model" className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
                      {locale === "fr" ? "Modèle IA par défaut" : "Default AI model"}
                    </label>
                    <RadixSelect
                      id="policy-default-model"
                      value={defaultModelId}
                      disabled={!canManage}
                      onValueChange={handleDefaultModelChange}
                      placeholder="Astra 6.3"
                      className="w-full h-10"
                      dataTestId="policy-default-model-select"
                      options={modelSelectOptions}
                    />
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-3.5 py-2.5 self-end min-h-10">
                    <span className="text-xs font-medium text-[var(--ovpt-text-primary)]">
                      {locale === "fr" ? "Autoriser tous les modèles actifs (*)" : "Allow all active models (*)"}
                    </span>
                    <ToggleSwitch
                      checked={allowAllModels}
                      disabled={!canManage}
                      onCheckedChange={(checked) => {
                        setAllowAllModels(checked);
                        if (!checked && !selectedModelIds.includes(defaultModelId)) {
                          setSelectedModelIds((prev) => [...prev, defaultModelId]);
                        }
                      }}
                      aria-label={locale === "fr" ? "Autoriser tous les modèles actifs" : "Allow all active models"}
                    />
                  </div>
                </div>

                {!allowAllModels && models.length > 0 ? (
                  <div className="space-y-2">
                    <p className="text-xs font-semibold text-[var(--ovpt-text-secondary)]">
                      {locale === "fr" ? "Sélection des modèles autorisés" : "Select allowed models"}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {models.map((m) => {
                        const checked = selectedModelIds.includes(m.id);
                        return (
                          <label
                            key={m.id}
                            className={cn(
                              "inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer",
                              checked
                                ? "border-[var(--ovpt-accent)] bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                                : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)]",
                            )}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!canManage || m.id === defaultModelId}
                              onChange={() => toggleAllowedModel(m.id)}
                            />
                            <span>{m.display_name}</span>
                          </label>
                        );
                      })}
                    </div>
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
                      ? "Synchronise les compétences publiées dans l’Atelier AIFM vers /workspace/.unleash/skills/ au démarrage et en continu."
                      : "Synchronizes published AIFM Studio skills into /workspace/.unleash/skills/ at boot and periodically."}
                  </p>
                </div>
                <ToggleSwitch
                  checked={autoSyncSkills}
                  disabled={!canManage}
                  onCheckedChange={setAutoSyncSkills}
                  aria-label={locale === "fr" ? "Synchronisation automatique des compétences AIFM" : "Automatic AIFM skills sync"}
                />
              </div>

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
                  <Button
                    type="submit"
                    variant="primary"
                    loading={saving}
                    data-testid="policy-save-btn"
                    className="w-full sm:w-auto shrink-0"
                  >
                    <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{t("saveChanges")}</span>
                  </Button>
                </div>
              ) : null}
            </div>
          </Card>
        </form>
      )}

      {/* Workspace AIFM Skills Sync Status & Force Trigger */}
      <Card data-testid="policy-workspaces-sync-card">
        <CardHeader
          icon={<Sparkles className="h-4 w-4" aria-hidden="true" />}
          title={locale === "fr" ? "Synchronisation AIFM par espace Unleash" : "AIFM synchronization per Unleash workspace"}
          subtitle={
            locale === "fr"
              ? "Déclenchez une synchronisation immédiate des compétences publiées sur un espace persistant."
              : "Trigger an immediate sync of published AIFM skills onto a persistent workspace."
          }
        />

        <div className="px-5 pb-5">
          {workspaces.length === 0 ? (
            <p className="text-xs text-[var(--ovpt-text-secondary)] py-2">
              {locale === "fr"
                ? "Aucun espace Unleash persistant enregistré sur cette organisation."
                : "No persistent Unleash workspaces registered for this organization."}
            </p>
          ) : (
            <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={locale === "fr" ? "Synchronisation AIFM" : "AIFM sync"}>
              <table className="ag-table ag-table-stack">
                <thead>
                  <tr>
                    <th>{locale === "fr" ? "Espace" : "Space"}</th>
                    <th>{t("ownerColumn")}</th>
                    <th>{t("status")}</th>
                    <th>{locale === "fr" ? "Dernière sync" : "Last sync"}</th>
                    <th className="text-right">{t("actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {workspaces.map((ws) => (
                    <tr key={ws.workspace_id}>
                      <td data-label={locale === "fr" ? "Espace" : "Space"} className="font-semibold text-[var(--ovpt-text-primary)]">
                        {stripBidiControls(ws.label)}
                      </td>
                      <td data-label={t("ownerColumn")} className="text-[var(--ovpt-text-secondary)]">
                        {stripBidiControls(ws.owner_display_name)}
                      </td>
                      <td data-label={t("status")}>
                        <Badge tone={ws.state === "RUNNING" ? "emerald" : ws.state === "PAUSED" ? "amber" : ws.state === "KILLED" || ws.state === "ERROR" ? "rose" : "neutral"}>
                          {ws.state === "RUNNING"
                            ? locale === "fr" ? "Actif" : "Active"
                            : ws.state === "PAUSED"
                              ? locale === "fr" ? "En veille" : "Sleeping"
                              : ws.state === "PROVISIONING"
                                ? locale === "fr" ? "Démarrage…" : "Starting…"
                                : ws.state === "STOPPED"
                                  ? locale === "fr" ? "Arrêté" : "Stopped"
                                  : ws.state === "KILLED"
                                    ? locale === "fr" ? "Fermé" : "Closed"
                                    : locale === "fr" ? "À vérifier" : "Needs attention"}
                        </Badge>
                      </td>
                      <td data-label={locale === "fr" ? "Dernière sync" : "Last sync"} className="text-xs text-[var(--ovpt-text-secondary)]">
                        {lastSyncedMap[ws.workspace_id] ? (
                          <RelativeTime iso={lastSyncedMap[ws.workspace_id]!} />
                        ) : (
                          <span>{locale === "fr" ? "Synchronisé automatiquement" : "Auto-synced"}</span>
                        )}
                      </td>
                      <td data-label={t("actions")} className="text-right">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={!canManage || ws.state === "KILLED"}
                          loading={syncingWsId === ws.workspace_id}
                          onClick={() => void handleForceSkillsSync(ws.workspace_id)}
                          data-testid="policy-sync-skills-btn"
                        >
                          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{locale === "fr" ? "Forcer la synchronisation AIFM" : "Force AIFM sync"}</span>
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
