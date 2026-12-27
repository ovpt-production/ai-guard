import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ArrowRight,
  ChevronDown,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Moon,
  ShieldCheck,
  Sun,
} from "lucide-react";
import { OidcSession, OidcSessionError, oidcErrorMessage, type OidcStatus } from "../oidc-session.ts";
import { AuthGate, type AuthGateState } from "../components/ovpt-v2/AuthGate.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { useI18n } from "../i18n/index.tsx";
import {
  clearManualLogout,
  hasOidcAutoAttempted,
  isLoopbackHostname,
  isManualLogout,
  markOidcAutoAttempted,
  saveReturnTo,
} from "../router.ts";

export function LoginView({
  notice,
  noticeTone = "error",
  dark,
  onToggleTheme,
  onLocalLogin,
}: {
  notice?: string;
  noticeTone?: "error" | "info";
  dark: boolean;
  onToggleTheme: () => void;
  onLocalLogin: (token: string) => Promise<void>;
}) {
  const { t, locale, toggleLocale } = useI18n();
  const [ssoState, setSsoState] = useState<
    | { kind: "loading" }
    | { kind: "enabled"; status: OidcStatus; session: OidcSession }
    | { kind: "disabled" }
    | { kind: "unavailable" }
  >({ kind: "loading" });
  const [ssoBusy, setSsoBusy] = useState(false);
  const [showLocalForm, setShowLocalForm] = useState(false);
  const [token, setToken] = useState("");
  const [tokenVisible, setTokenVisible] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState(notice ?? "");
  const [errorTone, setErrorTone] = useState<"error" | "info">(noticeTone);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setErrorMsg(notice ?? "");
    setErrorTone(noticeTone);
  }, [notice, noticeTone]);

  const allowEmergencyLocalToggle =
    typeof window !== "undefined" &&
    (isLoopbackHostname(window.location.hostname) ||
      new URLSearchParams(window.location.search).get("local") === "1");

  const startSsoRedirect = async (session: OidcSession) => {
    setSsoBusy(true);
    setErrorMsg("");
    try {
      if (typeof window !== "undefined") {
        saveReturnTo(`${window.location.pathname}${window.location.search}`);
      }
      clearManualLogout();
      const url = await session.start();
      window.location.assign(url);
    } catch (cause) {
      if (!mountedRef.current) return;
      setSsoBusy(false);
      setErrorTone("error");
      setErrorMsg(cause instanceof OidcSessionError ? oidcErrorMessage(cause.code, locale) : t("ssoUnavailable"));
    }
  };

  const checkSso = async () => {
    setSsoState({ kind: "loading" });
    const candidate = new OidcSession();
    try {
      const status = await candidate.status();
      if (!mountedRef.current) {
        candidate.close();
        return;
      }
      if (status.enabled) {
        setSsoState({ kind: "enabled", status, session: candidate });
        // UX-02: Silent OIDC auto-redirect when SSO is enabled and neither an explicit logout,
        // nor an error notice, nor a prior auto-redirect attempt in this tab occurred.
        const shouldAutoRedirect = !isManualLogout() && !notice && !hasOidcAutoAttempted();
        if (shouldAutoRedirect) {
          markOidcAutoAttempted();
          await startSsoRedirect(candidate);
        }
      } else {
        candidate.close();
        setSsoState({ kind: "disabled" });
        setShowLocalForm(true);
      }
    } catch {
      candidate.close();
      if (!mountedRef.current) return;
      setSsoState({ kind: "unavailable" });
      setShowLocalForm(true);
    }
  };

  useEffect(() => {
    void checkSso();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSsoClick = async () => {
    if (ssoState.kind !== "enabled" || ssoBusy || localBusy) return;
    await startSsoRedirect(ssoState.session);
  };

  const handleLocalSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed || localBusy || ssoBusy) return;
    setLocalBusy(true);
    setErrorMsg("");
    // Immediately clear the input field so the secret does not linger in DOM state
    setToken("");
    setTokenVisible(false);
    try {
      await onLocalLogin(trimmed);
    } catch (cause) {
      setErrorTone("error");
      setErrorMsg(cause instanceof Error ? cause.message : t("unavailable"));
      setLocalBusy(false);
    }
  };

  const ssoEnabled = ssoState.kind === "enabled";

  const gateState: AuthGateState =
    ssoState.kind === "loading" || ssoBusy
      ? "loading"
      : errorMsg && errorTone === "error"
        ? /expir/i.test(errorMsg)
          ? "session-expired"
          : "error"
        : "unauthenticated";

  const ssoCtaLabel =
    locale === "fr" ? "Se connecter avec OVPT SSO" : "Sign in with OVPT SSO";

  return (
    <div className="min-h-dvh flex flex-col overflow-x-hidden bg-[var(--ovpt-canvas)] text-[var(--ovpt-text-primary)]">
      <div className="mx-auto flex w-full max-w-5xl items-center justify-end gap-2 px-4 pt-3 sm:px-6">
        <Button
          variant="ghost"
          size="sm"
          onClick={toggleLocale}
          aria-label={t("switchLanguage")}
          data-testid="login-lang-toggle"
        >
          <Globe className="h-4 w-4" aria-hidden="true" />
          <span className="uppercase">{locale}</span>
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={onToggleTheme}
          aria-label={dark ? t("lightTheme") : t("darkTheme")}
          data-testid="login-theme-toggle"
        >
          {dark ? <Sun className="h-4 w-4" aria-hidden="true" /> : <Moon className="h-4 w-4" aria-hidden="true" />}
        </Button>
      </div>

      <AuthGate
        state={gateState}
        locale={locale}
        title={ssoEnabled ? undefined : t("signInTitle")}
        message={ssoEnabled ? undefined : t("signInSubtitle")}
        errorMessage={errorMsg || undefined}
        noticeTone={errorTone}
        ctaLabel={ssoCtaLabel}
        ctaDisabled={localBusy}
        ctaTestId="login-sso-btn"
        onLogin={ssoEnabled ? () => void handleSsoClick() : undefined}
      >
        {ssoState.kind === "unavailable" ? (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-3.5 py-2.5 text-xs text-[var(--ovpt-warn-ink)]">
            <span>{t("ssoUnavailable")}</span>
            <Button variant="ghost" size="sm" onClick={() => void checkSso()}>
              {t("retry")}
            </Button>
          </div>
        ) : null}

        {/* UX-71: Hidden in enterprise SSO mode; discreet local fallback only in local_compose/loopback */}
        {ssoEnabled && allowEmergencyLocalToggle ? (
          <div className="border-t border-[var(--ovpt-border)] pt-3">
            <button
              type="button"
              onClick={() => setShowLocalForm((v) => !v)}
              aria-expanded={showLocalForm}
              data-testid="login-local-toggle"
              className="flex min-h-[28px] w-full items-center justify-between rounded-lg px-2 py-1 text-xs font-medium text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                {t("localTokenToggle")}
              </span>
              <ChevronDown
                className={cn("h-4 w-4 transition-transform", showLocalForm && "rotate-180")}
                aria-hidden="true"
              />
            </button>
          </div>
        ) : null}

        {!ssoEnabled || (allowEmergencyLocalToggle && showLocalForm) ? (
          <form onSubmit={(e) => void handleLocalSubmit(e)} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="human-token" className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
                {t("localTokenLabel")}
              </label>
              <div className="flex items-center rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] focus-within:border-[var(--ovpt-focus)] focus-within:ring-2 focus-within:ring-[var(--ovpt-focus-ring)]">
                <input
                  id="human-token"
                  type={tokenVisible ? "text" : "password"}
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  required
                  autoComplete="off"
                  spellCheck={false}
                  data-testid="login-token-input"
                  placeholder={t("localTokenPlaceholder")}
                  className="border-0 bg-transparent h-10 min-h-10 flex-1 min-w-0 pl-3.5 pr-2 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setTokenVisible((v) => !v)}
                  aria-label={tokenVisible ? t("hideToken") : t("showToken")}
                  aria-pressed={tokenVisible}
                  className="mr-1.5 flex h-8 w-8 min-h-[32px] min-w-[32px] shrink-0 items-center justify-center rounded-lg text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer"
                >
                  {tokenVisible ? (
                    <EyeOff className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Eye className="h-4 w-4" aria-hidden="true" />
                  )}
                </button>
              </div>
              <p className="text-xs text-[var(--ovpt-text-secondary)]">{t("localTokenHelp")}</p>
            </div>

            <Button
              type="submit"
              variant={ssoEnabled ? "secondary" : "primary"}
              size="lg"
              loading={localBusy}
              disabled={ssoBusy || !token.trim()}
              data-testid="login-token-submit"
              className="w-full"
            >
              <span>{localBusy ? t("connecting") : t("openSpace")}</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Button>

            <div className="flex items-center gap-2 rounded-xl bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5 text-xs text-[var(--ovpt-text-secondary)]">
              <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--ovpt-ok-solid)]" aria-hidden="true" />
              <span>{t("inMemoryNotice")}</span>
            </div>
          </form>
        ) : null}
      </AuthGate>
    </div>
  );
}
