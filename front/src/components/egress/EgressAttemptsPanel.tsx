import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Eye,
  FileText,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import type {
  EgressAttemptItemV1,
  EgressAttemptOutcome,
  EgressConnectionStatus,
} from "../../egress-model.ts";
import {
  formatBytesShort,
  formatCount,
  humanEgressConnectionStatus,
  humanEgressOutcome,
  humanEgressReason,
  humanGuardScopeLabel,
} from "../../human-display.ts";
import { formatEgressScopeLabel } from "./egress-ui-helpers.ts";
import { useI18n } from "../../i18n/index.tsx";
import { Card } from "../../ui/Card.tsx";
import { Badge, type BadgeTone } from "../../ui/Badge.tsx";
import { Button } from "../../ui/Button.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { RelativeTime } from "../../ui/RelativeTime.tsx";
import { cn } from "../../ui/cn.ts";

function outcomeTone(outcome: EgressAttemptOutcome): BadgeTone {
  if (outcome === "allow") return "emerald";
  if (outcome === "review") return "amber";
  if (outcome === "direct_drop") return "indigo";
  return "rose";
}

function connectionTone(status: EgressConnectionStatus): BadgeTone {
  if (status === "connected") return "emerald";
  if (status === "closed") return "neutral";
  if (status === "failed") return "rose";
  return "neutral";
}

function isSsrfOrFatalBlock(attempt: EgressAttemptItemV1): boolean {
  return (
    attempt.kind === "direct_drop" ||
    attempt.reason === "ssrf_blocked" ||
    attempt.reason === "kill_switch_revoked" ||
    attempt.reason === "binding_mismatch"
  );
}

function normalizeSearchText(text: string): string {
  return text.normalize("NFC").toLowerCase();
}

function readAttemptsUrlParams(mode: "pending" | "journal" | "denied"): {
  q: string;
  outcome: "all" | EgressAttemptOutcome;
  conn: "all" | EgressConnectionStatus;
} {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return { q: "", outcome: "all", conn: "all" };
  }
  const params = new URLSearchParams(window.location.search);
  const qKey = mode === "journal" ? "aq" : mode === "pending" ? "pq" : "dq";
  const q = params.get(qKey) ?? "";
  if (mode !== "journal") return { q, outcome: "all", conn: "all" };
  const rawOut = params.get("outcome");
  const outcome: "all" | EgressAttemptOutcome =
    rawOut === "allow" || rawOut === "deny" || rawOut === "review" || rawOut === "direct_drop"
      ? rawOut
      : "all";
  const rawConn = params.get("conn");
  const conn: "all" | EgressConnectionStatus =
    rawConn === "connected" || rawConn === "closed" || rawConn === "failed" || rawConn === "not_observed"
      ? rawConn
      : "all";
  return { q, outcome, conn };
}

function writeAttemptsUrlParams(
  mode: "pending" | "journal" | "denied",
  q: string,
  outcome: "all" | EgressAttemptOutcome,
  conn: "all" | EgressConnectionStatus,
): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    const qKey = mode === "journal" ? "aq" : mode === "pending" ? "pq" : "dq";
    if (q.trim()) params.set(qKey, q.trim());
    else params.delete(qKey);
    if (mode === "journal") {
      if (outcome !== "all") params.set("outcome", outcome);
      else params.delete("outcome");
      if (conn !== "all") params.set("conn", conn);
      else params.delete("conn");
    }
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

/**
 * Views 3, 6, 7:
 * - `mode="pending"`: actionable review queue with 1-click Approve (prefills wizard) or Keep Denied.
 * - `mode="journal"`: searchable/filterable correlated table separating decision, permit, and observed connection + pagination.
 * - `mode="denied"`: focused denied attempts & direct drops with human-readable reasons.
 */
