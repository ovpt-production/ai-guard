// Canonical History API path router & safe OIDC return_to / locale persistence (UX-02, UX-25, UX-30, UX-46).
// Pure TypeScript module: zero React imports, 100% deterministic and unit-testable.
import type { NavDestination } from "./nav-model.ts";
import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  normalizeLocaleCode,
  type Locale,
} from "./i18n/locales/index.ts";
import {
  OVPT_LOCALE_COOKIE,
  readLocaleCookie,
  writeLocaleCookie,
} from "./i18n/ovptLocaleCookie.ts";

export type AppViewId =
  | "root"
  | "login"
  | "oidc_complete"
  | "contexts"
  | "workspaces"
  | "workspace_detail"
  | "workspace_launch"
  | "launch_unleash"
  | "overview"
  | "simulator"
  | "approvals"
  | "egress"
  | "egress_new"
  | "policies"
  | "providers"
  | "journal"
  | "journal_event"
  | "supervision"
  | "memberships"
  | "usage"
  | "configuration"
  | "not_found";

export interface ParsedRoute {
  view: AppViewId;
  pathname: string;
  workspaceId?: string;
  eventId?: string;
  /** Original unrecognized pathname when `view === "not_found"` (AUI-3550). */
  unknownPath?: string;
  query: Record<string, string>;
  isLegacyRedirect: boolean;
}

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const RETURN_TO_STORAGE_KEY = "aiguard.oidc.return_to";
export const MANUAL_LOGOUT_STORAGE_KEY = "aiguard.oidc.manual_logout";
export const OIDC_AUTO_ATTEMPTED_KEY = "aiguard.oidc.auto_attempted";
export const SELECTED_CONTEXT_STORAGE_PREFIX = "aiguard:ctx:";
export const LOCALE_STORAGE_KEY = "ovpt.locale";
export const LEGACY_LOCALE_COOKIE_KEY = "ovpt_lang";
export const LEGACY_LOCALE_STORAGE_KEYS = ["ovpt_lang", "ovpt-language", "hector.ui.lang"] as const;

export type PrincipalStorageId =
  | string
  | { kind: "human_local"; installation_id: string; account_id: string }
  | { kind: "human_oidc"; issuer: string; subject: string };

const SEGMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const LEGACY_VIEW_MAP: Readonly<Record<string, AppViewId>> = {
  contexts: "contexts",
  overview: "overview",
  sessions: "workspaces",
  workspaces: "workspaces",
  simulator: "simulator",
  approvals: "approvals",
  egress: "egress",
  policies: "policies",
  providers: "providers",
  journal: "journal",
  audit: "journal",
  supervision: "supervision",
  memberships: "memberships",
  users: "memberships",
  usage: "usage",
  configuration: "configuration",
};

const STATIC_PATHS: Readonly<Record<string, AppViewId>> = {
  "/": "root",
  "/login": "login",
  "/auth/oidc/complete": "oidc_complete",
  "/contexts": "contexts",
  "/workspaces": "workspaces",
  "/launch/unleash": "launch_unleash",
  "/overview": "overview",
  "/simulator": "simulator",
  "/approvals": "approvals",
  "/egress": "egress",
  "/egress/new": "egress_new",
  "/policies": "policies",
  "/providers": "providers",
  "/audit": "journal",
  "/supervision": "supervision",
  "/users": "memberships",
  "/usage": "usage",
  "/configuration": "configuration",
};

const LEGACY_PATH_ALIASES: Readonly<Record<string, AppViewId>> = {
  "/sessions": "workspaces",
  "/journal": "journal",
  "/memberships": "memberships",
};

const ADMIN_ONLY_VIEWS = new Set<AppViewId>([
  "overview",
  "simulator",
  "approvals",
  "egress",
  "egress_new",
  "policies",
  "providers",
  "journal",
  "journal_event",
  "supervision",
  "memberships",
  "usage",
  "configuration",
]);

function normalizePathname(raw: string): string {
  const trimmed = (raw || "/").trim();
  if (!trimmed || trimmed === "/") return "/";
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, "") || "/" : "/";
}

const FORBIDDEN_QUERY_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseQueryRecord(search: string): Record<string, string> {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const entries: Array<[string, string]> = [];
  for (const [k, v] of params.entries()) {
    if (!FORBIDDEN_QUERY_KEYS.has(k)) {
      entries.push([k, v]);
    }
  }
  return Object.fromEntries(entries);
}

