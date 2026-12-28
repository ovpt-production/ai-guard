import type { ReactNode } from "react";
import { BrandMark } from "../BrandMark.tsx";
import type { Locale } from "../../human-display.ts";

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

const DEFAULT_COPY: Record<
  Locale,
  Record<AuthGateState, { title: string; message: string; cta: string; loadingLabel: string }>
> = {
  fr: {
    unauthenticated: {
      title: "Connexion à votre espace",
      message: "Authentifiez-vous avec votre compte d’organisation pour accéder à vos espaces autorisés.",
      cta: "Se connecter avec OVPT SSO",
      loadingLabel: "Vérification de votre session…",
    },
    "session-expired": {
      title: "Session expirée",
      message: "Votre session a pris fin. Reconnectez-vous pour reprendre votre travail en toute sécurité.",
      cta: "Se connecter avec OVPT SSO",
      loadingLabel: "Reconnexion en cours…",
    },
    loading: {
      title: "Connexion en cours",
      message: "Redirection sécurisée vers votre fournisseur d’identité OVPT SSO.",
      cta: "Se connecter avec OVPT SSO",
      loadingLabel: "Connexion avec OVPT SSO…",
    },
    error: {
      title: "Connexion interrompue",
      message: "L’authentification n’a pas pu aboutir. Vérifiez votre accès puis réessayez.",
      cta: "Se connecter avec OVPT SSO",
      loadingLabel: "Nouvelle tentative…",
    },
  },
  en: {
    unauthenticated: {
      title: "Sign in to your workspace",
      message: "Authenticate with your organization account to access your authorized spaces.",
      cta: "Sign in with OVPT SSO",
      loadingLabel: "Checking your session…",
    },
    "session-expired": {
      title: "Session expired",
      message: "Your session has ended. Sign in again to continue securely.",
      cta: "Sign in with OVPT SSO",
      loadingLabel: "Signing back in…",
    },
    loading: {
      title: "Signing you in",
      message: "Redirecting securely to your OVPT SSO identity provider.",
      cta: "Sign in with OVPT SSO",
      loadingLabel: "Connecting to OVPT SSO…",
    },
    error: {
      title: "Sign-in interrupted",
      message: "Authentication could not be completed. Please try again.",
      cta: "Sign in with OVPT SSO",
      loadingLabel: "Retrying…",
    },
  },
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
  const defaults = DEFAULT_COPY[locale][state];
  const resolvedTitle = title ?? defaults.title;
  const resolvedMessage = message ?? defaults.message;
  const resolvedLoadingLabel = loadingLabel ?? defaults.loadingLabel;
  const resolvedCta = ctaLabel ?? defaults.cta;
  const defaultFooter =
    locale === "fr"
      ? "OVPT · AI-Guard · Identité nominative et audit durable"
      : "OVPT · AI-Guard · Nominative identity & durable audit";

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
              <div className="ovpt-auth-gate__loading" role="status" aria-live="polite">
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
