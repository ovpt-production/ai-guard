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
    try {
      await navigator.clipboard?.writeText(copyPayload);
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

      <NativeDialog
        open={open}
        onClose={() => setOpen(false)}
        title={t("buildIdentityTitle")}
        subtitle={summary.message}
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
            <Button variant="secondary" size="sm" onClick={() => void storeRef.current?.refresh()}>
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
        <div className="space-y-3">
          <div
            data-testid="build-identity-product-summary"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5 text-xs"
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
          {rows.map((row) => {
            const divergent = identityRowDiverges(effectiveFrontend, rows, row);
            const rowRelease = row.release ?? row.version ?? "—";
            return (
              <div
                key={row.component}
                data-component={row.component}
                data-divergent={divergent ? "true" : "false"}
                className={cn(
                  "rounded-xl border px-4 py-3 flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between",
                  divergent
                    ? "border-[var(--rose-border)] bg-[var(--rose-bg)]"
                    : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)]",
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-semibold text-[var(--ovpt-text-primary)]">{row.label}</p>
                    {divergent ? (
                      <Badge tone="rose">{t("BuildIdentityPill.divergent_b9e726")}</Badge>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-xs text-[var(--ovpt-text-secondary)]">{row.message}</p>
                  {row.version !== null ? (
                    <p className="mt-1 text-[11px] font-mono text-[var(--ovpt-text-secondary)] break-all">
                      {t("BuildIdentityPill.revision_b73c31")}
                      {row.build?.revision ? (
                        <span title={row.build.revision}>{row.build.revision}</span>
                      ) : (
                        <span>{t("BuildIdentityPill.unavailable_427da6")}</span>
                      )}
                    </p>
                  ) : null}
                </div>
                <div className="min-w-0 sm:max-w-[45%] sm:text-right tabular-nums">
                  <p className="text-xs font-semibold text-[var(--ovpt-text-primary)]">{rowRelease}</p>
                  {row.build?.id ? (
                    <p className="mt-0.5 text-[11px] font-mono text-[var(--ovpt-text-secondary)] break-all">{row.build.id}</p>
                  ) : row.version !== null ? (
                    <p className="mt-0.5 text-[11px] text-[var(--ovpt-text-secondary)]">
                      {t("BuildIdentityPill.unknown_build_772565")}
                    </p>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </NativeDialog>
    </>
  );
}
