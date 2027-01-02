import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Plus, Search, X } from "lucide-react";
import { Badge } from "./Badge.tsx";
import { cn } from "./cn.ts";
import { useI18n } from "../i18n/index.tsx";

function comparable(text: string) {
  return text.normalize("NFC").toLowerCase();
}

export interface ComboboxOption {
  value: string;
  label: string;
  hint?: string;
  badge?: string;
  keywords?: string;
}

/**
 * Accessible, filterable Select / Combobox promoted into the browser Top Layer via
 * `popover="manual"` + CSS Anchor Positioning (UX-04 / UX-24 / UX-49).
 * Zero inline styles (`style-src 'self'` CSP safe), zero clipping inside `<dialog>.showModal()`.
 */
export function Combobox({
  id,
  value,
  onChange,
  options,
  placeholder,
  searchPlaceholder,
  emptyLabel,
  ariaLabel,
  ariaInvalid = false,
  ariaErrorMessage,
  disabled = false,
  allowCustom = false,
  customOptionLabel,
  className,
  dataTestId,
}: {
  id?: string;
  value: string;
  onChange: (nextValue: string, matchedOption?: ComboboxOption) => void;
  options: ComboboxOption[];
  placeholder: string;
  searchPlaceholder?: string;
  emptyLabel?: string;
  ariaLabel: string;
  ariaInvalid?: boolean;
  ariaErrorMessage?: string;
  disabled?: boolean;
  allowCustom?: boolean;
  customOptionLabel?: (query: string) => string;
  className?: string;
  dataTestId?: string;
}) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState<{
    index: number;
    value: string | undefined;
    query: string;
  } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listboxId = useId();
  const valueId = useId();

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value],
  );

  // AUI-4318 / M338-AIG-D032: Detect homonymous options (same label, hint, and badge) and derive a stable distinct disambiguator.
  const disambiguatorMap = useMemo(() => {
    const groups = new Map<string, ComboboxOption[]>();
    for (const opt of options) {
      const sig = `${comparable(opt.label)}|${comparable(opt.hint ?? "")}|${comparable(opt.badge ?? "")}`;
      const list = groups.get(sig);
      if (list) list.push(opt);
      else groups.set(sig, [opt]);
    }
    const map = new Map<string, string>();
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const nonEmpty = group.map((opt) => opt.value.trim()).filter(Boolean);
      const uniqueValues = new Set(nonEmpty);
      const maxLen = nonEmpty.reduce((m, s) => Math.max(m, s.length), 0);
      let prefixLen = 8;
      let chosen: Map<string, string> | null = null;
      while (prefixLen + 5 < maxLen) {
        const candidate = new Map<string, string>();
        const seen = new Set<string>();
        let collides = false;
        for (const raw of uniqueValues) {
          const shortRef =
            raw.length > prefixLen + 4
              ? `${raw.slice(0, prefixLen)}…${raw.slice(-4)}`
              : raw;
          if (seen.has(shortRef)) {
            collides = true;
            break;
          }
          seen.add(shortRef);
          candidate.set(raw, `#${shortRef}`);
        }
        if (!collides) {
          chosen = candidate;
          break;
        }
        prefixLen += 4;
      }
      for (const raw of uniqueValues) {
        map.set(raw, chosen?.get(raw) ?? `#${raw}`);
      }
    }
    return map;
  }, [options]);

  const disambiguatorFor = (opt: ComboboxOption): string | null => {
    const raw = opt.value.trim();
    if (!raw) return null;
    return disambiguatorMap.get(raw) ?? null;
  };

  const filtered = useMemo(() => {
    const term = comparable(query.trim());
    if (!term) return options;
    return options.filter((opt) =>
      comparable(`${opt.label} ${opt.value} ${opt.hint ?? ""} ${opt.badge ?? ""} ${opt.keywords ?? ""}`)
        .includes(term),
    );
  }, [options, query]);

  const trimmedQuery = query.trim();
  const canUseCustom = useMemo(() => {
    if (!allowCustom || !trimmedQuery) return false;
    const candidate = comparable(trimmedQuery);
    return !options.some((opt) => comparable(opt.value) === candidate);
  }, [allowCustom, options, trimmedQuery]);

  const totalCount = filtered.length + (canUseCustom ? 1 : 0);
  const lastIndex = Math.max(0, totalCount - 1);
  const requestedIndex = useMemo(() => {
    if (!cursor || cursor.query !== query) {
      // AUI-4644: On open without filter, highlight the currently selected option instead of jumping to index 0.
      if (!query.trim() && value) {
        const currentIdx = filtered.findIndex((opt) => opt.value === value);
        if (currentIdx >= 0) return currentIdx;
      }
      return 0;
    }
    if (cursor.value === undefined && canUseCustom) return filtered.length;
    if (cursor.value !== undefined && filtered[cursor.index]?.value === cursor.value) return cursor.index;
    const requested = cursor.value ?? trimmedQuery;
    const exact = filtered.findIndex((opt) => opt.value === requested);
    if (exact >= 0) return exact;
    if (cursor.value !== undefined) return cursor.index;

    // A matching option can replace a custom entry during a refresh.
    const candidate = trimmedQuery.normalize("NFC").toLowerCase();
    const match = filtered.findIndex((opt) => opt.value.normalize("NFC").toLowerCase() === candidate);
    return match < 0 ? cursor.index : match;
  }, [cursor, query, filtered, canUseCustom, trimmedQuery, value]);
  const activeIndex = Math.max(0, Math.min(requestedIndex, lastIndex));
  const setActiveIndex = (index: number) => setCursor({ index, value: filtered[index]?.value, query });

  useEffect(() => {
    if (!open || totalCount === 0) {
      if (cursor) setCursor(null);
      return;
    }
    const nextVal = filtered[activeIndex]?.value;
    if (cursor?.index !== activeIndex || cursor.value !== nextVal || cursor.query !== query) {
      setCursor({ index: activeIndex, value: nextVal, query });
    }
  }, [open, query, cursor, totalCount, activeIndex, filtered]);

  // Promote dropdown panel into Top Layer via Popover API (UX-04: escapes <dialog> clipping).
  useEffect(() => {
    const el = panelRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (!el || typeof el.showPopover !== "function" || typeof el.hidePopover !== "function") return;
    if (open) {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch {
        // Fallback positioning remains active if Popover API rejects
      }
      return () => {
        try {
          if (el.matches(":popover-open")) el.hidePopover();
        } catch {
          // Ignore teardown errors
        }
      };
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onOutsideClick = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onOutsideClick);
    return () => document.removeEventListener("mousedown", onOutsideClick);
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const openPanel = () => {
    if (disabled) return;
    setCursor(null);
    setOpen(true);
    setQuery("");
    queueMicrotask(() => inputRef.current?.focus());
  };

  const closeAndRefocus = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const commitOption = (opt: ComboboxOption) => {
    onChange(opt.value, opt);
    closeAndRefocus();
    setQuery("");
  };

  const commitCustom = () => {
    if (!trimmedQuery) return;
    onChange(trimmedQuery);
    closeAndRefocus();
    setQuery("");
  };

  const activeDescendantId =
    open && totalCount > 0 ? `${listboxId}-opt-${activeIndex}` : undefined;

  useEffect(() => {
    if (!activeDescendantId) return;
    const active = inputRef.current?.ownerDocument?.getElementById?.(activeDescendantId);
    if (!active) return;
    const list = active.parentElement;
    if (!list) return;
    const item = active.getBoundingClientRect();
    const box = list.getBoundingClientRect();
    if (item.top < box.top) list.scrollTop += item.top - box.top;
    else if (item.bottom > box.bottom) list.scrollTop += item.bottom - box.bottom;
  }, [activeDescendantId, query]);

  const selectedDisambiguator = selectedOption ? disambiguatorFor(selectedOption) : null;
  const displayedValue = selectedOption
    ? selectedDisambiguator
      ? `${selectedOption.label} (${selectedDisambiguator})`
      : selectedOption.label
    : value || placeholder;
  const trimmedAriaLabel = ariaLabel.trim();
  const describeChoice = Boolean(
    trimmedAriaLabel &&
      displayedValue &&
      trimmedAriaLabel !== displayedValue &&
      !trimmedAriaLabel.endsWith(" " + displayedValue),
  );
  // AUI-3195: Keep a single role="combobox" (the search input when open); the trigger is a distinct disclosure button.
  const triggerAriaLabel = open
    ? t("Combobox.close_list_47b321", { v0: ariaLabel })
    : ariaLabel;

  return (
    <div
      ref={containerRef}
      className={cn("ag-combobox relative", className)}
      onBlur={(event) => {
        if (open && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        id={id}
        type="button"
        ref={triggerRef}
        aria-expanded={open}
        aria-controls={listboxId}
        aria-haspopup="listbox"
        aria-label={triggerAriaLabel}
        aria-describedby={describeChoice ? valueId : undefined}
        aria-invalid={ariaInvalid || undefined}
        aria-errormessage={ariaInvalid ? ariaErrorMessage : undefined}
        disabled={disabled}
        data-testid={dataTestId}
        onClick={() => (open ? setOpen(false) : openPanel())}
        className={cn(
          "ag-combobox-trigger flex min-h-[44px] h-11 w-full items-center justify-between gap-2 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 text-left text-sm text-[var(--ovpt-text-primary)] shadow-[var(--ovpt-shadow-sm)] transition-colors hover:bg-[var(--ovpt-surface-elevated)] hover:border-[var(--ovpt-control-border-hover)] cursor-pointer disabled:cursor-not-allowed disabled:opacity-100 disabled:bg-[var(--ovpt-surface-muted)] disabled:text-[var(--ovpt-text-secondary)]",
          ariaInvalid && "border-[var(--ovpt-danger-border)]",
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span
            id={valueId}
            className={cn("truncate", !selectedOption && !value && "text-[var(--ovpt-text-muted)]")}
          >
            {displayedValue}
          </span>
          {selectedOption?.badge ? (
            <Badge tone="neutral" data-testid={dataTestId ? `${dataTestId}-selected-badge` : undefined}>
              {selectedOption.badge}
            </Badge>
          ) : null}
        </span>
        <ChevronDown
          className={cn("h-4 w-4 shrink-0 text-[var(--ovpt-text-secondary)] transition-transform", open && "rotate-180")}
          aria-hidden="true"
        />
      </button>

      {open ? (
        <div
          ref={panelRef}
          popover="manual"
          className="ag-combobox-panel absolute left-0 right-0 top-full z-40"
          data-testid={dataTestId ? `${dataTestId}-panel` : undefined}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.nativeEvent?.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            closeAndRefocus();
          }}
        >
          <div className="relative mb-1.5">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ovpt-text-secondary)]"
              aria-hidden="true"
            />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded={open}
              aria-autocomplete="list"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent?.isComposing) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  closeAndRefocus();
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActiveIndex(totalCount === 0 ? 0 : (activeIndex + 1) % totalCount);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActiveIndex(totalCount === 0 ? 0 : (activeIndex - 1 + totalCount) % totalCount);
                } else if (e.key === "Home") {
                  e.preventDefault();
                  setActiveIndex(0);
                } else if (e.key === "End") {
                  e.preventDefault();
                  setActiveIndex(Math.max(0, totalCount - 1));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  if (activeIndex < filtered.length && filtered[activeIndex]) {
                    commitOption(filtered[activeIndex]);
                  } else if (canUseCustom) {
                    commitCustom();
                  }
                }
              }}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={
                searchPlaceholder ??
                (t("Combobox.filter_or_search_65c45a"))
              }
              aria-label={ariaLabel}
              aria-controls={listboxId}
              aria-activedescendant={activeDescendantId}
              aria-invalid={ariaInvalid || undefined}
              aria-errormessage={ariaInvalid ? ariaErrorMessage : undefined}
              data-testid={dataTestId ? `${dataTestId}-search` : undefined}
              className={cn(
                "h-9 w-full rounded-lg border border-[var(--ovpt-control-border)] bg-[var(--ovpt-surface)] pl-8 pr-9 text-xs text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)]",
                ariaInvalid && "border-[var(--ovpt-danger-border)]",
              )}
            />
            {query ? (
              <button
                type="button"
                data-testid={dataTestId ? `${dataTestId}-clear` : "combobox-clear-btn"}
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
                aria-label={t("clearSearch")}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 flex h-[26px] w-[26px] min-h-[26px] min-w-[26px] items-center justify-center rounded text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <ul
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            data-testid={dataTestId ? `${dataTestId}-listbox` : undefined}
            className="max-h-60 overflow-y-auto space-y-0.5"
          >
            {filtered.length === 0 && !canUseCustom ? (
              <li className="px-3 py-4 text-center text-xs text-[var(--ovpt-text-secondary)]">
                {emptyLabel ?? t("noResults")}
              </li>
            ) : null}

            {filtered.map((opt, idx) => {
              const selected = opt.value === value;
              const active = idx === activeIndex;
              const disambiguator = disambiguatorFor(opt);
              return (
                <li
                  key={opt.value}
                  id={`${listboxId}-opt-${idx}`}
                  role="option"
                  tabIndex={-1}
                  aria-selected={selected}
                  onMouseMove={() => { if (!active) setActiveIndex(idx); }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => commitOption(opt)}
                  data-testid={dataTestId ? `${dataTestId}-option-${opt.value}` : undefined}
                  className={cn(
                    "flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors cursor-pointer select-none",
                    active
                      ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)] font-medium"
                      : "text-[var(--ovpt-text-primary)] hover:bg-[var(--ovpt-surface-elevated)]",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className={cn("truncate", selected && "font-semibold")}>{opt.label}</span>
                      {disambiguator ? (
                        <span className="shrink-0 font-mono text-[10px] text-[var(--ovpt-text-secondary)]">
                          {disambiguator}
                        </span>
                      ) : null}
                      {opt.badge ? (
                        <span className="shrink-0 rounded-md border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ovpt-text-secondary)]">
                          {opt.badge}
                        </span>
                      ) : null}
                    </div>
                    {opt.hint ? (
                      <p
                        className={cn(
                          "mt-0.5 truncate text-[11px]",
                          active ? "text-[var(--ovpt-accent-subtle-ink)]" : "text-[var(--ovpt-text-secondary)]",
                        )}
                      >
                        {opt.hint}
                      </p>
                    ) : null}
                  </div>
                  {selected ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : null}
                </li>
              );
            })}

            {canUseCustom ? (
              <li
                id={`${listboxId}-opt-${filtered.length}`}
                role="option"
                tabIndex={-1}
                aria-selected={false}
                onMouseMove={() => { if (activeIndex !== filtered.length) setActiveIndex(filtered.length); }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={commitCustom}
                data-testid={dataTestId ? `${dataTestId}-custom` : undefined}
                className={cn(
                  "flex w-full items-center gap-2 rounded-lg border-t border-[var(--ovpt-border)] px-2.5 py-2 text-left text-xs font-medium cursor-pointer select-none",
                  activeIndex === filtered.length
                    ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)]"
                    : "text-[var(--ovpt-text-primary)] hover:bg-[var(--ovpt-surface-elevated)]",
                )}
              >
                <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {customOptionLabel
                    ? customOptionLabel(trimmedQuery)
                    : t("Combobox.custom_entry_064466", { v0: trimmedQuery })}
                </span>
              </li>
            ) : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
