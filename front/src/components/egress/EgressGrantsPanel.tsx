import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, Eye, Globe, Plus, RefreshCw, Search, ShieldOff, Trash2 } from "lucide-react";
import type { EgressGrantItemV1, EgressGrantStatus } from "../../egress-model.ts";
import {
  formatCount,
  formatRevision,
  humanEgressOwnerLabel,
  humanEgressStatus,
} from "../../human-display.ts";
import { formatEgressScopeLabel, normalizeGrantStatusForTab } from "./egress-ui-helpers.ts";
import { useI18n } from "../../i18n/index.tsx";
import { Card } from "../../ui/Card.tsx";
import { Badge, type BadgeTone } from "../../ui/Badge.tsx";
import { Button } from "../../ui/Button.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { RelativeTime } from "../../ui/RelativeTime.tsx";
import { cn } from "../../ui/cn.ts";

function grantTone(status: EgressGrantStatus): BadgeTone {
  if (status === "active") return "emerald";
  if (status === "revoke_requested") return "amber";
  if (status === "revoked") return "rose";
  if (status === "pending") return "indigo";
  return "neutral";
}

function RevocationProgression({ status }: { status: EgressGrantStatus }) {
  const { t, locale } = useI18n();
  const stage = status === "revoked" ? 3 : status === "revoke_requested" ? 2 : 1;

  return (
    <ol
      className="flex flex-wrap items-center gap-1.5 text-[11px]"
      aria-label={t("egress.EgressGrantsPanel.revocation_progress_25b638")}
      data-testid="egress-revocation-stepper"
    >
      {[
        { step: 1, label: t("egressRevokeStepActive") },
        { step: 2, label: t("egressRevokeStepEnforcing") },
        { step: 3, label: t("egressRevokeStepRevoked") },
      ].map((item, idx) => {
        const done = stage > item.step;
        const current = stage === item.step;
        const srState = done
          ? t("egress.EgressGrantsPanel.completed_step_c32c3a")
          : current
            ? t("egress.EgressGrantsPanel.current_step_494514")
            : t("egress.EgressGrantsPanel.upcoming_step_5512b8");
        return (
          <li
            key={item.step}
            aria-current={current ? "step" : undefined}
            className="inline-flex items-center gap-1.5"
          >
            {idx > 0 ? <span className="text-[var(--ink-secondary)]" aria-hidden="true">→</span> : null}
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium",
                current && item.step === 2
                  ? "border-[var(--amber-border)] bg-[var(--amber-bg)] text-[var(--amber-ink)]"
                  : current && item.step === 3
                    ? "border-[var(--rose-border)] bg-[var(--rose-bg)] text-[var(--rose-ink)]"
                    : current
                      ? "border-[var(--emerald-border)] bg-[var(--emerald-bg)] text-[var(--emerald-ink)]"
                      : done
                        ? "border-[var(--border)] bg-[var(--bg-subtle)] text-[var(--ink-secondary)]"
                        : "border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]",
              )}
            >
              {done ? <CheckCircle2 className="h-3 w-3" aria-hidden="true" /> : null}
              <span>{item.label}</span>
              <span className="sr-only">{srState}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function readGrantStatusFromUrl(mode: "grants" | "revocations"): "all" | EgressGrantStatus {
  if (typeof window === "undefined" || window.location.protocol === "about:") return "all";
  const raw = new URLSearchParams(window.location.search).get("status");
  if (!raw) return "all";
  const allowed: readonly string[] =
    mode === "revocations"
      ? ["active", "revoke_requested", "revoked"]
      : ["active", "pending", "expired", "revoke_requested", "revoked"];
  return allowed.includes(raw) ? (raw as EgressGrantStatus) : "all";
}

function writeGrantStatusToUrl(status: "all" | EgressGrantStatus): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (status !== "all") params.set("status", status);
    else params.delete("status");
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  } catch {
    // Ignore in opaque-origin harnesses
  }
}

const GRANTS_SERVER_PAGE_LIMIT = 100;

/** Views 4 & 5: Temporary bounded grants (`mode="grants"`) and Revocations (`mode="revocations"`). */
export function EgressGrantsPanel({
  mode,
  grants,
  canApprove,
  canRevoke,
  statusFilter: controlledStatusFilter,
  onStatusFilterChange,
  serverLimit = GRANTS_SERVER_PAGE_LIMIT,
  loadedAt = null,
  refreshing = false,
  onRefresh,
  onOpenWizard,
  onRevokeGrant,
  onRevokeParentPolicy,
  onInspectGrant,
}: {
  mode: "grants" | "revocations";
  grants: EgressGrantItemV1[];
  canApprove: boolean;
  canRevoke: boolean;
  statusFilter?: "all" | EgressGrantStatus;
  onStatusFilterChange?: (next: "all" | EgressGrantStatus) => void;
  serverLimit?: number;
  loadedAt?: string | null;
  refreshing?: boolean;
  onRefresh?: () => void;
  onOpenWizard: () => void;
  onRevokeGrant: (grant: EgressGrantItemV1) => void;
  onRevokeParentPolicy?: (grant: EgressGrantItemV1) => void;
  onInspectGrant: (grant: EgressGrantItemV1) => void;
}) {
  const { t, locale } = useI18n();
  const [searchQuery, setSearchQuery] = useState("");
  const [uncontrolledStatus, setUncontrolledStatus] = useState<"all" | EgressGrantStatus>(() =>
    readGrantStatusFromUrl(mode),
  );
  // AUI-4387: Always normalize incompatible statuses (`pending`/`expired`) to `all` in `revocations`.
  const statusFilter = normalizeGrantStatusForTab(mode, controlledStatusFilter ?? uncontrolledStatus);
  const setStatusFilter = (next: "all" | EgressGrantStatus) => {
    const normalized = normalizeGrantStatusForTab(mode, next);
    if (onStatusFilterChange) onStatusFilterChange(normalized);
    else setUncontrolledStatus(normalized);
  };

  useEffect(() => {
    if (!onStatusFilterChange) {
      writeGrantStatusToUrl(uncontrolledStatus);
    }
  }, [onStatusFilterChange, uncontrolledStatus]);

  const baseGrants = useMemo(
    () =>
      mode === "revocations"
        ? grants.filter(
            (g) => g.status === "active" || g.status === "revoke_requested" || g.status === "revoked",
          )
        : grants,
    [grants, mode],
  );

  const visibleGrants = useMemo(() => {
    const byStatus =
      statusFilter === "all" ? baseGrants : baseGrants.filter((g) => g.status === statusFilter);
    const q = searchQuery.trim().toLowerCase();
    if (!q) return byStatus;
    return byStatus.filter(
      (g) =>
        g.grant_id.toLowerCase().includes(q) ||
        g.session_label.toLowerCase().includes(q) ||
        g.approver_display_name.toLowerCase().includes(q) ||
        g.destinations.some((d) => d.host.toLowerCase().includes(q)),
    );
  }, [baseGrants, searchQuery, statusFilter]);

  const filterChoices: readonly ("all" | EgressGrantStatus)[] =
    mode === "revocations"
      ? ["all", "active", "revoke_requested", "revoked"]
      : ["all", "active", "pending", "expired", "revoke_requested", "revoked"];

  const mayBeTruncated = grants.length >= serverLimit;
  const hasSearchQuery = searchQuery.trim().length > 0;
  const isFilteredEmpty = (statusFilter !== "all" || hasSearchQuery) && visibleGrants.length === 0;
  const hasOtherModeGrantsOnly =
    mode === "revocations" && statusFilter === "all" && baseGrants.length === 0 && grants.length > 0;

  const revocationsGeneralEmptyTitle =
    t("egress.EgressGrantsPanel.no_active_revoking_or_revoke_e9ef4f");

  const grantsEmptyDescription = canApprove
    ? t("egress.EgressGrantsPanel.no_temporary_authorizations_1db90b")
    : t("egress.EgressGrantsPanel.this_list_reflects_the_lates_976fdb", { v0: t("readOnlyApproval") });

  const revocationsEmptyDescription =
    t("egress.EgressGrantsPanel.no_active_revocable_authoriz_5902c3");

  return (
    <div
      className="space-y-4 scroll-mt-20 sm:scroll-mt-24"
      data-testid={mode === "grants" ? "egress-grants-panel" : "egress-revocations-panel"}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label={t("status")}
        >
          {filterChoices.map((st) => (
            <button
              key={st}
              type="button"
              data-testid={`egress-${mode}-filter-${st}`}
              aria-pressed={statusFilter === st}
              onClick={() => setStatusFilter(st)}
              className={cn(
                "min-h-[44px] rounded-lg border px-3 py-2 text-xs font-medium transition-colors cursor-pointer",
                statusFilter === st
                  ? "border-transparent bg-[var(--primary)] text-[var(--primary-ink)]"
                  : "border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
              )}
            >
              {st === "all" ? t("allCategories") : humanEgressStatus(st, locale)}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ovpt-text-secondary)]"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("m321.bridge.searchGrantsPlaceholder")}
              data-testid="m321-egress-grants-search"
              className="min-h-[44px] w-56 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] pl-8 pr-3 text-xs text-[var(--ovpt-text-primary)]"
            />
          </div>
          {mode === "grants" && !canApprove ? (
            <div
              data-testid="egress-grants-readonly-notice"
              className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2 text-xs text-[var(--ovpt-text-secondary)]"
            >
              {t("readOnlyApproval")}
            </div>
          ) : null}
          {mode === "grants" && canApprove ? (
            <Button
              variant="primary"
              size="sm"
              data-testid="egress-grants-create-btn"
              onClick={onOpenWizard}
            >
              <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t("egressNewTempGrantBtn")}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {/* AUI-4712 / AUI-4758: Explicit point-in-time snapshot freshness & manual refresh control */}
      {loadedAt || onRefresh ? (
        <div
          data-testid={`egress-${mode}-snapshot-bar`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] px-3.5 py-2 text-xs text-[var(--ink-secondary)]"
        >
          <span data-testid={`egress-${mode}-loaded-at`}>
            {t("egress.EgressGrantsPanel.point_in_time_snapshot_manua_bb0508")}
            {loadedAt ? (
              <>
                {" "}
                · {t("egress.EgressGrantsPanel.last_read_b954d0")}
                <RelativeTime iso={loadedAt} />
              </>
            ) : null}
          </span>
          {onRefresh ? (
            <Button
              variant="secondary"
              size="sm"
              loading={refreshing}
              data-testid={`egress-${mode}-refresh-btn`}
              onClick={onRefresh}
            >
              <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t("refresh")}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      {mayBeTruncated ? (
        <div
          role="status"
          data-testid="egress-grants-limit-notice"
          className="flex items-start gap-2 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)]"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            {t("egress.EgressGrantsPanel.list_capped_at_the_first_ent_276d3d", { v0: serverLimit })}
          </span>
        </div>
      ) : null}

      {visibleGrants.length === 0 ? (
        isFilteredEmpty ? (
          <EmptyState data-testid="egress-grants-empty-no-grants-matching-status"
            className="[&_p]:text-balance"
            icon={mode === "grants" ? <Clock className="h-6 w-6" /> : <ShieldOff className="h-6 w-6" />}
            title={
              hasSearchQuery
                ? t("egress.EgressGrantsPanel.no_grants_matching_search", { v0: searchQuery.trim() })
                : t("egress.EgressGrantsPanel.no_grants_matching_status_493923", { v0: humanEgressStatus(statusFilter, locale) })
            }
            description={
              baseGrants.length > 0
                ? t("EgressGrantsPanel.otherStatusesExist", {
                    v0: formatCount(baseGrants.length, locale, {
                      fr: ["entrée chargée existe", "entrées chargées existent"],
                      en: ["loaded entry exists", "loaded entries exist"],
                    }),
                    v1: serverLimit,
                  })
                : t("EgressGrantsPanel.noMatchingStatus", {
                    v0: humanEgressStatus(statusFilter, locale),
                    v1: serverLimit,
                  })
            }
            action={
              <Button
                variant="secondary"
                size="sm"
                data-testid="egress-grants-reset-filter-btn"
                onClick={() => {
                  if (hasSearchQuery) setSearchQuery("");
                  else setStatusFilter("all");
                }}
              >
                <span>
                  {hasSearchQuery
                    ? t("egress.EgressGrantsPanel.clear_search_filter")
                    : t("egress.EgressGrantsPanel.clear_status_filter_64e5ce")}
                </span>
              </Button>
            }
          />
        ) : hasOtherModeGrantsOnly ? (
          <EmptyState data-testid="egress-grants-empty"
            className="[&_p]:text-balance"
            icon={<ShieldOff className="h-6 w-6" />}
            title={revocationsGeneralEmptyTitle}
            description={
              t("EgressGrantsPanel.otherGrantsInTab", {
                v0: formatCount(grants.length, locale, {
                  fr: ["autre autorisation existe", "autres autorisations existent"],
                  en: ["other grant exists", "other grants exist"],
                }),
              })
            }
          />
        ) : (
          <EmptyState data-testid="egress-grants-empty-title-empty"
            className="[&_p]:text-balance"
            icon={mode === "grants" ? <Clock className="h-6 w-6" /> : <ShieldOff className="h-6 w-6" />}
            title={mode === "grants" ? t("egressGrantsEmptyTitle") : revocationsGeneralEmptyTitle}
            description={mode === "grants" ? grantsEmptyDescription : revocationsEmptyDescription}
            action={
              onRefresh ? (
                <Button
                  variant="secondary"
                  size="sm"
                  loading={refreshing}
                  data-testid={`egress-${mode}-empty-refresh-btn`}
                  onClick={onRefresh}
                >
                  <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("egress.EgressGrantsPanel.refresh_list_d9e7d7")}</span>
                </Button>
              ) : undefined
            }
          />
        )
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {visibleGrants.map((grant) => {
            const canUnitaryRevoke =
              canRevoke &&
              grant.can_revoke &&
              grant.status === "active" &&
              grant.source_kind === "policy_scope";
            const tempGrantUnitaryUnavailable =
              canRevoke &&
              grant.status === "active" &&
              grant.source_kind === "temporary_grant";

            return (
              <Card
                key={grant.grant_id}
                data-testid={mode === "grants" ? "egress-grant-card" : "egress-revocation-card"}
                className="p-5 space-y-3"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-[var(--ink)] break-words">
                        {formatEgressScopeLabel(grant.session_label, locale)}
                      </h3>
                      <Badge
                        data-testid="egress-grant-status-badge"
                        tone={grantTone(grant.status)}
                        dot
                        pulse={grant.status === "revoke_requested"}
                      >
                        {humanEgressStatus(grant.status, locale)}
                      </Badge>
                      <Badge data-testid={`egress-grants-badge-temporary-grant-item-${grant.grant_id}`} tone="neutral">
                        {grant.source_kind === "temporary_grant"
                          ? t("egress.EgressGrantsPanel.temporary_grant_98a6d3")
                          : t("egress.EgressGrantsPanel.bounded_policy_ad48a1")}
                      </Badge>
                    </div>

                    <div className="text-xs text-[var(--ink-secondary)]">
                      {t("egressApproverLabel")}:{" "}
                      <span className="font-medium text-[var(--ink)]">
                        {humanEgressOwnerLabel(grant.approver_display_name, locale)}
                      </span>
                      {grant.revision ? <> · {formatRevision(grant.revision, locale)}</> : null} ·{" "}
                      {t("egressIssuedLabel")}: <RelativeTime iso={grant.issued_at} />
                      {grant.expires_at ? (
                        <>
                          {" "}
                          · {t("expiresAt")}: <RelativeTime iso={grant.expires_at} />
                        </>
                      ) : null}
                      {grant.revoked_at ? (
                        <>
                          {" "}
                          · {t("egressRevokedAtLabel")}: <RelativeTime iso={grant.revoked_at} />
                        </>
                      ) : null}
                    </div>

                    {tempGrantUnitaryUnavailable ? (
                      <p
                        data-testid="egress-temp-grant-no-unitary-revoke"
                        className="text-xs text-[var(--ink-secondary)]"
                      >
                        {t("egress.EgressGrantsPanel.unitary_revocation_is_not_ex_a22908")}
                      </p>
                    ) : null}

                    {mode === "revocations" ? <RevocationProgression status={grant.status} /> : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="egress-grant-inspect-btn"
                      onClick={() => onInspectGrant(grant)}
                    >
                      <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t("inspect")}</span>
                    </Button>

                    {canUnitaryRevoke ? (
                      <Button
                        variant="danger"
                        size="sm"
                        data-testid="egress-live-revoke-btn"
                        onClick={() => onRevokeGrant(grant)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("egressRevokeNowBtn")}</span>
                      </Button>
                    ) : tempGrantUnitaryUnavailable && onRevokeParentPolicy ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        data-testid="m321-egress-revoke-parent-btn"
                        onClick={() => onRevokeParentPolicy(grant)}
                      >
                        <ShieldOff className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("m321.bridge.revokeParentPolicy")}</span>
                      </Button>
                    ) : null}
                  </div>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {grant.destinations.map((dest, idx) => (
                    <span
                      key={`${dest.host}:${dest.port}:${idx}`}
                      data-testid="egress-grant-dest-pill"
                      className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--ink)]"
                    >
                      <Globe className="h-3.5 w-3.5 shrink-0 text-[var(--emerald-solid)]" aria-hidden="true" />
                      <span className="min-w-0 break-all">{dest.host}</span>
                      <span className="shrink-0 text-[var(--ink-secondary)] tabular-nums">
                        :{dest.port} ({dest.protocol.toUpperCase()})
                      </span>
                    </span>
                  ))}
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
