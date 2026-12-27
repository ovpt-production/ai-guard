import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Search, Shield, UserCheck, Users } from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanSuperseded } from "../human-api.ts";
import { type HumanContext, validRegistryQuery } from "../human-model.ts";
import type { Membership } from "../admin-model.ts";
import {
  CHOICE_REASON,
  MEMBERSHIP_PROBLEM_TEXT,
  capabilityChoices,
  delegationOffers,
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

function readUsersUrlParams(): { q: string; status: "all" | "active" | "inactive" } {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return { q: "", status: "all" };
  }
  const params = new URLSearchParams(window.location.search);
  const q = params.get("q") ?? "";
  const rawStatus = params.get("status");
  const status = rawStatus === "active" || rawStatus === "inactive" ? rawStatus : "all";
  return { q, status };
}

function writeUsersUrlParams(q: string, status: "all" | "active" | "inactive"): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (q.trim()) params.set("q", q.trim());
    else params.delete("q");
    if (status !== "all") params.set("status", status);
    else params.delete("status");
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  } catch {
    // Ignore in opaque-origin test harnesses
  }
}

export function UsersView({
  api,
  context,
  refreshSignal,
  onContextChanged,
}: {
  api: HumanApiClient;
  context: HumanContext;
  refreshSignal: number;
  onContextChanged: () => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const canManage = delegationOffers(context).memberships;
  const initialUrl = useMemo(readUsersUrlParams, []);

  const [items, setItems] = useState<Membership[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [position, setPosition] = useState({
    query: validRegistryQuery(initialUrl.q.trim()) ? initialUrl.q.trim() : "",
    cursors: [null] as (string | null)[],
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState(initialUrl.q);
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "inactive">(initialUrl.status);
  const [editing, setEditing] = useState<{ member: Membership; draft: MembershipDraft } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    writeUsersUrlParams(search, statusFilter);
  }, [search, statusFilter]);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const page = await api.memberships(position.cursors.at(-1) ?? null, controller.signal, position.query);
      if (!controller.signal.aborted) {
        setItems(page.items);
        setNextCursor(page.next_cursor);
      }
    } catch (err) {
      if (!(err instanceof HumanSuperseded) && !controller.signal.aborted) {
        setItems([]);
        setEditing(null);
        setError(err instanceof Error ? err.message : t("unavailable"));
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [api, position, t]);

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
  const saveOpIdRef = useRef<string | null>(null);

  const handleSave = async () => {
    if (!editing || saving || savingRef.current) return;
    const problems = membershipProblems(context, editing.member, editing.draft);
    if (problems.length > 0) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    const operationId = saveOpIdRef.current ?? crypto.randomUUID();
    saveOpIdRef.current = operationId;
    try {
      await api.changeMembership(editing.member.membership_id, {
        operation_id: operationId,
        expected_revision: editing.member.revision,
        capabilities: editing.draft.capabilities,
        active: editing.draft.active,
      });
      saveOpIdRef.current = null;
      toast.success(locale === "fr" ? "Droits mis à jour et audités." : "Permissions updated and audited.");
      setEditing(null);
      await load();
      onContextChanged();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("unavailable");
      setSaveError(msg);
      toast.error(msg);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const trimmedSearch = search.trim();
  const searchQueryValid = validRegistryQuery(trimmedSearch);
  const showInvalidQueryHint = trimmedSearch.length > 0 && !searchQueryValid;
  const editingProblems = editing ? membershipProblems(context, editing.member, editing.draft) : [];

  return (
    <div className="space-y-6" data-testid="users-view">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--ink)]">{t("usersTitle")}</h1>
          <p className="mt-1 text-sm text-[var(--ink-secondary)]">{t("usersSub")}</p>
        </div>

        {/* Single unified search + filter bar (no duplicate server/local search bars!) */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-56">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--ink-muted)]"
              aria-hidden="true"
            />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              data-testid="users-search-input"
              placeholder={t("filterPlaceholder")}
              aria-label={t("filterPlaceholder")}
              className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] pl-9 pr-3 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)]"
            />
          </div>

          <div role="group" aria-label={t("status")} className="inline-flex rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] p-1">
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

      <div className="space-y-2">
        <nav
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-4 py-2.5"
          aria-label={t("usersTitle")}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={loading || !searchQueryValid}
              title={
                trimmedSearch.length === 0
                  ? locale === "fr"
                    ? "Saisissez un filtre pour lancer une recherche serveur"
                    : "Enter a filter term to search on the server"
                  : showInvalidQueryHint
                    ? locale === "fr"
                      ? "Format de recherche non valide"
                      : "Invalid search query format"
                    : undefined
              }
              onClick={() => setPosition({ query: trimmedSearch, cursors: [null] })}
            >
              {locale === "fr" ? "Rechercher sur le contrôle" : "Search on server"}
            </Button>
            {position.query ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={loading}
                onClick={() => {
                  setSearch("");
                  setPosition({ query: "", cursors: [null] });
                }}
              >
                {locale === "fr" ? "Effacer la recherche" : "Clear search"}
              </Button>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {position.cursors.length > 1 ? (
              <Button
                size="sm"
                disabled={loading}
                onClick={() => setPosition({ ...position, cursors: position.cursors.slice(0, -1) })}
              >
                {t("usagePrevPage")}
              </Button>
            ) : null}
            <span className="inline-flex min-h-8 items-center px-2 text-xs font-medium text-[var(--ovpt-text-secondary)] tabular-nums">
              {t("usagePageLabel")} {position.cursors.length}
            </span>
            {!error && nextCursor ? (
              <Button
                size="sm"
                disabled={loading}
                onClick={() => setPosition({ ...position, cursors: [...position.cursors, nextCursor] })}
              >
                {t("next")}
              </Button>
            ) : null}
          </div>
        </nav>

        {showInvalidQueryHint ? (
          <p
            role="status"
            data-testid="users-search-hint"
            className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] px-3.5 py-2 text-xs text-[var(--amber-ink)]"
          >
            {locale === "fr"
              ? "Format de recherche serveur non accepté : utilisez uniquement des caractères imprimables sans caractères de contrôle (longueur bornée)."
              : "Server search format not accepted: use printable characters without control characters within the allowed length."}
          </p>
        ) : null}
      </div>

      {loading ? (
        <TableSkeleton rows={4} />
      ) : error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-5 py-4 text-sm text-[var(--rose-ink)]"
        >
          <span>{error}</span>
          <Button variant="secondary" size="sm" onClick={() => void load()}>
            {t("retry")}
          </Button>
        </div>
      ) : filtered.length === 0 && (nextCursor || position.cursors.length > 1) ? (
        <EmptyState
          icon={<Users className="h-6 w-6" />}
          title={locale === "fr" ? "Aucune correspondance sur cette page." : "No match on this page."}
          description={
            locale === "fr"
              ? "Affinez le filtre, effacez la recherche ou parcourez une autre page du registre."
              : "Adjust the filter, clear the search, or browse another registry page."
          }
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {search || statusFilter !== "all" ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setSearch("");
                    setStatusFilter("all");
                  }}
                >
                  {locale === "fr" ? "Réinitialiser les filtres" : "Reset filters"}
                </Button>
              ) : null}
              {position.cursors.length > 1 ? (
                <Button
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
        <EmptyState icon={<Users className="h-6 w-6" />} title={t("noUsersTitle")} description={t("noUsersDesc")} />
      ) : (
        <Card className="overflow-hidden">
          <div className="ag-table-wrap" tabIndex={0} role="region" aria-label={t("usersTitle")}>
            <table className="ag-table ag-table-stack">
              <thead>
                <tr>
                  <th>{t("userColumn")}</th>
                  <th>{t("status")}</th>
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
                      label: locale === "fr" ? "Identifiant d'appartenance" : "Membership ID",
                      value: member.membership_id,
                    },
                    {
                      label: locale === "fr" ? "Révision" : "Revision",
                      value: member.revision,
                    },
                    ...(member.principal.kind === "human_oidc"
                      ? [
                          {
                            label: locale === "fr" ? "Émetteur OIDC" : "OIDC Issuer",
                            value: member.principal.issuer,
                          },
                          {
                            label: locale === "fr" ? "Sujet OIDC" : "OIDC Subject",
                            value: member.principal.subject,
                          },
                        ]
                      : [
                          {
                            label: locale === "fr" ? "Identifiant d'installation" : "Installation ID",
                            value: member.principal.installation_id,
                          },
                          {
                            label: locale === "fr" ? "Identifiant de compte" : "Account ID",
                            value: member.principal.account_id,
                          },
                        ]),
                  ];
                  return (
                    <tr key={member.membership_id}>
                      {/* Human display name ONLY — ZERO raw OIDC UUID under the name! */}
                      <td data-label={t("userColumn")}>
                        <div className="flex items-center gap-3">
                          <span
                            aria-hidden="true"
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--ovpt-surface-elevated)] border border-[var(--ovpt-border)] text-xs font-bold text-[var(--ovpt-text-primary)]"
                          >
                            {initials || <UserCheck className="h-4 w-4" />}
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span
                                className="font-semibold text-[var(--ovpt-text-primary)] truncate"
                                title={member.display_name}
                              >
                                {member.display_name}
                              </span>
                              {member.own ? <Badge tone="indigo">{t("youBadge")}</Badge> : null}
                            </div>
                            <p className="text-xs text-[var(--ink-muted)]">
                              {humanPrincipalAuthBadge(member.principal, locale)}
                              {!member.account_active ? ` · ${t("inactive")}` : ""}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td data-label={t("status")}>
                        <Badge tone={member.active ? "emerald" : "amber"} dot>
                          {member.active ? t("active") : t("inactive")}
                        </Badge>
                      </td>
                      <td data-label={t("permissionsColumn")}>
                        <Badge tone="neutral">
                          <Shield className="h-3 w-3" aria-hidden="true" />
                          <span>
                            {formatCount(member.capabilities.length, locale, {
                              fr: ["capacité", "capacités"],
                              en: ["capability", "capabilities"],
                            })}
                          </span>
                        </Badge>
                      </td>
                      <td data-label={t("actions")}>
                        <div className="flex items-center justify-end gap-2">
                          <TechDetailsButton
                            title={member.display_name}
                            label={t("techDetailsShort")}
                            entries={techEntries}
                          />
                          {!member.own && canManage ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              data-testid="users-edit-btn"
                              onClick={() => {
                                setSaveError(null);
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
      <NativeDialog
        open={editing !== null}
        onClose={() => {
          setSaveError(null);
          setEditing(null);
        }}
        title={editing ? `${t("editMembership")} · ${editing.member.display_name}` : ""}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setSaveError(null);
                setEditing(null);
              }}
              disabled={saving}
            >
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              loading={saving}
              disabled={!editing || editingProblems.length > 0}
              onClick={() => void handleSave()}
            >
              {t("saveChanges")}
            </Button>
          </>
        }
      >
        {editing ? (
          <div className="space-y-4">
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
                  {locale === "fr"
                    ? "Impossible d'appliquer ce changement pour le moment :"
                    : "Cannot apply this change yet:"}
                </p>
                <ul className="list-disc pl-4 space-y-0.5">
                  {editingProblems.map((problem) => (
                    <li key={problem}>
                      {locale === "fr" ? MEMBERSHIP_PROBLEM_TEXT[problem] : MEMBERSHIP_PROBLEM_EN[problem]}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="flex items-center justify-between rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-3">
              <span className="text-sm font-medium text-[var(--ovpt-text-primary)]">{t("active")}</span>
              <ToggleSwitch
                checked={editing.draft.active}
                onCheckedChange={(checked) =>
                  setEditing((prev) => (prev ? { ...prev, draft: { ...prev.draft, active: checked } } : null))
                }
                aria-label={t("active")}
              />
            </div>

            <div className="max-h-[48vh] overflow-y-auto space-y-2 pr-1">
              {(() => {
                const selectedSet = new Set(editing.draft.capabilities);
                return capabilityChoices(context, editing.member).map((choice) => {
                  const checked = selectedSet.has(choice.capability);
                  const disabled = !checked && !choice.addable;
                  const reasonText =
                    disabled && choice.reason
                      ? locale === "fr"
                        ? CHOICE_REASON[choice.reason]
                        : CHOICE_REASON_EN[choice.reason]
                      : null;
                  return (
                    <label
                      key={choice.capability}
                      className={cn(
                        "flex items-start justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] px-3.5 py-2.5 text-sm",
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
                          <span className="mt-0.5 block text-xs text-[var(--ovpt-text-secondary)]">
                            {reasonText}
                          </span>
                        ) : null}
                      </span>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={(e) =>
                          setEditing((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  draft: toggleCapability(prev.draft, choice.capability, e.target.checked),
                                }
                              : null,
                          )
                        }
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
