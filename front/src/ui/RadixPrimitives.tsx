import * as Tabs from "@radix-ui/react-tabs";
import * as Switch from "@radix-ui/react-switch";
import * as Tooltip from "@radix-ui/react-tooltip";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cn } from "./cn.ts";

export { Tabs, DropdownMenu };

export function TooltipProvider({ children }: { children: ReactNode }) {
  return <Tooltip.Provider delayDuration={250}>{children}</Tooltip.Provider>;
}

export function InfoTooltip({
  content,
  children,
  container,
}: {
  content: ReactNode;
  children: ReactNode;
  container?: HTMLElement | null;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [dialogContainer, setDialogContainer] = useState<HTMLElement | null>(null);

  useEffect(() => {
    if (container !== undefined) return;
    const hostDialog = anchorRef.current?.closest?.("dialog");
    if (hostDialog instanceof HTMLElement) {
      setDialogContainer(hostDialog);
    }
  }, [container]);

  const portalContainer = container ?? dialogContainer ?? undefined;

  return (
    <span ref={anchorRef} className="inline-flex items-center">
      <Tooltip.Root>
        <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
        <Tooltip.Portal container={portalContainer}>
          <Tooltip.Content
            sideOffset={6}
            className="z-50 max-w-xs rounded-lg border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-popover)] px-2.5 py-1.5 text-xs text-[var(--ovpt-text-primary)] shadow-[var(--ovpt-shadow-md)]"
          >
            {content}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </span>
  );
}

export function ToggleSwitch({
  checked,
  onCheckedChange,
  disabled,
  id,
  "aria-label": ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  "aria-label"?: string;
}) {
  return (
    <Switch.Root
      id={id}
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={ariaLabel}
      className={cn(
        "relative inline-flex h-[26px] min-h-[26px] w-[46px] shrink-0 cursor-pointer items-center rounded-full border transition-colors",
        "disabled:cursor-not-allowed disabled:opacity-60",
        checked
          ? "border-[var(--ovpt-accent)] bg-[var(--ovpt-accent)]"
          : "border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-muted)]",
      )}
    >
      <Switch.Thumb
        className={cn(
          "pointer-events-none block h-[20px] w-[20px] rounded-full bg-[var(--ovpt-surface)] shadow-sm transition-transform",
          checked ? "translate-x-[22px]" : "translate-x-[2px]",
        )}
      />
    </Switch.Root>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
}

/**
 * UX-03 / UX-53: Strict-CSP-safe accessible select built on Radix DropdownMenu (`modal={false}` + RadioGroup)
 * with Top-Layer `<dialog>` portal container resolution (`closest("dialog")`), OVPT v2 WCAG AA tokens,
 * and ZERO dynamic `<style>` injection (`style-src 'self'`).
 */
export function RadixSelect({
  value,
  onValueChange,
  options,
  placeholder,
  disabled,
  ariaLabel,
  id,
  className,
  dataTestId,
}: {
  value: string;
  onValueChange: (val: string) => void;
  options: SelectOption[];
  placeholder: string;
  disabled?: boolean;
  ariaLabel?: string;
  id?: string;
  className?: string;
  dataTestId?: string;
}) {
  const current = options.find((o) => o.value === value);
  const labelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [dialogContainer, setDialogContainer] = useState<HTMLElement | null>(null);

  useEffect(() => {
    const hostDialog = triggerRef.current?.closest?.("dialog");
    if (hostDialog instanceof HTMLElement) {
      setDialogContainer(hostDialog);
    }
  }, []);

  const displayed = current?.label ?? placeholder;
  const name = ariaLabel?.trim();
  const describeChoice = Boolean(name && name !== displayed && !name.endsWith(" " + displayed));

  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild disabled={disabled}>
        <button
          ref={triggerRef}
          id={id}
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          aria-describedby={describeChoice ? labelId : undefined}
          data-testid={dataTestId}
          className={cn(
            "inline-flex min-h-[44px] h-11 items-center justify-between gap-2 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 text-sm text-[var(--ovpt-text-primary)] shadow-[var(--ovpt-shadow-sm)] hover:bg-[var(--ovpt-surface-elevated)] hover:border-[var(--ovpt-control-border-hover)] cursor-pointer disabled:opacity-100 disabled:bg-[var(--ovpt-surface-muted)] disabled:text-[var(--ovpt-text-secondary)] disabled:cursor-not-allowed",
            className,
          )}
        >
          <span id={labelId} className={cn("truncate", !current && "text-[var(--ovpt-text-muted)]")}>
            {displayed}
          </span>
          <ChevronDown className="h-4 w-4 shrink-0 text-[var(--ovpt-text-secondary)]" aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal container={dialogContainer ?? undefined}>
        <DropdownMenu.Content
          align="start"
          sideOffset={4}
          className="z-50 max-h-64 min-w-[180px] overflow-y-auto rounded-xl border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-popover)] p-1 shadow-[var(--ovpt-shadow-md)]"
        >
          <DropdownMenu.RadioGroup value={value} onValueChange={onValueChange}>
            {options.map((opt) => (
              <DropdownMenu.RadioItem
                key={opt.value}
                value={opt.value}
                className="relative flex cursor-pointer select-none items-center justify-between gap-3 rounded-lg px-3 py-2 text-sm text-[var(--ovpt-text-primary)] outline-none data-[highlighted]:bg-[var(--ovpt-surface-elevated)] data-[state=checked]:font-medium"
              >
                <div className="min-w-0">
                  <span className="block truncate">{opt.label}</span>
                  {opt.hint ? <p className="text-xs text-[var(--ovpt-text-secondary)]">{opt.hint}</p> : null}
                </div>
                <DropdownMenu.ItemIndicator>
                  <Check className="h-4 w-4 text-[var(--ovpt-ok-solid)] shrink-0" aria-hidden="true" />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
