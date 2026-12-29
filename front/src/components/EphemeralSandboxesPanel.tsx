import { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Clock,
  Cpu,
  Eye,
  Lock,
  OctagonX,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
} from "lucide-react";
import {
  ephemeralSandboxStageStates,
  humanEphemeralWorkflowTitle,
  type EphemeralSandboxDisplayStatusV1,
  type EphemeralSandboxListResponseV1,
  type EphemeralSandboxViewV1,
} from "../ephemeral-sandboxes-model.ts";
import {
  collectDataWorkspaceOptions,
  formatDataWorkspaceLabel,
  type DataWorkspaceOption,
} from "../data-workspace-display.ts";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/Dialog.tsx";
import { InspectionDrawer } from "../ui/InspectionDrawer.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { cn } from "../ui/cn.ts";

type EphemeralFilter = "all" | "active" | "awaiting" | "destroyed";

function statusTone(status: EphemeralSandboxDisplayStatusV1): BadgeTone {
  switch (status) {
    case "RUNNING":
    case "RESUMING":
      return "emerald";
    case "PROVISIONING":
      return "indigo";
    case "AWAITING_APPROVAL":
      return "amber";
    case "DESTROYING":
      return "rose";
    case "DESTROYED":
      return "neutral";
  }
}

function statusLabel(status: EphemeralSandboxDisplayStatusV1, locale: "fr" | "en"): string {
  const labels: Record<EphemeralSandboxDisplayStatusV1, { fr: string; en: string }> = {
    PROVISIONING: { fr: "Préparation", en: "Provisioning" },
    RUNNING: { fr: "En cours", en: "Running" },
    AWAITING_APPROVAL: { fr: "En attente de validation", en: "Awaiting approval" },
    RESUMING: { fr: "Reprise isolée", en: "Isolated resume" },
    DESTROYING: { fr: "Destruction", en: "Destroying" },
    DESTROYED: { fr: "Détruite", en: "Destroyed" },
  };
  return labels[status][locale];
}

function stageShortLabel(stage: EphemeralSandboxDisplayStatusV1, locale: "fr" | "en"): string {
  const labels: Record<EphemeralSandboxDisplayStatusV1, { fr: string; en: string }> = {
    PROVISIONING: { fr: "Prép.", en: "Prov." },
    RUNNING: { fr: "Active", en: "Run" },
    AWAITING_APPROVAL: { fr: "Valid.", en: "Appr." },
    RESUMING: { fr: "Reprise", en: "Resume" },
    DESTROYING: { fr: "Arrêt", en: "Stop" },
    DESTROYED: { fr: "Détruite", en: "Done" },
  };
  return labels[stage][locale];
}

// Pure Tailwind transform scaleX classes (CSP style-src 'self': zero inline styles, GPU-composited).
function stageProgressScaleClass(current: number, total: number): string {
  if (total <= 0 || current <= 0) return "scale-x-0";
  const ratio = Math.max(0, Math.min(1, current / total));
  if (ratio >= 0.99) return "scale-x-100";
  if (ratio >= 0.82) return "scale-x-[0.8333]";
  if (ratio >= 0.78) return "scale-x-[0.8]";
  if (ratio >= 0.72) return "scale-x-[0.75]";
  if (ratio >= 0.64) return "scale-x-[0.6667]";
  if (ratio >= 0.56) return "scale-x-[0.6]";
  if (ratio >= 0.45) return "scale-x-50";
  if (ratio >= 0.36) return "scale-x-[0.4]";
  if (ratio >= 0.30) return "scale-x-[0.3333]";
  if (ratio >= 0.22) return "scale-x-[0.25]";
  if (ratio >= 0.18) return "scale-x-[0.2]";
  return "scale-x-[0.1667]";
}

function shortUniqueWorkspaceTag(id: string, groupIds: readonly string[]): string {
  const compact = id.replaceAll("-", "");
  for (const len of [6, 8, 12]) {
    const prefix = compact.slice(0, len);
    if (groupIds.filter((other) => other.replaceAll("-", "").slice(0, len) === prefix).length === 1) {
      return `#${prefix}`;
    }
  }
  const ends = `${compact.slice(0, 4)}…${compact.slice(-4)}`;
  if (
    groupIds.filter((other) => {
      const c = other.replaceAll("-", "");
      return `${c.slice(0, 4)}…${c.slice(-4)}` === ends;
    }).length === 1
  ) {
    return `#${ends}`;
  }
  return `#${id}`;
}

function disambiguateWorkspaceOptions(options: DataWorkspaceOption[]): DataWorkspaceOption[] {
  const byLabel = new Map<string, string[]>();
  for (const opt of options) {
    const list = byLabel.get(opt.label) ?? [];
    list.push(opt.id);
    byLabel.set(opt.label, list);
  }
  return options.map((opt) => {
    const siblings = byLabel.get(opt.label) ?? [];
    return siblings.length > 1
      ? { ...opt, label: `${opt.label} · ${shortUniqueWorkspaceTag(opt.id, siblings)}` }
      : opt;
  });
}

