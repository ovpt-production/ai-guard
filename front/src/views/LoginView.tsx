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
import { HumanApiError } from "../human-api.ts";
import { HumanContractError } from "../human-model.ts";
import { OidcSession, OidcSessionError, oidcErrorMessage, type OidcLogout, type OidcStatus } from "../oidc-session.ts";
import { AuthGate, type AuthGateState } from "../components/ovpt-v2/AuthGate.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { useI18n } from "../i18n/index.tsx";
import { humanProviderLogoutStatus, type Locale } from "../human-display.ts";
import {
  clearManualLogout,
  hasOidcAutoAttempted,
  isLoopbackHostname,
  isManualLogout,
  markOidcAutoAttempted,
  parseRoute,
  saveReturnTo,
  writeStoredLocale,
} from "../router.ts";

export type LoginNoticeCode =
  | { kind: "oidc_code"; code: string }
  | { kind: "api_error"; code: string; status: number }
  | { kind: "contract" }
  | { kind: "session_expired" }
  | { kind: "session_closed" }
  | { kind: "signed_out_local" }
  | { kind: "signed_out_oidc"; result: OidcLogout }
  | { kind: "signed_out_oidc_unconfirmed" }
  | { kind: "control_unreachable" };

const KNOWN_OIDC_CODES = [
  "oidc_not_configured",
  "authentication_required",
  "credential_invalid",
  "credential_expired",
  "permission_denied",
  "origin_denied",
  "session_conflict",
  "capacity_exhausted",
  "authentication_subject_capacity_exhausted",
  "audit_unavailable",
  "identity_unavailable",
  "provider_unavailable",
  "login_cancelled",
  "invalid_request",
  "session_closed",
] as const;

export function oidcMessageToNoticeCode(message: string | undefined | null): LoginNoticeCode {
  const trimmed = (message ?? "").trim();
  if (!trimmed) return { kind: "session_closed" };
  for (const code of KNOWN_OIDC_CODES) {
    if (trimmed === code || trimmed === oidcErrorMessage(code, "fr") || trimmed === oidcErrorMessage(code, "en")) {
      return { kind: "oidc_code", code };
    }
  }
  return { kind: "oidc_code", code: "identity_unavailable" };
}

export function resolveLoginNoticeCode(
  notice: LoginNoticeCode,
  locale: Locale,
): { text: string; tone: "error" | "info" } {
  switch (notice.kind) {
    case "oidc_code":
      return {
        text: oidcErrorMessage(notice.code, locale),
        tone: notice.code === "session_closed" ? "info" : "error",
      };
    case "api_error":
      return {
        text:
          notice.code === "credential_expired"
            ? locale === "fr"
              ? "Votre session a expiré. Reconnectez-vous."
              : "Your session has expired. Sign in again."
            : notice.status === 401
              ? locale === "fr"
                ? "Jeton d’accès refusé ou expiré. Reconnectez-vous."
                : "Access token rejected or expired. Sign in again."
              : translateLocalApiLoginError(notice.code, notice.status, locale),
        tone: "error",
      };
    case "contract":
      return {
        text:
          locale === "fr"
            ? "La réponse du contrôle d’identité est incompatible. Vérifiez les versions du service."
            : "The identity control plane returned an incompatible response. Check service versions.",
        tone: "error",
      };
    case "session_expired":
      return {
        text:
          locale === "fr"
            ? "Votre session a expiré. Reconnectez-vous."
            : "Your session has expired. Sign in again.",
        tone: "error",
      };
    case "session_closed":
      return {
        text: oidcErrorMessage("session_closed", locale),
        tone: "info",
      };
    case "signed_out_local":
      return {
        text: locale === "fr" ? "Session locale fermée." : "Local session closed.",
        tone: "info",
      };
    case "signed_out_oidc": {
      const { result } = notice;
      const clean =
        result.local_session === "closed" &&
        result.provider_logout === "accepted" &&
        result.audit === "recorded";
      const providerDetail = humanProviderLogoutStatus(result.provider_logout, locale);
      if (locale === "fr") {
        if (clean) {
          return {
            text: "Session locale fermée, déconnexion fournisseur acceptée et audit enregistré.",
            tone: "info",
          };
        }
        const localPart =
          result.local_session === "closed"
            ? "Session locale fermée"
            : "Clôture locale côté service inconnue (jetons effacés du navigateur)";
        const auditPart = result.audit === "recorded" ? "audit enregistré" : "audit indisponible";
        return { text: `${localPart} · ${providerDetail} · ${auditPart}.`, tone: "error" };
      }
      if (clean) {
        return {
          text: "Local session closed, provider sign-out accepted, and audit recorded.",
          tone: "info",
        };
      }
      const localPart =
        result.local_session === "closed"
          ? "Local session closed"
          : "Server-side local session closure unknown (browser tokens cleared)";
      const auditPart = result.audit === "recorded" ? "audit recorded" : "audit unavailable";
      return { text: `${localPart} · ${providerDetail} · ${auditPart}.`, tone: "error" };
    }
    case "signed_out_oidc_unconfirmed":
      return {
        text:
          locale === "fr"
            ? "Jetons retirés du navigateur. Clôture locale côté service, fermeture fournisseur et audit non confirmés."
            : "Browser tokens cleared. Server-side local closure, provider sign-out, and audit status could not be confirmed.",
        tone: "error",
      };
    case "control_unreachable":
      return {
        text:
          locale === "fr"
            ? "Connexion au contrôle impossible. Vérifiez le service puis réessayez."
            : "Unable to reach the control plane. Check the service and try again.",
        tone: "error",
      };
  }
}

