import type { ReactNode } from "react";
import { cn } from "./cn.ts";

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
  "data-testid": dataTestId,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <div
      data-testid={dataTestId}
      className={cn(
        "flex w-full flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--ovpt-border-strong)] bg-[var(--ovpt-surface-elevated)] px-6 py-12 text-center",
        className,
      )}
    >
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)] shadow-[var(--ovpt-shadow-sm)]">
        {icon}
      </div>
      <h3 className="mt-4 text-sm font-semibold text-[var(--ovpt-text-primary)]">{title}</h3>
      <p className="mt-1 max-w-xl text-xs text-[var(--ovpt-text-secondary)] leading-relaxed">{description}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}
