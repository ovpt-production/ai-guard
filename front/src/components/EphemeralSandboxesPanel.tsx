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
import { formatCount } from "../human-display.ts";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { ConfirmDialog } from "../ui/Dialog.tsx";
import { InspectionDrawer } from "../ui/InspectionDrawer.tsx";
import { RelativeTime } from "../ui/RelativeTime.tsx";
import { cn } from "../ui/cn.ts";
import { translateMessage } from "../i18n/locales/index.ts";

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
  if (diffSec === 0) return translateMessage(locale, "expired");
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
  onInlineApprove,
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
  onInlineApprove?: (approvalRequestId: string) => Promise<void>;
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
  const [inlineApprovingId, setInlineApprovingId] = useState<string | null>(null);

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
        <span>{translateMessage(locale, "EphemeralSandboxesPanel.could_not_load_ephemeral_san_f093d3")}</span>
        <Button size="sm" variant="secondary" onClick={onRefresh}>
          {translateMessage(locale, "retry")}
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
          translateMessage(locale, "EphemeralSandboxesPanel.ephemeral_sandboxes_isolatio_8482e3")
        }
        subtitle={
          translateMessage(locale, "EphemeralSandboxesPanel.declared_profile_from_the_se_33ec85")
        }
        icon={<ShieldCheck className="h-4 w-4" />}
        action={
          <Button
            variant="ghost"
            size="sm"
            loading={loading}
            data-testid="ephemeral-sandboxes-refresh-btn"
            onClick={onRefresh}
            aria-label={translateMessage(locale, "EphemeralSandboxesPanel.refresh_ephemeral_sandboxes_ff7f50")}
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
                {translateMessage(locale, "EphemeralSandboxesPanel.mission_not_found_in_the_loa_5e539c")}
              </p>
              <p className="leading-relaxed">
                {items.length >= 100
                  ? translateMessage(locale, "EphemeralSandboxesPanel.reference_is_not_among_the_l_5a549e", { v0: missingInspectId.slice(0, 8) })
                  : translateMessage(locale, "EphemeralSandboxesPanel.reference_is_not_present_in_52a28c", { v0: missingInspectId.slice(0, 8) })}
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
                {translateMessage(locale, "EphemeralSandboxesPanel.back_to_list_bedbd5")}
              </Button>
            </div>
          </div>
        ) : null}
        {items.length >= 100 && (
          <p role="status" className="text-xs text-[var(--ink-secondary)]">
            {translateMessage(locale, "EphemeralSandboxesPanel.counts_and_filters_cover_the_cb93ca")}
          </p>
        )}
        <div
          className="grid grid-cols-2 lg:grid-cols-4 gap-3"
          data-testid="ephemeral-sandboxes-kpis"
        >
          <div className="flex h-full flex-col justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
            <p className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
              {translateMessage(locale, "EphemeralSandboxesPanel.active_sandboxes_032308")}
            </p>
            <p className="text-xl font-semibold leading-none text-[var(--ovpt-text-primary)] tabular-nums" data-testid="ephemeral-kpi-active">
              {activeCount}
            </p>
          </div>
          <div className="flex h-full flex-col justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
            <p className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
              {translateMessage(locale, "EphemeralSandboxesPanel.awaiting_approval_fbd356")}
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
              {translateMessage(locale, "EphemeralSandboxesPanel.verified_destroyed_b05818")}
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
              {translateMessage(locale, "EphemeralSandboxesPanel.cleanups_to_confirm_da4257")}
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
          aria-label={translateMessage(locale, "EphemeralSandboxesPanel.filter_ephemeral_sandboxes_b_a57057")}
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
                {translateMessage(locale, "EphemeralSandboxesPanel.workspace_483400")}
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
                {translateMessage(locale, "EphemeralSandboxesPanel.all_a2dc89", { v0: items.length })}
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
                  {translateMessage(locale, "EphemeralSandboxesPanel.emergency_stop_1a9f80", { v0: selectedWorkspaceOption.label })}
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
                ? translateMessage(locale, "EphemeralSandboxesPanel.no_ephemeral_mission_launche_bfb02e")
                : translateMessage(locale, "EphemeralSandboxesPanel.no_mission_matches_the_selec_661327")}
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
                  {translateMessage(locale, "resetFilters")}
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
                          {translateMessage(locale, "EphemeralSandboxesPanel.generation_policy_v_47b662", { v0: sb.generation, v1: sb.policy_generation })}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{translateMessage(locale, "EphemeralSandboxesPanel.last_signal_da5e38")}</span>
                        <RelativeTime iso={new Date(sb.observed_at * 1000).toISOString()} />
                      </p>
                    </div>
                  </div>

                  {/* Lifecycle stepper reflecting observed transitions only (AUI-1727) */}
                  <div className="space-y-1.5" data-testid="ephemeral-lifecycle-stepper">
                    <div className="flex items-center justify-between text-[10px] font-medium text-[var(--ink-secondary)]">
                      <span>
                        {translateMessage(locale, "EphemeralSandboxesPanel.step_8ea434", { v0: stageProgress.currentStepNumber, v1: stageProgress.totalApplicableSteps, v2: statusLabel(sb.display_status, locale) })}
                      </span>
                      <span className="tabular-nums">{stageProgress.percent}%</span>
                    </div>
                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--ovpt-surface-elevated)] border border-[var(--ovpt-border)]"
                      role="progressbar"
                      aria-valuenow={stageProgress.currentStepNumber}
                      aria-valuemin={0}
                      aria-valuemax={stageProgress.totalApplicableSteps}
                      aria-label={translateMessage(locale, "EphemeralSandboxesPanel.observed_lifecycle_progress_286ba7")}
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
                      aria-label={translateMessage(locale, "EphemeralSandboxesPanel.lifecycle_stages_47a393")}
                    >
                      {stageProgress.stages.map(({ stage, state }) => {
                        const current = state === "current";
                        const completed = state === "completed";
                        const skipped = state === "skipped";
                        const stageFull = statusLabel(stage, locale);
                        const stateNote =
                          skipped
                            ? translateMessage(locale, "EphemeralSandboxesPanel.not_observed_50286c", { v0: stageFull })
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
                        ? translateMessage(locale, "EphemeralSandboxesPanel.default_deny_egress_2a626a")
                        : translateMessage(locale, "EphemeralSandboxesPanel.network_policy_unconfirmed_574c16")}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                      <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
                      {sb.isolation.zero_secret_c14_relay
                        ? translateMessage(locale, "EphemeralSandboxesPanel.zero_secret_ai_relay_dd2c65")
                        : translateMessage(locale, "EphemeralSandboxesPanel.relay_unconfirmed_a55b48")}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                      <ShieldCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
                      {sb.isolation.non_root_readonly_rootfs
                        ? translateMessage(locale, "EphemeralSandboxesPanel.non_root_read_only_system_7b84a6")
                        : translateMessage(locale, "EphemeralSandboxesPanel.system_restrictions_unconfir_68ab6a")}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                      <Cpu className="h-3 w-3 shrink-0" aria-hidden="true" />
                      {sb.isolation.runtime_class
                        ? `${translateMessage(locale, "EphemeralSandboxesPanel.runtime_cdd9de")} ${sb.isolation.runtime_class}`
                        : translateMessage(locale, "EphemeralSandboxesPanel.runtime_unspecified_af3c7b")}
                    </span>
                    {isDestroyed ? (
                      <span
                        data-testid="ephemeral-destruction-proof"
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--emerald-border)] bg-[var(--emerald-bg)] px-2 py-0.5 text-[11px] font-semibold text-[var(--emerald-ink)]"
                      >
                        <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                        {translateMessage(locale, "EphemeralSandboxesPanel.destructionVerified", {
                          v0: formatCount(sb.residual_pods, locale, {
                            fr: ["agent d’exécution résiduel", "agents d’exécution résiduels"],
                            en: ["residual pod", "residual pods"],
                          }),
                        })}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                        <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                        {translateMessage(locale, "EphemeralSandboxesPanel.time_left_c801ca", { v0: formatRemainingTtl(sb.expires_at, locale) })}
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
                        translateMessage(locale, "EphemeralSandboxesPanel.inspect_proof_9a105e", { v0: title, v1: sb.operation_id.slice(0, 8) })
                      }
                      onClick={() => {
                        setMissingInspectId(null);
                        setInspectTarget(sb);
                      }}
                    >
                      <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{translateMessage(locale, "EphemeralSandboxesPanel.inspect_proof_f6bbb6")}</span>
                    </Button>

                    {isAwaiting && canApprove && sb.approval_checkpoint?.approval_request_id && onInlineApprove ? (
                      <Button
                        size="sm"
                        variant="primary"
                        loading={inlineApprovingId === sb.approval_checkpoint.approval_request_id}
                        disabled={inlineApprovingId !== null}
                        data-testid="m321-sandbox-inline-approve"
                        title={translateMessage(locale, "m321.approvals.sandboxApproveHint")}
                        onClick={async () => {
                          const reqId = sb.approval_checkpoint?.approval_request_id;
                          if (!reqId) return;
                          setInlineApprovingId(reqId);
                          try {
                            await onInlineApprove(reqId);
                          } finally {
                            setInlineApprovingId(null);
                          }
                        }}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{translateMessage(locale, "m321.approvals.sandboxApproveInline")}</span>
                      </Button>
                    ) : null}

                    {isAwaiting && onNavigateApprovals ? (
                      <Button
                        size="sm"
                        variant={canApprove && !onInlineApprove ? "primary" : "secondary"}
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
                              ? translateMessage(locale, "EphemeralSandboxesPanel.open_request_approve_deny_c7571c")
                              : translateMessage(locale, "EphemeralSandboxesPanel.view_approvals_69eb31")
                            : sb.approval_checkpoint?.approval_request_id
                              ? translateMessage(locale, "EphemeralSandboxesPanel.inspect_request_c6a7e1")
                              : translateMessage(locale, "EphemeralSandboxesPanel.view_approvals_714c1b")}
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
                        <span>{translateMessage(locale, "stopSession")}</span>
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
            ? translateMessage(locale, "EphemeralSandboxesPanel.emergency_stop_dcd88e", { v0: humanEphemeralWorkflowTitle(killTarget.workflow, locale), v1: killTarget.operation_id.slice(0, 8) })
            : translateMessage(locale, "EphemeralSandboxesPanel.emergency_stop_ephemeral_mis_de22c9")
        }
        body={
          killTarget
            ? translateMessage(locale, "EphemeralSandboxesPanel.immediately_destroy_the_cont_c03f66", { v0: killTarget.operation_id.slice(0, 8), v1: humanEphemeralWorkflowTitle(killTarget.workflow, locale), v2: killTarget.generation })
            : ""
        }
        confirmLabel={translateMessage(locale, "EphemeralSandboxesPanel.confirm_emergency_stop_0f4e14")}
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
                  {translateMessage(locale, "EphemeralSandboxesPanel.workflow_095ccb")}
                </dt>
                <dd className="font-semibold text-[var(--ovpt-text-primary)]">
                  {humanEphemeralWorkflowTitle(killTarget.workflow, locale)}
                </dd>
              </div>
              {killTarget.data_workspace_id || killTarget.data_workspace_slug ? (
                <div>
                  <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                    {translateMessage(locale, "EphemeralSandboxesPanel.business_workspace_f27328")}
                  </dt>
                  <dd className="font-semibold text-[var(--ovpt-text-primary)]">
                    {(killTarget.data_workspace_id ? workspaceLabelById.get(killTarget.data_workspace_id) : undefined) ??
                      formatDataWorkspaceLabel(killTarget.data_workspace_slug, killTarget.data_workspace_id, locale)}
                  </dd>
                </div>
              ) : null}
              <div>
                <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                  {translateMessage(locale, "EphemeralSandboxesPanel.run_generation_17d760")}
                </dt>
                <dd className="font-mono text-[var(--ovpt-text-primary)]">
                  {killTarget.job_name} · #{killTarget.operation_id.slice(0, 8)} ·{" "}
                  {translateMessage(locale, "EphemeralSandboxesPanel.gen_5bed6f", { v0: killTarget.generation })}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                  {translateMessage(locale, "EphemeralSandboxesPanel.last_signal_be1d7b")}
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
              {(killSubmittedReason ?? killReason.trim())
                ? translateMessage(locale, "EphemeralSandboxesPanel.stopSubmittedWithReason", {
                    v0: killSubmittedReason ?? killReason.trim(),
                  })
                : translateMessage(locale, "EphemeralSandboxesPanel.stopSubmittedDefault")}
            </div>
          ) : null}
          <div className="space-y-1.5">
            <label
              htmlFor="ephemeral-kill-reason"
              className="block text-xs font-medium text-[var(--ink-secondary)]"
            >
              {translateMessage(locale, "EphemeralSandboxesPanel.audit_reason_00d196")}
            </label>
            <input
              id="ephemeral-kill-reason"
              type="text"
              disabled={killBusy}
              value={killBusy && killSubmittedReason !== null ? killSubmittedReason : killReason}
              onChange={(e) => setKillReason(e.target.value)}
              data-testid="ephemeral-kill-reason-input"
              placeholder={
                translateMessage(locale, "EphemeralSandboxesPanel.emergency_stop_reason_dd2800")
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
            : translateMessage(locale, "EphemeralSandboxesPanel.isolation_proof_7599f1")
        }
        subtitle={
          inspectTarget
            ? `${statusLabel(inspectTarget.display_status, locale)} · ${
                (inspectTarget.resources_absent ? translateMessage(locale, "EphemeralSandboxesPanel.absence_confirmed_c916d1") : translateMessage(locale, "EphemeralSandboxesPanel.absence_unconfirmed_798a5d"))
              }`
            : undefined
        }
        dataTestId="ephemeral-sandbox-inspection-drawer"
        summary={
          inspectTarget
            ? {
                who:
                  translateMessage(locale, "EphemeralSandboxesPanel.actor_not_reported_by_this_v_5371dc"),
                what: `${humanEphemeralWorkflowTitle(inspectTarget.workflow, locale)} (${inspectTarget.profile})`,
                decisionLabel: statusLabel(inspectTarget.display_status, locale),
                decisionTone: statusTone(inspectTarget.display_status),
                reason:
                  inspectTarget.revocation_reason ||
                  inspectTarget.terminal_reason ||
                  (translateMessage(locale, "EphemeralSandboxesPanel.the_service_supplied_no_reas_00806c")),
                timestampIso: new Date(inspectTarget.observed_at * 1000).toISOString(),
                primaryRefId: inspectTarget.operation_id,
              }
            : { who: "", what: "", decisionLabel: "", decisionTone: "neutral", reason: "" }
        }
        techEntries={
          inspectTarget
            ? [
                {
                  label: translateMessage(locale, "EphemeralSandboxesPanel.operation_id_bb2253"),
                  value: inspectTarget.operation_id,
                },
                {
                  label: translateMessage(locale, "EphemeralSandboxesPanel.mission_id_e72ea4"),
                  value: inspectTarget.mission_id,
                },
                ...(inspectTarget.data_workspace_id
                  ? [
                      {
                        label: translateMessage(locale, "EphemeralSandboxesPanel.data_workspace_id_007cde"),
                        value: inspectTarget.data_workspace_slug
                          ? `${inspectTarget.data_workspace_slug} (${inspectTarget.data_workspace_id})`
                          : inspectTarget.data_workspace_id,
                      },
                    ]
                  : []),
                {
                  label: translateMessage(locale, "EphemeralSandboxesPanel.raw_state_7e9094"),
                  value: inspectTarget.raw_state,
                },
                {
                  label: translateMessage(locale, "EphemeralSandboxesPanel.cluster_namespace_0c81cb"),
                  value: `${inspectTarget.isolation.cluster_id} / ${inspectTarget.isolation.namespace}`,
                },
                {
                  label: translateMessage(locale, "EphemeralSandboxesPanel.runtimeclass_ebe3ef"),
                  value: inspectTarget.isolation.runtime_class ?? (translateMessage(locale, "EphemeralSandboxesPanel.unspecified_c7fbec")),
                },
                {
                  label: translateMessage(locale, "EphemeralSandboxesPanel.cleanup_confirmed_d730dd"),
                  value: translateMessage(locale, inspectTarget.cleanup_confirmed ? "common.boolTrue" : "common.boolFalse"),
                },
                {
                  label: translateMessage(locale, "EphemeralSandboxesPanel.resources_absent_f012fb"),
                  value: translateMessage(locale, inspectTarget.resources_absent ? "common.boolTrue" : "common.boolFalse"),
                },
                ...(inspectTarget.pod_uid
                  ? [{ label: translateMessage(locale, "EphemeralSandboxesPanel.pod_uid_691e74"), value: inspectTarget.pod_uid }]
                  : []),
                ...(inspectTarget.previous_pod_uid
                  ? [
                      {
                        label: translateMessage(locale, "EphemeralSandboxesPanel.previous_pod_uid_866c75"),
                        value: inspectTarget.previous_pod_uid,
                      },
                    ]
                  : []),
                ...(inspectTarget.approval_checkpoint
                  ? [
                      {
                        label: translateMessage(locale, "EphemeralSandboxesPanel.checkpoint_sha_256_ed03a7"),
                        value: inspectTarget.approval_checkpoint.checkpoint_sha256,
                      },
                      {
                        label: translateMessage(locale, "EphemeralSandboxesPanel.approval_digest_f2ac0f"),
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
                {translateMessage(locale, "EphemeralSandboxesPanel.namespace_722a11")}
              </dt>
              <dd className="mt-1 font-mono font-semibold text-[var(--ovpt-text-primary)] break-all">
                {inspectTarget.isolation.namespace}
              </dd>
            </div>
            <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
              <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                {translateMessage(locale, "EphemeralSandboxesPanel.execution_cluster_f91853")}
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
