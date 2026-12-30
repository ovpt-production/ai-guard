import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  DEFAULT_LOCALE,
  MESSAGES,
  SUPPORTED_LOCALES,
  SUPPORTED_LOCALE_CODES,
  formatDateForLocale,
  formatNumberForLocale,
  getLocaleDefinition,
  getNextLocaleCode,
  interpolateMessage,
  isSupportedLocale,
  normalizeLocaleCode,
  pickLocalizedValue,
  translateMessage,
  type Locale,
  type LocaleDefinition,
  type MessageKey,
  type TextDirection,
} from "./locales/index.ts";
import { readStoredLocale, writeStoredLocale } from "../router.ts";
import {
  OVPT_LOCALE_COOKIE,
  appendUiLocalesParam,
  buildLocaleCookieHeader,
  readLocaleCookie,
  resolveParentCookieDomain,
  writeLocaleCookie,
} from "./ovptLocaleCookie.ts";

export {
  DEFAULT_LOCALE,
  MESSAGES,
  OVPT_LOCALE_COOKIE,
  SUPPORTED_LOCALES,
  SUPPORTED_LOCALE_CODES,
  appendUiLocalesParam,
  buildLocaleCookieHeader,
  formatDateForLocale,
  formatNumberForLocale,
  getLocaleDefinition,
  getNextLocaleCode,
  interpolateMessage,
  isSupportedLocale,
  normalizeLocaleCode,
  pickLocalizedValue,
  readLocaleCookie,
  resolveParentCookieDomain,
  translateMessage,
  writeLocaleCookie,
  type Locale,
  type LocaleDefinition,
  type MessageKey,
  type TextDirection,
};

export type TranslationParams = Readonly<Record<string, string | number>>;

export interface I18nContextValue {
  locale: Locale;
  localeMeta: LocaleDefinition;
  supportedLocales: readonly LocaleDefinition[];
  setLocale: (next: Locale) => void;
  toggleLocale: () => void;
  t: (key: MessageKey | (string & {}), params?: TranslationParams) => string;
  formatDate: (value: Date | string | number, options?: Intl.DateTimeFormatOptions) => string;
  formatNumber: (value: number | bigint, options?: Intl.NumberFormatOptions) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function readUrlLocale(fallback: Locale): Locale {
  if (typeof window === "undefined") return fallback;
  try {
    return readStoredLocale(fallback);
  } catch {
    return fallback;
  }
}

function writeUrlLocale(next: Locale) {
  if (typeof window === "undefined") return;
  try {
    writeStoredLocale(next);
    if (window.history?.replaceState && window.location?.search) {
      const params = new URLSearchParams(window.location.search);
      if (params.has("lang")) {
        params.set("lang", next);
        const qs = params.toString();
        const hash = window.location.hash ?? "";
        window.history.replaceState(
          window.history.state,
          "",
          `${window.location.pathname}${qs ? `?${qs}` : ""}${hash}`,
        );
      }
    }
  } catch {
    // Ignore history restrictions in sandboxed environments
  }
}

export function I18nProvider({
  children,
  initialLocale,
  locales = SUPPORTED_LOCALES,
}: {
  children: ReactNode;
  initialLocale?: Locale;
  locales?: readonly LocaleDefinition[];
}) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale ?? readUrlLocale(DEFAULT_LOCALE));

  const localeMeta = useMemo(
    () => getLocaleDefinition(locale, locales),
    [locale, locales],
  );

  useEffect(() => {
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.lang = localeMeta.htmlLang;
      document.documentElement.dir = localeMeta.dir;
    }
  }, [localeMeta]);

  // Keep UI locale, document.documentElement.lang, and URL ?lang= synchronized on Back/Forward.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onPopState = () => {
      const next = readUrlLocale(initialLocale ?? DEFAULT_LOCALE);
      setLocaleState((prev) => {
        if (prev === next) return prev;
        try {
          writeStoredLocale(next);
        } catch {
          // Ignore storage restrictions in sandboxed environments
        }
        return next;
      });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [initialLocale]);

  // SUITE-B02: Synchronize cross-subdomain `ovpt_locale` cookie when returning to this tab.
  useEffect(() => {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      if (typeof window !== "undefined" && window.location?.search) {
        const params = new URLSearchParams(window.location.search);
        if (params.has("lang")) return;
      }
      const cookieVal = readLocaleCookie();
      if (cookieVal && isSupportedLocale(cookieVal, locales)) {
        setLocaleState((prev) => (prev === cookieVal ? prev : (cookieVal as Locale)));
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [locales]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    writeUrlLocale(next);
  }, []);

  const toggleLocale = useCallback(() => {
    setLocaleState((prev) => {
      const next = getNextLocaleCode(prev, locales);
      writeUrlLocale(next);
      return next;
    });
  }, [locales]);

  const t = useCallback(
    (key: MessageKey | (string & {}), params?: TranslationParams) =>
      translateMessage(locale, key, params, locales),
    [locale, locales],
  );

  const formatDate = useCallback(
    (value: Date | string | number, options?: Intl.DateTimeFormatOptions) =>
      formatDateForLocale(value, locale, options, locales),
    [locale, locales],
  );

  const formatNumber = useCallback(
    (value: number | bigint, options?: Intl.NumberFormatOptions) =>
      formatNumberForLocale(value, locale, options, locales),
    [locale, locales],
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      localeMeta,
      supportedLocales: locales,
      setLocale,
      toggleLocale,
      t,
      formatDate,
      formatNumber,
    }),
    [locale, localeMeta, locales, setLocale, toggleLocale, t, formatDate, formatNumber],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useOptionalI18n(): I18nContextValue | null {
  return useContext(I18nContext);
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error("useI18n must be used within I18nProvider");
  return ctx;
}
