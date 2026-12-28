import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, CornerDownLeft, Search } from "lucide-react";
import { formatCount } from "../human-display.ts";
import { NativeDialog } from "../ui/Dialog.tsx";
import { cn } from "../ui/cn.ts";
import { useI18n } from "../i18n/index.tsx";

const PALETTE_VISIBLE_THRESHOLD = 6;

export interface PaletteAction {
  id: string;
  label: string;
  group: string;
  keywords?: string;
  icon?: ReactNode;
  onSelect: () => void;
}

export function CommandPaletteModal({
  open,
  onClose,
  actions,
}: {
  open: boolean;
  onClose: () => void;
  actions: PaletteAction[];
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState<{ index: number; id: string; query: string } | null>(null);
  const [scrollRemaining, setScrollRemaining] = useState<number | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const fieldRef = useRef<HTMLInputElement>(null);
  const focusedRow = useRef<HTMLLIElement | null>(null);
  const { t, locale } = useI18n();
  const hadEmptyRef = useRef(false);

  useEffect(() => {
    if (open) {
      setQuery("");
      setCursor(null);
      setScrollRemaining(null);
    }
  }, [open]);

  const filtered = useMemo(() => {
    const term = query.trim().normalize("NFC").toLowerCase();
    if (!term) return actions;
    return actions.filter((a) =>
      `${a.label} ${a.group} ${a.keywords ?? ""}`.normalize("NFC").toLowerCase().includes(term),
    );
  }, [actions, query]);
  const lastIndex = Math.max(0, filtered.length - 1);
  const selection = cursor?.query === query ? cursor : null;
  const requested = selection?.index ?? 0;
  const updated = selection && filtered[requested]?.id !== selection.id
    ? filtered.findIndex((item) => item.id === selection.id)
    : requested;
  const activeIndex = Math.min(lastIndex, updated < 0 ? requested : updated);
  const active = filtered[activeIndex];
  const setActiveIndex = (index: number) => {
    if (filtered[index]) setCursor({ index, id: filtered[index].id, query });
  };

  useEffect(() => {
    if (open && focusedRow.current && !focusedRow.current.isConnected) {
      focusedRow.current = null;
      if (document.activeElement === document.body) fieldRef.current?.focus();
    }
    if (!open || !active) {
      if (cursor) setCursor(null);
      return;
    }
    if (cursor?.index !== activeIndex || cursor.id !== active.id || cursor.query !== query) {
      setCursor({ index: activeIndex, id: active.id, query });
    }
    const row = listRef.current?.children?.[activeIndex];
    row?.scrollIntoView?.({ block: "nearest" });
  }, [open, query, activeIndex, active, cursor]);

  const updateScrollCue = () => {
    const el = listRef.current;
    if (!el || filtered.length === 0) {
      setScrollRemaining(0);
      return;
    }
    if (el.scrollHeight > 0 && el.clientHeight > 0) {
      if (el.scrollHeight <= el.clientHeight + 2 || el.scrollTop + el.clientHeight >= el.scrollHeight - 2) {
        setScrollRemaining(0);
        return;
      }
      const avgRowHeight = el.scrollHeight / filtered.length;
      const visibleEnd = Math.min(filtered.length, Math.max(1, Math.floor((el.scrollTop + el.clientHeight) / Math.max(1, avgRowHeight))));
      setScrollRemaining(Math.max(1, filtered.length - visibleEnd));
      return;
    }
    setScrollRemaining(null);
  };

  useEffect(() => {
    if (!open) return;
    updateScrollCue();
  }, [open, filtered.length, activeIndex]);

  const runSelected = (item: PaletteAction | undefined) => {
    if (!item) return;
    onClose();
    item.onSelect();
  };

  const activeOptionId = filtered[activeIndex] ? `palette-opt-${filtered[activeIndex].id}` : undefined;
  const isEmpty = filtered.length === 0;
  if (isEmpty) hadEmptyRef.current = true;
  const statusAnnouncement = isEmpty
    ? t("noResults")
    : query.trim() || hadEmptyRef.current
      ? locale === "fr"
        ? `${filtered.length} commande${filtered.length > 1 ? "s" : ""} disponible${filtered.length > 1 ? "s" : ""}`
        : `${filtered.length} command${filtered.length > 1 ? "s" : ""} available`
      : "";
  const visibleCountLabel = query.trim()
    ? locale === "fr"
      ? `${filtered.length} sur ${formatCount(actions.length, "fr", { fr: ["commande", "commandes"], en: ["command", "commands"] })}`
      : `${filtered.length} of ${formatCount(actions.length, "en", { fr: ["commande", "commandes"], en: ["command", "commands"] })}`
    : formatCount(filtered.length, locale, {
        fr: ["commande", "commandes"],
        en: ["command", "commands"],
      });
  const fallbackRemaining =
    filtered.length > PALETTE_VISIBLE_THRESHOLD
      ? Math.max(0, filtered.length - Math.max(PALETTE_VISIBLE_THRESHOLD, activeIndex + 1))
      : 0;
  const remainingBelow = scrollRemaining !== null ? scrollRemaining : fallbackRemaining;
  const showMoreIndicator = !isEmpty && remainingBelow > 0;

  return (
    <NativeDialog open={open} onClose={onClose} title={t("commandPaletteTitle")} className="max-w-lg" dataTestId="command-palette-modal">
      <div className="space-y-3">
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--ovpt-text-secondary)]"
            aria-hidden="true"
          />
          <input
            type="search"
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            data-dialog-focus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            data-testid="palette-search-input"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex(Math.min(lastIndex, activeIndex + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex(Math.max(0, activeIndex - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                runSelected(filtered[activeIndex]);
              }
            }}
            placeholder={t("commandPalettePlaceholder")}
            aria-label={t("commandPalettePlaceholder")}
            ref={fieldRef}
            aria-controls={listId}
            aria-activedescendant={activeOptionId}
            className="h-11 min-h-[44px] w-full rounded-xl border border-[var(--ovpt-control-border)] bg-[var(--ovpt-surface)] pl-9 pr-3 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)]"
          />
        </div>

        <p
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="palette-status"
          className={isEmpty ? "py-8 text-center text-xs text-[var(--ovpt-text-secondary)]" : "sr-only"}
        >
          {statusAnnouncement}
        </p>

        {!isEmpty ? (
          <div
            data-testid="palette-count-bar"
            className="flex items-center justify-between gap-2 px-1 text-xs text-[var(--ovpt-text-secondary)] tabular-nums"
          >
            <span>{visibleCountLabel}</span>
            <span>{locale === "fr" ? "↑↓ naviguer · Entrée ouvrir" : "↑↓ navigate · Enter open"}</span>
          </div>
        ) : null}

        <ul
          id={listId}
          ref={listRef}
          onScroll={updateScrollCue}
          className={cn("max-h-[296px] overflow-y-auto space-y-1 p-1.5", isEmpty && "hidden")}
          role="listbox"
          aria-label={t("commandPaletteListLabel")}
        >
          {filtered.map((item, idx) => {
            const isActive = idx === activeIndex;
            return (
              <li
                key={item.id}
                id={`palette-opt-${item.id}`}
                role="option"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                data-testid={`palette-action-${item.id}`}
                onClick={() => runSelected(item)}
                onFocus={(event) => {
                  focusedRow.current = event.currentTarget;
                  setActiveIndex(idx);
                }}
                onBlur={(event) => {
                  if (event.relatedTarget) focusedRow.current = null;
                }}
                onMouseMove={() => {
                  if (idx !== activeIndex && !listRef.current?.contains(document.activeElement)) {
                    setActiveIndex(idx);
                  }
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                    event.preventDefault();
                    const next = event.key === "ArrowUp" ? Math.max(0, idx - 1) : Math.min(lastIndex, idx + 1);
                    (listRef.current?.children[next] as HTMLElement | undefined)?.focus();
                  } else if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    runSelected(item);
                  }
                }}
                className={cn(
                  "flex min-h-[44px] w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-[var(--focus-ring)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]",
                  isActive
                    ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)] font-semibold border border-[var(--ovpt-accent)]"
                    : "text-[var(--ovpt-text-primary)] border border-transparent hover:bg-[var(--ovpt-surface-elevated)]",
                )}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
                    {item.icon ?? null}
                  </span>
                  <span className="truncate">{item.label}</span>
                </span>
                <span
                  className={cn(
                    "flex items-center gap-2 shrink-0 text-xs",
                    isActive ? "text-[var(--ovpt-accent-subtle-ink)]" : "text-[var(--ovpt-text-secondary)]",
                  )}
                >
                  <span>{item.group}</span>
                  {isActive ? <CornerDownLeft className="h-3.5 w-3.5" aria-hidden="true" /> : null}
                </span>
              </li>
            );
          })}
        </ul>

        {showMoreIndicator ? (
          <div
            data-testid="palette-more-indicator"
            className="flex items-center justify-center gap-1.5 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ovpt-text-secondary)] tabular-nums"
          >
            <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              {locale === "fr"
                ? `Défilez ou utilisez ↓ pour voir la suite (${formatCount(remainingBelow, "fr", { fr: ["autre", "autres"], en: ["more", "more"] })})`
                : `Scroll or press ↓ to see more (${remainingBelow} more)`}
            </span>
          </div>
        ) : null}
      </div>
    </NativeDialog>
  );
}