export type LoginErrorState =
  | { kind: "none" }
  | { kind: "notice_code"; notice: LoginNoticeCode }
  | { kind: "oidc"; code: string }
  | { kind: "api"; code: string; status: number }
  | { kind: "contract" }
  | { kind: "sso_unavailable" }
  | { kind: "raw"; text: string; tone: "error" | "info" };

function translateLocalApiLoginError(code: string, status: number, locale: Locale): string {
  const isFr = locale === "fr";
  if (status === 401 || code === "authentication_required" || code === "credential_invalid") {
    return isFr
      ? "Jeton d’accès personnel refusé ou invalide. Vérifiez votre jeton puis réessayez."
      : "Personal access token was rejected or is invalid. Check your token and try again.";
  }
  if (code === "credential_expired") {
    return isFr
      ? "Votre jeton d’accès personnel a expiré. Demandez un nouveau jeton puis reconnectez-vous."
      : "Your personal access token has expired. Obtain a new token and sign in again.";
  }
  if (code === "identity_revoked") {
    return isFr
      ? "Cet accès a été révoqué. Contactez l’opérateur pour rétablir votre compte."
      : "This credential has been revoked. Contact your operator to restore access.";
  }
  if (status === 403 || code === "permission_denied") {
    return isFr
      ? "Ce compte ne dispose pas d’accès autorisé sur ce contrôle. Vérifiez vos permissions auprès de l’opérateur."
      : "This account does not have authorized access on this control plane. Check your permissions with your operator.";
  }
  if (code === "audit_unavailable") {
    return isFr
      ? "L’audit obligatoire est indisponible. L’ouverture de session est suspendue par sûreté."
      : "Mandatory audit storage is unavailable. Sign-in is paused fail-closed for safety.";
  }
  if (code === "capacity_exhausted" || code === "audit_read_budget_exhausted" || status === 429) {
    return isFr
      ? "Capacité ou budget de lecture atteint. Patientez quelques instants puis réessayez."
      : "Capacity or read budget limit reached. Wait a moment and try again.";
  }
  if (status >= 500 || code === "identity_unavailable") {
    return isFr
      ? "Le service d’identité est temporairement indisponible. Réessayez dans quelques instants ou contactez l’opérateur."
      : "The identity service is temporarily unavailable. Retry shortly or contact your operator.";
  }
  return isFr
    ? "Connexion refusée par le contrôle. Vérifiez votre jeton et réessayez."
    : "Sign-in was refused by the control plane. Check your token and try again.";
}

