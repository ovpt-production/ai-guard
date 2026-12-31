import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  type OvptAppId,
  type OvptSuiteOverrides,
  resolveOvptSuiteContext,
} from "./ovptSuiteContext.ts";

export interface OvptAppSwitcherProps {
  currentApp: OvptAppId;
  t: (key: string, params?: Record<string, string | number>) => string;
  overrides?: OvptSuiteOverrides;
  className?: string;
  /** M321 LEV-04: Aggregated pending approvals count across OVPT Suite apps. */
  pendingTotal?: number;
  /** M321 LEV-04: Optional per-app pending counts rendered inside the 3x3 switcher menu. */
  pendingByApp?: Partial<Record<OvptAppId, number>>;
  /** M321 LEV-04: Optional SPA callback to jump directly to the unified Suite Approvals Inbox. */
  onOpenSuiteInbox?: () => void;
}

const APP_LABEL_KEYS: Record<OvptAppId, { name: string; desc: string }> = {
  dam: { name: "suite.apps.dam.name", desc: "suite.apps.dam.desc" },
  scribe: { name: "suite.apps.scribe.name", desc: "suite.apps.scribe.desc" },
  aifm: { name: "suite.apps.aifm.name", desc: "suite.apps.aifm.desc" },
  hector: { name: "suite.apps.hector.name", desc: "suite.apps.hector.desc" },
  "ai-guard": { name: "suite.apps.aiGuard.name", desc: "suite.apps.aiGuard.desc" },
  unleash: { name: "suite.apps.unleash.name", desc: "suite.apps.unleash.desc" },
  "ops-console": { name: "suite.apps.opsConsole.name", desc: "suite.apps.opsConsole.desc" },
};

export function OvptAppSwitcher({
  currentApp,
  t,
  overrides,
  className,
  pendingTotal = 0,
  pendingByApp,
  onOpenSuiteInbox,
}: OvptAppSwitcherProps): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const ctx = useMemo(
    () => resolveOvptSuiteContext({ currentApp, overrides }),
    [currentApp, overrides],
  );

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onClickOutside = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onClickOutside);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onClickOutside);
    };
  }, [open]);

  if (ctx.apps.length === 0 && !ctx.portalUrl) return null;

  return (
    <div ref={rootRef} className={`ovpt-suite-switcher${className ? ` ${className}` : ""}`}>
      <button
        type="button"
        className="ovpt-suite-switcher-trigger relative"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={
          pendingTotal > 0
            ? `${t("suite.switcher.label")} (${t("m321.suite.pendingCountAria", { count: pendingTotal })})`
            : t("suite.switcher.label")
        }
        title={t("suite.switcher.label")}
        data-testid="ovpt-app-switcher-trigger"
        onClick={() => setOpen((v) => !v)}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="currentColor"
          aria-hidden="true"
        >
          <rect x="1.5" y="1.5" width="3" height="3" rx="0.7" />
          <rect x="6.5" y="1.5" width="3" height="3" rx="0.7" />
          <rect x="11.5" y="1.5" width="3" height="3" rx="0.7" />
          <rect x="1.5" y="6.5" width="3" height="3" rx="0.7" />
          <rect x="6.5" y="6.5" width="3" height="3" rx="0.7" />
          <rect x="11.5" y="6.5" width="3" height="3" rx="0.7" />
          <rect x="1.5" y="11.5" width="3" height="3" rx="0.7" />
          <rect x="6.5" y="11.5" width="3" height="3" rx="0.7" />
          <rect x="11.5" y="11.5" width="3" height="3" rx="0.7" />
        </svg>
        {pendingTotal > 0 ? (
          <span
            data-testid="ovpt-app-switcher-pending-badge"
            className="absolute -right-1 -top-1 inline-flex min-w-[16px] items-center justify-center rounded-full bg-[var(--ovpt-accent)] px-1 text-[10px] font-bold leading-4 text-[var(--ovpt-accent-ink)] tabular-nums"
          >
            {pendingTotal > 99 ? "99+" : pendingTotal}
          </span>
        ) : null}
      </button>

      {open && (
        <div
          id={menuId}
          role="menu"
          className="ovpt-suite-switcher-menu"
          data-testid="ovpt-app-switcher-menu"
        >
          <div className="ovpt-suite-switcher-head">
            <span className="ovpt-suite-switcher-title">{t("suite.switcher.title")}</span>
            <span className="ovpt-suite-switcher-lane">{t(`suite.lane.${ctx.lane}`)}</span>
          </div>

          <div className="ovpt-suite-switcher-grid">
            {ctx.apps.map((app) => {
              const keys = APP_LABEL_KEYS[app.id];
              const appCount = pendingByApp?.[app.id] ?? 0;
              return (
                <a
                  key={app.id}
                  role="menuitem"
                  href={app.url}
                  data-testid={`ovpt-suite-app-${app.id}`}
                  className={`ovpt-suite-switcher-item${app.current ? " is-current" : ""}`}
                  aria-current={app.current ? "page" : undefined}
                  onClick={() => setOpen(false)}
                >
                  <span className="flex items-center justify-between gap-1.5">
                    <span className="ovpt-suite-switcher-app-name" translate="no">
                      {t(keys.name)}
                    </span>
                    {appCount > 0 ? (
                      <span
                        data-testid={`ovpt-suite-app-pending-${app.id}`}
                        className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-[var(--ovpt-accent)] px-1.5 text-[10px] font-bold text-[var(--ovpt-accent-ink)] tabular-nums"
                      >
                        {appCount}
                      </span>
                    ) : null}
                  </span>
                  <span className="ovpt-suite-switcher-app-desc">{t(keys.desc)}</span>
                </a>
              );
            })}
          </div>

          {onOpenSuiteInbox ? (
            <div className="ovpt-suite-switcher-foot">
              <button
                type="button"
                role="menuitem"
                data-testid="ovpt-suite-open-inbox-btn"
                className="ovpt-suite-switcher-portal w-full text-left cursor-pointer"
                onClick={() => {
                  setOpen(false);
                  onOpenSuiteInbox();
                }}
              >
                {pendingTotal > 0
                  ? t("m321.suite.openInboxWithCount", { count: pendingTotal })
                  : t("m321.suite.openInbox")}
              </button>
            </div>
          ) : null}

          {ctx.portalUrl && (
            <div className="ovpt-suite-switcher-foot">
              <a
                role="menuitem"
                href={ctx.portalUrl}
                data-testid="ovpt-suite-portal-link"
                className="ovpt-suite-switcher-portal"
                onClick={() => setOpen(false)}
              >
                {t("suite.switcher.backToPortal")}
              </a>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