export function EgressAttemptsPanel({
  mode,
  attempts,
  hasMore,
  loadingMore,
  canApprove,
  dismissedPendingIds,
  busyAttemptIds,
  attemptErrors,
  search: controlledSearch,
  onSearchChange,
  outcomeFilter: controlledOutcomeFilter,
  onOutcomeFilterChange,
  connFilter: controlledConnFilter,
  onConnFilterChange,
  onLoadMore,
  onApproveAttempt,
  onKeepDenied,
  onInspectAttempt,
}: {
  mode: "pending" | "journal" | "denied";
  attempts: EgressAttemptItemV1[];
  hasMore: boolean;
  loadingMore: boolean;
  canApprove: boolean;
  dismissedPendingIds: ReadonlySet<string>;
  busyAttemptIds?: ReadonlySet<string>;
  attemptErrors?: Record<string, string>;
  search?: string;
  onSearchChange?: (next: string) => void;
  outcomeFilter?: "all" | EgressAttemptOutcome;
  onOutcomeFilterChange?: (next: "all" | EgressAttemptOutcome) => void;
  connFilter?: "all" | EgressConnectionStatus;
  onConnFilterChange?: (next: "all" | EgressConnectionStatus) => void;
  onLoadMore: () => void;
  onApproveAttempt: (attempt: EgressAttemptItemV1) => void;
  onKeepDenied: (attempt: EgressAttemptItemV1) => void;
  onInspectAttempt: (attempt: EgressAttemptItemV1) => void;
}) {
  const { t, locale } = useI18n();
  const initialUrl = useMemo(() => readAttemptsUrlParams(mode), [mode]);
  const [uncontrolledSearch, setUncontrolledSearch] = useState(initialUrl.q);
  const [uncontrolledOutcome, setUncontrolledOutcome] = useState<"all" | EgressAttemptOutcome>(initialUrl.outcome);
  const [uncontrolledConn, setUncontrolledConn] = useState<"all" | EgressConnectionStatus>(initialUrl.conn);

  const search = controlledSearch ?? uncontrolledSearch;
  const setSearch = onSearchChange ?? setUncontrolledSearch;
  const outcomeFilter = controlledOutcomeFilter ?? uncontrolledOutcome;
  const setOutcomeFilter = onOutcomeFilterChange ?? setUncontrolledOutcome;
  const connFilter = controlledConnFilter ?? uncontrolledConn;
  const setConnFilter = onConnFilterChange ?? setUncontrolledConn;

  useEffect(() => {
    if (!onSearchChange && !onOutcomeFilterChange && !onConnFilterChange) {
      writeAttemptsUrlParams(mode, uncontrolledSearch, uncontrolledOutcome, uncontrolledConn);
    }
  }, [
    mode,
    onConnFilterChange,
    onOutcomeFilterChange,
    onSearchChange,
    uncontrolledConn,
    uncontrolledOutcome,
    uncontrolledSearch,
  ]);

  const modeItems = useMemo(
    () =>
      attempts.filter((item) => {
        if (mode === "pending") {
          return item.outcome === "review" && !dismissedPendingIds.has(item.attempt_id);
        }
        if (mode === "denied") {
          return item.outcome === "deny" || item.outcome === "direct_drop";
        }
        return true;
      }),
    [attempts, dismissedPendingIds, mode],
  );

  const filtered = useMemo(() => {
    const q = normalizeSearchText(search.trim());
    return modeItems.filter((item) => {
      if (mode === "journal") {
        if (outcomeFilter !== "all" && item.outcome !== outcomeFilter) return false;
        if (connFilter !== "all" && item.connection_status !== connFilter) return false;
      }
      if (!q) return true;
      const reasonText = humanEgressReason(item.reason, locale);
      const outcomeLabel = humanEgressOutcome(item.outcome, locale);
      const scopeLabel = humanGuardScopeLabel(item.session_label, locale);
      const formattedScopeLabel = formatEgressScopeLabel(item.session_label, locale);
      const connLabel = humanEgressConnectionStatus(item.connection_status, locale);
      const directLabel =
        item.kind === "direct_drop"
          ? locale === "fr"
            ? "Sortie directe non médiée"
            : "Direct unmediated attempt"
          : "";
      const permitLabel =
        item.kind === "direct_drop"
          ? t("observed")
          : item.grant_id
            ? locale === "fr"
              ? "Avec permis"
              : "Permit bound"
            : locale === "fr"
              ? "Sans permis"
              : "No permit";
      const haystack = normalizeSearchText(
        `${item.destination} ${item.host} ${item.protocol} ${item.session_label} ${scopeLabel} ${formattedScopeLabel} ${reasonText} ${item.outcome} ${outcomeLabel} ${item.connection_status} ${connLabel} ${directLabel} ${permitLabel}`,
      );
      return haystack.includes(q);
    });
  }, [connFilter, locale, mode, modeItems, outcomeFilter, search, t]);

  const hasActiveFilters =
    search.trim().length > 0 || (mode === "journal" && (outcomeFilter !== "all" || connFilter !== "all"));

  const resetFilters = () => {
    setSearch("");
    if (mode === "journal") {
      setOutcomeFilter("all");
      setConnFilter("all");
    }
  };

  const renderEmptyState = () => {
    if (hasActiveFilters) {
      return (
        <EmptyState
          className="[&_p]:text-balance"
          icon={<Search className="h-6 w-6" />}
          title={
            locale === "fr"
              ? "Aucun résultat pour les filtres actifs"
              : "No results match the active filters"
          }
          description={
            locale === "fr"
              ? `Recherche appliquée aux ${formatCount(modeItems.length, "fr", { fr: ["entrée chargée", "entrées chargées"], en: ["loaded entry", "loaded entries"] })}${hasMore ? " (des entrées plus anciennes restent disponibles sur le serveur)" : ""}.`
              : `Filtered across ${formatCount(modeItems.length, "en", { fr: ["entrée", "entrées"], en: ["loaded entry", "loaded entries"] })}${hasMore ? " (older server pages remain available)" : ""}.`
          }
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                data-testid="egress-attempts-reset-filters-btn"
                onClick={resetFilters}
              >
                {locale === "fr" ? "Réinitialiser les filtres" : "Reset filters"}
              </Button>
              {hasMore ? (
                <Button
                  variant="ghost"
                  size="sm"
                  loading={loadingMore}
                  data-testid={`egress-${mode}-empty-load-more-btn`}
                  onClick={onLoadMore}
                >
                  {t("egressLoadMore")}
                </Button>
              ) : null}
            </div>
          }
        />
      );
    }

    if (hasMore) {
      return (
        <EmptyState
          className="[&_p]:text-balance"
          icon={<AlertTriangle className="h-6 w-6 text-[var(--amber-solid)]" />}
          title={
            locale === "fr"
              ? "Aucune correspondance sur la page chargée"
              : "No matching entries on the loaded page"
          }
          description={
            locale === "fr"
              ? `${formatCount(attempts.length, "fr", { fr: ["tentative chargée", "tentatives chargées"], en: ["attempt loaded", "attempts loaded"] })} sans élément pour cette vue ; d’autres pages plus anciennes sont disponibles sur le contrôle.`
              : `${formatCount(attempts.length, "en", { fr: ["tentative", "tentatives"], en: ["loaded attempt", "loaded attempts"] })} with no entries for this view; older server pages remain available.`
          }
          action={
            <Button
              variant="secondary"
              size="sm"
              loading={loadingMore}
              data-testid={`egress-${mode}-partial-load-more-btn`}
              onClick={onLoadMore}
            >
              {t("egressLoadMore")}
            </Button>
          }
        />
      );
    }

    if (mode === "pending") {
      return (
        <EmptyState
          className="[&_p]:text-balance"
          icon={<CheckCircle2 className="h-6 w-6 text-[var(--emerald-solid)]" />}
          title={t("egressPendingEmptyTitle")}
          description={t("egressPendingEmptyDesc")}
        />
      );
    }

    return (
      <EmptyState
        className="[&_p]:text-balance"
        icon={
          mode === "denied" ? (
            <ShieldAlert className="h-6 w-6 text-[var(--emerald-solid)]" />
          ) : (
            <FileText className="h-6 w-6" aria-hidden="true" />
          )
        }
        title={mode === "denied" ? t("egressDeniedEmptyTitle") : t("egressAttemptsEmptyTitle")}
        description={mode === "denied" ? t("egressDeniedEmptyDesc") : t("egressAttemptsEmptyDesc")}
      />
    );
  };

  const searchInputId = `egress-${mode}-search-input`;
  const searchFieldLabel =
    mode === "pending"
      ? locale === "fr"
        ? "Filtrer les demandes chargées"
        : "Filter loaded requests"
      : mode === "denied"
        ? locale === "fr"
          ? "Filtrer les refus chargés"
          : "Filter loaded denials"
        : locale === "fr"
          ? "Filtrer les tentatives chargées"
          : "Filter loaded attempts";
  const searchFieldPlaceholder =
    mode === "pending"
      ? locale === "fr"
        ? "Domaine, portée ou motif (ex. api.github.com)…"
        : "Host, scope, or reason (e.g. api.github.com)…"
      : mode === "denied"
        ? locale === "fr"
          ? "Domaine, portée ou motif (ex. ssrf, api.github.com)…"
          : "Host, scope, or reason (e.g. ssrf, api.github.com)…"
        : locale === "fr"
          ? "Domaine, portée, motif ou décision (ex. api.github.com)…"
          : "Host, scope, reason, or decision (e.g. api.github.com)…";

  if (mode === "pending") {
    return (
      <div className="space-y-4 scroll-mt-20 sm:scroll-mt-24" data-testid="egress-pending-panel">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="w-full sm:w-96 space-y-1">
            <label
              htmlFor={searchInputId}
              className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]"
            >
              {searchFieldLabel}
            </label>
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--ovpt-text-secondary)]"
                aria-hidden="true"
              />
              <input
                id={searchInputId}
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                data-testid="egress-pending-search"
                placeholder={searchFieldPlaceholder}
                aria-label={searchFieldLabel}
                className="min-h-[44px] w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] pl-9 pr-3 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)]"
              />
            </div>
          </div>
          {!canApprove ? (
            <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-2 text-xs text-[var(--ovpt-text-secondary)]">
              {t("readOnlyApproval")}
            </div>
          ) : null}
        </div>

        {filtered.length === 0 ? (
          renderEmptyState()
        ) : (
          <div className="grid grid-cols-1 gap-3">
            {filtered.map((item) => {
              const rowBusy = Boolean(busyAttemptIds?.has(item.attempt_id));
              const rowError = attemptErrors?.[item.attempt_id] ?? null;
              return (
                <Card key={item.attempt_id} data-testid="egress-pending-card" className="p-5 space-y-3">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone="amber" dot>
                          {humanEgressOutcome(item.outcome, locale)}
                        </Badge>
                        <span className="text-sm font-semibold text-[var(--ovpt-text-primary)] break-all">
                          {item.destination}
                        </span>
                        <Badge tone="neutral">{item.protocol.toUpperCase()}</Badge>
                      </div>
                      <p className="text-xs text-[var(--ovpt-text-secondary)]">
                        {humanEgressReason(item.reason, locale)}
                      </p>
                      <p className="text-xs text-[var(--ovpt-text-secondary)]">
                        {formatEgressScopeLabel(item.session_label, locale)} · <RelativeTime iso={item.observed_at} />
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="egress-pending-inspect-btn"
                        onClick={() => onInspectAttempt(item)}
                      >
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t("inspect")}</span>
                      </Button>
                      {canApprove && item.can_approve && !isSsrfOrFatalBlock(item) ? (
                        <>
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={rowBusy}
                            disabled={rowBusy}
                            data-testid="egress-pending-keep-denied-btn"
                            onClick={() => onKeepDenied(item)}
                          >
                            <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{t("egressKeepDeniedBtn")}</span>
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={rowBusy}
                            data-testid="egress-pending-approve-btn"
                            onClick={() => onApproveAttempt(item)}
                          >
                            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{t("egressApproveTempBtn")}</span>
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </div>
                  {rowBusy ? (
                    <p
                      role="status"
                      aria-live="polite"
                      data-testid="egress-pending-row-busy"
                      className="rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-1.5 text-xs text-[var(--ovpt-text-secondary)]"
                    >
                      {locale === "fr"
                        ? "Enregistrement durable du maintien du refus en cours…"
                        : "Recording durable keep-denied decision…"}
                    </p>
                  ) : null}
                  {rowError ? (
                    <p
                      role="alert"
                      data-testid="egress-pending-row-error"
                      className="rounded-lg border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3 py-1.5 text-xs text-[var(--rose-ink)]"
                    >
                      {rowError}
                    </p>
                  ) : null}
                </Card>
              );
            })}
          </div>
        )}

        {hasMore && filtered.length > 0 ? (
          <div className="flex justify-center">
            <Button
              variant="secondary"
              size="sm"
              loading={loadingMore}
              data-testid="egress-pending-load-more-btn"
              onClick={onLoadMore}
            >
              {t("egressLoadMore")}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="space-y-4 scroll-mt-20 sm:scroll-mt-24"
      data-testid={mode === "journal" ? "egress-attempts-panel" : "egress-denied-panel"}
    >
      {/* Search & Filter Toolbar (AUI-4756 / AUI-4757: persistent label + unified 44px minimum touch target height) */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="w-full sm:w-96 space-y-1">
          <label
            htmlFor={searchInputId}
            className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]"
          >
            {searchFieldLabel}
          </label>
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--ink-muted)]"
              aria-hidden="true"
            />
            <input
              id={searchInputId}
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              data-testid={`egress-${mode}-search`}
              placeholder={searchFieldPlaceholder}
              aria-label={searchFieldLabel}
              className="min-h-[44px] w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] pl-9 pr-3 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)]"
            />
          </div>
        </div>

        {mode === "journal" ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("decisionLabel")}>
              {(["all", "allow", "deny", "review", "direct_drop"] as const).map((out) => (
                <button
                  key={out}
                  type="button"
                  data-testid={`egress-journal-outcome-${out}`}
                  aria-pressed={outcomeFilter === out}
                  onClick={() => setOutcomeFilter(out)}
                  className={cn(
                    "min-h-[44px] rounded-lg border px-3 py-2 text-xs font-medium transition-colors cursor-pointer",
                    outcomeFilter === out
                      ? "border-transparent bg-[var(--primary)] text-[var(--primary-ink)]"
                      : "border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                  )}
                >
                  {out === "all" ? t("allCategories") : humanEgressOutcome(out, locale)}
                </button>
              ))}
            </div>
            <select
              value={connFilter}
              onChange={(e) => setConnFilter(e.target.value as "all" | EgressConnectionStatus)}
              data-testid="egress-journal-conn-filter"
              aria-label={locale === "fr" ? "Statut de connexion" : "Connection status"}
              className="min-h-[44px] rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 text-xs leading-tight text-[var(--ovpt-text-primary)]"
            >
              <option value="all">{locale === "fr" ? "Toutes connexions" : "All connections"}</option>
              <option value="connected">{humanEgressConnectionStatus("connected", locale)}</option>
              <option value="closed">{humanEgressConnectionStatus("closed", locale)}</option>
              <option value="failed">{humanEgressConnectionStatus("failed", locale)}</option>
              <option value="not_observed">{humanEgressConnectionStatus("not_observed", locale)}</option>
            </select>
          </div>
        ) : null}
      </div>

      {mode === "journal" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-secondary)]">
          <p className="inline-flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-[var(--emerald-solid)] shrink-0" aria-hidden="true" />
            <span>{t("egressConnectionDistinctNote")}</span>
          </p>
          {modeItems.length > 0 ? (
            <span data-testid="egress-journal-scope-count" className="tabular-nums">
              {locale === "fr"
                ? `${filtered.length} sur ${formatCount(modeItems.length, "fr", { fr: ["tentative chargée", "tentatives chargées"], en: ["loaded attempt", "loaded attempts"] })}${hasMore ? " (page partielle)" : ""}`
                : `${filtered.length} of ${formatCount(modeItems.length, "en", { fr: ["tentative chargée", "tentatives chargées"], en: ["loaded attempt", "loaded attempts"] })}${hasMore ? " (partial page)" : ""}`}
            </span>
          ) : null}
        </div>
      ) : null}

      {filtered.length === 0 ? (
        renderEmptyState()
      ) : (
        <Card className="overflow-hidden">
          <div
            className="ag-table-wrap"
            tabIndex={0}
            role="region"
            aria-label={mode === "denied" ? t("egressTabDenied") : t("egressTabAttempts")}
          >
            <table className="ag-table ag-table-stack" data-testid={`egress-${mode}-table`}>
              <thead>
                <tr>
                  <th>{locale === "fr" ? "Destination" : "Destination"}</th>
                  <th>{t("scope")}</th>
                  <th>{t("decisionLabel")}</th>
                  <th>{mode === "denied" ? t("reasonLabel") : locale === "fr" ? "Connexion observée" : "Observed connection"}</th>
                  <th>{t("date")}</th>
                  <th className="text-right">{t("actions")}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((item) => {
                  const directDrops =
                    item.kind === "direct_drop"
                      ? (item.ipv4_no_route ?? 0) + (item.ipv6_no_route ?? 0)
                      : null;
                  return (
                    <tr key={item.attempt_id} data-testid={`egress-${mode}-row`}>
                      <td data-label="Destination" className="font-medium text-[var(--ink)]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="break-all">
                            {item.kind === "direct_drop"
                              ? locale === "fr"
                                ? "Sortie directe non médiée"
                                : "Direct unmediated attempt"
                              : item.destination}
                          </span>
                          <Badge tone="neutral">{item.protocol.toUpperCase()}</Badge>
                        </div>
                        {mode === "journal" ? (
                          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                            {humanEgressReason(item.reason, locale)}
                          </p>
                        ) : null}
                      </td>

                      <td data-label={t("scope")} className="text-xs text-[var(--ink-secondary)]">
                        <div>{formatEgressScopeLabel(item.session_label, locale)}</div>
                        <span className="text-[11px] text-[var(--ink-muted)]">
                          {item.kind === "direct_drop" ? t("observed") : item.grant_id ? (locale === "fr" ? "Avec permis" : "Permit bound") : (locale === "fr" ? "Sans permis" : "No permit")}
                        </span>
                      </td>

                      <td data-label={t("decisionLabel")}>
                        <Badge tone={outcomeTone(item.outcome)} dot>
                          {humanEgressOutcome(item.outcome, locale)}
                        </Badge>
                      </td>

                      <td
                        data-label={
                          mode === "denied"
                            ? t("reasonLabel")
                            : locale === "fr"
                              ? "Connexion observée"
                              : "Observed connection"
                        }
                        className="text-xs text-[var(--ink-secondary)]"
                      >
                        {mode === "denied" ? (
                          <div className="space-y-0.5">
                            <span>{humanEgressReason(item.reason, locale)}</span>
                            {directDrops !== null ? (
                              <p className="text-[11px] text-[var(--ink-muted)] tabular-nums">
                                IPv4: {item.ipv4_no_route ?? 0} · IPv6: {item.ipv6_no_route ?? 0}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <Badge tone={connectionTone(item.connection_status)}>
                              {humanEgressConnectionStatus(item.connection_status, locale)}
                            </Badge>
                            {item.bytes_up !== null && item.bytes_down !== null ? (
                              <p className="text-[11px] text-[var(--ink-muted)] tabular-nums">
                                ↑ {formatBytesShort(item.bytes_up, locale)} · ↓{" "}
                                {formatBytesShort(item.bytes_down, locale)}
                                {item.duration_ms !== null ? ` · ${item.duration_ms} ms` : ""}
                              </p>
                            ) : null}
                          </div>
                        )}
                      </td>

                      <td data-label={t("date")}>
                        <RelativeTime iso={item.observed_at} className="text-xs text-[var(--ink-muted)]" />
                      </td>

                      <td data-label={t("actions")} className="text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          {mode === "denied" &&
                          canApprove &&
                          item.can_approve &&
                          !isSsrfOrFatalBlock(item) ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              data-testid="egress-denied-request-rule-btn"
                              onClick={() => onApproveAttempt(item)}
                            >
                              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{t("egressRequestRuleBtn")}</span>
                            </Button>
                          ) : null}
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid={`egress-${mode}-inspect-btn`}
                            onClick={() => onInspectAttempt(item)}
                          >
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{t("inspect")}</span>
                          </Button>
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

      {hasMore && filtered.length > 0 ? (
        <div className="flex justify-center">
          <Button
            variant="secondary"
            size="sm"
            loading={loadingMore}
            data-testid={`egress-${mode}-load-more-btn`}
            onClick={onLoadMore}
          >
            {t("egressLoadMore")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