export function LoginView({
  noticeCode = null,
  notice,
  noticeTone = "error",
  completingSso = false,
  localAuthLoading = false,
  dark,
  onToggleTheme,
  onLocalLogin,
}: {
  noticeCode?: LoginNoticeCode | null;
  notice?: string;
  noticeTone?: "error" | "info";
  completingSso?: boolean;
  localAuthLoading?: boolean;
  dark: boolean;
  onToggleTheme: () => void;
  onLocalLogin: (token: string) => Promise<void>;
}) {
  const { t, locale, toggleLocale } = useI18n();
  const localeRef = useRef<Locale>(locale);
  useEffect(() => {
    localeRef.current = locale;
  }, [locale]);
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
  const [loginError, setLoginError] = useState<LoginErrorState>(() =>
    noticeCode
      ? { kind: "notice_code", notice: noticeCode }
      : notice
        ? { kind: "raw", text: notice, tone: noticeTone }
        : { kind: "none" },
  );
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (noticeCode) {
      setLoginError({ kind: "notice_code", notice: noticeCode });
    } else if (notice) {
      setLoginError({ kind: "raw", text: notice, tone: noticeTone });
    } else {
      setLoginError({ kind: "none" });
    }
  }, [notice, noticeCode, noticeTone]);

  const allowEmergencyLocalToggle =
    typeof window !== "undefined" &&
    (isLoopbackHostname(window.location.hostname) ||
      new URLSearchParams(window.location.search).get("local") === "1");

  const startSsoRedirect = async (session: OidcSession) => {
    setSsoBusy(true);
    setLoginError({ kind: "none" });
    try {
      // AUI-1663 & AUI-4428: Persist live active locale (never a stale pre-discovery closure)
      // and canonical internal destination before leaving for the IdP.
      const activeLocale = localeRef.current;
      writeStoredLocale(activeLocale);
      if (typeof window !== "undefined") {
        const parsed = parseRoute(
          window.location.pathname,
          window.location.search,
          window.location.hash,
        );
        const params = new URLSearchParams(parsed.query);
        if (!params.get("lang")) params.set("lang", activeLocale);
        const qs = params.toString();
        const canonicalTarget =
          parsed.view !== "root" && parsed.view !== "login" && parsed.view !== "oidc_complete"
            ? `${parsed.pathname}${qs ? `?${qs}` : ""}`
            : `${window.location.pathname}${window.location.search}`;
        saveReturnTo(canonicalTarget);
      }
      clearManualLogout();
      const url = await session.start();
      window.location.assign(url);
    } catch (cause) {
      if (!mountedRef.current) return;
      setSsoBusy(false);
      if (cause instanceof OidcSessionError) {
        setLoginError({ kind: "oidc", code: cause.code });
      } else {
        setLoginError({ kind: "sso_unavailable" });
      }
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
        // AUI-1657: Reset fallback local form flag when SSO recovers from unavailable -> enabled.
        setShowLocalForm(false);
        setSsoState({ kind: "enabled", status, session: candidate });
        // UX-02: Silent OIDC auto-redirect when SSO is enabled and neither an explicit logout,
        // nor an error notice, nor a prior auto-redirect attempt in this tab occurred.
        const shouldAutoRedirect = !isManualLogout() && !notice && !noticeCode && !hasOidcAutoAttempted();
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
    // AUI-1664: Never probe/start another SSO flow while callback redemption is in progress.
    if (completingSso) return;
    void checkSso();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [completingSso]);

  const handleSsoClick = async () => {
    if (completingSso || ssoState.kind !== "enabled" || ssoBusy || localBusy) return;
    await startSsoRedirect(ssoState.session);
  };

  const handleLocalSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (completingSso || !trimmed || localBusy || ssoBusy) return;
    if (typeof window !== "undefined") {
      const parsed = parseRoute(
        window.location.pathname,
        window.location.search,
        window.location.hash,
      );
      if (parsed.view !== "root" && parsed.view !== "login" && parsed.view !== "oidc_complete") {
        const qs = new URLSearchParams(parsed.query).toString();
        saveReturnTo(`${parsed.pathname}${qs ? `?${qs}` : ""}`);
      }
    }
    setLocalBusy(true);
    setLoginError({ kind: "none" });
    // Immediately clear the input field so the secret does not linger in DOM state
    setToken("");
    setTokenVisible(false);
    try {
      await onLocalLogin(trimmed);
    } catch (cause) {
      if (cause instanceof HumanApiError) {
        setLoginError({ kind: "api", code: cause.code, status: cause.status });
      } else if (cause instanceof OidcSessionError) {
        setLoginError({ kind: "oidc", code: cause.code });
      } else if (cause instanceof HumanContractError) {
        setLoginError({ kind: "contract" });
      } else {
        setLoginError({ kind: "api", code: "identity_unavailable", status: 503 });
      }
      setLocalBusy(false);
    }
  };

  const resolvedNotice =
    loginError.kind === "notice_code" ? resolveLoginNoticeCode(loginError.notice, locale) : null;

  const errorTone: "error" | "info" =
    loginError.kind === "notice_code"
      ? resolvedNotice!.tone
      : loginError.kind === "raw"
        ? loginError.tone
        : loginError.kind === "none"
          ? "info"
          : "error";

  const errorMsg = (() => {
    switch (loginError.kind) {
      case "none":
        return "";
      case "notice_code":
        return resolvedNotice!.text;
      case "oidc":
        return oidcErrorMessage(loginError.code, locale);
      case "api":
        return translateLocalApiLoginError(loginError.code, loginError.status, locale);
      case "contract":
        return locale === "fr"
          ? "La réponse du contrôle d’identité est incompatible. Vérifiez les versions du service."
          : "The identity control plane returned an incompatible response. Check service versions.";
      case "sso_unavailable":
        return t("ssoUnavailable");
      case "raw":
        return loginError.text;
    }
  })();

  const isExpiredError =
    /expir/i.test(errorMsg) ||
    (loginError.kind === "api" && loginError.code === "credential_expired") ||
    (loginError.kind === "oidc" && loginError.code === "credential_expired") ||
    (loginError.kind === "notice_code" &&
      (loginError.notice.kind === "session_expired" ||
        (loginError.notice.kind === "oidc_code" && loginError.notice.code === "credential_expired") ||
        (loginError.notice.kind === "api_error" && loginError.notice.code === "credential_expired")));

  const ssoEnabled = ssoState.kind === "enabled";
  const effectiveLocalBusy = localBusy || localAuthLoading;
  const showLocalSection =
    !completingSso &&
    (ssoState.kind === "disabled" ||
      ssoState.kind === "unavailable" ||
      (ssoEnabled && allowEmergencyLocalToggle && showLocalForm));

  const isDiscoveringAuth = !completingSso && !ssoBusy && ssoState.kind === "loading";
  const gateState: AuthGateState =
    completingSso || isDiscoveringAuth || ssoBusy
      ? "loading"
      : errorMsg && errorTone === "error"
        ? isExpiredError
          ? "session-expired"
          : "error"
        : "unauthenticated";

  // R2-V1-AUI-1668: Tag AuthGate's primary <h1> with data-view-heading and tabIndex=-1 for view focus transfer.
  useEffect(() => {
    if (typeof document === "undefined" || typeof document.getElementById !== "function") return;
    const heading = document.getElementById("ovpt-auth-gate-title");
    if (heading) {
      heading.setAttribute("data-view-heading", "");
      if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
    }
  }, [gateState, locale]);

  const ssoCtaLabel =
    locale === "fr" ? "Se connecter avec OVPT SSO" : "Sign in with OVPT SSO";
  const targetLangCode = locale === "fr" ? "EN" : "FR";
  const langToggleAriaLabel = `${targetLangCode} — ${t("switchLanguage")}`;

  const authGateTitle = completingSso
    ? locale === "fr"
      ? "Finalisation de la connexion"
      : "Completing sign-in"
    : isDiscoveringAuth
      ? locale === "fr"
        ? "Vérification des modes de connexion"
        : "Checking sign-in methods"
      : ssoEnabled
        ? undefined
        : t("signInTitle");

  const authGateMessage = completingSso
    ? locale === "fr"
      ? "Validation de votre session SSO et lecture de vos espaces autorisés en cours…"
      : "Validating your SSO session and loading your authorized workspaces…"
    : isDiscoveringAuth
      ? locale === "fr"
        ? "Le contrôle vérifie les méthodes d’authentification disponibles sur cette instance."
        : "The control plane is checking which sign-in methods are enabled on this instance."
      : ssoEnabled
        ? undefined
        : t("signInSubtitle");

  const authGateLoadingLabel = completingSso
    ? locale === "fr"
      ? "Validation de la session SSO…"
      : "Validating SSO session…"
    : isDiscoveringAuth
      ? locale === "fr"
        ? "Vérification des modes de connexion…"
        : "Checking sign-in methods…"
      : undefined;

  return (
    <div className="min-h-dvh flex flex-col overflow-x-hidden bg-[var(--ovpt-canvas)] text-[var(--ovpt-text-primary)]">
      <div className="mx-auto flex w-full max-w-[28rem] items-center justify-end gap-2 px-4 pt-3 sm:px-0">
        <Button
          variant="ghost"
          size="sm"
          onClick={toggleLocale}
          aria-label={langToggleAriaLabel}
          data-testid="login-lang-toggle"
        >
          <Globe className="h-4 w-4" aria-hidden="true" />
          <span className="uppercase">{targetLangCode}</span>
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
        title={authGateTitle}
        message={authGateMessage}
        loadingLabel={authGateLoadingLabel}
        errorMessage={errorMsg || undefined}
        noticeTone={errorTone}
        ctaLabel={ssoCtaLabel}
        ctaDisabled={effectiveLocalBusy || completingSso}
        ctaTestId="login-sso-btn"
        onLogin={!completingSso && ssoEnabled ? () => void handleSsoClick() : undefined}
      >
        {!completingSso && ssoState.kind === "unavailable" ? (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-3.5 py-2.5 text-xs text-[var(--ovpt-warn-ink)]">
            <span>{t("ssoUnavailable")}</span>
            <Button variant="ghost" size="sm" onClick={() => void checkSso()} data-testid="login-sso-retry">
              {t("retry")}
            </Button>
          </div>
        ) : null}

        {/* UX-71: Hidden in enterprise SSO mode; discreet local fallback only in local_compose/loopback */}
        {!completingSso && ssoEnabled && allowEmergencyLocalToggle ? (
          <div className="border-t border-[var(--ovpt-border)] pt-3">
            <button
              type="button"
              onClick={() => setShowLocalForm((v) => !v)}
              aria-expanded={showLocalForm}
              data-testid="login-local-toggle"
              className="flex min-h-10 w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-medium text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer"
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

        {showLocalSection ? (
          <form onSubmit={(e) => void handleLocalSubmit(e)} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="human-token" className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
                {t("localTokenLabel")}
              </label>
              <div className="flex min-h-[44px] items-center rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] focus-within:border-[var(--ovpt-focus)] focus-within:ring-2 focus-within:ring-[var(--ovpt-focus-ring)]">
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
                  className="border-0 bg-transparent h-11 min-h-[44px] flex-1 min-w-0 pl-3.5 pr-2 text-sm text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setTokenVisible((v) => !v)}
                  aria-label={tokenVisible ? t("hideToken") : t("showToken")}
                  aria-pressed={tokenVisible}
                  className="mr-0.5 flex h-11 w-11 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer"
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
              loading={effectiveLocalBusy}
              disabled={ssoBusy || effectiveLocalBusy || !token.trim()}
              data-testid="login-token-submit"
              className="w-full"
            >
              <span>{effectiveLocalBusy ? t("connecting") : t("openSpace")}</span>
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