function readLangFromHash(hash: string): Locale | null {
  const hashClean = (hash || "").replace(/^#/, "");
  if (!hashClean) return null;
  const lang = new URLSearchParams(hashClean).get("lang");
  return isSupportedLocale(lang) ? (lang.trim().toLowerCase() as Locale) : null;
}

function readLegacyViewFromHashOrQuery(search: string, hash: string): AppViewId | null {
  const hashClean = (hash || "").replace(/^#/, "");
  if (hashClean) {
    const hashParams = new URLSearchParams(hashClean);
    const hv = hashParams.get("view");
    if (hv && Object.hasOwn(LEGACY_VIEW_MAP, hv)) {
      return LEGACY_VIEW_MAP[hv]!;
    }
  }
  const searchParams = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const qv = searchParams.get("view");
  if (qv && Object.hasOwn(LEGACY_VIEW_MAP, qv)) {
    return LEGACY_VIEW_MAP[qv]!;
  }
  return null;
}

/** Convert a canonical AppViewId (+ optional id params) into its canonical URL path. */
export function routeToPath(
  view: AppViewId,
  params?: { workspaceId?: string; eventId?: string },
): string {
  switch (view) {
    case "root":
      return "/";
    case "login":
      return "/login";
    case "oidc_complete":
      return "/auth/oidc/complete";
    case "contexts":
      return "/contexts";
    case "workspaces":
      return "/workspaces";
    case "workspace_detail":
      return params?.workspaceId
        ? `/workspaces/${encodeURIComponent(params.workspaceId)}`
        : "/workspaces";
    case "workspace_launch":
      return params?.workspaceId
        ? `/workspaces/${encodeURIComponent(params.workspaceId)}/launch`
        : "/workspaces";
    case "launch_unleash":
      return "/launch/unleash";
    case "overview":
      return "/overview";
    case "simulator":
      return "/simulator";
    case "approvals":
      return "/approvals";
    case "egress":
      return "/egress";
    case "egress_new":
      return "/egress/new";
    case "policies":
      return "/policies";
    case "providers":
      return "/providers";
    case "journal":
      return "/audit";
    case "journal_event":
      return params?.eventId
        ? `/audit/${encodeURIComponent(params.eventId)}`
        : "/audit";
    case "supervision":
      return "/supervision";
    case "memberships":
      return "/users";
    case "usage":
      return "/usage";
    case "configuration":
      return "/configuration";
    case "not_found":
      return "/";
  }
}

/** Parse pathname + search + hash into a canonical route, resolving legacy #view= / ?view= redirects. */
export function parseRoute(pathname: string, search = "", hash = ""): ParsedRoute {
  const norm = normalizePathname(pathname);
  const query = parseQueryRecord(search);
  if (!query.lang) {
    const hashLang = readLangFromHash(hash);
    if (hashLang) query.lang = hashLang;
  }

  // Legacy `#view=...` or `?view=...` takes priority on root path `/`
  if (norm === "/") {
    const legacy = readLegacyViewFromHashOrQuery(search, hash);
    if (legacy) {
      delete query.view;
      return {
        view: legacy,
        pathname: routeToPath(legacy),
        query,
        isLegacyRedirect: true,
      };
    }
  }

  if (Object.hasOwn(STATIC_PATHS, norm)) {
    const view = STATIC_PATHS[norm]!;
    return { view, pathname: norm, query, isLegacyRedirect: false };
  }

  if (Object.hasOwn(LEGACY_PATH_ALIASES, norm)) {
    const view = LEGACY_PATH_ALIASES[norm]!;
    return { view, pathname: routeToPath(view), query, isLegacyRedirect: true };
  }

  // Dynamic routes: /workspaces/:id/launch, /workspaces/:id, /audit/:eventId
  const wsLaunchMatch = /^\/workspaces\/([^/]+)\/launch$/.exec(norm);
  if (wsLaunchMatch?.[1]) {
    const decoded = safeDecodeSegment(wsLaunchMatch[1]);
    if (decoded && SEGMENT_ID_RE.test(decoded)) {
      return {
        view: "workspace_launch",
        pathname: `/workspaces/${encodeURIComponent(decoded)}/launch`,
        workspaceId: decoded,
        query,
        isLegacyRedirect: false,
      };
    }
  }

  const wsDetailMatch = /^\/workspaces\/([^/]+)$/.exec(norm);
  if (wsDetailMatch?.[1]) {
    const decoded = safeDecodeSegment(wsDetailMatch[1]);
    if (decoded && SEGMENT_ID_RE.test(decoded)) {
      return {
        view: "workspace_detail",
        pathname: `/workspaces/${encodeURIComponent(decoded)}`,
        workspaceId: decoded,
        query,
        isLegacyRedirect: false,
      };
    }
  }

  const auditEventMatch = /^\/audit\/([^/]+)$/.exec(norm);
  if (auditEventMatch?.[1]) {
    const decoded = safeDecodeSegment(auditEventMatch[1]);
    if (decoded && SEGMENT_ID_RE.test(decoded)) {
      return {
        view: "journal_event",
        pathname: `/audit/${encodeURIComponent(decoded)}`,
        eventId: decoded,
        query,
        isLegacyRedirect: false,
      };
    }
  }

  // Legacy hash fallback on unknown paths
  const legacyFallback = readLegacyViewFromHashOrQuery(search, hash);
  if (legacyFallback) {
    delete query.view;
    if (!query.lang) {
      const hashLang = readLangFromHash(hash);
      if (hashLang) query.lang = hashLang;
    }
    return {
      view: legacyFallback,
      pathname: routeToPath(legacyFallback),
      query,
      isLegacyRedirect: true,
    };
  }

  // AUI-3550: Distinguish unrecognized non-root paths from `/` so the app can render
  // an explicit Not Found state with a return button instead of silently rewriting to `/`.
  if (norm !== "/") {
    return { view: "not_found", pathname: norm, unknownPath: norm, query, isLegacyRedirect: false };
  }
  return { view: "root", pathname: "/", query, isLegacyRedirect: false };
}

/** Parse a relative internal URL (which may include ?query and #hash) into canonical route + search string. */
export function parseRelativeUrl(rawUrl: string): { route: ParsedRoute; search: string } {
  const hashIdx = rawUrl.indexOf("#");
  const withoutHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";
  const queryIdx = withoutHash.indexOf("?");
  const pathname = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  const search = queryIdx >= 0 ? withoutHash.slice(queryIdx) : "";
  const route = parseRoute(pathname, search, hash);
  const qs = new URLSearchParams(route.query).toString();
  return { route, search: qs ? `?${qs}` : "" };
}

function safeDecodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** True when the route requests direct 1-click confined Unleash handoff (UX-27 / M311). */
export function isDirectUnleashLaunchRoute(route: ParsedRoute): boolean {
  return (
    route.view === "launch_unleash" ||
    (route.view === "workspaces" && route.query.launch === "unleash")
  );
}

/** True when the route requires an Administration context (strictly forbidden to role `user`). */
export function isAdminOnlyView(view: AppViewId): boolean {
  return ADMIN_ONLY_VIEWS.has(view);
}

/** Map a NavDestination (from nav-model.ts) to its canonical AppViewId. */
export function navDestinationToView(dest: NavDestination): AppViewId {
  if (dest === "sessions") return "workspaces";
  return dest;
}

/** Map an AppViewId to the active NavDestination highlight (or null). */
export function viewToNavDestination(view: AppViewId): NavDestination | null {
  switch (view) {
    case "workspaces":
    case "workspace_detail":
    case "workspace_launch":
    case "launch_unleash":
      return "sessions";
    case "overview":
    case "approvals":
    case "egress":
    case "journal":
    case "supervision":
    case "memberships":
    case "usage":
    case "configuration":
    case "simulator":
    case "providers":
    case "policies":
      return view;
    case "egress_new":
      return "egress";
    case "journal_event":
      return "journal";
    default:
      return null;
  }
}

/** Strict anti-open-redirect sanitizer for post-OIDC return_to paths. */
export function sanitizeReturnTo(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 4096 ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return null;
  }
  const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (
    pathOnly.length > 512 ||
    pathOnly === "/login" ||
    pathOnly.startsWith("/login/") ||
    pathOnly === "/auth/oidc/complete" ||
    pathOnly.startsWith("/auth/oidc/")
  ) {
    return null;
  }
  return trimmed;
}

function resolveSessionStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  try {
    return typeof globalThis.sessionStorage !== "undefined" ? globalThis.sessionStorage : null;
  } catch {
    return null;
  }
}

function resolveLocalStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function saveReturnTo(rawPath: string, storage?: StorageLike | null): string | null {
  const safe = sanitizeReturnTo(rawPath);
  const store = resolveSessionStorage(storage);
  if (!safe || !store) return null;
  try {
    store.setItem(RETURN_TO_STORAGE_KEY, safe);
    return safe;
  } catch {
    return null;
  }
}

export function consumeReturnTo(storage?: StorageLike | null): string | null {
  const store = resolveSessionStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(RETURN_TO_STORAGE_KEY);
    store.removeItem(RETURN_TO_STORAGE_KEY);
    return sanitizeReturnTo(raw);
  } catch {
    return null;
  }
}

export function markManualLogout(storage?: StorageLike | null): void {
  const store = resolveSessionStorage(storage);
  if (!store) return;
  try {
    store.setItem(MANUAL_LOGOUT_STORAGE_KEY, "1");
  } catch {
    // Ignore restricted storage
  }
}

export function clearManualLogout(storage?: StorageLike | null): void {
  const store = resolveSessionStorage(storage);
  if (!store) return;
  try {
    store.removeItem(MANUAL_LOGOUT_STORAGE_KEY);
  } catch {
    // Ignore restricted storage
  }
}

export function isManualLogout(storage?: StorageLike | null): boolean {
  const store = resolveSessionStorage(storage);
  if (!store) return false;
  try {
    return store.getItem(MANUAL_LOGOUT_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function markOidcAutoAttempted(storage?: StorageLike | null): void {
  const store = resolveSessionStorage(storage);
  if (!store) return;
  try {
    store.setItem(OIDC_AUTO_ATTEMPTED_KEY, "1");
  } catch {
    // Ignore restricted storage
  }
}

export function clearOidcAutoAttempted(storage?: StorageLike | null): void {
  const store = resolveSessionStorage(storage);
  if (!store) return;
  try {
    store.removeItem(OIDC_AUTO_ATTEMPTED_KEY);
  } catch {
    // Ignore restricted storage
  }
}

export function hasOidcAutoAttempted(storage?: StorageLike | null): boolean {
  const store = resolveSessionStorage(storage);
  if (!store) return false;
  try {
    return store.getItem(OIDC_AUTO_ATTEMPTED_KEY) === "1";
  } catch {
    return false;
  }
}

export function isLoopbackHostname(hostname: string | undefined | null): boolean {
  if (!hostname) return false;
  const h = hostname.trim().toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

/** Detect a supported locale from a browser language preference list (e.g. navigator.languages). */
export function detectBrowserLocale(languages?: readonly string[] | null): Locale | null {
  if (!languages || languages.length === 0) return null;
  for (const candidate of languages) {
    const matched = normalizeLocaleCode(candidate);
    if (matched && isSupportedLocale(matched)) return matched;
  }
  return null;
}

/** Read UI locale preference: ?lang= -> #lang= -> cross-subdomain ovpt_locale cookie -> ovpt.locale storage -> legacy ovpt_lang cookie -> legacy storage -> fallback (UX-46 / SUITE-A01 / SUITE-B02). */
export function readStoredLocale(
  fallback: Locale = DEFAULT_LOCALE,
  options?: { search?: string; hash?: string; cookie?: string; storage?: StorageLike | null },
): Locale {
  const search = options?.search ?? (typeof window !== "undefined" ? window.location?.search ?? "" : "");
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const queryLang = params.get("lang");
  if (isSupportedLocale(queryLang)) return queryLang.trim().toLowerCase() as Locale;

  const hash = options?.hash ?? (typeof window !== "undefined" ? window.location?.hash ?? "" : "");
  const hashLang = readLangFromHash(hash);
  if (hashLang) return hashLang;

  const cookieStr = options?.cookie ?? (typeof document !== "undefined" ? document.cookie ?? "" : "");
  if (cookieStr.includes(`${OVPT_LOCALE_COOKIE}=`)) {
    const suiteCookieLang = readLocaleCookie(cookieStr);
    if (isSupportedLocale(suiteCookieLang)) return suiteCookieLang.trim().toLowerCase() as Locale;
  }

  const store = resolveLocalStorage(options?.storage);
  if (store) {
    try {
      const saved = store.getItem(LOCALE_STORAGE_KEY);
      if (isSupportedLocale(saved)) return saved.trim().toLowerCase() as Locale;
    } catch {
      // Ignore storage access failures
    }
  }

  const legacyCookieLang = readLocaleCookie(cookieStr);
  if (isSupportedLocale(legacyCookieLang)) return legacyCookieLang.trim().toLowerCase() as Locale;

  if (store) {
    for (const legacyKey of LEGACY_LOCALE_STORAGE_KEYS) {
      try {
        const legacySaved = store.getItem(legacyKey);
        if (isSupportedLocale(legacySaved)) return legacySaved.trim().toLowerCase() as Locale;
      } catch {
        // Ignore storage access failures
      }
    }
  }

  return fallback;
}

/** Persist non-sensitive UI locale preference in unified localStorage (`ovpt.locale`), dynamic cross-subdomain `ovpt_locale` cookie (SUITE-B02), and same-origin compatibility cookie. */
export function writeStoredLocale(
  next: Locale,
  options?: {
    storage?: StorageLike | null;
    writeCookie?: (cookieVal: string) => void;
    location?: Pick<Location, "hostname" | "protocol">;
  },
): void {
  const store = resolveLocalStorage(options?.storage);
  if (store) {
    try {
      store.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // Ignore storage write errors
    }
  }
  const cookieText = `${LEGACY_LOCALE_COOKIE_KEY}=${next}; Path=/; SameSite=Lax; Max-Age=31536000`;
  if (options?.writeCookie) {
    options.writeCookie(cookieText);
  } else if (typeof document !== "undefined") {
    writeLocaleCookie(next, options?.location);
    try {
      document.cookie = cookieText;
    } catch {
      // Ignore restricted cookie contexts
    }
  }
}

/** Read a non-sensitive UI view preference (e.g. Overview period/cadence) scoped per context (AUI-1699). */
export function readOverviewPref(key: string, storage?: StorageLike | null): string | null {
  const store = resolveSessionStorage(storage);
  if (!store) return null;
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}

/** Persist a non-sensitive UI view preference (e.g. Overview period/cadence) scoped per context (AUI-1699). */
export function writeOverviewPref(key: string, value: string, storage?: StorageLike | null): void {
  const store = resolveSessionStorage(storage);
  if (!store) return;
  try {
    store.setItem(key, value);
  } catch {
    // Ignore restricted storage
  }
}

/** Canonical sessionStorage key for the active non-secret context identifier (R2-VIS-B-005 / UX-30). */
export function selectedContextStorageKey(principal: PrincipalStorageId): string {
  if (typeof principal === "string") {
    return `${SELECTED_CONTEXT_STORAGE_PREFIX}${principal}`;
  }
  if (principal.kind === "human_oidc") {
    return `${SELECTED_CONTEXT_STORAGE_PREFIX}${principal.kind}:${principal.issuer}:${principal.subject}`;
  }
  return `${SELECTED_CONTEXT_STORAGE_PREFIX}${principal.kind}:${principal.installation_id}:${principal.account_id}`;
}

/** Persist ONLY the non-secret selected context ID for the active tab session (never any token). */
export function saveSelectedContextId(
  principal: PrincipalStorageId,
  contextId: string,
  storage?: StorageLike | null,
): void {
  const store = resolveSessionStorage(storage);
  if (!store || !contextId) return;
  try {
    store.setItem(selectedContextStorageKey(principal), contextId);
  } catch {
    // Ignore restricted storage
  }
}

/** Read the previously selected non-secret context ID for this principal in the active tab session. */
export function readSelectedContextId(
  principal: PrincipalStorageId,
  storage?: StorageLike | null,
): string | null {
  const store = resolveSessionStorage(storage);
  if (!store) return null;
  try {
    const val = store.getItem(selectedContextStorageKey(principal));
    return typeof val === "string" && val.length > 0 ? val : null;
  } catch {
    return null;
  }
}

/** Clear persisted selected context ID(s) on sign-out / teardown. */
export function clearSelectedContextId(
  principal?: PrincipalStorageId | null,
  storage?: (StorageLike & Partial<Pick<Storage, "length" | "key">>) | null,
): void {
  const store = resolveSessionStorage(storage) as (StorageLike & Partial<Pick<Storage, "length" | "key">>) | null;
  if (!store) return;
  try {
    if (principal) {
      store.removeItem(selectedContextStorageKey(principal));
    }
    if (typeof store.length === "number" && typeof store.key === "function") {
      const toRemove: string[] = [];
      for (let i = 0; i < store.length; i += 1) {
        const k = store.key(i);
        if (k && k.startsWith(SELECTED_CONTEXT_STORAGE_PREFIX)) {
          toRemove.push(k);
        }
      }
      for (const k of toRemove) {
        store.removeItem(k);
      }
    }
  } catch {
    // Ignore restricted storage
  }
}
