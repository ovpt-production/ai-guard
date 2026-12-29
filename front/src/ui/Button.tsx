import { forwardRef, type ButtonHTMLAttributes } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "./cn.ts";

export type ButtonVariant = "primary" | "accent" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg" | "icon";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
}

const VARIANT_STYLES: Record<ButtonVariant, string> = {
  primary:
    "bg-[var(--ovpt-accent)] text-[var(--ovpt-accent-ink)] border border-transparent hover:bg-[var(--ovpt-accent-hover)] hover:shadow-[0_0_0_2px_var(--ovpt-volt-ring)] shadow-[var(--ovpt-shadow-sm)]",
  accent:
    "bg-[var(--ovpt-volt)] text-[var(--ovpt-volt-ink)] border border-[var(--ovpt-volt-deep)] hover:bg-[var(--ovpt-volt-hover)] font-semibold shadow-[var(--ovpt-shadow-sm)]",
  secondary:
    "bg-[var(--ovpt-surface)] text-[var(--ovpt-text-primary)] border border-[var(--ovpt-border-control)] hover:bg-[var(--ovpt-surface-elevated)] hover:border-[var(--ovpt-control-border-hover)] shadow-[var(--ovpt-shadow-sm)]",
  ghost:
    "bg-transparent text-[var(--ovpt-text-secondary)] border border-transparent hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)]",
  danger:
    "bg-[var(--ovpt-danger-solid)] text-[var(--ovpt-danger-solid-ink)] border border-transparent hover:brightness-95 shadow-[var(--ovpt-shadow-sm)]",
};

const SIZE_STYLES: Record<ButtonSize, string> = {
  sm: "min-h-[44px] px-3 text-xs gap-1.5 rounded-lg",
  md: "min-h-[44px] px-4 text-sm gap-2 rounded-lg",
  lg: "min-h-[48px] px-5 text-sm gap-2 rounded-xl",
  icon: "min-h-[44px] min-w-[44px] p-0 rounded-lg",
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant = "secondary", size = "md", loading = false, disabled, children, type = "button", ...props },
  ref,
) {
  const isDisabled = disabled || loading;
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled}
      aria-busy={loading || undefined}
      aria-disabled={isDisabled || undefined}
      className={cn(
        "inline-flex items-center justify-center font-medium transition-[background-color,border-color,color,box-shadow] select-none whitespace-nowrap",
        loading ? "cursor-wait" : "cursor-pointer",
        "disabled:opacity-100 disabled:bg-[var(--ovpt-surface-muted)] disabled:text-[var(--ovpt-text-secondary)] disabled:border disabled:border-[var(--ovpt-border-control)] disabled:shadow-none disabled:cursor-not-allowed",
        VARIANT_STYLES[variant],
        SIZE_STYLES[size],
        className,
      )}
      {...props}
      onClick={loading ? (event) => {
        event.preventDefault();
        event.stopPropagation();
      } : props.onClick}
    >
      {loading ? (
        <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none shrink-0" aria-hidden="true" />
      ) : null}
      {children}
    </button>
  );
});
