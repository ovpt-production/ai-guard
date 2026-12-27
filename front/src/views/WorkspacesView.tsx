import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  CheckCircle2,
  ExternalLink,
  FolderKanban,
  HardDrive,
  Pause,
  RefreshCw,
  Search,
  Sparkles,
  Terminal,
} from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanSuperseded } from "../human-api.ts";
import type { HumanContext, Principal } from "../human-model.ts";
import type { HumanCapabilitiesV1 } from "../capabilities-model.ts";
import type { PersistentWorkspaceRecordV1, PersistentWorkspaceStateV1 } from "../persistent-workspaces-model.ts";
import { workspaceStopAvailable } from "../delegation-model.ts";
import { stripBidiControls } from "../human-display.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card } from "../ui/Card.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { useToast } from "../ui/Toast.tsx";
import { cn } from "../ui/cn.ts";

const LazySessionsView = lazy(() =>
  import("./SessionsView.tsx").then((m) => ({ default: m.SessionsView })),
);

type WorkspaceWithStorageMib = PersistentWorkspaceRecordV1 & { storage_mib?: number };

function stateBadge(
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

function formatPvcCapacity(ws: WorkspaceWithStorageMib, locale: "fr" | "en"): string {
  const mib = ws.resources.storage_mib ?? ws.storage_mib;
  if (typeof mib === "number" && mib > 0) {
    return `${mib} ${locale === "fr" ? "Mio" : "MiB"}`;
  }
  const gib = ws.resources.storage_gib;
  return `${gib} ${locale === "fr" ? "Gio" : "GiB"}`;
}

function formatUsedBytes(bytes: number, locale: "fr" | "en"): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return locale === "fr" ? "0 Mio" : "0 MiB";
  }
  const mib = bytes / (1024 * 1024);
  if (mib < 1024) {
    return `${Math.max(1, Math.round(mib))} ${locale === "fr" ? "Mio" : "MiB"}`;
  }
  const gib = (mib / 1024).toLocaleString(locale === "fr" ? "fr-FR" : "en-US", {
    maximumFractionDigits: 1,
  });
  return `${gib} ${locale === "fr" ? "Gio" : "GiB"}`;
}

function readTabFromUrl(autoOpenWizard?: boolean): "fleet" | "sessions" {
  if (autoOpenWizard) return "sessions";
  if (typeof window === "undefined") return "fleet";
  return new URLSearchParams(window.location.search).get("tab") === "sessions" ? "sessions" : "fleet";
}

function readQueryFromUrl(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("q") ?? "";
}

