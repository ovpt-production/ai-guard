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
  children,
  footer,
  className,
  dataTestId,
}: NativeDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const programmaticCloseRef = useRef(false);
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
    const handleClose = () => {
      el.returnValue = "";
      if (programmaticCloseRef.current || el.open) {
        programmaticCloseRef.current = false;
        return;
      }
      onClose();
    };
    // UX-50: Light-dismiss ONLY when clicking directly on the dialog backdrop (`e.target === el`),
    // never when clicking a descendant popover or select extending outside the dialog's bounding box.
    let pressedBackdrop = false;
    const onPointerDown = (e: PointerEvent) => {
      pressedBackdrop = e.target === el;
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedBackdrop && e.target === el) el.close();
      pressedBackdrop = false;
    };
    el.addEventListener("close", handleClose);
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointerup", onPointerUp);
    return () => {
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
      data-testid={dataTestId}
      className={cn(variantClass, className)}
      {...({ closedby: "any" } as Record<string, string>)}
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
              onClick={() => ref.current?.close()}
              aria-label={t("close")}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] transition-colors cursor-pointer"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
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
  dataTestId?: string;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      title={title}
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
            data-testid={dataTestId ? `${dataTestId}-confirm` : undefined}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-sm text-[var(--ovpt-text-secondary)] leading-relaxed">{body}</p>
      {children ? <div className="mt-4">{children}</div> : null}
    </NativeDialog>
  );
}
