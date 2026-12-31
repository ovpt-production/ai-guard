import { type ReactNode } from "react";
import { Clock, ShieldCheck } from "lucide-react";
import { NativeDialog } from "./Dialog.tsx";
import { Badge, type BadgeTone } from "./Badge.tsx";
import { CopyIdButton, TechDetailsInline, type TechDetailEntry } from "./TechDetailsDrawer.tsx";
import { RelativeTime } from "./RelativeTime.tsx";
import { stripBidiControls } from "../human-display.ts";
import { useI18n } from "../i18n/index.tsx";

export interface InspectionTimelineStep {
  label: string;
  at?: string | null;
  detail?: string;
  tone?: BadgeTone;
}

export interface InspectionSummaryCard {
  who: string;
  what: string;
  decisionLabel: string;
  decisionTone: BadgeTone;
  reason: string;
  whoLabel?: string;
  whatLabel?: string;
  reasonLabel?: string;
  timestampIso?: string | null;
  primaryRefId?: string | null;
  extraBadges?: { label: string; tone?: BadgeTone }[];
}

/**
 * Structured Inspection Drawer (UX-52):
 * - Top human summary card with opaque OVPT v2 surfaces
 * - Optional chronological human timeline
 * - Collapsed-by-default "Détails techniques (audit)" section (hideable for standard users).
 */
export function InspectionDrawer({
  open,
  onClose,
  title,
  subtitle,
  summary,
  timeline,
  children,
  techEntries,
  rawJson,
  showTechDetails = true,
  dataTestId = "inspection-drawer",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  summary: InspectionSummaryCard;
  timeline?: InspectionTimelineStep[];
  children?: ReactNode;
  techEntries: TechDetailEntry[];
  rawJson?: unknown;
  showTechDetails?: boolean;
  dataTestId?: string;
}) {
  const { t, locale } = useI18n();

  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      variant="drawer"
      title={stripBidiControls(title)}
      subtitle={subtitle ? stripBidiControls(subtitle) : undefined}
      dataTestId={dataTestId}
    >
      <div className="space-y-5">
        {/* Top Human Summary Card */}
        <section
          aria-label={t("InspectionDrawer.human_summary_393922")}
          className="rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-4 shadow-[var(--ovpt-shadow-sm)] space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={summary.decisionTone} dot data-testid={`${dataTestId}-decision-badge`}>
                {stripBidiControls(summary.decisionLabel)}
              </Badge>
              {summary.extraBadges?.map((b, i) => (
                <Badge key={`${b.label}-${i}`} tone={b.tone ?? "neutral"} data-testid={`${dataTestId}-extra-badge-${i}`}>
                  {stripBidiControls(b.label)}
                </Badge>
              ))}
            </div>
            {showTechDetails && summary.primaryRefId ? (
              <CopyIdButton
                value={summary.primaryRefId}
                label={t("copyId")}
                data-testid={`${dataTestId}-copy-id-btn`}
              />
            ) : null}
          </div>

          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
            <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
              <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                {summary.whoLabel ?? t("whoLabel")}
              </dt>
              <dd className="mt-1 font-semibold text-[var(--ovpt-text-primary)] break-words">
                {stripBidiControls(summary.who)}
              </dd>
            </div>
            <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3">
              <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                {summary.whatLabel ?? t("whatLabel")}
              </dt>
              <dd className="mt-1 font-semibold text-[var(--ovpt-text-primary)] break-words">
                {stripBidiControls(summary.what)}
              </dd>
            </div>
            <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3 sm:col-span-2">
              <dt className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                {summary.reasonLabel ?? t("reasonLabel")}
              </dt>
              <dd data-audit-user-text="true" className="mt-1 text-[var(--ovpt-text-secondary)] leading-relaxed break-words">
                {stripBidiControls(summary.reason)}
              </dd>
            </div>
          </dl>

          {summary.timestampIso ? (
            <div className="flex items-center gap-1.5 text-xs text-[var(--ovpt-text-secondary)]">
              <Clock className="h-3.5 w-3.5" aria-hidden="true" />
              <RelativeTime iso={summary.timestampIso} />
            </div>
          ) : null}
        </section>

        {/* Optional Human Timeline */}
        {timeline && timeline.length > 0 ? (
          <section aria-label={t("InspectionDrawer.timeline_4e72dc")} className="space-y-2.5">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
              {t("InspectionDrawer.timeline_4e72dc")}
            </h2>
            <ol className="space-y-2 border-l-2 border-[var(--ovpt-border)] pl-4">
              {timeline.map((step, i) => (
                <li key={`${step.label}-${i}`} className="relative space-y-0.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--ovpt-text-primary)]">{stripBidiControls(step.label)}</span>
                    {step.at ? <RelativeTime iso={step.at} className="text-[var(--ovpt-text-secondary)]" /> : null}
                  </div>
                  {step.detail ? (
                    <p className="text-[var(--ovpt-text-secondary)]">{stripBidiControls(step.detail)}</p>
                  ) : null}
                </li>
              ))}
            </ol>
          </section>
        ) : null}

        {children}

        {/* Collapsed-by-default Technical Audit Details section (admin/expert only when gated) */}
        {showTechDetails ? (
          <>
            <div data-testid={`${dataTestId}-crypto-proof`}>
              <TechDetailsInline
                label={t("rawAuditDetails")}
                entries={techEntries}
                rawJson={rawJson}
                data-testid={`${dataTestId}-tech-details-toggle`}
              />
            </div>

            <p className="flex items-center gap-1.5 text-[11px] text-[var(--ovpt-text-secondary)]">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--ovpt-ok-solid)] shrink-0" aria-hidden="true" />
              <span>
                {t("InspectionDrawer.technical_identifiers_and_au_8e13bd")}
              </span>
            </p>
          </>
        ) : null}
      </div>
    </NativeDialog>
  );
}