export function WorkspacesView({
  api,
  context,
  capabilities,
  principal,
  refreshSignal,
  selectedWorkspaceId,
  autoOpenWizard,
  onClearAutoOpenWizard,
  onSwitchContexts,
  onOpenWorkspaceLaunch,
  onOpenWorkspaceDetail,
  onBackToWorkspaces,
  onNavigate,
}: {
  api: HumanApiClient;
  context: HumanContext;
  capabilities: HumanCapabilitiesV1 | null;
  principal: Principal;
  refreshSignal: number;
  selectedWorkspaceId?: string;
  autoOpenWizard?: boolean;
  onClearAutoOpenWizard?: () => void;
  onSwitchContexts?: () => void;
  onOpenWorkspaceLaunch: (workspaceId: string) => void;
  onOpenWorkspaceDetail: (workspaceId: string) => void;
  onBackToWorkspaces: () => void;
  onNavigate?: (view: string) => void;
}) {
  const { locale, t } = useI18n();
  const toast = useToast();
  const isAdmin = context.mode === "administration";
  const canPause = workspaceStopAvailable(context);

  const [adminTab, setAdminTab] = useState<"fleet" | "sessions">(() =>
    readTabFromUrl(autoOpenWizard),
  );
  const [search, setSearch] = useState<string>(readQueryFromUrl);
  const [workspaces, setWorkspaces] = useState<WorkspaceWithStorageMib[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [syncedAtById, setSyncedAtById] = useState<Record<string, string>>({});
  const [pauseTarget, setPauseTarget] = useState<WorkspaceWithStorageMib | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (autoOpenWizard && isAdmin) {
      setAdminTab("sessions");
    }
  }, [autoOpenWizard, isAdmin]);

  const updateUrlParam = useCallback((key: string, value: string | null) => {
    if (typeof window === "undefined" || !window.history?.replaceState) return;
    try {
      const params = new URLSearchParams(window.location.search);
      if (value) params.set(key, value);
      else params.delete(key);
      const qs = params.toString();
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${qs ? `?${qs}` : ""}`,
      );
    } catch {
      // Ignore history restrictions
    }
  }, []);

  const loadWorkspaces = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const list = await api.listPersistentWorkspaces(controller.signal);
      if (!controller.signal.aborted) {
        setWorkspaces(list);
      }
    } catch (err) {
      if (!controller.signal.aborted && !(err instanceof HumanSuperseded)) {
        setError(err instanceof Error ? err.message : t("unavailable"));
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [api, t]);

  useEffect(() => {
    void loadWorkspaces();
    return () => abortRef.current?.abort();
  }, [loadWorkspaces, refreshSignal]);

  const setBusy = (id: string, active: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const handlePause = async (ws: WorkspaceWithStorageMib) => {
    if (busyIds.has(ws.workspace_id)) return;
    setBusy(ws.workspace_id, true);
    try {
      const updated = await api.pausePersistentWorkspace(ws.workspace_id, "dashboard_pause");
      setWorkspaces((prev) =>
        prev.map((item) => (item.workspace_id === updated.workspace_id ? { ...item, ...updated } : item)),
      );
      toast.success(
        locale === "fr" ? "Espace mis en veille" : "Workspace put to sleep",
        locale === "fr"
          ? "Vos fichiers dans /workspace/work sont conservés."
          : "Your files in /workspace/work remain preserved.",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("unavailable"));
      void loadWorkspaces();
    } finally {
      setBusy(ws.workspace_id, false);
      setPauseTarget((prev) => (prev?.workspace_id === ws.workspace_id ? null : prev));
    }
  };

  const handleSyncSkills = async (ws: WorkspaceWithStorageMib) => {
    if (busyIds.has(ws.workspace_id)) return;
    setBusy(ws.workspace_id, true);
    try {
      const res = await api.syncPersistentWorkspaceSkills(ws.workspace_id);
      setSyncedAtById((prev) => ({ ...prev, [ws.workspace_id]: res.synced_at }));
      toast.success(
        locale === "fr" ? "Compétences AIFM synchronisées" : "AIFM skills synchronized",
        locale === "fr"
          ? "La synchronisation a été enregistrée dans l’audit."
          : "Synchronization recorded in durable audit.",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("unavailable"));
    } finally {
      setBusy(ws.workspace_id, false);
    }
  };

  const selectedWorkspace = useMemo(
    () => (selectedWorkspaceId ? workspaces.find((w) => w.workspace_id === selectedWorkspaceId) ?? null : null),
    [workspaces, selectedWorkspaceId],
  );

  const filteredWorkspaces = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return workspaces;
    return workspaces.filter((ws) =>
      `${ws.label} ${ws.owner_display_name} ${ws.state} ${ws.data_workspace_slug ?? ""}`
        .toLowerCase()
        .includes(term),
    );
  }, [workspaces, search]);

  const pauseConfirmDialog = (
    <ConfirmDialog
      open={pauseTarget !== null}
      onClose={() => setPauseTarget(null)}
      onConfirm={() => {
        if (pauseTarget) void handlePause(pauseTarget);
      }}
      loading={pauseTarget !== null && busyIds.has(pauseTarget.workspace_id)}
      dataTestId="ws-pause-dialog"
      title={
        locale === "fr"
          ? `Mettre en veille — ${stripBidiControls(pauseTarget?.label ?? "")}`
          : `Put workspace to sleep — ${stripBidiControls(pauseTarget?.label ?? "")}`
      }
      body={
        pauseTarget
          ? locale === "fr"
            ? `Interrompt la charge active de l’espace « ${stripBidiControls(pauseTarget.label)} » (${stripBidiControls(pauseTarget.owner_display_name)}) tout en conservant vos fichiers dans /workspace/work. Vous pourrez le réveiller à tout moment.`
            : `Stops the active workload for workspace "${stripBidiControls(pauseTarget.label)}" (${stripBidiControls(pauseTarget.owner_display_name)}) while preserving your files in /workspace/work. You can wake it anytime.`
          : ""
      }
      confirmLabel={locale === "fr" ? "Confirmer la mise en veille" : "Confirm sleep"}
      confirmVariant="primary"
    />
  );

  // ── Standard User (Michel) Experience: Calm, single-purpose "Mon espace Unleash" (UX-25) ──
  if (!isAdmin) {
    const primaryWs = selectedWorkspace ?? workspaces.find((w) => w.state !== "KILLED") ?? workspaces[0] ?? null;
    const otherWorkspaces = workspaces.filter((w) => w.workspace_id !== primaryWs?.workspace_id);

    return (
      <div className="mx-auto max-w-3xl space-y-6" data-testid="user-workspaces-view">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            {selectedWorkspaceId ? (
              <Button variant="ghost" size="sm" onClick={onBackToWorkspaces} className="mb-1 -ml-2">
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                <span>{locale === "fr" ? "Retour à mes espaces" : "Back to my spaces"}</span>
              </Button>
            ) : null}
            <h1 className="text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)]">
              {locale === "fr" ? "Mon espace Unleash" : "My Unleash Space"}
            </h1>
            <p className="text-sm text-[var(--ovpt-text-secondary)]">
              {locale === "fr"
                ? "Ouvrez votre espace personnel sécurisé. Vos documents et compétences restent conservés d’une session à l’autre."
                : "Open your secure personal workspace. Your documents and skills persist across restarts."}
            </p>
          </div>
          {primaryWs || loading ? (
            <Button variant="secondary" size="sm" onClick={() => void loadWorkspaces()} loading={loading}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("refresh")}</span>
            </Button>
          ) : null}
        </div>

        {error ? (
          <div
            role="alert"
            className="rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-sm text-[var(--ovpt-danger-ink)] flex flex-wrap items-center justify-between gap-3"
          >
            <span>{error}</span>
            <Button variant="secondary" size="sm" onClick={() => void loadWorkspaces()}>
              {t("retry")}
            </Button>
          </div>
        ) : null}

        {loading && workspaces.length === 0 ? (
          <TableSkeleton rows={2} />
        ) : primaryWs ? (
          <Card className="overflow-hidden border-[var(--ovpt-border-control)] shadow-[var(--ovpt-shadow-lg)]" data-testid="user-workspace-hero">
            <div className="h-1.5 w-full bg-[var(--ovpt-accent)]" aria-hidden="true" />
            <div className="p-6 sm:p-8 space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-2 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    tone={stateBadge(primaryWs.state, locale).tone}
                    dot={stateBadge(primaryWs.state, locale).dot}
                    pulse={stateBadge(primaryWs.state, locale).pulse}
                  >
                    {stateBadge(primaryWs.state, locale).label}
                  </Badge>
                  <Badge tone="emerald">
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                    <span>
                      {locale === "fr" ? "Compétences synchronisées AIFM" : "AIFM skills synchronized"}
                    </span>
                  </Badge>
                </div>
                <h2 className="text-xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] break-words">
                  {stripBidiControls(primaryWs.label || (locale === "fr" ? "Espace Unleash personnel" : "Personal Unleash Space"))}
                </h2>
                <p className="text-xs text-[var(--ovpt-text-secondary)]">
                  {locale === "fr" ? "Dernière activité : " : "Last active: "}
                  <RelativeTime iso={new Date(primaryWs.last_active_at * 1000).toISOString()} />
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-4 flex items-start gap-3">
                <HardDrive className="h-5 w-5 text-[var(--ovpt-accent)] shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <p className="text-xs font-semibold text-[var(--ovpt-text-primary)]">
                    {locale === "fr" ? "Volume persistant" : "Persistent storage"}
                  </p>
                  <p className="mt-0.5 text-sm font-medium text-[var(--ovpt-text-primary)] tabular-nums">
                    {formatUsedBytes(primaryWs.storage_bytes_used, locale)} / {formatPvcCapacity(primaryWs, locale)}
                  </p>
                  <p className="mt-0.5 text-xs text-[var(--ovpt-text-secondary)]">
                    {locale === "fr" ? "Conservé au redémarrage" : "Preserved across restarts"}
                  </p>
                </div>
              </div>

              <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-4 flex items-start gap-3">
                <FolderKanban className="h-5 w-5 text-[var(--ovpt-accent)] shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <p className="text-xs font-semibold text-[var(--ovpt-text-primary)]">
                    {locale === "fr" ? "Dossier de travail" : "Working folder"}
                  </p>
                  <p className="mt-0.5 text-sm font-mono text-[var(--ovpt-text-primary)]">/workspace/work</p>
                  <p className="mt-0.5 text-xs text-[var(--ovpt-text-secondary)]">
                    {locale === "fr" ? "Monté automatiquement" : "Automatically mounted"}
                  </p>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Button
                variant="primary"
                size="lg"
                disabled={primaryWs.state === "KILLED"}
                onClick={() => onOpenWorkspaceLaunch(primaryWs.workspace_id)}
                data-testid="workspace-open-unleash-btn"
                className="min-h-11 px-6"
              >
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
                <span>
                  {primaryWs.state === "PAUSED" || primaryWs.state === "STOPPED"
                    ? locale === "fr"
                      ? "Réveiller et ouvrir mon espace Unleash"
                      : "Wake and open my Unleash space"
                    : locale === "fr"
                      ? "Ouvrir mon espace Unleash"
                      : "Open my Unleash space"}
                </span>
              </Button>

              {primaryWs.state === "RUNNING" && canPause ? (
                <Button
                  variant="secondary"
                  size="lg"
                  loading={busyIds.has(primaryWs.workspace_id)}
                  onClick={() => setPauseTarget(primaryWs)}
                  data-testid="workspace-pause-btn"
                >
                  <Pause className="h-4 w-4" aria-hidden="true" />
                  <span>{locale === "fr" ? "Mettre en veille" : "Put to sleep"}</span>
                </Button>
              ) : null}

              {!selectedWorkspaceId ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => onOpenWorkspaceDetail(primaryWs.workspace_id)}
                >
                  {locale === "fr" ? "Voir les détails" : "View details"}
                </Button>
              ) : null}
            </div>
            </div>
          </Card>
        ) : (
          <Card
            className="mx-auto max-w-xl overflow-hidden border-[var(--ovpt-border-control)] shadow-[var(--ovpt-shadow-lg)]"
            data-testid="user-workspace-empty"
          >
            <div className="h-1.5 w-full bg-[var(--ovpt-accent)]" aria-hidden="true" />
            <div className="flex items-center gap-4 border-b border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-6 py-5">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[var(--ovpt-accent)] text-[var(--ovpt-accent-ink)] shadow-[var(--ovpt-shadow-sm)]">
                <FolderKanban className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-[var(--ovpt-text-primary)]">
                  {locale === "fr" ? "Aucun espace Unleash attribué" : "No Unleash workspace assigned yet"}
                </h2>
                <p className="text-xs font-medium text-[var(--ovpt-text-secondary)]">
                  {locale === "fr" ? "Provisionnement géré par votre organisation" : "Provisioning managed by your organization"}
                </p>
              </div>
            </div>
            <div className="px-6 py-6 space-y-5">
              <p className="text-sm text-[var(--ovpt-text-secondary)] leading-relaxed">
                {locale === "fr"
                  ? "Votre espace personnel n’est pas encore provisionné. Contactez votre administrateur ou actualisez dans quelques instants."
                  : "Your personal workspace has not been provisioned yet. Contact your administrator or refresh shortly."}
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <Button variant="primary" size="md" onClick={() => void loadWorkspaces()}>
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  <span>{t("refresh")}</span>
                </Button>
              </div>
            </div>
          </Card>
        )}

        {!selectedWorkspaceId && otherWorkspaces.length > 0 ? (
          <div className="space-y-3">
            <h2 className="text-sm font-semibold text-[var(--ovpt-text-secondary)]">
              {locale === "fr" ? "Autres espaces personnels" : "Other personal spaces"}
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {otherWorkspaces.map((ws) => {
                const st = stateBadge(ws.state, locale);
                return (
                  <Card key={ws.workspace_id} className="p-4 flex flex-col justify-between gap-3">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-sm text-[var(--ovpt-text-primary)] truncate" title={ws.label}>
                          {stripBidiControls(ws.label)}
                        </span>
                        <Badge tone={st.tone} dot={st.dot} pulse={st.pulse}>
                          {st.label}
                        </Badge>
                      </div>
                      <p className="text-xs text-[var(--ovpt-text-secondary)]">
                        {formatPvcCapacity(ws, locale)} · /workspace/work
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={ws.state === "KILLED"}
                        onClick={() => onOpenWorkspaceLaunch(ws.workspace_id)}
                      >
                        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{locale === "fr" ? "Ouvrir" : "Open"}</span>
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => onOpenWorkspaceDetail(ws.workspace_id)}
                      >
                        {locale === "fr" ? "Détails" : "Details"}
                      </Button>
                    </div>
                  </Card>
                );
              })}
            </div>
          </div>
        ) : null}
        {pauseConfirmDialog}
      </div>
    );
  }

  // ── Admin / Auditor Experience: Tenant Workspaces Fleet + Secondary Tab for SessionsView ──
  return (
    <div className="space-y-6" data-testid="admin-workspaces-view">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          {selectedWorkspaceId ? (
            <Button variant="ghost" size="sm" onClick={onBackToWorkspaces} className="mb-1 -ml-2">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{locale === "fr" ? "Retour à la flotte d’espaces" : "Back to workspaces fleet"}</span>
            </Button>
          ) : null}
          <h1 className="text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)]">
            {locale === "fr" ? "Espaces Unleash & sessions" : "Unleash Workspaces & Sessions"}
          </h1>
          <p className="text-sm text-[var(--ovpt-text-secondary)]">
            {locale === "fr"
              ? "Supervisez les espaces Unleash persistants de l’organisation, la synchronisation AIFM et les sessions isolées."
              : "Supervise persistent organization Unleash workspaces, AIFM skills synchronization, and isolated sessions."}
          </p>
        </div>

        <div className="inline-flex rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-1 gap-1">
          <button
            type="button"
            data-testid="workspaces-tab-fleet"
            aria-pressed={adminTab === "fleet"}
            onClick={() => {
              setAdminTab("fleet");
              updateUrlParam("tab", null);
            }}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer",
              adminTab === "fleet"
                ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
            )}
          >
            <FolderKanban className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{locale === "fr" ? "Espaces Unleash" : "Unleash Workspaces"}</span>
            <Badge tone="neutral">{workspaces.length}</Badge>
          </button>
          <button
            type="button"
            data-testid="workspaces-tab-sessions"
            aria-pressed={adminTab === "sessions"}
            onClick={() => {
              setAdminTab("sessions");
              updateUrlParam("tab", "sessions");
            }}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer",
              adminTab === "sessions"
                ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
            )}
          >
            <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{locale === "fr" ? "Sessions CLI & sandboxes" : "CLI Sessions & Sandboxes"}</span>
          </button>
        </div>
      </div>

      {adminTab === "sessions" ? (
        <Suspense fallback={<TableSkeleton rows={4} />}>
          <LazySessionsView
            api={api}
            context={context}
            capabilities={capabilities}
            principal={principal}
            refreshSignal={refreshSignal}
            autoOpenWizard={autoOpenWizard}
            onClearAutoOpenWizard={onClearAutoOpenWizard}
            onSwitchContexts={onSwitchContexts}
            onNavigate={onNavigate}
          />
        </Suspense>
      ) : (
        <div className="space-y-4">
          {selectedWorkspace ? (
            <Card className="p-6 space-y-5" data-testid="workspace-detail-card">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-lg font-semibold text-[var(--ovpt-text-primary)]">
                      {stripBidiControls(selectedWorkspace.label)}
                    </h2>
                    <Badge
                      tone={stateBadge(selectedWorkspace.state, locale).tone}
                      dot={stateBadge(selectedWorkspace.state, locale).dot}
                    >
                      {stateBadge(selectedWorkspace.state, locale).label}
                    </Badge>
                  </div>
                  <p className="text-xs text-[var(--ovpt-text-secondary)]">
                    {locale === "fr" ? "Propriétaire : " : "Owner: "}
                    <span className="font-medium text-[var(--ovpt-text-primary)]">
                      {stripBidiControls(selectedWorkspace.owner_display_name)}
                    </span>
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={selectedWorkspace.state === "KILLED"}
                    onClick={() => onOpenWorkspaceLaunch(selectedWorkspace.workspace_id)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{locale === "fr" ? "Ouvrir l’espace" : "Open space"}</span>
                  </Button>
                  {canPause && selectedWorkspace.state !== "KILLED" ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={busyIds.has(selectedWorkspace.workspace_id)}
                      onClick={() => void handleSyncSkills(selectedWorkspace)}
                      data-testid="workspace-sync-skills-btn"
                    >
                      <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{locale === "fr" ? "Synchroniser compétences AIFM" : "Sync AIFM skills"}</span>
                    </Button>
                  ) : null}
                  {selectedWorkspace.state === "RUNNING" && canPause ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={busyIds.has(selectedWorkspace.workspace_id)}
                      onClick={() => setPauseTarget(selectedWorkspace)}
                      data-testid="workspace-detail-pause-btn"
                    >
                      <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{locale === "fr" ? "Mettre en veille" : "Pause"}</span>
                    </Button>
                  ) : null}
                </div>
              </div>

              <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3 text-xs">
                <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
                  <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                    {locale === "fr" ? "Stockage persistant (PVC)" : "Persistent storage (PVC)"}
                  </dt>
                  <dd className="mt-1 text-sm font-semibold text-[var(--ovpt-text-primary)] tabular-nums">
                    {formatUsedBytes(selectedWorkspace.storage_bytes_used, locale)} / {formatPvcCapacity(selectedWorkspace, locale)}
                  </dd>
                </div>
                <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
                  <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                    {locale === "fr" ? "Dossier de travail" : "Working folder"}
                  </dt>
                  <dd className="mt-1 text-sm font-mono text-[var(--ovpt-text-primary)]">/workspace/work</dd>
                </div>
                <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
                  <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                    {locale === "fr" ? "Compétences AIFM" : "AIFM Skills"}
                  </dt>
                  <dd className="mt-1 text-sm font-medium text-[var(--ovpt-text-primary)] flex items-center gap-1.5">
                    <CheckCircle2 className="h-3.5 w-3.5 text-[var(--ovpt-ok-solid)]" aria-hidden="true" />
                    {syncedAtById[selectedWorkspace.workspace_id] ? (
                      <RelativeTime iso={syncedAtById[selectedWorkspace.workspace_id]!} />
                    ) : (
                      <span>{locale === "fr" ? "Sync automatique active" : "Auto-sync active"}</span>
                    )}
                  </dd>
                </div>
              </dl>
            </Card>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[220px] max-w-md">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--ovpt-text-secondary)]"
                aria-hidden="true"
              />
              <input
                type="search"
                value={search}
                onChange={(e) => {
                  const next = e.target.value;
                  setSearch(next);
                  updateUrlParam("q", next.trim() || null);
                }}
                placeholder={locale === "fr" ? "Filtrer par nom ou propriétaire…" : "Filter by name or owner…"}
                aria-label={locale === "fr" ? "Filtrer les espaces" : "Filter workspaces"}
                className="ovpt-input h-9 min-h-9 pl-9 text-sm rounded-xl"
              />
            </div>
            <Button variant="secondary" size="sm" onClick={() => void loadWorkspaces()} loading={loading}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("refresh")}</span>
            </Button>
          </div>

          {error ? (
            <div
              role="alert"
              className="rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-sm text-[var(--ovpt-danger-ink)]"
            >
              {error}
            </div>
          ) : null}

          {loading && workspaces.length === 0 ? (
            <TableSkeleton rows={3} />
          ) : filteredWorkspaces.length === 0 ? (
            <EmptyState
              icon={<FolderKanban className="h-6 w-6" aria-hidden="true" />}
              title={locale === "fr" ? "Aucun espace Unleash actif" : "No Unleash workspaces found"}
              description={
                locale === "fr"
                  ? "Les espaces persistants provisionnés pour vos utilisateurs apparaîtront ici."
                  : "Persistent Unleash workspaces provisioned for your users will appear here."
              }
            />
          ) : (
            <Card className="overflow-hidden">
              <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={locale === "fr" ? "Flotte des espaces Unleash" : "Unleash workspaces fleet"}>
                <table className="ag-table ag-table-stack">
                  <thead>
                    <tr>
                      <th>{locale === "fr" ? "Espace" : "Space"}</th>
                      <th>{t("ownerColumn")}</th>
                      <th>{t("status")}</th>
                      <th>{locale === "fr" ? "Volume PVC" : "PVC Volume"}</th>
                      <th className="text-right">{t("actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredWorkspaces.map((ws) => {
                      const st = stateBadge(ws.state, locale);
                      const busy = busyIds.has(ws.workspace_id);
                      return (
                        <tr key={ws.workspace_id}>
                          <td data-label={locale === "fr" ? "Espace" : "Space"}>
                            <button
                              type="button"
                              onClick={() => onOpenWorkspaceDetail(ws.workspace_id)}
                              className="font-semibold text-[var(--ovpt-text-primary)] hover:text-[var(--ovpt-accent)] text-left cursor-pointer"
                            >
                              {stripBidiControls(ws.label)}
                            </button>
                            <p className="text-xs text-[var(--ovpt-text-secondary)] font-mono">/workspace/work</p>
                          </td>
                          <td data-label={t("ownerColumn")} className="text-[var(--ovpt-text-secondary)]">
                            {stripBidiControls(ws.owner_display_name)}
                          </td>
                          <td data-label={t("status")}>
                            <Badge tone={st.tone} dot={st.dot} pulse={st.pulse}>
                              {st.label}
                            </Badge>
                          </td>
                          <td data-label={locale === "fr" ? "Volume PVC" : "PVC Volume"} className="tabular-nums text-[var(--ovpt-text-secondary)]">
                            {formatUsedBytes(ws.storage_bytes_used, locale)} / {formatPvcCapacity(ws, locale)}
                          </td>
                          <td data-label={t("actions")} className="text-right">
                            <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={ws.state === "KILLED" || busy}
                                onClick={() => onOpenWorkspaceLaunch(ws.workspace_id)}
                                data-testid={`workspace-launch-${ws.workspace_id}`}
                              >
                                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{locale === "fr" ? "Ouvrir" : "Open"}</span>
                              </Button>
                              {canPause && ws.state !== "KILLED" ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  loading={busy}
                                  onClick={() => void handleSyncSkills(ws)}
                                >
                                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>{locale === "fr" ? "Sync AIFM" : "Sync AIFM"}</span>
                                </Button>
                              ) : null}
                              {ws.state === "RUNNING" && canPause ? (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={busy}
                                  onClick={() => setPauseTarget(ws)}
                                  data-testid={`workspace-row-pause-${ws.workspace_id}`}
                                >
                                  <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>{locale === "fr" ? "Veille" : "Sleep"}</span>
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
            </Card>
          )}
        </div>
      )}
      {pauseConfirmDialog}
    </div>
  );
}
