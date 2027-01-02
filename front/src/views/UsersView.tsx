import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ExternalLink, KeyRound, Search, Shield, UserCheck, UserX, Users } from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanApiError, HumanSuperseded } from "../human-api.ts";
import { type HumanContext, validRegistryQuery } from "../human-model.ts";
import type { Membership } from "../admin-model.ts";
import {
  CHOICE_REASON,
  MEMBERSHIP_PROBLEM_TEXT,
  canonical,
  capabilityChoices,
  delegatedContextLost,
  delegationOffers,
  membershipChangeKey,
  membershipDiff,
  membershipDraft,
  membershipProblems,
  toggleCapability,
  type MembershipDraft,
  type MembershipProblem,
} from "../delegation-model.ts";
import { formatCount, humanCapabilityLabel, humanPrincipalAuthBadge, pluralize } from "../human-display.ts";
import { useI18n } from "../i18n/index.tsx";
import { Card } from "../ui/Card.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { NativeDialog } from "../ui/Dialog.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { TableSkeleton } from "../ui/Skeleton.tsx";
import { ToggleSwitch } from "../ui/RadixPrimitives.tsx";
import { TechDetailsButton } from "../ui/TechDetailsDrawer.tsx";
import { useToast } from "../ui/Toast.tsx";
import { cn } from "../ui/cn.ts";
import { pickLocalizedValue, translateMessage } from "../i18n/locales/index.ts";
import { ADMIN_ROLE_PROFILE_PRESETS, type IdpMappingPreviewResponseV1 } from "../m321-suite-model.ts";
import type { Capability } from "../human-model.ts";

const CHOICE_REASON_EN: Readonly<Record<"control_only" | "not_held", string>> = {
  control_only: "Reserved to the control plane: it can be kept or removed, never added or reactivated here.",
  not_held: "Your current context does not hold this capability and cannot grant it.",
};

const MEMBERSHIP_PROBLEM_EN: Readonly<Record<MembershipProblem, string>> = {
  own: "Your own membership cannot be edited here: changes are reserved to the control plane.",
  no_change: "No changes compared to the current revision.",
  control_only_added: "A control-only capability cannot be added.",
  not_held_added: "A capability not held by this context cannot be added.",
  reactivation_control_only: "Reactivating this membership would reactivate a control-only capability: remove it first.",
  reactivation_not_held: "Reactivating this membership would reactivate a capability not held by this context: remove it first.",
};

function isDefinitiveMembershipError(err: unknown): boolean {
  return (
    err instanceof HumanApiError &&
    !delegatedContextLost(err) &&
    (err.status === 400 || err.status === 401 || err.status === 403 || err.status === 404 || err.status === 409)
  );
}

type SavedUsersPosition = {
  contextKey: string;
  query: string;
  status: "all" | "active" | "inactive";
  cursors: (string | null)[];
};

// AUI-3391: In-memory navigation position cache scoped strictly to (context.id, authorization_version),
// never publishing opaque cursors in shareable URLs or browser storage.
const SAVED_USERS_POSITIONS = new Map<string, SavedUsersPosition>();

function readSavedUsersPosition(
  contextKey: string,
  query: string,
  status: "all" | "active" | "inactive",
): (string | null)[] {
  if (typeof window !== "undefined" && window.location?.protocol !== "about:" && window.history) {
    const rawState = window.history.state as {
      usersPosition?: SavedUsersPosition;
      usersPositionsByContext?: Record<string, SavedUsersPosition>;
    } | null;
    const statePos = rawState?.usersPositionsByContext?.[contextKey] ?? rawState?.usersPosition;
    if (
      statePos &&
      statePos.contextKey === contextKey &&
      statePos.query === query &&
      statePos.status === status &&
      Array.isArray(statePos.cursors) &&
      statePos.cursors.length > 0 &&
      statePos.cursors[0] === null
    ) {
      return statePos.cursors;
    }
  }
  const cached = SAVED_USERS_POSITIONS.get(contextKey);
  if (
    cached &&
    cached.query === query &&
    cached.status === status &&
    cached.cursors.length > 0 &&
    cached.cursors[0] === null
  ) {
    return cached.cursors;
  }
  return [null];
}

