/**
 * OVPT Suite Context & Dynamic URL Resolver (M318 — SUITE-B01)
 *
 * STRICT INVARIANTS:
 * - ZERO hardcoded domain/URL (every target URL is derived dynamically from current location/hostname
 *   or explicit runtime/env overrides).
 * - Strict lane isolation: Airgap never links to Cloud; Standalone only links DAM <-> Scribe (+ Portal).
 * - Public demo safety: Ops Console is NEVER exposed when running on a public demo domain (*.demo.*).
 */

export type OvptAppId =
  | "dam"
  | "scribe"
  | "aifm"
  | "hector"
  | "ai-guard"
  | "unleash"
  | "ops-console";

export type OvptDeploymentLane = "cloud" | "airgap" | "standalone";

export type OvptSuiteOverrides = Partial<Record<OvptAppId | "portal", string>>;

export interface OvptSuiteAppLink {
  id: OvptAppId;
  url: string;
  current: boolean;
  category: "knowledge" | "governance" | "operations";
}

export interface OvptSuiteResolution {
  lane: OvptDeploymentLane;
  isPublicDemo: boolean;
  isLocalhost: boolean;
  portalUrl: string | null;
  apps: OvptSuiteAppLink[];
  byId: Partial<Record<OvptAppId, string>>;
}

const KNOWN_LANES = new Set<string>(["cloud", "airgap", "standalone"]);

const KNOWN_APP_PREFIXES: readonly string[] = [
  "scribe-dam-standalone",
  "dam-standalone",
  "scribe-standalone",
  "ai-guard-airgap",
  "unleash-airgap",
  "aifm-airgap",
  "hector-airgap",
  "dam-airgap",
  "scribe-airgap",
  "models-hector",
  "insights-hector",
  "app-hector",
  "ops-console",
  "ai-guard",
  "unleash",
  "aifm",
  "hector",
  "scribe",
  "dam",
  "ops",
];

const ALL_SIX_APPS: readonly { id: OvptAppId; category: "knowledge" | "governance" | "operations" }[] = [
  { id: "dam", category: "knowledge" },
  { id: "scribe", category: "knowledge" },
  { id: "aifm", category: "knowledge" },
  { id: "hector", category: "knowledge" },
  { id: "ai-guard", category: "governance" },
  { id: "unleash", category: "governance" },
];

const STANDALONE_APPS: readonly { id: OvptAppId; category: "knowledge" | "governance" | "operations" }[] = [
  { id: "dam", category: "knowledge" },
  { id: "scribe", category: "knowledge" },
];

function isIpOrLocalhost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (!h || h === "localhost" || h.endsWith(".localhost")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;
  if (h.includes(":") || h.startsWith("[")) return true;
  return false;
}

function isDemoRoot(rootDomain: string): boolean {
  const labels = rootDomain.toLowerCase().split(".");
  return labels.includes("demo");
}

