import { memo } from "react";
import { PolarAngleAxis, RadialBar, RadialBarChart, ResponsiveContainer } from "recharts";
import type { SummaryQuota } from "../../summary-model.ts";
import { formatGibibytes, formatGroupedInteger } from "../../human-display.ts";
import { useI18n } from "../../i18n/index.tsx";
import { cn } from "../../ui/cn.ts";
import { getLocaleDefinition, translateMessage } from "../../i18n/locales/index.ts";

function exactPct(held: bigint, max: bigint): { pct: number; level: "normal" | "warn" | "danger" | "zero" } {
  if (max <= 0n) return { pct: 0, level: held > 0n ? "danger" : "zero" };
  const raw = Number((held * 1000n) / max) / 10;
  const pct = Math.min(100, Math.max(0, raw));
  const level = held > max || raw >= 90 ? "danger" : raw >= 70 ? "warn" : "normal";
  return { pct, level };
}

function displayedPct(held: bigint, max: bigint, pct: number, locale: "fr" | "en"): string {
  if (max === 0n) return "—";
  if (held > max) {
    // Limit only the arc to its domain. Keep the ratio exact in the text.
    const tenths = (held * 1000n) / max;
    if (tenths === 1000n) return "> 100%";
    const whole = formatGroupedInteger((tenths / 10n).toString(), locale);
    const decimal = tenths % 10n;
    return whole + (decimal ? (translateMessage(locale, "charts.QuotaGaugeChart.msg_8d494d")) + decimal : "") + "%";
  }
  if (pct === 0 && held > 0n) return translateMessage(locale, "charts.QuotaGaugeChart.0_1_cd90de");
  return pct.toLocaleString(getLocaleDefinition(locale).intlTag) + "%";
}

export function formatVcpuFromMillis(millis: string | number, locale: "fr" | "en"): string {
  const num = Number(millis);
  if (!Number.isFinite(num)) return `${millis} vCPU`;
  const vcpu = num / 1000;
  // AUI-3207 / HORS-217: Preserve exact millicore precision (never round positive reservations down).
  return `${vcpu.toLocaleString(getLocaleDefinition(locale).intlTag, {
    maximumFractionDigits: 3,
  })} vCPU`;
}

export const QuotaGaugeChart = memo(function QuotaGaugeChart({ quota }: { quota: SummaryQuota }) {
  const { t, locale } = useI18n();
  const bytes = t("charts.QuotaGaugeChart.b_41abca");

  const metrics = [
    {
      key: "workers",
      label: t("workers"),
      held: BigInt(quota.held_workers),
      max: BigInt(quota.max_active_workers),
      heldText: formatGroupedInteger(quota.held_workers, locale),
      maxText: formatGroupedInteger(quota.max_active_workers, locale),
      exactTitle: null as string | null,
    },
    {
      key: "cpu",
      label: t("cpu"),
      held: BigInt(quota.held_cpu_millis),
      max: BigInt(quota.max_cpu_millis),
      heldText: formatVcpuFromMillis(quota.held_cpu_millis, locale),
      maxText: formatVcpuFromMillis(quota.max_cpu_millis, locale),
      exactTitle: `${formatGroupedInteger(quota.held_cpu_millis, locale)} mCPU / ${formatGroupedInteger(quota.max_cpu_millis, locale)} mCPU`,
    },
    {
      key: "memory",
      label: t("memory"),
      held: BigInt(quota.held_memory_bytes),
      max: BigInt(quota.max_memory_bytes),
      heldText: formatGibibytes(quota.held_memory_bytes, locale),
      maxText: formatGibibytes(quota.max_memory_bytes, locale),
      exactTitle: `${formatGroupedInteger(quota.held_memory_bytes, locale)} ${bytes} / ${formatGroupedInteger(quota.max_memory_bytes, locale)} ${bytes}`,
    },
  ];

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
      {metrics.map((m) => {
        const { pct, level } = exactPct(m.held, m.max);
        const fill =
          level === "danger"
            ? "var(--rose-solid)"
            : level === "warn"
              ? "var(--amber-solid)"
              : level === "zero"
                ? "var(--border-strong)"
                : "var(--emerald-solid)";
        const barData = [{ name: m.label, value: pct, fill }];
        const percent = displayedPct(m.held, m.max, pct, locale);

        return (
          <div
            key={m.key}
            className="flex flex-col items-center rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5 text-center"
          >
            <div
              className="relative h-28 w-28 text-[var(--ovpt-text-primary)]"
              role="img"
              aria-label={`${m.label}: ${m.heldText} / ${m.maxText}${m.exactTitle ? ` (${m.exactTitle})` : ""} (${percent})`}
            >
              <ResponsiveContainer width="100%" height="100%">
                <RadialBarChart
                  cx="50%"
                  cy="50%"
                  innerRadius="72%"
                  outerRadius="100%"
                  barSize={8}
                  data={barData}
                  startAngle={210}
                  endAngle={-30}
                >
                  <PolarAngleAxis type="number" domain={[0, 100]} angleAxisId={0} tick={false} />
                  <RadialBar
                    background={{ fill: "var(--ovpt-border)" }}
                    dataKey="value"
                    cornerRadius={6}
                    isAnimationActive={false}
                  />
                </RadialBarChart>
              </ResponsiveContainer>
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center pt-1">
                <span
                  className={cn(
                    "text-lg font-semibold tabular-nums",
                    level === "danger"
                      ? "text-[var(--rose-ink)]"
                      : level === "warn"
                        ? "text-[var(--amber-ink)]"
                        : "text-[var(--ovpt-text-primary)]",
                  )}
                >
                  {percent}
                </span>
              </div>
            </div>
            <p className="mt-1 text-xs font-semibold text-[var(--ovpt-text-primary)]">{m.label}</p>
            <p
              className="mt-0.5 flex flex-wrap items-baseline justify-center gap-x-1 text-[11px] text-[var(--ovpt-text-secondary)] tabular-nums"
              title={m.exactTitle ?? undefined}
            >
              <span className="whitespace-nowrap">{m.heldText}</span>
              {" "}
              <span aria-hidden="true">/</span>
              {" "}
              <span className="whitespace-nowrap">{m.maxText}</span>
            </p>
            {m.key === "memory" && m.exactTitle ? (
              <details className="mt-1 max-w-full text-[10px] text-[var(--ovpt-text-secondary)]">
                <summary
                  data-testid="quota-memory-exact-toggle"
                  className="inline-flex min-h-[24px] cursor-pointer items-center justify-center rounded px-1.5 font-medium hover:text-[var(--ovpt-text-primary)]"
                >
                  {t("charts.QuotaGaugeChart.exact_bytes_07e8c6")}
                </summary>
                <p
                  data-testid="quota-memory-exact-bytes"
                  className="mt-0.5 break-all font-mono text-[10px] text-[var(--ovpt-text-secondary)] tabular-nums"
                >
                  {m.exactTitle}
                </p>
              </details>
            ) : null}
          </div>
        );
      })}
    </div>
  );
});
