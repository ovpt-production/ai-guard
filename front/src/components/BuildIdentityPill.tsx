import { useEffect, useRef, useState } from "react";
import { Check, Copy, RefreshCw } from "lucide-react";
import {
  acquireSharedBuildIdentityStore,
  BuildIdentityAnnouncements,
  formatCopyableIdentity,
  formatReleaseTag,
  identityRowDiverges,
  identityRows,
  identitySummary,
  resolveEffectiveFrontend,
  shortRevisionTag,
  type BuildIdentityStore,
  type FrontendIdentity,
  type IdentityReading,
  type ServiceIdentities,
} from "../build-identity.ts";
import { FRONTEND_IDENTITY } from "../frontend-version.ts";
import { NativeDialog } from "../ui/Dialog.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { useI18n } from "../i18n/index.tsx";
import { getLocaleDefinition } from "../i18n/locales/index.ts";

function dotTone(frontend: FrontendIdentity, reading: IdentityReading): "match" | "mismatch" | "unknown" {
  if (reading.kind !== "available") return "unknown";
  const sameVersion = reading.identity.version === frontend.version;
  const sameId = !frontend.build.id || !reading.identity.build.id || frontend.build.id === reading.identity.build.id;
  const sameRev =
    !frontend.build.revision ||
    !reading.identity.build.revision ||
    frontend.build.revision.toLowerCase() === reading.identity.build.revision.toLowerCase();
  if (!sameVersion || !sameId || !sameRev) return "mismatch";
  return frontend.build.id && reading.identity.build.id ? "match" : "unknown";
}

