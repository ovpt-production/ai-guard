import { Check, ChevronDown, Globe } from "lucide-react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useI18n, type Locale } from "../i18n/index.tsx";
import { cn } from "../ui/cn.ts";

export interface LanguageSelectorProps {
  /** Stable test identifier for header, login, or mobile placement. */
  "data-testid"?: string;
  /** Layout variant matching header, unauthenticated top-bar, or mobile drawer footer. */
  variant?: "header" | "login" | "mobile";
  /** Additional classes forwarded to the trigger button (preserves responsive visibility contracts). */
  className?: string;
  /** Optional dropdown alignment. */
  align?: "start" | "center" | "end";
  /** Optional callback fired after selecting a locale (e.g. close mobile drawer). */
  onLocaleSelect?: (next: Locale) => void;
}

export function LanguageSelector({
  "data-testid": testId = "header-lang-toggle",
  variant = "header",
  className,
  align = "end",
  onLocaleSelect,
}: LanguageSelectorProps) {
  const { locale, localeMeta, supportedLocales, setLocale, t } = useI18n();
  const activeCode = localeMeta.label;
  const triggerAriaLabel = `${t("currentLanguage", { lang: activeCode })} — ${t("selectLanguage")}`;

  const variantClasses =
    variant === "mobile"
      ? "flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-3 py-2 text-xs font-medium text-[var(--ovpt-text-primary)] hover:border-[var(--ovpt-control-border-hover)] cursor-pointer shrink-0"
      : variant === "login"
        ? "inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-transparent bg-transparent px-2.5 py-1.5 text-xs font-medium text-[var(--ovpt-text-primary)] hover:bg-[var(--ovpt-surface-elevated)] cursor-pointer shrink-0"
        : "inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-lg border border-transparent bg-transparent px-1.5 text-xs font-medium text-[var(--ovpt-text-primary)] hover:bg-[var(--ovpt-surface-elevated)] cursor-pointer shrink-0";

  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          data-testid={testId}
          data-lang-selector="true"
          data-active-locale={locale}
          aria-label={triggerAriaLabel}
          title={t("selectLanguage")}
          className={cn(
            "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ovpt-focus)]",
            variantClasses,
            className,
          )}
        >
          <Globe
            className={cn(
              "shrink-0",
              variant === "header" ? "hidden xl:inline h-3.5 w-3.5" : "h-4 w-4",
            )}
            aria-hidden="true"
          />
          <span className="uppercase font-semibold">{activeCode}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align={align}
          sideOffset={6}
          data-testid={`${testId}-menu`}
          className="z-50 min-w-[168px] rounded-xl border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-popover)] p-1 shadow-[var(--ovpt-shadow-md)] focus:outline-none"
        >
          {supportedLocales.map((entry) => {
            const isActive = entry.code === locale;
            return (
              <DropdownMenu.Item
                key={entry.code}
                data-testid={`${testId}-option-${entry.code}`}
                aria-current={isActive ? "true" : undefined}
                onSelect={() => {
                  setLocale(entry.code as Locale);
                  onLocaleSelect?.(entry.code as Locale);
                }}
                className={cn(
                  "flex cursor-pointer items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-xs outline-none transition-colors",
                  isActive
                    ? "bg-[var(--ovpt-accent-subtle)] font-semibold text-[var(--ovpt-accent-subtle-ink)]"
                    : "text-[var(--ovpt-text-primary)] data-[highlighted]:bg-[var(--ovpt-surface-elevated)] focus:bg-[var(--ovpt-surface-elevated)]",
                )}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span className="inline-flex w-6 shrink-0 items-center justify-center rounded border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-1 py-0.5 text-[10px] font-bold uppercase text-[var(--ovpt-text-secondary)]">
                    {entry.label}
                  </span>
                  <span className="truncate">{entry.nativeLabel}</span>
                </span>
                {isActive ? (
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : null}
              </DropdownMenu.Item>
            );
          })}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
