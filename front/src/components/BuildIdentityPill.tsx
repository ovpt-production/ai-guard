import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import {
  acquireSharedBuildIdentityStore,
  BuildIdentityAnnouncements,
  identityRows,
  identitySummary,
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

function rowDiverges(
  frontend: FrontendIdentity,
  rows: ReturnType<typeof identityRows>,
  row: ReturnType<typeof identityRows>[number],
): boolean {
  if (row.version === null) return false;
  if (row.version !== frontend.version) return true;
  if (frontend.build.id && row.build?.id && row.build.id !== frontend.build.id) return true;
  if (
    frontend.build.revision &&
    row.build?.revision &&
    row.build.revision.toLowerCase() !== frontend.build.revision.toLowerCase()
  ) {
    return true;
  }
  const peerIds = new Set(rows.flatMap((r) => (r.build?.id ? [r.build.id] : [])));
  const peerRevs = new Set(rows.flatMap((r) => (r.build?.revision ? [r.build.revision.toLowerCase()] : [])));
  if (row.component !== "frontend") {
    if (peerIds.size > 1 && row.build?.id && !frontend.build.id) return true;
    if (peerRevs.size > 1 && row.build?.revision && !frontend.build.revision) return true;
  }
  return false;
}

/** UX-20: Admin-only build identity trigger with accessible label and >= 24px target size. */
export function BuildIdentityPill() {
  const { t, locale } = useI18n();
  const storeRef = useRef<BuildIdentityStore | null>(null);
  const announcementsRef = useRef<BuildIdentityAnnouncements | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [state, setState] = useState<ServiceIdentities>({
    dashboard: { kind: "loading" },
    gateway: { kind: "loading" },
  });
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const { store, release } = acquireSharedBuildIdentityStore();
    storeRef.current = store;
    const unsub = store.subscribe(setState);
    return () => {
      unsub();
      release();
    };
  }, []);

  useEffect(() => {
    if (!announcementsRef.current) {
      announcementsRef.current = new BuildIdentityAnnouncements(FRONTEND_IDENTITY, setAnnouncement);
    }
    announcementsRef.current.update(state, locale);
  }, [state, locale]);

  const summary = identitySummary(FRONTEND_IDENTITY, state, locale);
  const rows = identityRows(FRONTEND_IDENTITY, state, locale);
  const dots: ("match" | "mismatch" | "unknown")[] = [
    FRONTEND_IDENTITY.build.id ? "match" : "unknown",
    dotTone(FRONTEND_IDENTITY, state.dashboard),
    dotTone(FRONTEND_IDENTITY, state.gateway),
  ];

  const shortStatus = summary.mismatch
    ? t("buildMismatch")
    : state.dashboard.kind === "loading" || state.gateway.kind === "loading"
      ? t("buildLoading")
      : summary.complete
        ? summary.message
        : t("buildIncomplete");

  return (
    <>
      <span
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="build-identity-announcement"
      >
        {announcement}
      </span>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`${t("buildIdentityTitle")} — OVPT · AI-Guard ${FRONTEND_IDENTITY.version} (${shortStatus})`}
        className="inline-flex min-h-8 max-w-full flex-wrap items-center gap-2 rounded-full border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-1 text-xs text-[var(--ovpt-text-secondary)] hover:border-[var(--ovpt-border-strong)] hover:text-[var(--ovpt-text-primary)] transition-colors cursor-pointer"
      >
        <span className="font-semibold text-[var(--ovpt-text-primary)] tabular-nums">
          OVPT · AI-Guard {FRONTEND_IDENTITY.version}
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
          <Button variant="secondary" size="sm" onClick={() => void storeRef.current?.refresh()}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            {t("refresh")}
          </Button>
        }
      >
        <div className="space-y-3">
          {rows.map((row) => {
            const divergent = rowDiverges(FRONTEND_IDENTITY, rows, row);
            return (
              <div
                key={row.component}
                data-component={row.component}
                data-divergent={divergent ? "true" : "false"}
                className={cn(
                  "rounded-xl border px-4 py-3 flex items-start justify-between gap-3",
                  divergent
                    ? "border-[var(--rose-border)] bg-[var(--rose-bg)]"
                    : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface)]",
                )}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-semibold text-[var(--ovpt-text-primary)]">{row.label}</p>
                    {divergent ? (
                      <Badge tone="rose">{locale === "fr" ? "Divergent" : "Divergent"}</Badge>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-xs text-[var(--ovpt-text-secondary)]">{row.message}</p>
                  {row.version !== null ? (
                    <p className="mt-1 text-[11px] font-mono text-[var(--ovpt-text-secondary)] break-all">
                      {locale === "fr" ? "Révision : " : "Revision: "}
                      {row.build?.revision ? (
                        <span title={row.build.revision}>{row.build.revision}</span>
                      ) : (
                        <span>{locale === "fr" ? "indisponible" : "unavailable"}</span>
                      )}
                    </p>
                  ) : null}
                </div>
                <div className="text-right tabular-nums shrink-0">
                  <p className="text-xs font-semibold text-[var(--ovpt-text-primary)]">{row.version ?? "—"}</p>
                  {row.build?.id ? (
                    <p className="mt-0.5 text-[11px] font-mono text-[var(--ovpt-text-secondary)]">{row.build.id}</p>
                  ) : row.version !== null ? (
                    <p className="mt-0.5 text-[11px] text-[var(--ovpt-text-secondary)]">
                      {locale === "fr" ? "Build inconnu" : "Unknown build"}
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
