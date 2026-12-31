import fr from "./fr.json" with { type: "json" };
import en from "./en.json" with { type: "json" };

export type TextDirection = "ltr" | "rtl";

export interface LocaleDefinition<Code extends string = string> {
  readonly code: Code;
  readonly label: string;
  readonly nativeLabel: string;
  readonly htmlLang: string;
  readonly dir: TextDirection;
  readonly intlTag: string;
  readonly decimalSeparator: string;
  readonly thousandsSeparator: string;
  readonly pluralZeroIsSingular: boolean;
  readonly messages: Readonly<Record<string, string>>;
}

export const SUPPORTED_LOCALES = [
  {
    code: "fr",
    label: "FR",
    nativeLabel: "Français",
    htmlLang: "fr",
    dir: "ltr",
    intlTag: "fr-FR",
    decimalSeparator: ",",
    thousandsSeparator: "\u202f",
    pluralZeroIsSingular: true,
    messages: fr,
  },
  {
    code: "en",
    label: "EN",
    nativeLabel: "English",
    htmlLang: "en",
    dir: "ltr",
    intlTag: "en-US",
    decimalSeparator: ".",
    thousandsSeparator: ",",
    pluralZeroIsSingular: false,
    messages: en,
  },
] as const satisfies readonly LocaleDefinition[];

export type Locale = (typeof SUPPORTED_LOCALES)[number]["code"];
export type MessageKey = keyof typeof fr;

export const DEFAULT_LOCALE: Locale = "fr";

export const SUPPORTED_LOCALE_CODES: readonly Locale[] = SUPPORTED_LOCALES.map(
  (entry) => entry.code,
);

export const MESSAGES: Readonly<Record<Locale, Readonly<Record<string, string>>>> = {
  fr,
  en,
};

const LOCALES_BY_CODE: ReadonlyMap<string, LocaleDefinition> = new Map(
  SUPPORTED_LOCALES.map((entry) => [entry.code, entry]),
);

export function isSupportedLocale(
  value: unknown,
  registry: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): value is Locale {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return registry.some((entry) => entry.code === normalized);
}

export function normalizeLocaleCode(
  value: unknown,
  registry: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  const exact = registry.find((entry) => entry.code === normalized);
  if (exact) return exact.code;
  const base = normalized.split(/[-_]/, 1)[0];
  if (!base) return null;
  const byBase = registry.find((entry) => entry.code === base);
  return byBase ? byBase.code : null;
}

export function getLocaleDefinition(
  locale: string,
  registry: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): LocaleDefinition {
  if (registry === SUPPORTED_LOCALES) {
    return LOCALES_BY_CODE.get(locale) ?? SUPPORTED_LOCALES[0];
  }
  return registry.find((entry) => entry.code === locale) ?? registry[0] ?? SUPPORTED_LOCALES[0];
}

export function getNextLocaleCode(
  current: string,
  registry: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): Locale {
  const idx = registry.findIndex((entry) => entry.code === current);
  const next = registry[(idx + 1) % registry.length];
  return (next?.code ?? DEFAULT_LOCALE) as Locale;
}

export function interpolateMessage(
  template: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  if (!params) return template;
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}|\{([a-zA-Z0-9_]+)\}/g, (match, doubleKey, singleKey) => {
    const key = doubleKey ?? singleKey;
    if (key && Object.hasOwn(params, key)) {
      return String(params[key]);
    }
    return match;
  });
}

/**
 * Translate a message key using fallback chain: activeLocale -> en -> fr -> key.
 * Works identically with custom registries (e.g., adding a 3rd locale dynamically in tests).
 */
export function translateMessage(
  locale: string,
  key: string,
  params?: Readonly<Record<string, string | number>>,
  registry: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string {
  const lookup = (code: string): string | undefined => {
    const entry = registry === SUPPORTED_LOCALES
      ? LOCALES_BY_CODE.get(code)
      : registry.find((item) => item.code === code);
    const value = entry?.messages[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const raw = lookup(locale) ?? lookup("en") ?? lookup("fr") ?? key;
  return interpolateMessage(raw, params);
}

export function formatDateForLocale(
  value: Date | string | number,
  locale: string,
  options?: Intl.DateTimeFormatOptions,
  registry: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const { intlTag } = getLocaleDefinition(locale, registry);
  return new Intl.DateTimeFormat(intlTag, options).format(date);
}

export function formatNumberForLocale(
  value: number | bigint,
  locale: string,
  options?: Intl.NumberFormatOptions,
  registry: readonly LocaleDefinition[] = SUPPORTED_LOCALES,
): string {
  const { intlTag } = getLocaleDefinition(locale, registry);
  return new Intl.NumberFormat(intlTag, options).format(value);
}

/**
 * Pick a localized value from a backend DTO or per-locale map (fallback: activeLocale -> en -> fr).
 */
export function pickLocalizedValue<T>(
  locale: string,
  values: Readonly<Partial<Record<string, T>>>,
): T {
  if (Object.hasOwn(values, locale) && values[locale] !== undefined) {
    return values[locale] as T;
  }
  if (values.en !== undefined) return values.en;
  return values.fr as T;
}