function sanitizeOverrideUrl(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function isOverrideCompatibleWithLane(
  url: string,
  lane: OvptDeploymentLane,
  targetApp: OvptAppId,
): boolean {
  if (targetApp === "ops-console") return true;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (isIpOrLocalhost(host)) return true;
  const looksAirgap = host.includes(".airgap.") || /(?:^|\.)[^.]*-airgap(?:\.|$)/.test(host) || /(?:^|\.)[^.]*-onprem(?:\.|$)/.test(host);
  const looksCloud = host.includes(".cloud.");
  const looksStandalone = host.includes(".standalone.") || /(?:^|\.)[^.]*-standalone(?:\.|$)/.test(host);
  if (lane === "airgap") {
    return looksAirgap && !looksCloud && !looksStandalone;
  }
  if (lane === "cloud") {
    return !looksAirgap && !looksStandalone;
  }
  if (lane === "standalone") {
    return !looksAirgap && !looksCloud;
  }
  return true;
}

function sanitizeOverrideUrlForLane(
  raw: string | undefined,
  lane: OvptDeploymentLane,
  targetApp: OvptAppId,
): string | null {
  const clean = sanitizeOverrideUrl(raw);
  if (!clean) return null;
  return isOverrideCompatibleWithLane(clean, lane, targetApp) ? clean : null;
}

function buildOrigin(protocol: string, host: string, port: string): string {
  const cleanProto = protocol.endsWith(":") ? protocol : `${protocol}:`;
  const portSuffix = port ? `:${port}` : "";
  return `${cleanProto}//${host}${portSuffix}`;
}

export function resolveOvptSuiteContext(options: {
  currentApp: OvptAppId;
  location?: Pick<Location, "protocol" | "hostname" | "port">;
  overrides?: OvptSuiteOverrides;
  forceLane?: OvptDeploymentLane;
}): OvptSuiteResolution {
  const loc =
    options.location ??
    (typeof window !== "undefined"
      ? window.location
      : { protocol: "https:", hostname: "localhost", port: "" });

  const protocol = loc.protocol || "https:";
  const hostname = (loc.hostname || "").toLowerCase();
  const port = loc.port || "";
  const overrides = options.overrides ?? {};

  const local = isIpOrLocalhost(hostname);
  const parts = hostname.split(".").filter(Boolean);

  // Pattern A: <app>.<lane>.<rootDomain>  (e.g. ai-guard.cloud.demo.ovpt.ai, dam.airgap.acme.corp)
  const second = parts[1];
  if (!local && parts.length >= 4 && second && KNOWN_LANES.has(second)) {
    const lane = (options.forceLane ?? second) as OvptDeploymentLane;
    const rootDomain = parts.slice(2).join(".");
    const publicDemo = isDemoRoot(rootDomain);
    const baseList = lane === "standalone" ? STANDALONE_APPS : ALL_SIX_APPS;

    const byId: Partial<Record<OvptAppId, string>> = {};
    const apps: OvptSuiteAppLink[] = [];

    for (const item of baseList) {
      const ov = sanitizeOverrideUrlForLane(overrides[item.id], lane, item.id);
      const url = ov ?? buildOrigin(protocol, `${item.id}.${lane}.${rootDomain}`, port);
      byId[item.id] = url;
      apps.push({
        id: item.id,
        url,
        current: item.id === options.currentApp,
        category: item.category,
      });
    }

    // Ops Console is strictly excluded from public demo domains (*.demo.*)
    if (!publicDemo && lane !== "standalone") {
      const opsUrl =
        sanitizeOverrideUrl(overrides["ops-console"]) ??
        buildOrigin(protocol, `ops.${rootDomain}`, port);
      byId["ops-console"] = opsUrl;
      apps.push({
        id: "ops-console",
        url: opsUrl,
        current: options.currentApp === "ops-console",
        category: "operations",
      });
    }

    const portalUrl =
      sanitizeOverrideUrl(overrides.portal) ?? buildOrigin(protocol, rootDomain, port);

    return { lane, isPublicDemo: publicDemo, isLocalhost: false, portalUrl, apps, byId };
  }

  // Pattern B: flat internal/custom domain <app>[-airgap|-standalone].<baseDomain>
  // e.g. ai-guard.dev.k8s.home.arpa, ai-guard-airgap.qa.k8s.home.arpa, scribe-dam-standalone.qa.k8s.home.arpa
  const first = parts[0];
  if (!local && parts.length >= 3 && first) {
    const baseDomain = parts.slice(1).join(".");
    const publicDemo = isDemoRoot(baseDomain);

    let detectedLane: OvptDeploymentLane = "cloud";
    const isDamStandaloneScribe = first === "scribe-dam-standalone" || first === "dam-standalone";
    if (first.endsWith("-standalone")) {
      detectedLane = "standalone";
    } else if (first.endsWith("-airgap") || first.endsWith("-onprem")) {
      detectedLane = "airgap";
    }
    const lane = options.forceLane ?? detectedLane;

    const recognizedPrefix =
      KNOWN_APP_PREFIXES.includes(first) ||
      first.startsWith(`${options.currentApp}-`) ||
      first === options.currentApp;

    const byId: Partial<Record<OvptAppId, string>> = {};
    const apps: OvptSuiteAppLink[] = [];

    if (recognizedPrefix) {
      const baseList = lane === "standalone" ? STANDALONE_APPS : ALL_SIX_APPS;
      for (const item of baseList) {
        let hostPrefix: string = item.id;
        if (lane === "airgap") {
          hostPrefix = `${item.id}-airgap`;
        } else if (lane === "standalone") {
          hostPrefix =
            item.id === "scribe" && isDamStandaloneScribe
              ? "scribe-dam-standalone"
              : `${item.id}-standalone`;
        }
        const ov = sanitizeOverrideUrlForLane(overrides[item.id], lane, item.id);
        const url = ov ?? buildOrigin(protocol, `${hostPrefix}.${baseDomain}`, port);
        byId[item.id] = url;
        apps.push({
          id: item.id,
          url,
          current: item.id === options.currentApp,
          category: item.category,
        });
      }

      if (!publicDemo && lane !== "standalone") {
        const opsUrl =
          sanitizeOverrideUrl(overrides["ops-console"]) ??
          buildOrigin(protocol, `ops.${baseDomain}`, port);
        byId["ops-console"] = opsUrl;
        apps.push({
          id: "ops-console",
          url: opsUrl,
          current: options.currentApp === "ops-console",
          category: "operations",
        });
      }
    } else {
      for (const item of [...ALL_SIX_APPS, { id: "ops-console" as const, category: "operations" as const }]) {
        if (item.id === "ops-console" && (publicDemo || lane === "standalone")) continue;
        const ov = sanitizeOverrideUrlForLane(overrides[item.id], lane, item.id);
        if (ov) {
          byId[item.id] = ov;
          apps.push({ id: item.id, url: ov, current: item.id === options.currentApp, category: item.category });
        }
      }
    }

    const portalUrl = sanitizeOverrideUrl(overrides.portal);
    return { lane, isPublicDemo: publicDemo, isLocalhost: false, portalUrl, apps, byId };
  }

  // Pattern C: localhost / IP / single-label host — strictly explicit overrides only (zero invented domain)
  const byId: Partial<Record<OvptAppId, string>> = {};
  const apps: OvptSuiteAppLink[] = [];
  for (const item of [...ALL_SIX_APPS, { id: "ops-console" as const, category: "operations" as const }]) {
    const ov = sanitizeOverrideUrl(overrides[item.id]);
    if (ov) {
      byId[item.id] = ov;
      apps.push({ id: item.id, url: ov, current: item.id === options.currentApp, category: item.category });
    }
  }
  const portalUrl = sanitizeOverrideUrl(overrides.portal);
  return {
    lane: options.forceLane ?? "cloud",
    isPublicDemo: false,
    isLocalhost: local,
    portalUrl,
    apps,
    byId,
  };
}

// ============================================================================
// M321 Canonical Deep-Link, Anti-Open-Redirect & Inbound Context Helpers (LEV-16 / LEV-09)
// ============================================================================

export const OVPT_ALLOWED_APP_IDS: ReadonlySet<OvptAppId> = new Set<OvptAppId>([
  "dam",
  "scribe",
  "aifm",
  "hector",
  "ai-guard",
  "unleash",
  "ops-console",
]);

export const OVPT_ALLOWED_ACTIONS = [
  "index",
  "attach",
  "review",
  "quarantine",
  "publish",
  "escalate",
  "approve",
  "egress",
  "quota",
  "model",
  "secret",
  "simulate",
  "kill",
  "logs",
  "health",
  "compare",
  "handoff",
  "import",
  "provision",
  "revoke",
] as const;

export type OvptSuiteAction = (typeof OVPT_ALLOWED_ACTIONS)[number];

export const OVPT_ALLOWED_REASONS = [
  "egress",
  "approval",
  "model",
  "quota",
  "secret",
  "kill",
  "policy",
] as const;

export type OvptSuiteReason = (typeof OVPT_ALLOWED_REASONS)[number];

const ALLOWED_ACTION_SET = new Set<string>(OVPT_ALLOWED_ACTIONS);
const ALLOWED_REASON_SET = new Set<string>(OVPT_ALLOWED_REASONS);
const MAX_RETURN_URL_LEN = 2048;

export interface SuiteDeepLinkParams {
  from?: OvptAppId;
  return?: string | null;
  ws?: string | null;
  q?: string | null;
  doc?: string | null;
  ver?: string | null;
  draft?: string | null;
  action?: OvptSuiteAction | null;
  inspect?: string | null;
  domain?: string | null;
  reason?: OvptSuiteReason | null;
  auto_reask?: "0" | "1" | null;
  from_ts?: string | null;
  to_ts?: string | null;
  trace?: string | null;
  lang?: string | null;
  tab?: string | null;
  aiguard_resolved?: string | null;
  aiguard_ref?: string | null;
}

export interface SuiteInboundContext {
  from: OvptAppId | null;
  returnUrl: string | null;
  ws: string | null;
  q: string | null;
  doc: string | null;
  ver: string | null;
  draft: string | null;
  action: OvptSuiteAction | null;
  inspect: string | null;
  domain: string | null;
  reason: OvptSuiteReason | null;
  autoReask: boolean;
  fromTs: string | null;
  toTs: string | null;
  trace: string | null;
  lang: string | null;
  tab: string | null;
}

function cleanBoundedParam(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

function allowedOriginsForSuite(suiteCtx: OvptSuiteResolution): Set<string> {
  const origins = new Set<string>();
  for (const app of suiteCtx.apps) {
    if (suiteCtx.isPublicDemo && app.id === "ops-console") continue;
    try {
      const u = new URL(app.url);
      if (u.protocol === "http:" || u.protocol === "https:") {
        origins.add(u.origin);
      }
    } catch {
      // Ignore malformed entry
    }
  }
  if (suiteCtx.portalUrl) {
    try {
      const p = new URL(suiteCtx.portalUrl);
      if (p.protocol === "http:" || p.protocol === "https:") {
        origins.add(p.origin);
      }
    } catch {
      // Ignore malformed portalUrl
    }
  }
  return origins;
}

/**
 * Fail-closed anti-open-redirect validator for `?return=` (M321 Contract Section 0.3).
 * Accepts ONLY `http:`/`https:` URLs <= 2048 chars without userinfo whose exact origin belongs to
 * `suiteCtx.apps` or `suiteCtx.portalUrl` (same lane, excluding Ops Console on `*.demo.*`).
 */
export function validateSuiteReturnUrl(
  raw: string | null | undefined,
  suiteCtx: OvptSuiteResolution,
  fallbackApp?: OvptAppId | null,
): string | null {
  const fallback =
    fallbackApp && !(suiteCtx.isPublicDemo && fallbackApp === "ops-console")
      ? (suiteCtx.byId[fallbackApp] ?? null)
      : null;

  const cleaned = cleanBoundedParam(raw, MAX_RETURN_URL_LEN);
  if (!cleaned) return fallback;

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return fallback;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return fallback;
  }
  if (parsed.username || parsed.password) {
    return fallback;
  }

  // Airgap strict isolation: never return to a cloud or non-airgap demo origin from airgap lane
  const hostLower = parsed.hostname.toLowerCase();
  if (
    suiteCtx.lane === "airgap" &&
    (hostLower.includes(".cloud.") || (hostLower.includes(".demo.") && !hostLower.includes("airgap")))
  ) {
    return fallback;
  }

  const allowed = allowedOriginsForSuite(suiteCtx);
  if (!allowed.has(parsed.origin)) {
    return fallback;
  }
  return parsed.toString();
}

/**
 * Build a lane-safe, zero-hardcoded-domain inter-app deep-link (M321 Contract Section 1).
 * Returns `null` when `targetApp` is unavailable in the active lane or excluded (e.g. Ops Console in public demo).
 */
export function buildSuiteDeepLink(
  suiteCtx: OvptSuiteResolution,
  targetApp: OvptAppId,
  path = "/",
  params: SuiteDeepLinkParams = {},
): string | null {
  if (suiteCtx.isPublicDemo && targetApp === "ops-console") return null;
  if (suiteCtx.lane === "standalone" && targetApp !== "dam" && targetApp !== "scribe") return null;

  const base = suiteCtx.byId[targetApp];
  if (!base) return null;
  if (!isOverrideCompatibleWithLane(base, suiteCtx.lane, targetApp)) return null;

  const normalizedPath = path.trim() ? (path.startsWith("/") ? path : `/${path}`) : "/";
  if (normalizedPath.startsWith("//") || normalizedPath.includes("..")) return null;

  let url: URL;
  try {
    url = new URL(normalizedPath, `${base}/`);
  } catch {
    return null;
  }
  // Ensure resolved origin matches base origin (prevents host override via path)
  try {
    if (url.origin !== new URL(base).origin) return null;
  } catch {
    return null;
  }

  const sp = url.searchParams;
  if (params.from && OVPT_ALLOWED_APP_IDS.has(params.from)) sp.set("from", params.from);
  if (params.return) {
    const validReturn = validateSuiteReturnUrl(params.return, suiteCtx, null);
    if (validReturn) sp.set("return", validReturn);
  }
  const setBounded = (key: string, val: string | null | undefined, max: number) => {
    const c = cleanBoundedParam(val, max);
    if (c) sp.set(key, c);
  };
  setBounded("ws", params.ws, 128);
  setBounded("q", params.q, 500);
  setBounded("doc", params.doc, 128);
  setBounded("ver", params.ver, 64);
  setBounded("draft", params.draft, 128);
  if (params.action && ALLOWED_ACTION_SET.has(params.action)) sp.set("action", params.action);
  setBounded("inspect", params.inspect, 128);
  setBounded("domain", params.domain, 253);
  if (params.reason && ALLOWED_REASON_SET.has(params.reason)) sp.set("reason", params.reason);
  if (params.auto_reask === "0" || params.auto_reask === "1") sp.set("auto_reask", params.auto_reask);
  setBounded("from_ts", params.from_ts, 64);
  setBounded("to_ts", params.to_ts, 64);
  setBounded("trace", params.trace, 128);
  setBounded("lang", params.lang, 16);
  setBounded("tab", params.tab, 64);
  setBounded("aiguard_resolved", params.aiguard_resolved, 64);
  setBounded("aiguard_ref", params.aiguard_ref, 128);

  return url.toString();
}

/**
 * Append `&aiguard_resolved=<reason>&aiguard_ref=<id>` to an already-validated return URL (LEV-09).
 */
export function buildReturnUrlWithResolution(
  validatedReturnUrl: string | null,
  suiteCtx: OvptSuiteResolution,
  resolution: { reason: string; ref?: string | null },
): string | null {
  const safeBase = validateSuiteReturnUrl(validatedReturnUrl, suiteCtx, null);
  if (!safeBase) return null;
  try {
    const parsed = new URL(safeBase);
    const reasonClean = cleanBoundedParam(resolution.reason, 64);
    if (reasonClean) parsed.searchParams.set("aiguard_resolved", reasonClean);
    const refClean = cleanBoundedParam(resolution.ref ?? null, 128);
    if (refClean) parsed.searchParams.set("aiguard_ref", refClean);
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Parse and strictly sanitize inbound OVPT Suite URL parameters (M321 Contract Section 1 & 5).
 */
export function parseSuiteInboundContext(
  search: string,
  suiteCtx: OvptSuiteResolution,
): SuiteInboundContext {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const rawFrom = params.get("from")?.trim().toLowerCase() ?? "";
  const from: OvptAppId | null = OVPT_ALLOWED_APP_IDS.has(rawFrom as OvptAppId)
    ? (rawFrom as OvptAppId)
    : null;
  const returnUrl = validateSuiteReturnUrl(params.get("return"), suiteCtx, from);
  const rawAction = params.get("action")?.trim().toLowerCase() ?? "";
  const action: OvptSuiteAction | null = ALLOWED_ACTION_SET.has(rawAction)
    ? (rawAction as OvptSuiteAction)
    : null;
  const rawReason = params.get("reason")?.trim().toLowerCase() ?? "";
  const reason: OvptSuiteReason | null = ALLOWED_REASON_SET.has(rawReason)
    ? (rawReason as OvptSuiteReason)
    : null;

  return {
    from,
    returnUrl,
    ws: cleanBoundedParam(params.get("ws") ?? params.get("workspace"), 128),
    q: cleanBoundedParam(params.get("q"), 500),
    doc: cleanBoundedParam(params.get("doc"), 128),
    ver: cleanBoundedParam(params.get("ver"), 64),
    draft: cleanBoundedParam(params.get("draft"), 128),
    action,
    inspect: cleanBoundedParam(params.get("inspect"), 128),
    domain: cleanBoundedParam(params.get("domain"), 253),
    reason,
    autoReask: params.get("auto_reask") === "1",
    fromTs: cleanBoundedParam(params.get("from_ts"), 64),
    toTs: cleanBoundedParam(params.get("to_ts"), 64),
    trace: cleanBoundedParam(params.get("trace"), 128),
    lang: cleanBoundedParam(params.get("lang"), 16),
    tab: cleanBoundedParam(params.get("tab"), 64),
  };
}
