import { useOptionalI18n } from "../i18n/index.tsx";
import { cn } from "./cn.ts";

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cn("ag-skeleton rounded-lg", className)} />;
}

export function KpiGridSkeleton({
  count = 4,
  label,
  "data-testid": dataTestId,
}: {
  count?: number;
  label?: string;
  "data-testid"?: string;
}) {
  const i18n = useOptionalI18n();
  const loadingText = label ?? i18n?.t("loading") ?? "Chargement…";
  return (
    <div role="status" aria-live="polite" aria-busy="true" data-testid={dataTestId}>
      <span className="sr-only">{loadingText}</span>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4" aria-hidden="true">
        {Array.from({ length: count }).map((_, i) => (
          <div key={i} className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-8 w-20" />
            <Skeleton className="h-3 w-36" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function TableSkeleton({
  rows = 4,
  label,
  "data-testid": dataTestId,
}: {
  rows?: number;
  label?: string;
  "data-testid"?: string;
}) {
  const i18n = useOptionalI18n();
  const loadingText = label ?? i18n?.t("loading") ?? "Chargement…";
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      data-testid={dataTestId}
      className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3"
    >
      <span className="sr-only">{loadingText}</span>
      <div aria-hidden="true" className="space-y-3">
        <Skeleton className="h-5 w-48" />
        <div className="space-y-2.5 pt-2">
          {Array.from({ length: rows }).map((_, i) => (
            <Skeleton key={i} className="h-11 w-full rounded-xl" />
          ))}
        </div>
      </div>
    </div>
  );
}
