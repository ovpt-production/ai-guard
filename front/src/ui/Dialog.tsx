import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { useI18n } from "../i18n/index.tsx";

export interface NativeDialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  variant?: "modal" | "drawer" | "drawer-left";
  busy?: boolean;
  guardClose?: boolean;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  dataTestId?: string;
}

/**
 * Accessible top-layer modal/drawer using native <dialog> + showModal() per Modern Web Guidance.
 * Benefits: native Esc handling, focus containment, inert background, focus restoration,
 * Top-Layer safe backdrop dismiss (`e.target === el`), `<h1>` heading, and ZERO dynamic `<style>` injection.
 */
export function NativeDialog({
  open,
  onClose,
  title,
  subtitle,
  variant = "modal",
  busy = false,
  guardClose = false,
  children,
  footer,
  className,
  dataTestId,
}: NativeDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const programmaticCloseRef = useRef(false);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const guardCloseRef = useRef(guardClose);
  guardCloseRef.current = guardClose;
  const titleId = useId();
  const { t } = useI18n();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open) {
      programmaticCloseRef.current = false;
      if (!el.open) {
        try {
          el.showModal();
        } catch {
          el.setAttribute("open", "");
        }
        // React mounts the children before the closed native dialog can receive focus.
        el.querySelector<HTMLElement>("[data-dialog-focus]:not(:disabled)")?.focus();
      }
    } else if (el.open) {
      programmaticCloseRef.current = true;
      el.close();
    }
  }, [open]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handleCancel = (e: Event) => {
      if (busyRef.current) {
        e.preventDefault();
        return;
      }
      if (guardCloseRef.current) {
        e.preventDefault();
        onClose();
      }
    };
    const handleClose = () => {
      el.returnValue = "";
      if (programmaticCloseRef.current || el.open) {
        programmaticCloseRef.current = false;
        return;
      }
      if (busyRef.current) {
        try {
          if (!el.open) el.showModal();
        } catch {
          el.setAttribute("open", "");
        }
        return;
      }
      if (guardCloseRef.current) {
        try {
          if (!el.open) el.showModal();
        } catch {
          el.setAttribute("open", "");
        }
        onClose();
        return;
      }
      onClose();
    };
    // UX-50: Light-dismiss ONLY when clicking directly on the dialog backdrop (`e.target === el`),
    // never when clicking a descendant popover or select extending outside the dialog's bounding box,
    // and never while an in-flight confirmation/operation is busy.
    let pressedBackdrop = false;
    const onPointerDown = (e: PointerEvent) => {
      pressedBackdrop = !busyRef.current && e.target === el;
    };
    const onPointerUp = (e: PointerEvent) => {
      if (!busyRef.current && pressedBackdrop && e.target === el) {
        if (guardCloseRef.current) {
          onClose();
        } else {
          el.close();
        }
      }
      pressedBackdrop = false;
    };
    el.addEventListener("cancel", handleCancel);
    el.addEventListener("close", handleClose);
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointerup", onPointerUp);
    return () => {
      el.removeEventListener("cancel", handleCancel);
      el.removeEventListener("close", handleClose);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointerup", onPointerUp);
    };
  }, [onClose]);

  const variantClass =
    variant === "drawer"
      ? "ag-drawer"
      : variant === "drawer-left"
        ? "ag-drawer ag-drawer-left"
        : "ag-dialog";

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      data-testid={dataTestId}
      className={cn(variantClass, className)}
      {...({ closedby: busy ? "none" : guardClose ? "closerequest" : "any" } as Record<string, string>)}
    >
      {open ? (
        <div className="flex flex-col min-h-0 flex-1 w-full max-h-full">
          <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-[var(--ovpt-border)] shrink-0">
            <div className="min-w-0">
              {variant === "modal" ? (
                <h1
                  id={titleId}
                  className="text-lg font-semibold tracking-tight text-[var(--ovpt-text-primary)] m-0"
                >
                  {title}
                </h1>
              ) : (
                <h2
                  id={titleId}
                  className="text-lg font-semibold tracking-tight text-[var(--ovpt-text-primary)] m-0"
                >
                  {title}
                </h2>
              )}
              {subtitle ? (
                <p className="mt-0.5 text-xs text-[var(--ovpt-text-secondary)]">{subtitle}</p>
              ) : null}
            </div>
            <button
              type="button"
              data-testid={dataTestId ? `${dataTestId}-close` : "dialog-close-btn"}
              onClick={() => {
                if (busy) return;
                if (guardClose) {
                  onClose();
                  return;
                }
                ref.current?.close();
              }}
              aria-label={t("close")}
              aria-disabled={busy || undefined}
              className={cn(
                "flex h-11 w-11 min-h-[44px] min-w-[44px] -mr-2 -my-1.5 shrink-0 items-center justify-center rounded-lg text-[var(--ovpt-text-secondary)] transition-colors",
                busy
                  ? "opacity-50 cursor-not-allowed"
                  : "hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer",
              )}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
            <div
              aria-hidden="true"
              data-testid="dialog-scroll-hint"
              className={cn(
                "pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t to-transparent",
                variant === "modal" ? "from-[var(--ovpt-popover)]" : "from-[var(--ovpt-surface)]",
              )}
            />
          </div>
          {footer ? (
            <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-3.5 border-t border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] rounded-b-[13px] shrink-0">
              {footer}
            </div>
          ) : null}
        </div>
      ) : null}
    </dialog>
  );
}

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  body,
  confirmLabel,
  confirmVariant = "primary",
  loading = false,
  confirmDisabled = false,
  dataTestId,
  children,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  body: string;
  confirmLabel: string;
  confirmVariant?: "primary" | "accent" | "danger";
  loading?: boolean;
  confirmDisabled?: boolean;
  dataTestId?: string;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      title={title}
      busy={loading}
      dataTestId={dataTestId}
      footer={
        <>
          {/* Autofocus on the safe action (Cancel) per Modern Web Guidance */}
          <Button
            variant="secondary"
            onClick={onClose}
            data-dialog-focus
            disabled={loading}
            data-testid={dataTestId ? `${dataTestId}-cancel` : undefined}
          >
            {t("cancel")}
          </Button>
          <Button
            variant={confirmVariant}
            onClick={onConfirm}
            loading={loading}
            disabled={loading || confirmDisabled}
            data-testid={dataTestId ? `${dataTestId}-confirm` : undefined}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-sm text-[var(--ovpt-text-secondary)] leading-relaxed">{body}</p>
      {children ? <div className="mt-4">{children}</div> : null}
      {loading ? (
        <p
          role="status"
          aria-live="polite"
          data-testid={dataTestId ? `${dataTestId}-busy-status` : undefined}
          className="mt-3 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-2 text-xs text-[var(--ovpt-text-secondary)]"
        >
          {t("confirmInProgressNotice")}
        </p>
      ) : null}
    </NativeDialog>
  );
}
