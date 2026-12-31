import { useEffect, useState } from "react";
import { formatRelativeTime, type relativeTimeFormats } from "../human-display.ts";
import { useI18n } from "../i18n/index.tsx";
import { cn } from "./cn.ts";
import { translateMessage } from "../i18n/locales/index.ts";

// AUI-4388 & AUI-5157: Shared adaptive clock across mounted RelativeTime nodes so future expiries
// cross over to the past without forcing parent re-renders, creating N timers, or scanning O(N²)
// during bulk mount/unmount passes (batched via microtask; immediate stop when empty).
type ClockListener = () => void;
const clockEntries = new Map<ClockListener, number>();
let sharedTimer: ReturnType<typeof setTimeout> | null = null;
let rescheduleQueued = false;
let clockEvalCount = 0;

function nextDelayForTimestamp(targetMs: number, nowMs: number): number {
  clockEvalCount += 1;
  const diffMs = targetMs - nowMs;
  const absMs = Math.abs(diffMs);
  if (diffMs > 0 && diffMs <= 90_000) return Math.max(500, Math.min(1_000, diffMs + 50));
  if (absMs < 60_000) return 1_000;
  if (absMs < 3_600_000) return 15_000;
  return 60_000;
}

function clearSharedTimer() {
  if (sharedTimer !== null) {
    clearTimeout(sharedTimer);
    sharedTimer = null;
  }
}

function scheduleSharedClock() {
  clearSharedTimer();
  if (clockEntries.size === 0) return;
  const nowMs = Date.now();
  let minDelay = 60_000;
  for (const targetMs of clockEntries.values()) {
    const delay = nextDelayForTimestamp(targetMs, nowMs);
    if (delay < minDelay) minDelay = delay;
  }
  sharedTimer = setTimeout(() => {
    sharedTimer = null;
    for (const listener of Array.from(clockEntries.keys())) {
      try {
        listener();
      } catch {
        // Isolate subscriber exceptions
      }
    }
    scheduleSharedClock();
  }, minDelay);
}

function requestScheduleSharedClock() {
  if (clockEntries.size === 0) {
    clearSharedTimer();
    return;
  }
  if (rescheduleQueued) return;
  rescheduleQueued = true;
  queueMicrotask(() => {
    rescheduleQueued = false;
    scheduleSharedClock();
  });
}

export function subscribeRelativeClock(targetMs: number, listener: ClockListener): () => void {
  clockEntries.set(listener, targetMs);
  requestScheduleSharedClock();
  return () => {
    clockEntries.delete(listener);
    requestScheduleSharedClock();
  };
}

export function getRelativeClockStats() {
  return {
    subscriberCount: clockEntries.size,
    hasActiveTimer: sharedTimer !== null,
    rescheduleQueued,
    evalCount: clockEvalCount,
  };
}

export function resetRelativeClockEvalCount() {
  clockEvalCount = 0;
}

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
  const [nowMs, setNowMs] = useState(() => Date.now());
  const parsedMs = iso ? Date.parse(iso) : Number.NaN;

  useEffect(() => {
    if (!Number.isFinite(parsedMs)) return undefined;
    return subscribeRelativeClock(parsedMs, () => setNowMs(Date.now()));
  }, [parsedMs]);

  const { relative, exact } = formatRelativeTime(iso, locale, nowMs, formats);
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
    (showExact ? translateMessage(locale, "RelativeTime.show_relative_time_160769", { v0: exact }) : translateMessage(locale, "RelativeTime.show_exact_timestamp_901336", { v0: relative, v1: exact }));

  return (
    <details
      open={showExact}
      onToggle={(e) => {
        const next = Boolean((e.currentTarget as HTMLDetailsElement | undefined)?.open);
        setShowExact(next);
      }}
      className={cn("inline-block align-middle", className)}
    >
      <summary data-testid="relative-time-disclosure"
        aria-label={accessibleLabel}
        title={exact}
        onClick={(e) => {
          e.stopPropagation();
        }}
        className="inline-flex min-h-[24px] list-none items-center rounded px-1 py-0.5 -mx-1 underline decoration-dotted decoration-current/40 underline-offset-2 hover:decoration-current cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] [&::-webkit-details-marker]:hidden"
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