function saveUsersPosition(pos: SavedUsersPosition): void {
  if (SAVED_USERS_POSITIONS.size > 16) {
    const oldestKey = SAVED_USERS_POSITIONS.keys().next().value;
    if (oldestKey !== undefined) SAVED_USERS_POSITIONS.delete(oldestKey);
  }
  SAVED_USERS_POSITIONS.set(pos.contextKey, pos);
  if (
    typeof window === "undefined" ||
    window.location?.protocol === "about:" ||
    typeof window.history?.replaceState !== "function"
  ) {
    return;
  }
  try {
    const prev =
      window.history.state && typeof window.history.state === "object"
        ? (window.history.state as Record<string, unknown>)
        : {};
    const prevMap =
      prev.usersPositionsByContext && typeof prev.usersPositionsByContext === "object"
        ? { ...(prev.usersPositionsByContext as Record<string, SavedUsersPosition>) }
        : {};
    prevMap[pos.contextKey] = pos;
    const keys = Object.keys(prevMap);
    if (keys.length > 8) delete prevMap[keys[0]!];
    window.history.replaceState(
      { ...prev, usersPosition: pos, usersPositionsByContext: prevMap },
      "",
      `${window.location.pathname}${window.location.search}`,
    );
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

function readUsersUrlParams(): { q: string; filter: string; status: "all" | "active" | "inactive" } {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return { q: "", filter: "", status: "all" };
  }
  const params = new URLSearchParams(window.location.search);
  const q = params.get("q") ?? "";
  const filter = params.get("filter") ?? "";
  const rawStatus = params.get("status");
  const status = rawStatus === "active" || rawStatus === "inactive" ? rawStatus : "all";
  return { q, filter, status };
}

function writeUsersUrlParams(
  serverQuery: string,
  localFilter: string,
  status: "all" | "active" | "inactive",
): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    // AUI-3200: Keep committed server query (`q`) strictly distinct from local page filter (`filter`).
    if (serverQuery.trim()) params.set("q", serverQuery.trim());
    else params.delete("q");
    if (localFilter.trim() && localFilter.trim() !== serverQuery.trim()) {
      params.set("filter", localFilter.trim());
    } else {
      params.delete("filter");
    }
    if (status !== "all") params.set("status", status);
    else params.delete("status");
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

type UncertainReconciliation =
  | { status: "unverified" }
  | { status: "verified_not_applied"; checkedAt: string; currentRevision: string }
  | { status: "verified_diverged"; checkedAt: string; currentRevision: string }
  | { status: "member_not_on_page"; checkedAt: string }
  | { status: "reload_failed"; checkedAt: string; detail?: string };

type UncertainOpState = {
  key: string;
  operationId: string;
  memberId: string;
  displayName: string;
  expectedRevision: string;
  desiredActive: boolean;
  desiredCapabilities: Membership["capabilities"];
  reconciliation: UncertainReconciliation;
};

type EditorConflictState =
  | null
  | { phase: "reloading"; staleRevision: string }
  | { phase: "refreshed"; staleRevision: string; latestMember: Membership }
  | { phase: "member_missing"; staleRevision: string };

export function UsersView({
  api,
  context,
  refreshSignal,
  onContextChanged,
  onNavigate,
  onOpenEmergencyRevoke,
}: {
  api: HumanApiClient;
  context: HumanContext;
  refreshSignal: number;
  onContextChanged: () => void;
  onNavigate?: (view: string) => void;
  onOpenEmergencyRevoke?: (subject?: string) => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const canManage = delegationOffers(context).memberships;
  const initialUrl = useMemo(readUsersUrlParams, []);
  const contextKey = `${context.id}:${context.authorization_version ?? ""}`;
  const initialServerQuery = validRegistryQuery(initialUrl.q.trim()) ? initialUrl.q.trim() : "";

  const [items, setItems] = useState<Membership[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [cursorExpired, setCursorExpired] = useState(false);
  const [position, setPosition] = useState(() => ({
    query: initialServerQuery,
    cursors: readSavedUsersPosition(contextKey, initialServerQuery, initialUrl.status),
  }));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState(() => initialUrl.filter || initialServerQuery);
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "inactive">(initialUrl.status);
  const [editing, setEditing] = useState<{ member: Membership; draft: MembershipDraft } | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const [editorConflict, setEditorConflict] = useState<EditorConflictState>(null);
  const editorConflictRef = useRef(editorConflict);
  editorConflictRef.current = editorConflict;
  const [confirmRemoveAll, setConfirmRemoveAll] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uncertainOp, setUncertainOp] = useState<UncertainOpState | null>(null);
  const uncertainOpRef = useRef(uncertainOp);
  uncertainOpRef.current = uncertainOp;
  const [contextRefreshNotice, setContextRefreshNotice] = useState<string | null>(null);
  const [idpGroupInput, setIdpGroupInput] = useState("/ovpt/ws/finance/admin");
  const [idpPreview, setIdpPreview] = useState<IdpMappingPreviewResponseV1 | null>(null);
  const [idpPreviewLoading, setIdpPreviewLoading] = useState(false);
  const idpPreviewSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    writeUsersUrlParams(position.query, search, statusFilter);
  }, [position.query, search, statusFilter]);

  useEffect(() => {
    saveUsersPosition({
      contextKey,
      query: position.query,
      status: statusFilter,
      cursors: position.cursors,
    });
  }, [contextKey, position.cursors, position.query, statusFilter]);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    setCursorExpired(false);
    try {
      const page = await api.memberships(position.cursors.at(-1) ?? null, controller.signal, position.query);
      if (!controller.signal.aborted) {
        setItems(page.items);
        setNextCursor(page.next_cursor);
        const checkedAt = new Date().toISOString();

        // AUI-4404: Refresh open editor revision awareness on reload after 409 conflict or background update.
        const currentEditing = editingRef.current;
        if (currentEditing) {
          const fresh = page.items.find((m) => m.membership_id === currentEditing.member.membership_id);
          if (fresh && (fresh.revision !== currentEditing.member.revision || editorConflictRef.current?.phase === "reloading")) {
            setEditorConflict({
              phase: "refreshed",
              staleRevision: currentEditing.member.revision,
              latestMember: fresh,
            });
          } else if (!fresh && editorConflictRef.current?.phase === "reloading") {
            setEditorConflict({
              phase: "member_missing",
              staleRevision: currentEditing.member.revision,
            });
          }
        }

        // AUI-4405: Reconcile uncertain operation against reloaded membership rows before clearing notice/ref.
        const pendingUncertain = uncertainOpRef.current;
        if (pendingUncertain) {
          const matched = page.items.find((m) => m.membership_id === pendingUncertain.memberId);
          if (!matched) {
            setUncertainOp((prev) =>
              prev && prev.operationId === pendingUncertain.operationId
                ? { ...prev, reconciliation: { status: "member_not_on_page", checkedAt } }
                : prev,
            );
          } else if (
            matched.revision !== pendingUncertain.expectedRevision &&
            matched.active === pendingUncertain.desiredActive &&
            JSON.stringify(canonical(matched.capabilities)) === JSON.stringify(pendingUncertain.desiredCapabilities)
          ) {
            if (saveOpRef.current?.operationId === pendingUncertain.operationId) {
              saveOpRef.current = null;
            }
            setUncertainOp(null);
            toastRef.current.success(
              translateMessage(localeRef.current, "UsersView.reload_confirmed_changes_for_7d3172", { v0: pendingUncertain.displayName, v1: matched.revision }),
            );
          } else if (matched.revision !== pendingUncertain.expectedRevision) {
            setUncertainOp((prev) =>
              prev && prev.operationId === pendingUncertain.operationId
                ? {
                    ...prev,
                    reconciliation: {
                      status: "verified_diverged",
                      checkedAt,
                      currentRevision: matched.revision,
                    },
                  }
                : prev,
            );
          } else {
            setUncertainOp((prev) =>
              prev && prev.operationId === pendingUncertain.operationId
                ? {
                    ...prev,
                    reconciliation: {
                      status: "verified_not_applied",
                      checkedAt,
                      currentRevision: matched.revision,
                    },
                  }
                : prev,
            );
          }
        }
      }
    } catch (err) {
      if (!(err instanceof HumanSuperseded) && !controller.signal.aborted) {
        const msg = err instanceof Error ? err.message : translateMessage(localeRef.current, "unavailable");
        const isExpiredCursor =
          position.cursors.length > 1 &&
          err instanceof HumanApiError &&
          (err.code === "invalid_cursor" || err.status === 400);
        if (isExpiredCursor) {
          setCursorExpired(true);
        }
        setItems([]);
        setEditing(null);
        setEditorConflict(null);
        setConfirmRemoveAll(false);
        setError(msg);
        // AUI-4405: On failed reload, preserve uncertainOp and saveOpRef intact and record failure detail.
        if (uncertainOpRef.current) {
          const checkedAt = new Date().toISOString();
          setUncertainOp((prev) =>
            prev
              ? { ...prev, reconciliation: { status: "reload_failed", checkedAt, detail: msg } }
              : prev,
          );
        }
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [api, position]);

  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load, refreshSignal]);

  const filtered = useMemo(() => {
    const term = search.trim() === position.query ? "" : search.trim().toLowerCase();
    return items.filter((m) => {
      if (statusFilter === "active" && !m.active) return false;
      if (statusFilter === "inactive" && m.active) return false;
      if (!term) return true;
      return m.display_name.toLowerCase().includes(term);
    });
  }, [items, search, statusFilter, position.query]);

  const activeCount = items.filter((m) => m.active).length;

  const savingRef = useRef(false);
  const saveOpRef = useRef<{ key: string; operationId: string } | null>(null);

  const closeEditor = useCallback(
    (reconcileIfUncertain: boolean) => {
      if (saving || savingRef.current) return;
      setSaveError(null);
      setConfirmRemoveAll(false);
      setEditorConflict(null);
      setEditing(null);
      if (reconcileIfUncertain && uncertainOp) {
        void load();
      }
    },
    [load, saving, uncertainOp],
  );

  const handleSave = async () => {
    if (!editing || saving || savingRef.current || editorConflict !== null) return;
    const problems = membershipProblems(context, editing.member, editing.draft);
    if (problems.length > 0) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    const changeKey = membershipChangeKey(editing.member, editing.draft);
    const operationId =
      saveOpRef.current?.key === changeKey ? saveOpRef.current.operationId : crypto.randomUUID();
    saveOpRef.current = { key: changeKey, operationId };
    try {
      const receipt = await api.changeMembership(editing.member.membership_id, {
        operation_id: operationId,
        expected_revision: editing.member.revision,
        capabilities: editing.draft.capabilities,
        active: editing.draft.active,
      });
      saveOpRef.current = null;
      setUncertainOp(null);
      setEditorConflict(null);
      setConfirmRemoveAll(false);
      toast.success(t("UsersView.permissions_updated_and_audi_3f85ca"));
      setEditing(null);
      const contextBumped = Boolean(receipt?.authorization_revision);
      onContextChanged();
      if (contextBumped) {
        setContextRefreshNotice(
          t("UsersView.change_recorded_authorizatio_81a901", { v0: receipt.authorization_revision }),
        );
      } else {
        await load();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("unavailable");
      setSaveError(msg);
      toast.error(msg);
      if (isDefinitiveMembershipError(err)) {
        saveOpRef.current = null;
        setUncertainOp(null);
        setConfirmRemoveAll(false);
        if (err instanceof HumanApiError && err.status === 409) {
          const conflictInfo: EditorConflictState = {
            phase: "reloading",
            staleRevision: editing.member.revision,
          };
          editorConflictRef.current = conflictInfo;
          setEditorConflict(conflictInfo);
          void load();
        }
      } else {
        setUncertainOp({
          key: changeKey,
          operationId,
          memberId: editing.member.membership_id,
          displayName: editing.member.display_name,
          expectedRevision: editing.member.revision,
          desiredActive: editing.draft.active,
          desiredCapabilities: canonical(editing.draft.capabilities),
          reconciliation: { status: "unverified" },
        });
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const trimmedSearch = search.trim();
  const trimmedSearchLen = [...trimmedSearch].length;
  const searchQueryValid = validRegistryQuery(trimmedSearch);
  const showInvalidQueryHint = trimmedSearch.length > 0 && !searchQueryValid;
  const editingProblems = editing ? membershipProblems(context, editing.member, editing.draft) : [];
  const editingDiff = editing ? membershipDiff(editing.member, editing.draft) : null;
  // AUI-5170: Gate step-2 full-access-removal state on an active diff that still removes all access.
  const confirmingRemoveAll = Boolean(confirmRemoveAll && editingDiff?.removesAllAccess);
  const editingKey = editing ? membershipChangeKey(editing.member, editing.draft) : null;
  const currentDraftMatchesUncertain = Boolean(uncertainOp && editingKey && uncertainOp.key === editingKey);
  const isMultiPage = Boolean(nextCursor || position.cursors.length > 1);

  const handlePrimarySaveClick = () => {
    if (!editing || !editingDiff || editingProblems.length > 0 || saving || editorConflict !== null) return;
    if (editingDiff.removesAllAccess && !confirmingRemoveAll) {
      setConfirmRemoveAll(true);
      return;
    }
    void handleSave();
  };

  const membershipStatusColumnLabel = t("UsersView.membership_status_aa39e9");
  const pageFilterFieldLabel =
    t("UsersView.filter_names_on_this_page_a0dc92");

  return (
    <div className="space-y-6" data-testid="users-view">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)]">{t("usersTitle")}</h1>
          <p className="mt-1 text-sm text-[var(--ink-secondary)]">{t("usersSub")}</p>
        </div>

        {/* Single unified search + filter bar (AUI-4641 & AUI-4861: global search grouped directly with the search input) */}
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-wrap items-end gap-2 w-full sm:w-auto" data-testid="users-search-group">
            <div className="w-full sm:w-64 space-y-1">
              <label
                htmlFor="users-search-input"
                className="block text-[11px] font-medium text-[var(--ovpt-text-secondary)]"
              >
                {pageFilterFieldLabel}
              </label>
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--ink-muted)]"
                  aria-hidden="true"
                />
                <input
                  id="users-search-input"
                  type="search"
                  value={search}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setSearch(nextVal);
                    if (nextVal.trim() === "" && position.query !== "") {
                      setPosition({ query: "", cursors: [null] });
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && searchQueryValid && !loading) {
                      e.preventDefault();
                      setPosition({ query: trimmedSearch, cursors: [null] });
                    }
                  }}
                  data-testid="users-search-input"
                  aria-invalid={showInvalidQueryHint || undefined}
                  aria-describedby={showInvalidQueryHint ? "users-search-hint users-search-constraints" : "users-search-constraints"}
                  placeholder={pageFilterFieldLabel}
                  aria-label={pageFilterFieldLabel}
                  className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] pl-9 pr-3 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)]"
                />
              </div>
            </div>
            <Button
              size="sm"
              data-testid="users-server-search-btn"
              disabled={loading || !searchQueryValid}
              aria-label={
                t("UsersView.search_on_server_entire_regi_85216a")
              }
              aria-describedby={showInvalidQueryHint ? "users-search-hint users-search-constraints" : "users-search-constraints"}
              title={
                trimmedSearch.length === 0
                  ? t("UsersView.enter_1_to_64_characters_to_e99f32")
                  : showInvalidQueryHint
                    ? t("UsersView.1_to_64_characters_letters_d_ae8c3d")
                    : t("UsersView.search_across_the_entire_con_9f832d")
              }
              onClick={() => setPosition({ query: trimmedSearch, cursors: [null] })}
            >
              {t("UsersView.search_on_server_dcbbac")}
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              data-testid="users-page-counts-scope"
              className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]"
            >
              {(isMultiPage ? t("UsersView.membership_on_this_page_only_ea0d0e") : t("UsersView.membership_on_this_page_6b2645"))}
            </span>
            <div
              role="group"
              aria-label={
                t("UsersView.membership_status_on_this_pa_ac9fae")
              }
              className="inline-flex rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] p-1"
            >
              {(
                [
                  ["all", `${t("allCategories")} (${items.length})`],
                  [
                    "active",
                    `${pluralize(activeCount, locale, { fr: ["Actif", "Actifs"], en: ["Active", "Active"] })} (${activeCount})`,
                  ],
                  [
                    "inactive",
                    `${pluralize(items.length - activeCount, locale, { fr: ["Inactif", "Inactifs"], en: ["Inactive", "Inactive"] })} (${items.length - activeCount})`,
                  ],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={statusFilter === k}
                  data-testid={`users-filter-${k}`}
                  onClick={() => setStatusFilter(k)}
                  className={cn(
                    "min-h-[26px] rounded-lg px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors",
                    statusFilter === k
                      ? "bg-[var(--primary)] text-[var(--primary-ink)]"
                      : "text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)]",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="space-y-2">
        <nav data-testid="users-title-view"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-4 py-2.5"
          aria-label={t("usersTitle")}
        >
          <div className="flex flex-wrap items-center gap-2">
            {position.query ? (
              <>
                <Badge tone="indigo" data-testid="users-active-server-query">
                  {t("UsersView.full_registry_search_e1e366", { v0: position.query })}
                </Badge>
                <Button data-testid="users-btn-clear-search"
                  size="sm"
                  variant="ghost"
                  disabled={loading}
                  onClick={() => {
                    setSearch("");
                    setPosition({ query: "", cursors: [null] });
                  }}
                >
                  {t("clearSearch")}
                </Button>
              </>
            ) : (
              <span className="text-xs text-[var(--ovpt-text-secondary)]">
                {t("UsersView.current_scope_loaded_page_us_9065d3")}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {position.cursors.length > 1 ? (
              <Button
                size="sm"
                data-testid="users-prev-page"
                disabled={loading}
                onClick={() => setPosition({ ...position, cursors: position.cursors.slice(0, -1) })}
              >
                {t("usagePrevPage")}
              </Button>
            ) : null}
            <span className="inline-flex min-h-8 items-center px-2 text-xs font-medium text-[var(--ovpt-text-secondary)] tabular-nums" data-testid="users-page-indicator">
              {t("usagePageLabel")} {position.cursors.length}
            </span>
            {!error && nextCursor ? (
              <Button
                size="sm"
                data-testid="users-next-page"
                disabled={loading}
                onClick={() => setPosition({ ...position, cursors: [...position.cursors, nextCursor] })}
              >
                {t("next")}
              </Button>
            ) : null}
          </div>
        </nav>

        <p
          id="users-search-constraints"
          data-testid="users-search-constraints"
          className="px-1 text-[11px] text-[var(--ovpt-text-secondary)]"
        >
          {t("UsersView.typing_filters_names_on_this_087bc3")}
        </p>

        {showInvalidQueryHint ? (
          <p
            id="users-search-hint"
            role="status"
            data-testid="users-search-hint"
            className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2 text-xs text-[var(--amber-ink)]"
          >
            {trimmedSearchLen > 64
              ? t("UsersView.server_search_too_long_64_ch_7304af", { v0: trimmedSearchLen })
              : t("UsersView.unsupported_character_for_se_16711e")}
          </p>
        ) : null}

        {contextRefreshNotice ? (
          <div
            role="status"
            data-testid="users-context-refresh-notice"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--indigo-border)] bg-[var(--indigo-bg)] px-4 py-3 text-xs text-[var(--indigo-ink)]"
          >
            <span>{contextRefreshNotice}</span>
            {onNavigate ? (
              <Button
                size="sm"
                variant="secondary"
                data-testid="m321-users-open-journal-btn"
                onClick={() => onNavigate("journal")}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("m321.bridge.openInJournal")}</span>
              </Button>
            ) : null}
          </div>
        ) : null}

        {/* M321 (LEV-18): IdP Group -> Suite Role Mapping Preview & Multi-App Emergency Revocation */}
        <Card className="p-4 space-y-3" data-testid="m321-users-idp-preview">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <h2 className="text-sm font-semibold text-[var(--ovpt-text-primary)] inline-flex items-center gap-1.5">
                <KeyRound className="h-4 w-4 text-[var(--ovpt-accent)]" aria-hidden="true" />
                <span>{t("m321.lev18.idpPreviewTitle")}</span>
              </h2>
              <p className="text-xs text-[var(--ovpt-text-secondary)]">
                {t("m321.lev18.idpPreviewSource")}
              </p>
            </div>
            {onOpenEmergencyRevoke ? (
              <Button
                variant="danger"
                size="sm"
                data-testid="m321-users-emergency-revoke-btn"
                onClick={() => onOpenEmergencyRevoke()}
              >
                <UserX className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("m321.lev18.revokeButton")}</span>
              </Button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={idpGroupInput}
              onChange={(e) => {
                idpPreviewSeqRef.current += 1;
                setIdpGroupInput(e.target.value);
                setIdpPreview(null);
              }}
              placeholder={t("m321.lev18.idpPreviewGroupPlaceholder")}
              data-testid="m321-idp-group-input"
              className="min-h-[38px] flex-1 min-w-[220px] rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 font-mono text-xs text-[var(--ovpt-text-primary)]"
            />
            <Button
              size="sm"
              variant="secondary"
              loading={idpPreviewLoading}
              data-testid="m321-idp-preview-btn"
              onClick={async () => {
                if (typeof api.suiteIdpMappingPreview !== "function") return;
                const seq = ++idpPreviewSeqRef.current;
                const submittedGroup = idpGroupInput.trim();
                setIdpPreviewLoading(true);
                try {
                  const res = await api.suiteIdpMappingPreview({ group: submittedGroup });
                  if (seq !== idpPreviewSeqRef.current) return;
                  setIdpPreview(res);
                } catch (err) {
                  if (seq !== idpPreviewSeqRef.current) return;
                  toast.error(err instanceof Error ? err.message : t("unavailable"));
                } finally {
                  if (seq === idpPreviewSeqRef.current) setIdpPreviewLoading(false);
                }
              }}
            >
              {t("m321.lev18.idpPreviewButton")}
            </Button>
          </div>
          {idpPreview ? (
            <div
              data-testid="m321-idp-preview-result"
              className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 text-xs"
            >
              {idpPreview.suite_projections.map((proj, itemIdx) => (
                <div
                  key={proj.app}
                  className="rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-2.5 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold uppercase text-[var(--ovpt-text-primary)]">{proj.app}</span>
                    <Badge data-testid={`users-badge-item-${itemIdx}`} tone="indigo">{proj.effective_role}</Badge>
                  </div>
                  <p className="text-[11px] font-mono text-[var(--ovpt-text-secondary)] truncate">{proj.scope}</p>
                </div>
              ))}
            </div>
          ) : null}
        </Card>

        {cursorExpired ? (
          <div
            role="alert"
            data-testid="users-expired-cursor-notice"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-4 py-3 text-xs text-[var(--amber-ink)]"
          >
            <span>
              {t("UsersView.this_page_position_has_expir_1cbf63")}
            </span>
            <Button
              variant="secondary"
              size="sm"
              data-testid="users-expired-cursor-reset"
              onClick={() => {
                setCursorExpired(false);
                setPosition((prev) => ({ ...prev, cursors: [null] }));
              }}
            >
              {t("usageFirstPage")}
            </Button>
          </div>
        ) : null}

        {uncertainOp && !editing ? (
          <div
            role="status"
            data-testid="users-uncertain-banner"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-4 py-3 text-xs text-[var(--amber-ink)]"
          >
            <div className="space-y-1 min-w-0 flex-1">
              <p className="font-medium">
                {t("UsersView.uncertain_outcome_for_change_a3b615", { v0: uncertainOp.displayName })}
              </p>
              {uncertainOp.reconciliation.status !== "unverified" ? (
                <p data-testid="users-uncertain-reconcile-status" className="text-[11px]">
                  {uncertainOp.reconciliation.status === "verified_not_applied"
                    ? t("UsersView.list_reloaded_member_remains_989c5d", { v0: uncertainOp.reconciliation.currentRevision })
                    : uncertainOp.reconciliation.status === "verified_diverged"
                      ? t("UsersView.list_reloaded_revision_is_no_8ee61f", { v0: uncertainOp.reconciliation.currentRevision })
                      : uncertainOp.reconciliation.status === "member_not_on_page"
                        ? t("UsersView.list_reloaded_this_member_is_ce03fc")
                        : t("UsersView.reload_failed_the_uncertaint_a69bc3", { v0: uncertainOp.reconciliation.detail ? ` (${uncertainOp.reconciliation.detail})` : "" })}
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                variant="secondary"
                size="sm"
                data-testid="users-uncertain-reload-btn"
                disabled={loading}
                onClick={() => {
                  // AUI-4405: Never clear uncertainOp or saveOpRef before reload succeeds and reconciles.
                  void load();
                }}
              >
                {t("UsersView.reload_memberships_770ffa")}
              </Button>
              {uncertainOp.reconciliation.status === "verified_diverged" ? (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="users-uncertain-dismiss-btn"
                  onClick={() => {
                    if (saveOpRef.current?.operationId === uncertainOp.operationId) {
                      saveOpRef.current = null;
                    }
                    setUncertainOp(null);
                  }}
                >
                  {t("close")}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {loading ? (
        <TableSkeleton data-testid="users-loading" rows={4} />
      ) : error ? (
        <div data-testid="users-alert-retry"
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-5 py-4 text-sm text-[var(--rose-ink)]"
        >
          <span>{error}</span>
          <Button data-testid="users-btn-retry" variant="secondary" size="sm" onClick={() => void load()}>
            {t("retry")}
          </Button>
        </div>
      ) : filtered.length === 0 && (nextCursor || position.cursors.length > 1) ? (
        <EmptyState data-testid="users-empty-no-match-on-this-page"
          icon={<Users className="h-6 w-6" />}
          title={t("UsersView.no_match_on_this_page_a70d8c")}
          description={
            t("UsersView.adjust_the_filter_clear_the_98148a")
          }
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {search || statusFilter !== "all" ? (
                <Button data-testid="users-btn-reset-filters"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setSearch("");
                    setStatusFilter("all");
                    if (position.query) setPosition({ query: "", cursors: [null] });
                  }}
                >
                  {t("resetFilters")}
                </Button>
              ) : null}
              {position.cursors.length > 1 ? (
                <Button data-testid="users-btn-usage-first-page"
                  variant="secondary"
                  size="sm"
                  onClick={() => setPosition({ ...position, cursors: [null] })}
                >
                  {t("usageFirstPage")}
                </Button>
              ) : null}
            </div>
          }
        />
      ) : filtered.length === 0 ? (
        <EmptyState data-testid="users-empty-no-users-title" icon={<Users className="h-6 w-6" />} title={t("noUsersTitle")} description={t("noUsersDesc")} />
      ) : (
        <Card className="overflow-hidden">
          <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={t("usersTitle")}>
            <table className="ag-table ag-table-stack">
              <thead>
                <tr>
                  <th>{t("userColumn")}</th>
                  <th>{membershipStatusColumnLabel}</th>
                  <th>{t("permissionsColumn")}</th>
                  <th className="text-right">{t("actions")}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((member) => {
                  const initials = member.display_name
                    .split(/\s+/)
                    .filter((w) => /[A-Za-z0-9]/.test(w))
                    .slice(0, 2)
                    .map((w) => w[0]?.toUpperCase() ?? "")
                    .join("");
                  const techEntries = [
                    {
                      label: t("UsersView.membership_id_ebaef0"),
                      value: member.membership_id,
                    },
                    {
                      label: t("revisionLabel"),
                      value: member.revision,
                    },
                    ...(member.principal.kind === "human_oidc"
                      ? [
                          {
                            label: t("UsersView.oidc_issuer_71122a"),
                            value: member.principal.issuer,
                          },
                          {
                            label: t("UsersView.oidc_subject_0efae6"),
                            value: member.principal.subject,
                          },
                        ]
                      : [
                          {
                            label: t("UsersView.installation_id_eb5a9b"),
                            value: member.principal.installation_id,
                          },
                          {
                            label: t("UsersView.account_id_205528"),
                            value: member.principal.account_id,
                          },
                        ]),
                  ];
                  return (
                    <tr key={member.membership_id}>
                      {/* Human display name ONLY — ZERO raw OIDC UUID under the name! */}
                      <td data-label={t("userColumn")}>
                        <div className="flex items-start sm:items-center gap-3 min-w-0 flex-1 max-w-full">
                          <span
                            aria-hidden="true"
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--ovpt-surface-elevated)] border border-[var(--ovpt-border)] text-xs font-bold text-[var(--ovpt-text-primary)]"
                          >
                            {initials || <UserCheck className="h-4 w-4" />}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 min-w-0">
                              <span
                                className="font-semibold text-[var(--ovpt-text-primary)] break-words whitespace-normal min-w-0 leading-snug"
                                title={member.display_name}
                              >
                                {member.display_name}
                              </span>
                              {member.own ? <Badge data-testid={`users-badge-you-badge-item-${member.membership_id}`} tone="indigo">{t("youBadge")}</Badge> : null}
                            </div>
                            <p className="text-xs text-[var(--ink-muted)] break-words" data-testid="users-account-status">
                              {humanPrincipalAuthBadge(member.principal, locale)}
                              {" · "}
                              {t(member.account_active ? "UsersView.accountActive" : "UsersView.accountInactive")}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td data-label={membershipStatusColumnLabel}>
                        <Badge tone={member.active ? "emerald" : "amber"} dot data-testid="users-membership-status">
                          {(member.active ? t("UsersView.active_membership_5b2fd6") : t("UsersView.inactive_membership_e4c2a0"))}
                        </Badge>
                      </td>
                      <td data-label={t("permissionsColumn")}>
                        {member.capabilities.length > 0 ? (() => {
                          const capCountLabel = formatCount(member.capabilities.length, locale, {
                            fr: ["capacité", "capacités"],
                            en: ["capability", "capabilities"],
                          });
                          return (
                            <details className="group" data-testid="users-caps-details">
                              <summary data-testid={`users-disclosure-item-${member.membership_id}`}
                                aria-label={t(
                                  member.capabilities.length === 1
                                    ? "UsersView.inspectCapsOne"
                                    : "UsersView.inspectCapsMany",
                                  { v0: capCountLabel, v1: member.display_name },
                                )}
                                className="inline-flex min-h-[36px] sm:min-h-8 items-center gap-1.5 cursor-pointer list-none select-none rounded-lg focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
                              >
                                <Badge data-testid={`users-badge-item-2-${member.membership_id}`} tone="neutral">
                                  <Shield className="h-3 w-3" aria-hidden="true" />
                                  <span>{capCountLabel}</span>
                                </Badge>
                              </summary>
                              <ul
                                data-testid="users-caps-list"
                                className="mt-2 space-y-1 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-2 text-xs text-[var(--ovpt-text-primary)]"
                              >
                                {member.capabilities.map((cap) => (
                                  <li key={cap}>{humanCapabilityLabel(cap, locale)}</li>
                                ))}
                              </ul>
                            </details>
                          );
                        })() : (
                          <Badge tone="neutral" data-testid="users-caps-empty">
                            <Shield className="h-3 w-3" aria-hidden="true" />
                            <span>
                              {t("UsersView.0_capabilities_no_rights_31e0d1")}
                            </span>
                          </Badge>
                        )}
                      </td>
                      <td data-label={t("actions")}>
                        <div className="flex flex-wrap items-center justify-end gap-2 min-w-0">
                          <TechDetailsButton data-testid={`users-btn-tech-details-short-item-${member.membership_id}`}
                            title={member.display_name}
                            label={t("techDetailsShort")}
                            entries={techEntries}
                          />
                          {!member.own && canManage ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              data-testid="users-edit-btn"
                              aria-label={`${t("editMembership")} — ${member.display_name}`}
                              onClick={() => {
                                setSaveError(null);
                                setConfirmRemoveAll(false);
                                setEditorConflict(null);
                                setEditing({ member, draft: membershipDraft(member) });
                              }}
                            >
                              {t("editMembership")}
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

      {/* Edit Delegated Membership Dialog */}
      <NativeDialog dataTestId="users-dialog-edit-membership"
        open={editing !== null}
        onClose={() => closeEditor(true)}
        title={editing ? `${t("editMembership")} · ${editing.member.display_name}` : ""}
        footer={
          confirmingRemoveAll ? (
            <>
              <Button
                variant="secondary"
                data-testid="users-confirm-remove-all-back"
                onClick={() => setConfirmRemoveAll(false)}
                disabled={saving}
              >
                {t("UsersView.back_to_draft_375f76")}
              </Button>
              <Button
                variant="danger"
                loading={saving}
                data-testid="users-confirm-remove-all-submit"
                disabled={!editing || editingProblems.length > 0 || editorConflict !== null}
                onClick={() => void handleSave()}
              >
                {t("UsersView.confirm_full_access_removal_07402b")}
              </Button>
            </>
          ) : (
            <>
              <Button data-testid="users-btn-cancel" variant="secondary" onClick={() => closeEditor(true)} disabled={saving}>
                {t("cancel")}
              </Button>
              <Button data-testid="users-btn-save-changes"
                variant="primary"
                loading={saving}
                disabled={!editing || editingProblems.length > 0 || editorConflict !== null}
                aria-describedby={editingProblems.length > 0 ? "users-edit-problems" : undefined}
                onClick={handlePrimarySaveClick}
              >
                {t("saveChanges")}
              </Button>
            </>
          )
        }
      >
        {editing ? (
          <div className="space-y-4">
            {uncertainOp ? (
              <div
                role="status"
                data-testid="users-edit-uncertain-notice"
                className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2.5 text-xs text-[var(--amber-ink)] space-y-1.5"
              >
                <p className="font-semibold">
                  {t("UsersView.outcome_of_previous_submissi_471138")}
                </p>
                <p>
                  {currentDraftMatchesUncertain
                    ? t("UsersView.retrying_this_exact_draft_re_f4bc99")
                    : t("UsersView.a_previous_submission_for_re_ceb10e", { v0: uncertainOp.displayName })}
                </p>
              </div>
            ) : null}

            {editorConflict ? (
              <div
                role="alert"
                data-testid={
                  editorConflict.phase === "member_missing"
                    ? "users-edit-conflict-missing"
                    : "users-edit-conflict-panel"
                }
                className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-3 text-xs text-[var(--amber-ink)] space-y-2"
              >
                <p className="font-semibold">
                  {editorConflict.phase === "reloading"
                    ? t("UsersView.revision_conflict_detected_v_c1e06c", { v0: editorConflict.staleRevision })
                    : editorConflict.phase === "refreshed"
                      ? t("UsersView.new_revision_detected_replac_0de089", { v0: editorConflict.latestMember.revision, v1: editorConflict.staleRevision })
                      : t("UsersView.revision_conflict_this_membe_b389b3", { v0: editorConflict.staleRevision })}
                </p>
                {editorConflict.phase === "refreshed" ? (
                  <>
                    <p>
                      {t("UsersView.conflictReloaded", {
                        v0: editorConflict.latestMember.revision,
                        v1: t(editorConflict.latestMember.active ? "UsersView.statusActive" : "UsersView.statusInactive"),
                        v2: editorConflict.latestMember.capabilities.length,
                        v3:
                          editorConflict.latestMember.capabilities
                            .map((c) => humanCapabilityLabel(c, locale))
                            .join(", ") || t("UsersView.capsNone"),
                      })}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button
                        variant="primary"
                        size="sm"
                        data-testid="users-conflict-rebase-draft"
                        onClick={() => {
                          const latest = editorConflict.latestMember;
                          setEditing((prev) => (prev ? { member: latest, draft: prev.draft } : null));
                          setConfirmRemoveAll(false);
                          setEditorConflict(null);
                          setSaveError(null);
                        }}
                      >
                        {t("UsersView.keep_my_draft_on_revision_104f38", { v0: editorConflict.latestMember.revision })}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        data-testid="users-conflict-reset-draft"
                        onClick={() => {
                          const latest = editorConflict.latestMember;
                          setEditing({ member: latest, draft: membershipDraft(latest) });
                          setConfirmRemoveAll(false);
                          setEditorConflict(null);
                          setSaveError(null);
                        }}
                      >
                        {t("UsersView.reset_to_revision_099461", { v0: editorConflict.latestMember.revision })}
                      </Button>
                    </div>
                  </>
                ) : null}
              </div>
            ) : null}

            {saveError ? (
              <div
                role="alert"
                data-testid="users-edit-save-error"
                className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)]"
              >
                {saveError}
              </div>
            ) : null}

            {editingProblems.length > 0 ? (
              <div
                id="users-edit-problems"
                role="alert"
                data-testid="users-edit-problems"
                className={cn(
                  "rounded-xl border px-3.5 py-2.5 text-xs space-y-1",
                  editingProblems.length === 1 && editingProblems[0] === "no_change"
                    ? "border-[var(--amber-border)] bg-[var(--amber-bg)] text-[var(--amber-ink)]"
                    : "border-[var(--rose-border)] bg-[var(--rose-bg)] text-[var(--rose-ink)]",
                )}
              >
                <p className="font-semibold">
                  {t("UsersView.cannot_apply_this_change_yet_0ff895")}
                </p>
                <ul className="list-disc pl-4 space-y-0.5">
                  {editingProblems.map((problem) => (
                    <li key={problem}>
                      {pickLocalizedValue(locale, {
                        fr: MEMBERSHIP_PROBLEM_TEXT[problem],
                        en: MEMBERSHIP_PROBLEM_EN[problem],
                      })}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {editingDiff && editingProblems.length === 0 ? (
              <div
                data-testid="users-edit-diff-summary"
                className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5 text-xs space-y-1.5"
              >
                <p className="font-semibold text-[var(--ovpt-text-primary)]">
                  {t("UsersView.planned_changes_summary_a56e23")}
                </p>
                {editingDiff.activation !== "kept" ? (
                  <p className="text-[var(--ovpt-text-secondary)]">
                    {editingDiff.activation === "deactivated"
                      ? t("UsersView.status_membership_will_be_de_ff1755")
                      : t("UsersView.status_membership_will_be_re_ebb8db")}
                  </p>
                ) : null}
                {editingDiff.added.length > 0 ? (
                  <p className="text-[var(--emerald-ink)]">
                    {t("UsersView.added_39e5c4")}
                    {editingDiff.added.map((c) => humanCapabilityLabel(c, locale)).join(", ")}
                  </p>
                ) : null}
                {editingDiff.removed.length > 0 ? (
                  <p className="text-[var(--rose-ink)]">
                    {t("UsersView.removed_b6d3da")}
                    {editingDiff.removed.map((c) => humanCapabilityLabel(c, locale)).join(", ")}
                  </p>
                ) : null}
              </div>
            ) : null}

            {editingDiff?.removesAllAccess ? (
              <div
                role="alert"
                data-testid="users-edit-removes-all-warning"
                className="flex items-start gap-2.5 rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)]"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {t("UsersView.complete_access_removal_afte_a6edc6", { v0: editing.member.display_name })}
                </span>
              </div>
            ) : null}

            {confirmingRemoveAll ? (
              <div
                data-testid="users-confirm-remove-all-panel"
                className="rounded-xl border border-[var(--rose-border)] bg-[var(--ovpt-surface)] p-4 text-xs space-y-2"
              >
                <p className="text-sm font-semibold text-[var(--rose-ink)]">
                  {t("UsersView.confirm_removing_all_access_2bedc7", { v0: editing.member.display_name })}
                </p>
                <p className="text-[var(--ovpt-text-secondary)]">
                  {t("UsersView.this_immediately_removes_all_c6f28f")}
                </p>
              </div>
            ) : null}

            <div className="flex items-center justify-between rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-3">
              <span className="text-sm font-medium text-[var(--ovpt-text-primary)]">{t("active")}</span>
              <ToggleSwitch data-testid="users-switch-active"
                checked={editing.draft.active}
                disabled={saving || confirmingRemoveAll}
                onCheckedChange={(checked) => {
                  if (saving || confirmingRemoveAll) return;
                  setConfirmRemoveAll(false);
                  setEditing((prev) => (prev ? { ...prev, draft: { ...prev.draft, active: checked } } : null));
                }}
                aria-label={t("active")}
              />
            </div>

            {/* M321 (LEV-12 / UC-AIG-035): Ready-to-use Admin Role Profiles */}
            <div className="space-y-1.5" data-testid="m321-users-role-profiles">
              <span className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                {t("m321.users.profilesTitle")}
              </span>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {ADMIN_ROLE_PROFILE_PRESETS.map((profile) => (
                  <button
                    key={profile.id}
                    type="button"
                    disabled={saving || confirmingRemoveAll}
                    data-testid={`m321-role-profile-${profile.id}`}
                    onClick={() => {
                      const choices = capabilityChoices(context, editing.member);
                      const allowedCaps = new Set(
                        choices
                          .filter((c) => c.addable || c.current)
                          .map((c) => c.capability),
                      );
                      const nextCaps = canonical(
                        profile.capabilities.filter((cap): cap is Capability =>
                          allowedCaps.has(cap as Capability),
                        ),
                      );
                      setConfirmRemoveAll(false);
                      setEditing((prev) =>
                        prev ? { ...prev, draft: { ...prev.draft, capabilities: nextCaps } } : null,
                      );
                    }}
                    className="rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] p-2 text-left hover:bg-[var(--ovpt-surface-elevated)] cursor-pointer disabled:opacity-50"
                  >
                    <p className="text-xs font-semibold text-[var(--ovpt-text-primary)]">{t(profile.labelKey)}</p>
                    <p className="text-[11px] text-[var(--ovpt-text-secondary)]">{t(profile.descKey)}</p>
                  </button>
                ))}
              </div>
            </div>

            <div className="max-h-[48vh] overflow-y-auto space-y-2 pr-1">
              {(() => {
                const selectedSet = new Set(editing.draft.capabilities);
                const reactivating = !editing.member.active && editing.draft.active;
                return capabilityChoices(context, editing.member).map((choice, itemIdx) => {
                  const checked = selectedSet.has(choice.capability);
                  const canRestoreCurrent = choice.current && !reactivating;
                  const ruleDisabled = !checked && !choice.addable && !canRestoreCurrent;
                  const disabled = saving || confirmingRemoveAll || ruleDisabled;
                  const blocksReactivation = reactivating && checked && !choice.addable && choice.reason !== null;
                  const removedRestorable = !checked && !choice.addable && canRestoreCurrent;
                  const reasonText = blocksReactivation && choice.reason
                    ? `${pickLocalizedValue(locale, { fr: CHOICE_REASON[choice.reason], en: CHOICE_REASON_EN[choice.reason] })} ${
                        t("UsersView.remove_it_to_reactivate_23e505")
                      }`
                    : removedRestorable
                      ? t("UsersView.removed_from_draft_re_check_2d21f2")
                      : ruleDisabled && choice.reason
                        ? pickLocalizedValue(locale, {
                            fr: CHOICE_REASON[choice.reason],
                            en: CHOICE_REASON_EN[choice.reason],
                          })
                        : null;
                  return (
                    <label
                      key={choice.capability}
                      className={cn(
                        "flex items-start justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-sm",
                        blocksReactivation
                          ? "border-[var(--rose-border)] bg-[var(--rose-bg)]"
                          : "border-[var(--ovpt-border)]",
                        disabled
                          ? "bg-[var(--ovpt-surface-elevated)] cursor-not-allowed"
                          : "bg-[var(--ovpt-surface)] cursor-pointer hover:bg-[var(--surface-hover)]",
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <span
                          className={cn(
                            "block font-medium",
                            disabled ? "text-[var(--ovpt-text-secondary)]" : "text-[var(--ovpt-text-primary)]",
                          )}
                        >
                          {humanCapabilityLabel(choice.capability, locale)}
                        </span>
                        {reasonText ? (
                          <span
                            className={cn(
                              "mt-0.5 block text-xs",
                              blocksReactivation ? "text-[var(--rose-ink)] font-medium" : "text-[var(--ovpt-text-secondary)]",
                            )}
                          >
                            {reasonText}
                          </span>
                        ) : null}
                      </span>
                      <input data-testid={`users-input-checkbox-item-${itemIdx}`}
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={(e) => {
                          if (saving || confirmingRemoveAll || ruleDisabled) return;
                          setConfirmRemoveAll(false);
                          setEditing((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  draft: toggleCapability(prev.draft, choice.capability, e.target.checked),
                                }
                              : null,
                          );
                        }}
                        className="mt-0.5 h-[24px] w-[24px] min-h-[24px] min-w-[24px] shrink-0 accent-[var(--primary)] cursor-pointer disabled:cursor-not-allowed"
                      />
                    </label>
                  );
                });
              })()}
            </div>
          </div>
        ) : null}
      </NativeDialog>
    </div>
  );
}