function formatRemainingTtl(expiresAtSec: number, locale: "fr" | "en"): string {
  const diffSec = Math.max(0, expiresAtSec - Math.floor(Date.now() / 1000));
  if (diffSec === 0) return locale === "fr" ? "Expiré" : "Expired";
  const mins = Math.ceil(diffSec / 60);
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hours} h ${rem} min` : `${hours} h`;
}

function readEphemeralUrlState(): { filter: EphemeralFilter; ws: string; inspectId: string | null } {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return { filter: "all", ws: "all", inspectId: null };
  }
  const params = new URLSearchParams(window.location.search);
  const rawFilter = params.get("eph_filter");
  const filter: EphemeralFilter =
    rawFilter === "active" || rawFilter === "awaiting" || rawFilter === "destroyed" ? rawFilter : "all";
  return {
    filter,
    ws: params.get("eph_ws") || "all",
    inspectId: params.get("eph_inspect") || null,
  };
}

function writeEphemeralUrlState(filter: EphemeralFilter, ws: string, inspectId: string | null): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (filter !== "all") params.set("eph_filter", filter);
    else params.delete("eph_filter");
    if (ws !== "all") params.set("eph_ws", ws);
    else params.delete("eph_ws");
    if (inspectId) params.set("eph_inspect", inspectId);
    else params.delete("eph_inspect");
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

export function EphemeralSandboxesPanel({
  data,
  loading,
  readFailed,
  canStop,
  canApprove = false,
  busyIds,
  locale,
  onRefresh,
  onKill,
  onKillDataWorkspace,
  onNavigateApprovals,
}: {
  data: EphemeralSandboxListResponseV1 | null;
  loading: boolean;
  readFailed: boolean;
  canStop: boolean;
  canApprove?: boolean;
  busyIds: ReadonlySet<string>;
  locale: "fr" | "en";
  onRefresh: () => void;
  onKill: (sandbox: EphemeralSandboxViewV1, reason: string) => Promise<boolean | string>;
  onKillDataWorkspace?: (workspace: DataWorkspaceOption) => void;
  onNavigateApprovals?: (target?: { approvalRequestId?: string; dataWorkspaceId?: string }) => void;
}) {
  const initialUrl = useMemo(readEphemeralUrlState, []);
  const pendingInspectRef = useRef<string | null>(initialUrl.inspectId);
  const [filter, setFilter] = useState<EphemeralFilter>(initialUrl.filter);
  const [workspaceFilter, setWorkspaceFilter] = useState<string>(initialUrl.ws);
  const [inspectTarget, setInspectTarget] = useState<EphemeralSandboxViewV1 | null>(null);
  const [missingInspectId, setMissingInspectId] = useState<string | null>(null);
  const [killTarget, setKillTarget] = useState<EphemeralSandboxViewV1 | null>(null);
  const [killReason, setKillReason] = useState("");
  const [killSubmittedReason, setKillSubmittedReason] = useState<string | null>(null);
  const [killInlineError, setKillInlineError] = useState<string | null>(null);

  const items = useMemo(() => data?.items ?? [], [data]);
  const rawWorkspaceOptions = useMemo(() => collectDataWorkspaceOptions(items, locale), [items, locale]);
  // AUI-1785: Append a stable short reference when two unnamed workspaces share the same display label.
  const workspaceOptions = useMemo(
    () => disambiguateWorkspaceOptions(rawWorkspaceOptions),
    [rawWorkspaceOptions],
  );
  const workspaceLabelById = useMemo(
    () => new Map(workspaceOptions.map((opt) => [opt.id, opt.label])),
    [workspaceOptions],
  );
  const selectedWorkspaceOption = useMemo(
    () => workspaceOptions.find((opt) => opt.id === workspaceFilter) ?? null,
    [workspaceFilter, workspaceOptions],
  );

  // AUI-1729: Reconcile stale workspace filter when refreshed items no longer contain that workspace.
  useEffect(() => {
    if (data === null || loading || readFailed) return;
    if (workspaceFilter !== "all" && !workspaceOptions.some((opt) => opt.id === workspaceFilter)) {
      setWorkspaceFilter("all");
    }
  }, [data, loading, readFailed, workspaceFilter, workspaceOptions]);

  // AUI-1730 & AUI-4431: Restore pending inspection from URL when items load, or explain when absent from the loaded snapshot.
  useEffect(() => {
    if (pendingInspectRef.current && data !== null && !loading) {
      const targetId = pendingInspectRef.current;
      pendingInspectRef.current = null;
      const found = items.find((i) => i.operation_id === targetId) ?? null;
      setInspectTarget(found);
      setMissingInspectId(found ? null : targetId);
      return;
    }
    if (missingInspectId && data !== null && !loading) {
      const recovered = items.find((i) => i.operation_id === missingInspectId) ?? null;
      if (recovered) {
        setMissingInspectId(null);
        setInspectTarget(recovered);
        return;
      }
    }
    setInspectTarget((current) => {
      if (!current) return null;
      if (data === null) return current;
      const found = items.find((i) => i.operation_id === current.operation_id) ?? null;
      if (!found && !loading) {
        setMissingInspectId(current.operation_id);
      }
      return found;
    });
  }, [data, items, loading, missingInspectId]);

  // AUI-1730: Sync URL state without prematurely erasing pending eph_inspect before data arrives.
  useEffect(() => {
    const activeInspectId = inspectTarget?.operation_id ?? pendingInspectRef.current ?? missingInspectId;
    writeEphemeralUrlState(filter, workspaceFilter, activeInspectId);
  }, [filter, workspaceFilter, inspectTarget, missingInspectId]);

  // AUI-1730: Re-sync filters and inspected mission on browser Back/Forward navigation.
  useEffect(() => {
    if (typeof window === "undefined" || window.location.protocol === "about:") return;
    const onPopState = () => {
      const next = readEphemeralUrlState();
      setFilter(next.filter);
      setWorkspaceFilter(next.ws);
      if (next.inspectId) {
        const found = items.find((i) => i.operation_id === next.inspectId) ?? null;
        if (found) {
          pendingInspectRef.current = null;
          setMissingInspectId(null);
          setInspectTarget(found);
        } else if (data !== null && !loading) {
          pendingInspectRef.current = null;
          setInspectTarget(null);
          setMissingInspectId(next.inspectId);
        } else {
          pendingInspectRef.current = next.inspectId;
          setMissingInspectId(null);
          setInspectTarget(null);
        }
      } else {
        pendingInspectRef.current = null;
        setMissingInspectId(null);
        setInspectTarget(null);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [data, items, loading]);
  const filtered = useMemo(() => {
    return items.filter((item) => {
      if (workspaceFilter !== "all" && item.data_workspace_id !== workspaceFilter) {
        return false;
      }
      if (filter === "all") return true;
      if (filter === "active") {
        return (
          item.display_status === "PROVISIONING" ||
          item.display_status === "RUNNING" ||
          item.display_status === "RESUMING" ||
          item.display_status === "DESTROYING"
        );
      }
      if (filter === "awaiting") return item.display_status === "AWAITING_APPROVAL";
      return item.display_status === "DESTROYED";
    });
  }, [filter, items, workspaceFilter]);

  if (readFailed) {
    return (
      <div role="alert" data-testid="ephemeral-sandboxes-error"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-4 py-3 text-xs text-[var(--rose-ink)]"
      >
        <span>{locale === "fr" ? "Impossible de lire les environnements isolés éphémères." : "Could not load ephemeral sandboxes."}</span>
        <Button size="sm" variant="secondary" onClick={onRefresh}>
          {locale === "fr" ? "Réessayer" : "Retry"}
        </Button>
      </div>
    );
  }
  if (!data?.enabled) return null;

  const activeCount = data?.active_count ?? 0;
  const awaitingCount = data?.awaiting_approval_count ?? 0;
  const destroyedCount = data?.destroyed_count ?? 0;
  const residualTotal = data?.residual_pods_total ?? 0;

  return (
    <Card data-testid="ephemeral-sandboxes-section">
      <CardHeader
        title={
          locale === "fr"
            ? "Environnements isolés éphémères & Preuves d’isolation"
            : "Ephemeral Sandboxes & Isolation Proofs"
        }
        subtitle={
          locale === "fr"
            ? "Profil déclaré par le service pour vos agents d’exécution. Les badges décrivent la configuration ; leur application sur l’agent reste à vérifier."
            : "Declared profile from the service. Badges describe the configuration. Enforcement on the pod requires separate verification."
        }
        icon={<ShieldCheck className="h-4 w-4" />}
        action={
          <Button
            variant="ghost"
            size="sm"
            loading={loading}
            data-testid="ephemeral-sandboxes-refresh-btn"
            onClick={onRefresh}
            aria-label={locale === "fr" ? "Actualiser les environnements isolés éphémères" : "Refresh ephemeral sandboxes"}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        }
      />

      <div className="px-5 pb-5 space-y-4">
        {missingInspectId ? (
          <div
            role="status"
            data-testid="ephemeral-inspect-missing-notice"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-4 py-3 text-xs text-[var(--amber-ink)]"
          >
            <div className="space-y-0.5 min-w-0">
              <p className="font-semibold">
                {locale === "fr"
                  ? "Mission introuvable dans le relevé chargé"
                  : "Mission not found in the loaded snapshot"}
              </p>
              <p className="leading-relaxed">
                {items.length >= 100
                  ? locale === "fr"
                    ? `La référence #${missingInspectId.slice(0, 8)} ne figure pas parmi les 100 dernières opérations chargées (des opérations plus anciennes peuvent exister hors de ce relevé).`
                    : `Reference #${missingInspectId.slice(0, 8)} is not among the latest 100 loaded operations (older operations may still exist outside this snapshot).`
                  : locale === "fr"
                    ? `La référence #${missingInspectId.slice(0, 8)} ne figure pas dans le relevé chargé pour ce contexte ; l’opération peut relever d’une fenêtre antérieure ou d’un autre périmètre.`
                    : `Reference #${missingInspectId.slice(0, 8)} is not present in the snapshot loaded for this context; the operation may belong to an earlier window or another scope.`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                size="sm"
                variant="secondary"
                data-testid="ephemeral-inspect-missing-back-btn"
                onClick={() => {
                  setMissingInspectId(null);
                  setFilter("all");
                  setWorkspaceFilter("all");
                }}
              >
                {locale === "fr" ? "Retour à la liste" : "Back to list"}
              </Button>
            </div>
          </div>
        ) : null}
        {items.length >= 100 && (
          <p role="status" className="text-xs text-[var(--ink-secondary)]">
            {locale === "fr"
              ? "Les compteurs et les filtres couvrent les 100 dernières opérations. Des opérations plus anciennes peuvent exister."
              : "Counts and filters cover the latest 100 operations. Older operations may exist."}
          </p>
        )}
        <div
          className="grid grid-cols-2 lg:grid-cols-4 gap-3"
          data-testid="ephemeral-sandboxes-kpis"
        >
          <div className="flex h-full flex-col justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
            <p className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
              {locale === "fr" ? "Environnements actifs" : "Active sandboxes"}
            </p>
            <p className="text-xl font-semibold leading-none text-[var(--ovpt-text-primary)] tabular-nums" data-testid="ephemeral-kpi-active">
              {activeCount}
            </p>
          </div>
          <div className="flex h-full flex-col justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
            <p className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
              {locale === "fr" ? "En attente de validation" : "Awaiting approval"}
            </p>
            <p
              className={cn(
                "text-xl font-semibold leading-none tabular-nums",
                awaitingCount > 0 ? "text-[var(--amber-ink)]" : "text-[var(--ovpt-text-primary)]",
              )}
              data-testid="ephemeral-kpi-awaiting"
            >
              {awaitingCount}
            </p>
          </div>
          <div className="flex h-full flex-col justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
            <p className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
              {locale === "fr" ? "Détruites vérifiées" : "Verified destroyed"}
            </p>
            <p className="text-xl font-semibold leading-none text-[var(--ovpt-text-primary)] tabular-nums" data-testid="ephemeral-kpi-destroyed">
              {destroyedCount}
            </p>
          </div>
          <div
            className={cn(
              "flex h-full flex-col justify-between gap-2 rounded-xl border p-3",
              residualTotal === 0
                ? "border-[var(--emerald-border)] bg-[var(--emerald-bg)]"
                : "border-[var(--indigo-border)] bg-[var(--indigo-bg)]",
            )}
          >
            <p
              className="text-[11px] font-medium text-[var(--ink-secondary)]"
              data-testid="ephemeral-kpi-residual-label"
            >
              {locale === "fr"
                ? "Nettoyages à confirmer"
                : "Cleanups to confirm"}
            </p>
            <div className="flex items-center gap-2">
              <span
                className={cn(
                  "text-xl font-semibold leading-none tabular-nums",
                  residualTotal === 0 ? "text-[var(--emerald-ink)]" : "text-[var(--ink)]",
                )}
                data-testid="ephemeral-kpi-residual"
              >
                {residualTotal}
              </span>
            </div>
          </div>
        </div>

        {/* Lifecycle filter pills (AUI-1728: button group with aria-pressed; AUI-4865: >= 44px touch height) */}
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label={locale === "fr" ? "Filtrer les environnements isolés éphémères par état" : "Filter ephemeral sandboxes by state"}
        >
          {(
            [
              { id: "all", fr: `Toutes (${items.length})`, en: `All (${items.length})` },
              { id: "active", fr: `Actives (${activeCount})`, en: `Active (${activeCount})` },
              { id: "awaiting", fr: `Validations (${awaitingCount})`, en: `Approvals (${awaitingCount})` },
              { id: "destroyed", fr: `Détruites (${destroyedCount})`, en: `Destroyed (${destroyedCount})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-pressed={filter === tab.id}
              data-testid={`ephemeral-filter-${tab.id}`}
              onClick={() => setFilter(tab.id)}
              className={cn(
                "min-h-[44px] inline-flex items-center rounded-full border px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer tabular-nums focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]",
                filter === tab.id
                  ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-ink)]"
                  : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
              )}
            >
              {tab[locale]}
            </button>
          ))}
        </div>

        {/* Business Workspace filter & scoped Kill-Switch (Enterprise / Mode 2 only; hidden in local mode) */}
        {workspaceOptions.length > 0 ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-2"
            data-testid="ephemeral-workspace-filter-bar"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                {locale === "fr" ? "Espace :" : "Workspace:"}
              </span>
              <button
                type="button"
                aria-pressed={workspaceFilter === "all"}
                data-testid="ephemeral-ws-filter-all"
                onClick={() => setWorkspaceFilter("all")}
                className={cn(
                  "min-h-[44px] sm:min-h-9 inline-flex items-center rounded-full border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer tabular-nums",
                  workspaceFilter === "all"
                    ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-ink)]"
                    : "border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]",
                )}
              >
                {locale === "fr" ? `Tous (${items.length})` : `All (${items.length})`}
              </button>
              {workspaceOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={workspaceFilter === opt.id}
                  data-testid={`ephemeral-ws-filter-${opt.slug ?? opt.id}`}
                  onClick={() => setWorkspaceFilter(opt.id)}
                  className={cn(
                    "min-h-[44px] sm:min-h-9 inline-flex items-center rounded-full border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer tabular-nums",
                    workspaceFilter === opt.id
                      ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-ink)]"
                      : "border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]",
                  )}
                >
                  {opt.label} ({opt.count})
                </button>
              ))}
            </div>
            {canStop && selectedWorkspaceOption && onKillDataWorkspace ? (
              <Button
                variant="danger"
                size="sm"
                data-testid="ephemeral-ws-kill-switch-btn"
                onClick={() => onKillDataWorkspace(selectedWorkspaceOption)}
              >
                <OctagonX className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {locale === "fr"
                    ? `Arrêt d’urgence · ${selectedWorkspaceOption.label}`
                    : `Emergency stop · ${selectedWorkspaceOption.label}`}
                </span>
              </Button>
            ) : null}
          </div>
        ) : null}

        {/* Cards list */}
        {filtered.length === 0 ? (
          <div
            data-testid="ephemeral-sandboxes-empty"
            className="rounded-xl border border-dashed border-[var(--ovpt-border-strong)] bg-[var(--ovpt-surface-elevated)] px-4 py-6 text-center text-xs text-[var(--ovpt-text-secondary)] space-y-3"
          >
            <p>
              {items.length === 0
                ? locale === "fr"
                  ? "Aucune mission éphémère lancée pour l’instant. Le profil déclaré et le suivi de la destruction apparaîtront ici."
                  : "No ephemeral mission launched yet. The declared profile and cleanup status will appear here."
                : locale === "fr"
                  ? "Aucune mission ne correspond aux filtres sélectionnés."
                  : "No mission matches the selected filters."}
            </p>
            {items.length > 0 && (filter !== "all" || workspaceFilter !== "all") ? (
              <div>
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="ephemeral-reset-filters-btn"
                  onClick={() => {
                    setFilter("all");
                    setWorkspaceFilter("all");
                  }}
                >
                  {locale === "fr" ? "Réinitialiser les filtres" : "Reset filters"}
                </Button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-3.5">
            {filtered.map((sb) => {
              const title = humanEphemeralWorkflowTitle(sb.workflow, locale);
              const workspaceLabel =
                (sb.data_workspace_id ? workspaceLabelById.get(sb.data_workspace_id) : undefined) ??
                formatDataWorkspaceLabel(sb.data_workspace_slug, sb.data_workspace_id, locale);
              const stageProgress = ephemeralSandboxStageStates(sb);
              const isDestroyed = sb.display_status === "DESTROYED";
              const isAwaiting = sb.display_status === "AWAITING_APPROVAL";
              const isBusy = busyIds.has(sb.operation_id);

              return (
                <div
                  key={sb.operation_id}
                  data-testid="ephemeral-sandbox-card"
                  data-sandbox-status={sb.display_status}
                  className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3 shadow-xs"
                >
                  {/* Card header — human title only, zero raw UUID */}
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-[var(--ovpt-text-primary)] truncate" title={title}>
                          {title}
                        </h3>
                        <Badge tone={statusTone(sb.display_status)} dot={!isDestroyed}>
                          {statusLabel(sb.display_status, locale)}
                        </Badge>
                        {workspaceLabel ? (
                          <Badge tone="indigo" data-testid="ephemeral-workspace-badge">
                            {workspaceLabel}
                          </Badge>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-xs text-[var(--ink-secondary)] flex flex-wrap items-center gap-1.5">
                        <span>
                          {locale === "fr"
                            ? `Génération #${sb.generation} · Politique v${sb.policy_generation}`
                            : `Generation #${sb.generation} · Policy v${sb.policy_generation}`}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{locale === "fr" ? "Dernier signal :" : "Last signal:"}</span>
                        <RelativeTime iso={new Date(sb.observed_at * 1000).toISOString()} />
                      </p>
                    </div>
                  </div>

                  {/* Lifecycle stepper reflecting observed transitions only (AUI-1727) */}
                  <div className="space-y-1.5" data-testid="ephemeral-lifecycle-stepper">
                    <div className="flex items-center justify-between text-[10px] font-medium text-[var(--ink-secondary)]">
                      <span>
                        {locale === "fr"
                          ? `Étape ${stageProgress.currentStepNumber} / ${stageProgress.totalApplicableSteps} · ${statusLabel(sb.display_status, locale)}`
                          : `Step ${stageProgress.currentStepNumber} / ${stageProgress.totalApplicableSteps} · ${statusLabel(sb.display_status, locale)}`}
                      </span>
                      <span className="tabular-nums">{stageProgress.percent}%</span>
                    </div>
                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--ovpt-surface-elevated)] border border-[var(--ovpt-border)]"
                      role="progressbar"
                      aria-valuenow={stageProgress.currentStepNumber}
                      aria-valuemin={0}
                      aria-valuemax={stageProgress.totalApplicableSteps}
                      aria-label={locale === "fr" ? "Progression observée du cycle de vie" : "Observed lifecycle progress"}
                    >
                      <div
                        data-testid="ephemeral-progress-fill"
                        className={cn(
                          "h-full w-full origin-left rounded-full transition-[transform,background-color,border-color] duration-500 ease-out",
                          stageProgressScaleClass(stageProgress.currentStepNumber, stageProgress.totalApplicableSteps),
                          isDestroyed
                            ? "bg-[var(--emerald-ink)]"
                            : isAwaiting
                              ? "bg-[var(--amber-ink)]"
                              : sb.display_status === "DESTROYING"
                                ? "bg-[var(--rose-ink)]"
                                : "bg-[var(--indigo-ink)]",
                        )}
                      />
                    </div>
                    <ol
                      className="grid grid-cols-3 sm:grid-cols-6 gap-1"
                      aria-label={locale === "fr" ? "Étapes du cycle de vie" : "Lifecycle stages"}
                    >
                      {stageProgress.stages.map(({ stage, state }) => {
                        const current = state === "current";
                        const completed = state === "completed";
                        const skipped = state === "skipped";
                        const stageFull = statusLabel(stage, locale);
                        const stateNote =
                          skipped
                            ? locale === "fr"
                              ? `${stageFull} — non observée`
                              : `${stageFull} — not observed`
                            : stageFull;
                        return (
                          <li
                            key={stage}
                            data-stage={stage}
                            data-stage-state={state}
                            aria-label={stateNote}
                            className={cn(
                              "flex items-center justify-center gap-1 rounded-md px-1.5 py-1 text-center text-[10px] font-medium border truncate transition-[transform,background-color,border-color] duration-300",
                              current && isDestroyed
                                ? "border-[var(--emerald-border)] bg-[var(--emerald-bg)] text-[var(--emerald-ink)] ring-1 ring-[var(--emerald-border)]"
                                : current && isAwaiting
                                  ? "border-[var(--amber-border)] bg-[var(--amber-bg)] text-[var(--amber-ink)] ring-1 ring-[var(--amber-border)]"
                                  : current && sb.display_status === "DESTROYING"
                                    ? "border-[var(--rose-border)] bg-[var(--rose-bg)] text-[var(--rose-ink)] ring-1 ring-[var(--rose-border)]"
                                    : current
                                      ? "border-[var(--indigo-border)] bg-[var(--indigo-bg)] text-[var(--indigo-ink)] ring-1 ring-[var(--indigo-border)]"
                                      : completed
                                        ? "border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-text-primary)]"
                                        : skipped
                                          ? "border-dashed border-[var(--ovpt-border)] bg-transparent text-[var(--ovpt-text-secondary)] opacity-65 line-through"
                                          : "border-transparent bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-text-secondary)]",
                            )}
                            title={stateNote}
                          >
                            {current && !isDestroyed && (
                              <span
                                className="h-1.5 w-1.5 shrink-0 rounded-full bg-current ag-pulse motion-reduce:animate-none"
                                aria-hidden="true"
                              />
                            )}
                            <span className="truncate">{stageShortLabel(stage, locale)}</span>
                          </li>
                        );
                      })}
                    </ol>
                  </div>

                  {/* Declared isolation settings */}
                  <div className="flex flex-wrap gap-1.5" data-testid="ephemeral-isolation-badges">
                    <span className="inline-flex items-center gap-1 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                      <ShieldOff className="h-3 w-3 shrink-0" aria-hidden="true" />
                      {sb.isolation.egress_blocked
                        ? locale === "fr"
                          ? "Sorties réseau bloquées"
                          : "Default-deny egress"
                        : locale === "fr"
                          ? "Politique réseau non confirmée"
                          : "Network policy unconfirmed"}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                      <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
                      {sb.isolation.zero_secret_c14_relay
                        ? locale === "fr" ? "Zéro secret (relais IA)" : "Zero-secret (AI relay)"
                        : locale === "fr" ? "Relais non confirmé" : "Relay unconfirmed"}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                      <ShieldCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
                      {sb.isolation.non_root_readonly_rootfs
                        ? locale === "fr"
                          ? "Sans privilèges administrateur · Système lecture seule"
                          : "Non-root · Read-only system"
                        : locale === "fr"
                          ? "Restrictions système non confirmées"
                          : "System restrictions unconfirmed"}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                      <Cpu className="h-3 w-3 shrink-0" aria-hidden="true" />
                      {sb.isolation.runtime_class
                        ? `${locale === "fr" ? "Moteur" : "Runtime"} ${sb.isolation.runtime_class}`
                        : locale === "fr"
                          ? "Moteur non renseigné"
                          : "Runtime unspecified"}
                    </span>
                    {isDestroyed ? (
                      <span
                        data-testid="ephemeral-destruction-proof"
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--emerald-border)] bg-[var(--emerald-bg)] px-2 py-0.5 text-[11px] font-semibold text-[var(--emerald-ink)]"
                      >
                        <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                        {locale === "fr"
                          ? `Destruction vérifiée · ${sb.residual_pods} ${sb.residual_pods > 1 ? "agents d’exécution résiduels" : "agent d’exécution résiduel"}`
                          : `Destruction verified · ${sb.residual_pods} ${sb.residual_pods === 1 ? "residual pod" : "residual pods"}`}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                        <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                        {locale === "fr"
                          ? `Temps restant : ${formatRemainingTtl(sb.expires_at, locale)}`
                          : `Time left: ${formatRemainingTtl(sb.expires_at, locale)}`}
                      </span>
                    )}
                  </div>

                  {/* Operator Actions */}
                  <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-[var(--ovpt-border)]">
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid="ephemeral-sandbox-inspect-btn"
                      aria-label={
                        locale === "fr"
                          ? `Inspecter la preuve — ${title} (#${sb.operation_id.slice(0, 8)})`
                          : `Inspect proof — ${title} (#${sb.operation_id.slice(0, 8)})`
                      }
                      onClick={() => {
                        setMissingInspectId(null);
                        setInspectTarget(sb);
                      }}
                    >
                      <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{locale === "fr" ? "Inspecter la preuve" : "Inspect proof"}</span>
                    </Button>

                    {isAwaiting && onNavigateApprovals ? (
                      <Button
                        size="sm"
                        variant={canApprove ? "primary" : "secondary"}
                        data-testid="ephemeral-sandbox-approve-btn"
                        onClick={() =>
                          onNavigateApprovals({
                            approvalRequestId: sb.approval_checkpoint?.approval_request_id,
                            dataWorkspaceId: sb.data_workspace_id,
                          })
                        }
                      >
                        <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {canApprove
                            ? sb.approval_checkpoint?.approval_request_id
                              ? locale === "fr"
                                ? "Ouvrir la demande (valider / refuser)"
                                : "Open request (approve / deny)"
                              : locale === "fr"
                                ? "Voir les validations"
                                : "View approvals"
                            : sb.approval_checkpoint?.approval_request_id
                              ? locale === "fr"
                                ? "Consulter la demande"
                                : "Inspect request"
                              : locale === "fr"
                                ? "Consulter les validations"
                                : "View approvals"}
                        </span>
                      </Button>
                    ) : null}

                    {!isDestroyed && canStop ? (
                      <Button
                        size="sm"
                        variant="danger"
                        loading={isBusy}
                        disabled={isBusy}
                        data-testid="ephemeral-sandbox-kill-btn"
                        onClick={() => {
                          setKillReason("");
                          setKillInlineError(null);
                          setKillTarget(sb);
                        }}
                      >
                        <OctagonX className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{locale === "fr" ? "Arrêt d’urgence" : "Emergency stop"}</span>
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Emergency Kill Confirmation Dialog (AUI-1725: unambiguous run identity; AUI-4398: freeze controls while pending) */}
      {(() => {
        const killBusy = killTarget !== null && busyIds.has(killTarget.operation_id);
        return (
      <ConfirmDialog
        open={killTarget !== null}
        onClose={() => {
          if (killBusy) return;
          setKillInlineError(null);
          setKillSubmittedReason(null);
          setKillTarget(null);
        }}
        title={
          killTarget
            ? locale === "fr"
              ? `Arrêt d’urgence — ${humanEphemeralWorkflowTitle(killTarget.workflow, locale)} (#${killTarget.operation_id.slice(0, 8)})`
              : `Emergency stop — ${humanEphemeralWorkflowTitle(killTarget.workflow, locale)} (#${killTarget.operation_id.slice(0, 8)})`
            : locale === "fr"
              ? "Arrêt d’urgence de la mission éphémère"
              : "Emergency stop ephemeral mission"
        }
        body={
          killTarget
            ? locale === "fr"
              ? `Détruire immédiatement le conteneur/pod et révoquer tous les permis réseau/actions pour l’exécution #${killTarget.operation_id.slice(0, 8)} de « ${humanEphemeralWorkflowTitle(killTarget.workflow, locale)} » (génération #${killTarget.generation}) ?`
              : `Immediately destroy the container/pod and revoke all network/action permits for run #${killTarget.operation_id.slice(0, 8)} of "${humanEphemeralWorkflowTitle(killTarget.workflow, locale)}" (generation #${killTarget.generation})?`
            : ""
        }
        confirmLabel={locale === "fr" ? "Confirmer l’arrêt d’urgence" : "Confirm emergency stop"}
        confirmVariant="danger"
        loading={killBusy}
        dataTestId="ephemeral-sandbox-kill-dialog"
        onConfirm={() => {
          if (!killTarget || busyIds.has(killTarget.operation_id)) return;
          const target = killTarget;
          const submittedReason = killReason.trim();
          setKillSubmittedReason(submittedReason);
          setKillInlineError(null);
          void onKill(target, submittedReason || "dashboard_emergency_kill").then(
            (result) => {
              setKillSubmittedReason(null);
              if (result === true) {
                setKillTarget(null);
                setKillReason("");
                setKillInlineError(null);
              } else if (typeof result === "string" && result.trim()) {
                setKillInlineError(result);
              }
            },
            () => {
              setKillSubmittedReason(null);
            },
          );
        }}
      >
        <div className="space-y-3">
          {killTarget ? (
            <dl
              data-testid="ephemeral-kill-target-summary"
              className="grid grid-cols-1 sm:grid-cols-2 gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3 text-xs"
            >
              <div>
                <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                  {locale === "fr" ? "Mission" : "Workflow"}
                </dt>
                <dd className="font-semibold text-[var(--ovpt-text-primary)]">
                  {humanEphemeralWorkflowTitle(killTarget.workflow, locale)}
                </dd>
              </div>
              {killTarget.data_workspace_id || killTarget.data_workspace_slug ? (
                <div>
                  <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                    {locale === "fr" ? "Espace métier" : "Business workspace"}
                  </dt>
                  <dd className="font-semibold text-[var(--ovpt-text-primary)]">
                    {(killTarget.data_workspace_id ? workspaceLabelById.get(killTarget.data_workspace_id) : undefined) ??
                      formatDataWorkspaceLabel(killTarget.data_workspace_slug, killTarget.data_workspace_id, locale)}
                  </dd>
                </div>
              ) : null}
              <div>
                <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                  {locale === "fr" ? "Exécution & génération" : "Run & generation"}
                </dt>
                <dd className="font-mono text-[var(--ovpt-text-primary)]">
                  {killTarget.job_name} · #{killTarget.operation_id.slice(0, 8)} ·{" "}
                  {locale === "fr" ? `gén. #${killTarget.generation}` : `gen. #${killTarget.generation}`}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                  {locale === "fr" ? "Dernier signal" : "Last signal"}
                </dt>
                <dd className="text-[var(--ovpt-text-primary)]">
                  <RelativeTime iso={new Date(killTarget.observed_at * 1000).toISOString()} />
                </dd>
              </div>
            </dl>
          ) : null}
          {killInlineError ? (
            <div
              role="alert"
              data-testid="ephemeral-kill-inline-error"
              className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3 py-2 text-xs text-[var(--rose-ink)]"
            >
              {killInlineError}
            </div>
          ) : null}
          {killBusy ? (
            <div
              role="status"
              data-testid="ephemeral-kill-submitted-summary"
              className="rounded-xl border border-[var(--indigo-border)] bg-[var(--indigo-bg)] px-3 py-2 text-xs text-[var(--indigo-ink)]"
            >
              {locale === "fr"
                ? `Demande d’arrêt transmise · ${(killSubmittedReason ?? killReason.trim()) ? `Motif : « ${killSubmittedReason ?? killReason.trim()} »` : "Motif par défaut"}.`
                : `Stop request submitted · ${(killSubmittedReason ?? killReason.trim()) ? `Reason: "${killSubmittedReason ?? killReason.trim()}"` : "Default reason"}.`}
            </div>
          ) : null}
          <div className="space-y-1.5">
            <label
              htmlFor="ephemeral-kill-reason"
              className="block text-xs font-medium text-[var(--ink-secondary)]"
            >
              {locale === "fr" ? "Motif d’audit" : "Audit reason"}
            </label>
            <input
              id="ephemeral-kill-reason"
              type="text"
              disabled={killBusy}
              value={killBusy && killSubmittedReason !== null ? killSubmittedReason : killReason}
              onChange={(e) => setKillReason(e.target.value)}
              data-testid="ephemeral-kill-reason-input"
              placeholder={
                locale === "fr"
                  ? "Motif de l’arrêt d’urgence…"
                  : "Emergency stop reason…"
              }
              className="h-9 w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg)] px-3 text-sm text-[var(--ink)] disabled:opacity-60 disabled:cursor-not-allowed"
            />
          </div>
        </div>
      </ConfirmDialog>
        );
      })()}

      {/* Structured Inspection Drawer — Zero raw JSON on facade, crypto details collapsed (AUI-1731) */}
      <InspectionDrawer
        open={inspectTarget !== null}
        onClose={() => setInspectTarget(null)}
        title={
          inspectTarget
            ? humanEphemeralWorkflowTitle(inspectTarget.workflow, locale)
            : locale === "fr"
              ? "Preuve d’isolation"
              : "Isolation proof"
        }
        subtitle={
          inspectTarget
            ? `${statusLabel(inspectTarget.display_status, locale)} · ${
                locale === "fr"
                  ? inspectTarget.resources_absent ? "Absence confirmée" : "Absence à confirmer"
                  : inspectTarget.resources_absent ? "Absence confirmed" : "Absence unconfirmed"
              }`
            : undefined
        }
        dataTestId="ephemeral-sandbox-inspection-drawer"
        summary={
          inspectTarget
            ? {
                who:
                  locale === "fr"
                    ? "Acteur non renseigné par cette vue"
                    : "Actor not reported by this view",
                what: `${humanEphemeralWorkflowTitle(inspectTarget.workflow, locale)} (${inspectTarget.profile})`,
                decisionLabel: statusLabel(inspectTarget.display_status, locale),
                decisionTone: statusTone(inspectTarget.display_status),
                reason:
                  inspectTarget.revocation_reason ||
                  inspectTarget.terminal_reason ||
                  (locale === "fr"
                    ? "Aucun motif transmis par le service."
                    : "The service supplied no reason."),
                timestampIso: new Date(inspectTarget.observed_at * 1000).toISOString(),
                primaryRefId: inspectTarget.operation_id,
              }
            : { who: "", what: "", decisionLabel: "", decisionTone: "neutral", reason: "" }
        }
        techEntries={
          inspectTarget
            ? [
                {
                  label: locale === "fr" ? "Identifiant d’opération" : "Operation ID",
                  value: inspectTarget.operation_id,
                },
                {
                  label: locale === "fr" ? "Identifiant de mission" : "Mission ID",
                  value: inspectTarget.mission_id,
                },
                ...(inspectTarget.data_workspace_id
                  ? [
                      {
                        label: locale === "fr" ? "Identifiant d’espace de données" : "Data Workspace ID",
                        value: inspectTarget.data_workspace_slug
                          ? `${inspectTarget.data_workspace_slug} (${inspectTarget.data_workspace_id})`
                          : inspectTarget.data_workspace_id,
                      },
                    ]
                  : []),
                {
                  label: locale === "fr" ? "État brut" : "Raw State",
                  value: inspectTarget.raw_state,
                },
                {
                  label: locale === "fr" ? "Cluster / Espace de noms" : "Cluster / Namespace",
                  value: `${inspectTarget.isolation.cluster_id} / ${inspectTarget.isolation.namespace}`,
                },
                {
                  label: locale === "fr" ? "Classe d’exécution" : "RuntimeClass",
                  value: inspectTarget.isolation.runtime_class ?? (locale === "fr" ? "Non renseignée" : "Unspecified"),
                },
                {
                  label: locale === "fr" ? "Nettoyage confirmé" : "Cleanup Confirmed",
                  value: locale === "fr" ? (inspectTarget.cleanup_confirmed ? "oui" : "non") : String(inspectTarget.cleanup_confirmed),
                },
                {
                  label: locale === "fr" ? "Ressources absentes" : "Resources Absent",
                  value: locale === "fr" ? (inspectTarget.resources_absent ? "oui" : "non") : String(inspectTarget.resources_absent),
                },
                ...(inspectTarget.pod_uid
                  ? [{ label: locale === "fr" ? "Identifiant d’agent d’exécution (UID)" : "Pod UID", value: inspectTarget.pod_uid }]
                  : []),
                ...(inspectTarget.previous_pod_uid
                  ? [
                      {
                        label: locale === "fr" ? "Identifiant de l’agent d’exécution précédent" : "Previous Pod UID",
                        value: inspectTarget.previous_pod_uid,
                      },
                    ]
                  : []),
                ...(inspectTarget.approval_checkpoint
                  ? [
                      {
                        label: locale === "fr" ? "Empreinte de point de contrôle (SHA-256)" : "Checkpoint SHA-256",
                        value: inspectTarget.approval_checkpoint.checkpoint_sha256,
                      },
                      {
                        label: locale === "fr" ? "Empreinte de validation" : "Approval Digest",
                        value: inspectTarget.approval_checkpoint.approval_digest,
                      },
                    ]
                  : []),
              ]
            : []
        }
        rawJson={inspectTarget ?? undefined}
      >
        {inspectTarget ? (
          <dl
            data-testid="ephemeral-inspection-environment"
            className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs"
          >
            <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
              <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                {locale === "fr" ? "Espace de noms" : "Namespace"}
              </dt>
              <dd className="mt-1 font-mono font-semibold text-[var(--ovpt-text-primary)] break-all">
                {inspectTarget.isolation.namespace}
              </dd>
            </div>
            <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
              <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                {locale === "fr" ? "Cluster d’exécution" : "Execution cluster"}
              </dt>
              <dd className="mt-1 font-mono font-semibold text-[var(--ovpt-text-primary)] break-all">
                {inspectTarget.isolation.cluster_id}
              </dd>
            </div>
          </dl>
        ) : null}
      </InspectionDrawer>
    </Card>
  );
}
