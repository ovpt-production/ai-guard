import { useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight, Code2, Copy, ShieldCheck } from "lucide-react";
import { NativeDialog } from "./Dialog.tsx";
import { Button } from "./Button.tsx";
import { useToast } from "./Toast.tsx";
import { useI18n } from "../i18n/index.tsx";
import { cn } from "./cn.ts";
import { createPortal } from "react-dom";

export interface TechDetailEntry {
  label: string;
  value: string;
  copyable?: boolean;
  monospace?: boolean;
}

export function CopyIdButton({
  value,
  label,
  compact = false,
  "data-testid": dataTestId,
}: {
  value: string;
  label?: string;
  compact?: boolean;
  "data-testid"?: string;
}) {
  const [copied, setCopied] = useState(false);
  const attempt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useLayoutEffect(() => {
    setCopied(false);
    return () => {
      attempt.current += 1;
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [value]);
  const toast = useToast();
  const { t } = useI18n();

  const handleCopy = async () => {
    const current = ++attempt.current;
    if (timer.current !== null) clearTimeout(timer.current);
    setCopied(false);
    try {
      await navigator.clipboard.writeText(value);
      if (current !== attempt.current) return;
      setCopied(true);
      toast.success(t("copied"));
      timer.current = setTimeout(() => {
        if (current === attempt.current) setCopied(false);
      }, 1800);
    } catch {
      if (current === attempt.current) toast.error(t("copyUnavailable"));
    }
  };

  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => void handleCopy()}
      aria-label={label ?? t("copyId")}
      data-testid={dataTestId}
      className={cn("h-7 px-2 text-xs text-[var(--ink-secondary)]", compact && "px-1.5")}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 text-[var(--emerald-solid)]" aria-hidden="true" />
      ) : (
        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
      )}
      {!compact ? <span>{label ?? t("copyId")}</span> : null}
    </Button>
  );
}

/**
 * Collapsed-by-default drawer for technical IDs (UUIDs, SHA-256 digests, audit receipts, raw JSON).
 * Guarantees zero raw machine identifiers clutter primary surfaces while keeping full auditability 1 click away.
 */
export function TechDetailsButton({
  title,
  subtitle,
  entries,
  detached = false,
  rawJson,
  label,
  ariaLabel,
  className,
  "data-testid": dataTestId,
}: {
  title?: string;
  subtitle?: string;
  entries: TechDetailEntry[];
  detached?: boolean;
  rawJson?: unknown;
  label?: string;
  ariaLabel?: string;
  className?: string;
  "data-testid"?: string;
}) {
  const [open, setOpen] = useState(false);
  // A row can move when the next page snapshot arrives. Moving an open
  // dialog with it would silently remove the dialog from the top layer.
  const place = (drawer: React.ReactElement) =>
    open && detached && typeof document !== "undefined" && document.body?.nodeType === 1
      ? createPortal(drawer, document.body)
      : drawer;
  const { t, locale } = useI18n();
  const filtered = entries.filter((e) => e.value.trim().length > 0);
  const copyLabelFor = (entryLabel: string) =>
    t("EgressPolicyWizardModal.msg_6d6afd", { v0: t("copyValue"), v1: entryLabel });
  // AUI-4640 / AUI-4754: Qualify repeated "Preuve technique" buttons using explicit ariaLabel or title.
  const visibleLabel = label ?? t("techDetailsShort");
  const resolvedAriaLabel =
    ariaLabel ?? (title && title.trim() !== visibleLabel.trim() ? `${visibleLabel} — ${title}` : undefined);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={resolvedAriaLabel}
        data-testid={dataTestId}
        className={cn(
          "inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--bg-subtle)] px-3 py-2 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] transition-colors cursor-pointer",
          className,
        )}
      >
        <ShieldCheck className="h-3.5 w-3.5 text-[var(--ink-muted)]" aria-hidden="true" />
        <span>{visibleLabel}</span>
        <ChevronRight className="h-3.5 w-3.5 text-[var(--ink-muted)]" aria-hidden="true" />
      </button>

      {place(<NativeDialog
        open={open}
        onClose={() => setOpen(false)}
        variant="drawer"
        title={title ?? label ?? t("techDetails")}
        subtitle={subtitle}
        dataTestId={dataTestId ? `${dataTestId}-dialog` : "tech-details-dialog"}
      >
        <div className="space-y-4">
          {filtered.length > 0 ? (
            <dl className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--surface)]">
              {filtered.map((entry, idx) => (
                <div key={`${entry.label}-${idx}`} className="flex items-start justify-between gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                      {entry.label}
                    </dt>
                    <dd
                      className={cn(
                        "mt-1 text-xs text-[var(--ink)] break-all",
                        entry.monospace !== false && "font-mono",
                      )}
                    >
                      {entry.value}
                    </dd>
                  </div>
                  {entry.copyable !== false ? (
                    <CopyIdButton value={entry.value} label={copyLabelFor(entry.label)} compact />
                  ) : null}
                </div>
              ))}
            </dl>
          ) : null}

          {rawJson !== undefined ? (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] overflow-hidden">
              <div className="flex items-center justify-between px-3.5 py-2 border-b border-[var(--border)]">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                  <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
                  JSON
                </span>
                <CopyIdButton value={JSON.stringify(rawJson, null, 2)} label="JSON" />
              </div>
              <pre className="p-3.5 text-xs font-mono text-[var(--ink-secondary)] overflow-x-auto max-h-80">
                {JSON.stringify(rawJson, null, 2)}
              </pre>
            </div>
          ) : null}
        </div>
      </NativeDialog>)}
    </>
  );
}

/** Inline collapsible disclosure (closed by default) for technical metadata inside a detail drawer. */
export function TechDetailsInline({
  entries,
  rawJson,
  label,
  "data-testid": dataTestId,
}: {
  entries: TechDetailEntry[];
  rawJson?: unknown;
  label?: string;
  "data-testid"?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const { t, locale } = useI18n();
  const filtered = entries.filter((e) => e.value.trim().length > 0);
  if (filtered.length === 0 && rawJson === undefined) return null;
  const copyLabelFor = (entryLabel: string) =>
    t("EgressPolicyWizardModal.msg_6d6afd", { v0: t("copyValue"), v1: entryLabel });

  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        data-testid={dataTestId}
        className="flex w-full items-center justify-between px-4 py-3 text-left text-xs font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer"
      >
        <span className="inline-flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-[var(--ink-muted)]" aria-hidden="true" />
          {label ?? t("techDetails")}
        </span>
        <ChevronRight
          className={cn("h-4 w-4 text-[var(--ink-muted)] transition-transform", expanded && "rotate-90")}
          aria-hidden="true"
        />
      </button>
      {expanded ? (
        <div className="border-t border-[var(--border)] bg-[var(--surface)] p-3.5 space-y-3">
          {filtered.map((entry, idx) => (
            <div key={`${entry.label}-${idx}`} className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                  {entry.label}
                </p>
                <p className="mt-0.5 text-xs font-mono text-[var(--ink)] break-all">{entry.value}</p>
              </div>
              {entry.copyable !== false ? (
                <CopyIdButton value={entry.value} label={copyLabelFor(entry.label)} compact />
              ) : null}
            </div>
          ))}
          {rawJson !== undefined ? (
            <pre className="rounded-lg bg-[var(--bg-subtle)] p-3 text-xs font-mono text-[var(--ink-secondary)] overflow-x-auto max-h-60">
              {JSON.stringify(rawJson, null, 2)}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
