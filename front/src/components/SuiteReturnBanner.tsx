import { useMemo } from "react";
import { ArrowLeft, CheckCircle2, ExternalLink, X } from "lucide-react";
import { Badge } from "../ui/Badge.tsx";
import { useI18n } from "../i18n/index.tsx";
import {
  buildReturnUrlWithResolution,
  resolveOvptSuiteContext,
  type SuiteInboundContext,
} from "./suite/ovptSuiteContext.ts";

export interface SuiteResolutionState {
  reason: string;
  ref?: string;
}

export function SuiteReturnBanner({
  inbound,
  resolution,
  onDismiss,
}: {
  inbound: SuiteInboundContext | null;
  resolution: SuiteResolutionState | null;
  onDismiss?: () => void;
}) {
  const { t } = useI18n();
  const suiteCtx = useMemo(() => resolveOvptSuiteContext({ currentApp: "ai-guard" }), []);
  if (!inbound) return null;

  const returnHref = inbound.returnUrl
    ? resolution
      ? buildReturnUrlWithResolution(inbound.returnUrl, suiteCtx, {
          reason: resolution.reason,
          ref: resolution.ref,
        })
      : inbound.returnUrl
    : null;

  const fromLabel =
    inbound.from === "unleash"
      ? t("suite.apps.unleash.name")
      : inbound.from === "hector"
        ? t("suite.apps.hector.name")
        : inbound.from === "aifm"
          ? t("suite.apps.aifm.name")
          : inbound.from === "dam"
            ? t("suite.apps.dam.name")
            : inbound.from === "scribe"
              ? t("suite.apps.scribe.name")
              : inbound.from === "ops-console"
                ? t("suite.apps.opsConsole.name")
                : t("suite.switcher.title");

  const ctaLabel =
    inbound.from === "unleash"
      ? t("m321.suite.returnBanner.returnToUnleash")
      : t("m321.suite.returnBanner.returnToApp", { app: fromLabel });

  return (
    <div
      role="status"
      data-testid="m321-suite-return-banner"
      className={
        resolution
          ? "mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--emerald-border)] bg-[var(--emerald-bg)] px-4 py-3 text-sm text-[var(--emerald-ink)] shadow-[var(--shadow-sm)]"
          : "mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--ovpt-volt-deep)] bg-[var(--ovpt-surface-elevated)] px-4 py-3 text-sm text-[var(--ovpt-text-primary)] shadow-[var(--shadow-sm)]"
      }
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
        {resolution ? (
          <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--emerald-solid)]" aria-hidden="true" />
        ) : (
          <ArrowLeft className="h-4 w-4 shrink-0 text-[var(--ovpt-text-secondary)]" aria-hidden="true" />
        )}
        <span className="font-semibold">
          {resolution
            ? t("m321.suite.returnBanner.resolvedTitle", { ref: resolution.ref || resolution.reason })
            : t("m321.suite.returnBanner.title", { app: fromLabel })}
        </span>
        {inbound.domain ? (
          <Badge data-testid="suite-return-banner-badge-detail-domain" tone="neutral">{t("m321.suite.returnBanner.detailDomain", { domain: inbound.domain })}</Badge>
        ) : null}
        {inbound.ws ? (
          <Badge data-testid="suite-return-banner-badge-detail-workspace" tone="neutral">{t("m321.suite.returnBanner.detailWorkspace", { ws: inbound.ws })}</Badge>
        ) : null}
        {inbound.reason ? (
          <Badge data-testid="suite-return-banner-badge-detail-reason" tone="amber">{t("m321.suite.returnBanner.detailReason", { reason: inbound.reason })}</Badge>
        ) : null}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {returnHref ? (
          <a
            href={returnHref}
            data-testid="m321-suite-return-cta"
            className="inline-flex min-h-[38px] items-center gap-2 rounded-lg border border-[var(--ovpt-volt-deep)] bg-[var(--ovpt-volt)] px-3.5 text-xs font-semibold text-[var(--ovpt-volt-ink)] transition-colors hover:bg-[var(--ovpt-volt-hover)]"
          >
            <span>{ctaLabel}</span>
            <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          </a>
        ) : null}
        {onDismiss ? (
          <button data-testid="suite-return-banner-btn-button"
            type="button"
            onClick={onDismiss}
            aria-label={t("m321.suite.returnBanner.dismiss")}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-secondary)] hover:text-[var(--ovpt-text-primary)] cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </div>
  );
}
