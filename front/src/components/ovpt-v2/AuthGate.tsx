import type { ReactNode } from "react";
import { BrandMark } from "../BrandMark.tsx";
import type { Locale } from "../../human-display.ts";
import { translateMessage } from "../../i18n/locales/index.ts";

export type AuthGateState = "unauthenticated" | "session-expired" | "loading" | "error";

export interface AuthGateProps {
  state: AuthGateState;
  locale: Locale;
  title?: string;
  message?: string;
  loadingLabel?: string;
  errorMessage?: string;
  noticeTone?: "error" | "info";
  ctaLabel?: string;
  ctaDisabled?: boolean;
  ctaTestId?: string;
  onLogin?: () => void;
  footerText?: string;
  children?: ReactNode;
}

const STATE_KEY_PREFIX: Readonly<Record<AuthGateState, string>> = {
  unauthenticated: "authGate.unauthenticated",
  "session-expired": "authGate.sessionExpired",
  loading: "authGate.loading",
  error: "authGate.error",
};

export function AuthGate({
  state,
  locale,
  title,
  message,
  loadingLabel,
  errorMessage,
  noticeTone = "error",
  ctaLabel,
  ctaDisabled = false,
  ctaTestId = "login-sso-btn",
  onLogin,
  footerText,
  children,
}: AuthGateProps) {
  const prefix = STATE_KEY_PREFIX[state];
  const resolvedTitle = title ?? translateMessage(locale, `${prefix}.title`);
  const resolvedMessage = message ?? translateMessage(locale, `${prefix}.message`);
  const resolvedLoadingLabel = loadingLabel ?? translateMessage(locale, `${prefix}.loadingLabel`);
  const resolvedCta = ctaLabel ?? translateMessage(locale, `${prefix}.cta`);
  const defaultFooter =
    translateMessage(locale, "ovpt.v2.AuthGate.ovpt_ai_guard_nominative_ide_43ff69");

  return (
    <div className="ovpt-auth-gate flex-1" data-testid="ovpt-auth-gate" data-state={state}>
      <div className="ovpt-auth-gate__container">
        <div className="ovpt-auth-gate__brand">
          <BrandMark size="lg" />
        </div>

        <section className="ovpt-auth-gate__card" aria-labelledby="ovpt-auth-gate-title">
          <div className="border-b border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-7 py-5 space-y-1.5">
            <h1 id="ovpt-auth-gate-title" className="ovpt-auth-gate__title">
              {resolvedTitle}
            </h1>
            <p className="ovpt-auth-gate__message">{resolvedMessage}</p>
          </div>
          <div className="ovpt-auth-gate__body">

            {errorMessage ? (
              <div
                role={noticeTone === "error" ? "alert" : "status"}
                data-testid="ovpt-auth-gate-notice"
                className={
                  noticeTone === "error"
                    ? "ovpt-auth-gate__alert ovpt-auth-gate__alert--danger"
                    : "ovpt-auth-gate__alert ovpt-auth-gate__alert--warn"
                }
              >
                {errorMessage}
              </div>
            ) : null}

            {state === "loading" ? (
              <div
                className="ovpt-auth-gate__loading"
                role="status"
                aria-live="polite"
                data-testid="ovpt-auth-gate-loading"
              >
                <span className="ovpt-auth-gate__spinner" aria-hidden="true" />
                <span>{resolvedLoadingLabel}</span>
              </div>
            ) : null}

            {onLogin && state !== "loading" ? (
              <div className="ovpt-auth-gate__actions">
                <button
                  type="button"
                  onClick={onLogin}
                  disabled={ctaDisabled}
                  data-testid={ctaTestId}
                  className="ovpt-auth-gate__cta"
                >
                  {resolvedCta}
                </button>
              </div>
            ) : null}

            {children}
          </div>

          <div className="ovpt-auth-gate__footer">{footerText ?? defaultFooter}</div>
        </section>
      </div>
    </div>
  );
}
