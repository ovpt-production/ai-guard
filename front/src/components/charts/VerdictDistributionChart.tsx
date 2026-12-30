import { memo } from "react";
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from "recharts";
import { useI18n } from "../../i18n/index.tsx";
import { getLocaleDefinition } from "../../i18n/locales/index.ts";

export interface VerdictData {
  allow: number;
  deny: number;
  requireApproval: number;
  review?: number;
}

export const VerdictDistributionChart = memo(function VerdictDistributionChart({
  data,
}: {
  data: VerdictData;
}) {
  const { t, locale } = useI18n();
  const numTag = getLocaleDefinition(locale).intlTag;
  const total = data.allow + data.deny + data.requireApproval + (data.review ?? 0);

  const share = (value: number) => {
    const raw = total > 0 ? (value * 100) / total : 0;
    const fmt = (n: number) => n.toLocaleString(numTag, { maximumFractionDigits: 1 });
    if (value > 0 && raw < 0.1) return "< " + fmt(0.1);
    if (value < total && raw > 99.9) return "> " + fmt(99.9);
    return fmt(raw);
  };

  // AUI-5030: Align the intermediate `review` category color with ActivityLatencyChart (amber)
  // whenever `require_approval` is not concurrently shown; keep indigo only to separate both slices.
  const hasRequireApprovalSlice = data.review == null || data.requireApproval > 0;
  const reviewColor = hasRequireApprovalSlice ? "var(--indigo-solid)" : "var(--amber-solid)";
  const reviewDotClass = hasRequireApprovalSlice ? "bg-[var(--indigo-solid)]" : "bg-[var(--amber-solid)]";
  const slices = [
    { key: "allow", name: t("allow"), value: data.allow, color: "var(--emerald-solid)", dotClass: "bg-[var(--emerald-solid)]" },
    ...(hasRequireApprovalSlice
      ? [{ key: "require_approval", name: t("requireApproval"), value: data.requireApproval, color: "var(--amber-solid)", dotClass: "bg-[var(--amber-solid)]" }]
      : []),
    ...(data.review != null ? [{ key: "review", name: t("review"), value: data.review, color: reviewColor, dotClass: reviewDotClass }] : []),
    { key: "deny", name: t("deny"), value: data.deny, color: "var(--rose-solid)", dotClass: "bg-[var(--rose-solid)]" },
  ];

  const nonZero = slices.filter((s) => s.value > 0);
  const chartData = nonZero.length > 0 ? nonZero : [{ key: "empty", name: "—", value: 1, color: "var(--ovpt-border-strong)" }];

  return (
    <div className="@container w-full">
    <div
      data-testid="verdict-distribution-layout"
      className="flex flex-col @[420px]:flex-row items-center gap-4 @[420px]:gap-5"
    >
      <div
        className="relative h-36 w-36 @[460px]:h-40 @[460px]:w-40 shrink-0 text-[var(--ovpt-text-primary)]"
        role="img"
        aria-label={`${t("verdictDistribution")}: ${total}`}
      >
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie
              data={chartData}
              dataKey="value"
              nameKey="name"
              cx="50%"
              cy="50%"
              innerRadius={44}
              outerRadius={64}
              paddingAngle={nonZero.length > 1 ? 3 : 0}
              strokeWidth={0}
              isAnimationActive={false}
            >
              {chartData.map((entry) => (
                <Cell key={entry.key} fill={entry.color} />
              ))}
            </Pie>
            {total > 0 ? (
              <Tooltip
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  const row = payload[0];
                  if (!row || row.name === "—") return null;
                  const val = Number(row.value ?? 0);
                  const pct = share(val);
                  return (
                    <div className="rounded-xl border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-popover)] text-[var(--ovpt-text-primary)] px-3 py-2 text-xs shadow-[var(--shadow-md)]">
                      <p className="font-semibold text-[var(--ovpt-text-primary)]">{row.name}</p>
                      <p className="mt-0.5 text-[var(--ovpt-text-secondary)] tabular-nums">
                        {val.toLocaleString(numTag)} ({pct}%)
                      </p>
                    </div>
                  );
                }}
              />
            ) : null}
          </PieChart>
        </ResponsiveContainer>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-xl xl:text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] tabular-nums">
            {total.toLocaleString(numTag)}
          </span>
          <span className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
            {total === 0 ? t("verdictEmptyLabel") : t("verdictTotalLabel")}
          </span>
        </div>
      </div>

      <ul className="flex-1 min-w-0 w-full space-y-2">
        {slices.map((s) => {
          const pct = share(s.value);
          return (
            <li key={s.key} className="flex items-center justify-between gap-2 text-xs @[460px]:text-sm">
              <span className="flex items-center gap-2 min-w-0 text-[var(--ovpt-text-secondary)]">
                <span
                  aria-hidden="true"
                  className={`h-2.5 w-2.5 rounded-full shrink-0 ${s.dotClass}`}
                  data-tone={s.key}
                />
                <span className="truncate" title={s.name}>{s.name}</span>
              </span>
              <span className="flex items-baseline gap-1.5 shrink-0 tabular-nums">
                <strong className="font-semibold text-[var(--ovpt-text-primary)]">{s.value.toLocaleString(numTag)}</strong>
                <span className="min-w-[3.25rem] text-right text-xs text-[var(--ovpt-text-secondary)]">{total > 0 ? `${pct}%` : "—"}</span>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
    </div>
  );
});
