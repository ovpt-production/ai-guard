/**
 * Dynamic Cross-Subdomain Locale Cookie Sync (M318 — SUITE-B02)
 *
 * ZERO hardcoded domains: computes the parent cookie domain dynamically from hostname:
 * - ai-guard.cloud.demo.ovpt.ai      -> .demo.ovpt.ai
 * - dam.airgap.acme.corp             -> .acme.corp
 * - ai-guard.qa.k8s.home.arpa        -> .qa.k8s.home.arpa
 * - ai-guard-airgap.dev.k8s.home.arpa-> .dev.k8s.home.arpa
 * - localhost / 127.0.0.1 / IP       -> host-only (no Domain attribute)
 */

export const OVPT_LOCALE_COOKIE = "ovpt_locale";
export const OVPT_LOCALE_STORAGE_KEY = "ovpt.locale";

const KNOWN_LANES = new Set(["cloud", "airgap", "standalone"]);

export function resolveParentCookieDomain(hostname: string): string | null {
  const h = (hostname || "").trim().toLowerCase();
  if (!h || h === "localhost" || h.endsWith(".localhost")) return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":")) return null;

  const parts = h.split(".").filter(Boolean);
  const second = parts[1];
  // Pattern <app>.<lane>.<rootDomain> (e.g. ai-guard.cloud.demo.ovpt.ai -> .demo.ovpt.ai)
  if (parts.length >= 4 && second && KNOWN_LANES.has(second)) {
    return `.${parts.slice(2).join(".")}`;
  }
  // Pattern <app>.<baseDomain> with >= 3 labels (e.g. ai-guard.qa.k8s.home.arpa -> .qa.k8s.home.arpa)
  if (parts.length >= 3) {
    return `.${parts.slice(1).join(".")}`;
  }
  return null;
}

export function readLocaleCookie(cookieString?: string): string | null {
  const raw = cookieString ?? (typeof document !== "undefined" ? document.cookie : "");
  if (!raw) return null;
  const pairs = raw.split(";");
  let legacy: string | null = null;
  for (const part of pairs) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    let val = rawVal;
    try {
      val = decodeURIComponent(rawVal);
    } catch {
      val = rawVal;
    }
    if (name === OVPT_LOCALE_COOKIE && val) return val;
    if (name === "ovpt_lang" && val) legacy = val;
  }
  return legacy;
}

export function buildLocaleCookieHeader(
  localeCode: string,
  loc?: Pick<Location, "hostname" | "protocol">,
): string {
  const domain = loc ? resolveParentCookieDomain(loc.hostname) : null;
  const isHttps = loc?.protocol === "https:";
  const attrs = [
    `${OVPT_LOCALE_COOKIE}=${encodeURIComponent(localeCode)}`,
    "Path=/",
    "Max-Age=31536000",
    "SameSite=Lax",
  ];
  if (domain) attrs.push(`Domain=${domain}`);
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

export function writeLocaleCookie(
  localeCode: string,
  loc?: Pick<Location, "hostname" | "protocol">,
): void {
  if (typeof document === "undefined" || !localeCode) return;
  const currentLoc = loc ?? (typeof window !== "undefined" ? window.location : undefined);
  try {
    document.cookie = buildLocaleCookieHeader(localeCode, currentLoc);
  } catch {
    // Ignore restricted cookie contexts
  }
}

/**
 * Appends `ui_locales=<locale>` to an OIDC/Keycloak authorization URL without clobbering existing params.
 */
export function appendUiLocalesParam(authUrl: string, localeCode: string): string {
  if (!authUrl || !localeCode) return authUrl;
  try {
    const base = typeof window !== "undefined" ? window.location?.origin : undefined;
    const u = base && base !== "null" ? new URL(authUrl, base) : new URL(authUrl);
    if (!u.searchParams.has("ui_locales")) {
      u.searchParams.set("ui_locales", localeCode);
    }
    return u.toString();
  } catch {
    return authUrl;
  }
}
