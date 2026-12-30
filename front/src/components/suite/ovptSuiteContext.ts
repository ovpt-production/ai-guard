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
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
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
      const ov = sanitizeOverrideUrl(overrides[item.id]);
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
        const ov = sanitizeOverrideUrl(overrides[item.id]);
        const url = ov ?? buildOrigin(protocol, `${hostPrefix}.${baseDomain}`, port);
        byId[item.id] = url;
        apps.push({
          id: item.id,
          url,
          current: item.id === options.currentApp,
          category: item.category,
        });
      }

      if (!publicDemo) {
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
        if (item.id === "ops-console" && publicDemo) continue;
        const ov = sanitizeOverrideUrl(overrides[item.id]);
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
