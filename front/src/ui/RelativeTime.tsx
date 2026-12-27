import { useState } from "react";
import { formatRelativeTime, type relativeTimeFormats } from "../human-display.ts";
import { useI18n } from "../i18n/index.tsx";
import { cn } from "./cn.ts";

export function RelativeTime({
  iso,
  className,
  formats,
}: {
  iso: string | null | undefined;
  className?: string;
  formats?: ReturnType<typeof relativeTimeFormats>;
}) {
  const { locale } = useI18n();
  const [showExact, setShowExact] = useState(false);
  const { relative, exact } = formatRelativeTime(iso, locale, undefined, formats);
  const canToggleExact = Boolean(iso && exact && exact !== relative);

  if (!canToggleExact) {
    return (
      <time
        dateTime={iso ?? undefined}
        title={exact}
        className={cn("tabular-nums whitespace-nowrap", className)}
      >
        {relative}
      </time>
    );
  }

  const accessibleLabel =
    locale === "fr"
      ? showExact
        ? `${exact} (afficher la date relative)`
        : `${relative} — ${exact} (afficher la date exacte)`
      : showExact
        ? `${exact} (show relative time)`
        : `${relative} — ${exact} (show exact timestamp)`;

  return (
    <details
      open={showExact}
      onToggle={(e) => {
        const next = Boolean((e.currentTarget as HTMLDetailsElement | undefined)?.open);
        setShowExact(next);
      }}
      className={cn("inline-block align-baseline", className)}
    >
      <summary
        aria-label={accessibleLabel}
        title={exact}
        onClick={(e) => {
          e.stopPropagation();
        }}
        className="inline-flex list-none items-baseline rounded px-0.5 -mx-0.5 underline decoration-dotted decoration-current/40 underline-offset-2 hover:decoration-current cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] [&::-webkit-details-marker]:hidden"
      >
        <time
          dateTime={iso ?? undefined}
          title={exact}
          className="tabular-nums whitespace-nowrap"
        >
          {showExact ? exact : relative}
        </time>
      </summary>
    </details>
  );
}
