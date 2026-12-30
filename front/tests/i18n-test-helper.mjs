import { readFileSync } from "node:fs";
import {
  SUPPORTED_LOCALES,
  formatDateForLocale,
  formatNumberForLocale,
  getLocaleDefinition,
  getNextLocaleCode,
  translateMessage,
} from "../src/i18n/locales/index.ts";

export function loadI18nMessages() {
  const fr = JSON.parse(readFileSync(new URL("../src/i18n/locales/fr.json", import.meta.url), "utf8"));
  const en = JSON.parse(readFileSync(new URL("../src/i18n/locales/en.json", import.meta.url), "utf8"));
  return { fr, en };
}

export function createTestI18n(locale = "fr", setLocale = () => {}) {
  return {
    locale,
    localeMeta: getLocaleDefinition(locale),
    supportedLocales: SUPPORTED_LOCALES,
    setLocale,
    toggleLocale: () => setLocale(getNextLocaleCode(locale)),
    t: (key, params) => translateMessage(locale, key, params),
    formatDate: (value, options) => formatDateForLocale(value, locale, options),
    formatNumber: (value, options) => formatNumberForLocale(value, locale, options),
  };
}