/** UX-20 / OVPT-VERSION-1: Admin build identity trigger & modal with real CalVer tag and 1-click copy. */
export function BuildIdentityPill({
  announce = true,
  onOpenConfiguration,
}: {
  announce?: boolean;
  onOpenConfiguration?: () => void;
} = {}) {
  const { t, locale } = useI18n();
  const storeRef = useRef<BuildIdentityStore | null>(null);
  const announcementsRef = useRef<BuildIdentityAnnouncements | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [copied, setCopied] = useState(false);
  const [state, setState] = useState<ServiceIdentities>({
    dashboard: { kind: "loading" },
    gateway: { kind: "loading" },
    checkedAt: null,
  });
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const { store, release } = acquireSharedBuildIdentityStore();
    storeRef.current = store;
    const unsub = store.subscribe(setState);
    return () => {
      unsub();
      release();
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!announce) return;
    if (!announcementsRef.current) {
      announcementsRef.current = new BuildIdentityAnnouncements(FRONTEND_IDENTITY, setAnnouncement);
    }
    announcementsRef.current.update(state, locale);
  }, [state, locale, announce]);

  const effectiveFrontend = resolveEffectiveFrontend(FRONTEND_IDENTITY, state);
  const displayRelease = formatReleaseTag(effectiveFrontend.version, effectiveFrontend.release) ?? effectiveFrontend.version;
  const rawRevision =
    effectiveFrontend.build.revision ??
    (state.dashboard.kind === "available" ? state.dashboard.identity.build.revision : null) ??
    (state.gateway.kind === "available" ? state.gateway.identity.build.revision : null);
  const revTag = shortRevisionTag(rawRevision);
  const copyPayload = formatCopyableIdentity(FRONTEND_IDENTITY, state);

  const summary = identitySummary(FRONTEND_IDENTITY, state, locale);
  const rows = identityRows(FRONTEND_IDENTITY, state, locale);
  const dots: ("match" | "mismatch" | "unknown")[] = [
    effectiveFrontend.build.id ? "match" : "unknown",
    dotTone(effectiveFrontend, state.dashboard),
    dotTone(effectiveFrontend, state.gateway),
  ];

  const shortStatus = summary.mismatch
    ? t("buildMismatch")
    : state.dashboard.kind === "loading" || state.gateway.kind === "loading"
      ? t("buildLoading")
      : summary.complete
        ? summary.message
        : t("buildIncomplete");

  const handleCopyIdentity = async () => {
    if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
      return;
    }
    try {
      await navigator.clipboard.writeText(copyPayload);
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable in restricted browser context
    }
  };

  return (
    <>
      {announce ? (
        <span
          className="sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="build-identity-announcement"
        >
          {announcement}
        </span>
      ) : null}
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-testid="build-identity-pill"
        aria-label={`${t("buildIdentityTitle")} — OVPT · AI-Guard ${displayRelease} (${shortStatus})`}
        className="inline-flex min-h-8 max-w-full flex-wrap items-center gap-2 rounded-full border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-1 text-xs text-[var(--ovpt-text-secondary)] hover:border-[var(--ovpt-border-strong)] hover:text-[var(--ovpt-text-primary)] transition-colors cursor-pointer"
      >
        <span className="font-semibold text-[var(--ovpt-text-primary)] tabular-nums" data-testid="build-identity-release">
          OVPT · AI-Guard {displayRelease}
        </span>
        <span className="inline-flex items-center gap-1" aria-hidden="true">
          {dots.map((tone, i) => (
            <span
              key={i}
              className={cn(
                "h-2 w-2 rounded-full",
                tone === "match"
                  ? "bg-[var(--emerald-solid)]"
                  : tone === "mismatch"
                    ? "bg-[var(--rose-solid)]"
                    : "bg-[var(--amber-solid)]",
              )}
            />
          ))}
        </span>
        <span className="text-[var(--ovpt-text-secondary)] truncate max-w-[180px] sm:max-w-none">{shortStatus}</span>
      </button>

      <NativeDialog dataTestId="build-identity-title-dialog"
        open={open}
        onClose={() => setOpen(false)}
        title={t("buildIdentityTitle")}
        subtitle={summary.message}
        className="max-w-2xl"
        footer={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              data-testid="build-identity-copy-btn"
              onClick={() => void handleCopyIdentity()}
            >
              {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
              <span>
                {copied
                  ? t("BuildIdentityPill.copied_4d474c")
                  : t("BuildIdentityPill.copy_version_7e1c14")}
              </span>
            </Button>
            <Button data-testid="build-identity-btn-refresh" variant="secondary" size="sm" onClick={() => void storeRef.current?.refresh()}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              {t("refresh")}
            </Button>
            {onOpenConfiguration ? (
              <Button
                variant="secondary"
                size="sm"
                data-testid="m321-open-config-from-build"
                onClick={() => {
                  setOpen(false);
                  onOpenConfiguration();
                }}
              >
                {t("m321.shell.openConfiguration")}
              </Button>
            ) : null}
          </div>
        }
      >
        <div className="space-y-4">
          <div
            data-testid="build-identity-product-summary"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-4 py-3 text-xs"
          >
            <div className="space-y-0.5 min-w-0">
              <p className="font-semibold text-[var(--ovpt-text-primary)]">OVPT · AI-Guard</p>
              <p className="font-mono text-[11px] text-[var(--ovpt-text-secondary)] tabular-nums">
                {displayRelease}
                {revTag ? ` · ${revTag}` : ""}
              </p>
            </div>
            {state.checkedAt ? (
              <p className="text-[11px] text-[var(--ovpt-text-secondary)] tabular-nums">
                {t("BuildIdentityPill.last_checked_0c52d0")}
                <time dateTime={state.checkedAt}>
                  {new Intl.DateTimeFormat(getLocaleDefinition(locale).intlTag, {
                    day: "2-digit",
                    month: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                  }).format(new Date(state.checkedAt))}
                </time>
              </p>
            ) : null}
          </div>

          <div className="overflow-x-auto rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)]">
            <table data-testid="build-identity-table" className="w-full border-collapse text-left text-xs">
              <thead className="hidden sm:table-header-group border-b border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-text-secondary)]">
                <tr>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    {t("m322.versions.colService")}
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-medium">
                    {t("m322.versions.colVersion")}
                  </th>
                  <th scope="col" className="px-3 py-2.5 font-medium">
                    {t("m322.versions.colRevision")}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-right font-medium">
                    {t("m322.versions.colStatus")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--ovpt-border)]">
                {rows.map((row) => {
                  const ok = row.version !== null;
                  const divergent = identityRowDiverges(effectiveFrontend, rows, row);
                  const rowRelease = row.release ?? row.version ?? "—";
                  const rowShortRev = shortRevisionTag(row.build?.revision);
                  const showDistinctBuildId = Boolean(row.build?.id && row.build.id !== rowShortRev);
                  return (
                    <tr
                      key={row.component}
                      data-component={row.component}
                      data-divergent={divergent ? "true" : "false"}
                      className={cn(
                        "block sm:table-row px-4 py-3 sm:p-0 transition-colors",
                        divergent ? "bg-[var(--rose-bg)]" : "hover:bg-[var(--ovpt-surface-elevated)]/60",
                      )}
                    >
                      <th scope="row" className="block sm:table-cell sm:px-4 sm:py-3 font-normal align-top">
                        <p className="font-semibold text-[var(--ovpt-text-primary)]">{row.label}</p>
                        <p className="mt-0.5 text-[11px] text-[var(--ovpt-text-secondary)] leading-snug">
                          {row.message}
                        </p>
                      </th>
                      <td className="mt-2 sm:mt-0 inline-block sm:table-cell sm:px-3 sm:py-3 align-top tabular-nums">
                        <span className="font-mono font-semibold text-[var(--ovpt-text-primary)]">{rowRelease}</span>
                      </td>
                      <td className="mt-1 sm:mt-0 block sm:table-cell sm:px-3 sm:py-3 align-top tabular-nums">
                        {ok ? (
                          <div className="space-y-0.5">
                            <span
                              className={cn(
                                "font-mono text-[11px] text-[var(--ovpt-text-primary)]",
                                rowShortRev ? "whitespace-nowrap" : "break-all",
                              )}
                              title={row.build?.revision ?? undefined}
                            >
                              {rowShortRev ?? row.build?.revision ?? t("BuildIdentityPill.unavailable_427da6")}
                              {row.build?.revision && rowShortRev ? (
                                <span className="sr-only"> ({row.build.revision})</span>
                              ) : null}
                            </span>
                            {showDistinctBuildId && row.build?.id ? (
                              <p className="font-mono text-[11px] text-[var(--ovpt-text-secondary)] break-all">
                                {row.build.id}
                              </p>
                            ) : !row.build?.id ? (
                              <p className="text-[11px] text-[var(--ovpt-text-secondary)]">
                                {t("BuildIdentityPill.unknown_build_772565")}
                              </p>
                            ) : null}
                          </div>
                        ) : (
                          <span className="text-[var(--ovpt-text-secondary)]">—</span>
                        )}
                      </td>
                      <td className="mt-2 sm:mt-0 block sm:table-cell sm:px-4 sm:py-3 sm:text-right align-top">
                        <Badge data-testid={`build-identity-badge-divergent-item-${row.component}`} tone={divergent ? "rose" : ok ? "emerald" : "amber"} dot>
                          {divergent
                            ? t("BuildIdentityPill.divergent_b9e726")
                            : ok
                              ? t("m322.versions.statusAligned")
                              : t("unavailable")}
                        </Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </NativeDialog>
    </>
  );
}
