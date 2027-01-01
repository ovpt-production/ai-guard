import type { HumanCapabilitiesV1, SecurityPresetV1 } from "../../capabilities-model.ts";
import type { EgressGrantStatus } from "../../egress-model.ts";
import { humanGuardScopeLabel } from "../../human-display.ts";
import { translateMessage } from "../../i18n/locales/index.ts";

/**
 * AUI-4807: Normalizes French/English scope titles so "Tenant X" / "tenant:X" uses
 * "Organisation X" in French ("Organization X" in English) consistently with subtitles,
 * without altering the proper noun part.
 */
export function formatEgressScopeLabel(raw: string | null | undefined, locale: "fr" | "en"): string {
  const base = humanGuardScopeLabel(raw, locale);
  return base.replace(/^Tenant(?=\s)/i, translateMessage(locale, "organization"));
}

/** Formats TTL hours cleanly in FR/EN without repeating units awkwardly. */
export function formatEgressTtlBadgeLabel(hours: number, locale: "fr" | "en"): string {
  if (hours === 1) return translateMessage(locale, "PersistentSessionWizardModal.1_hour_febe73");
  if (hours === 168) return translateMessage(locale, "egress.egress.ui.helpers.7_days_77e266");
  return translateMessage(locale, "egress.egress.ui.helpers.hours_4c4486", { v0: hours });
}

/**
 * AUI-4387: Normalizes grant status filters per tab so switching to `revocations`
 * never keeps an excluded status (`pending` or `expired`).
 */
export function normalizeGrantStatusForTab(
  tab: string,
  status: "all" | EgressGrantStatus,
): "all" | EgressGrantStatus {
  if (tab === "revocations" && (status === "pending" || status === "expired")) {
    return "all";
  }
  return status;
}

/**
 * AUI-4652 / AUI-4658: Fallback presets aligned with the Rust catalog (`policy_tools.rs`):
 * `strict` defaults to 1h while `local_only` defaults to 24h so both paths and cards agree.
 */
export const FALLBACK_EGRESS_PRESETS: readonly SecurityPresetV1[] = [
  {
    id: "strict",
    label_fr: "Strict",
    label_en: "Strict",
    description_fr: "Refus total court (1 h) : aucune destination externe autorisée.",
    description_en: "Short deny-all window (1h): zero external destinations permitted.",
    ttl_hours: 1,
    destinations: [],
  },
  {
    id: "balanced",
    label_fr: "Équilibré",
    label_en: "Balanced",
    description_fr: "Dépôts code & paquets standards (GitHub, crates.io, npm) en HTTPS.",
    description_en: "Standard code & package registries (GitHub, crates.io, npm) over HTTPS.",
    ttl_hours: 24,
    destinations: [
      { host: "api.github.com", port: 443, protocol: "https" },
      { host: "crates.io", port: 443, protocol: "https" },
      { host: "registry.npmjs.org", port: 443, protocol: "https" },
    ],
  },
  {
    id: "local_only",
    label_fr: "Local uniquement",
    label_en: "Local only",
    description_fr: "Isolation locale longue (24 h) : aucun accès Internet public.",
    description_en: "Long local isolation (24h): no public Internet egress.",
    ttl_hours: 24,
    destinations: [],
  },
];

/**
 * AUI-4654: Curated presets keep clean titles and descriptions without repeating host counts
 * (the single count + unit badge is computed directly from `preset.destinations.length`).
 */
export const EXTRA_CURATED_EGRESS_PRESETS: readonly SecurityPresetV1[] = [
  {
    id: "ai_dev",
    label_fr: "Développement IA",
    label_en: "AI Development",
    description_fr: "Dépôts code, registres paquets et API IA standards en HTTPS.",
    description_en: "Code repositories, package registries, and standard AI APIs over HTTPS.",
    ttl_hours: 24,
    destinations: [
      { host: "api.github.com", port: 443, protocol: "https" },
      { host: "github.com", port: 443, protocol: "https" },
      { host: "crates.io", port: 443, protocol: "https" },
      { host: "registry.npmjs.org", port: 443, protocol: "https" },
      { host: "pypi.org", port: 443, protocol: "https" },
      { host: "files.pythonhosted.org", port: 443, protocol: "https" },
      { host: "api.openai.com", port: 443, protocol: "https" },
      { host: "api.anthropic.com", port: 443, protocol: "https" },
      { host: "api.x.ai", port: 443, protocol: "https" },
    ],
  },
  {
    id: "enterprise_25",
    label_fr: "Entreprise",
    label_en: "Enterprise",
    description_fr: "Profil complet multi-registres, IA, documentation et conteneurs en HTTPS.",
    description_en: "Full multi-registry, AI, documentation, and container profile over HTTPS.",
    ttl_hours: 24,
    destinations: [
      { host: "api.github.com", port: 443, protocol: "https" },
      { host: "github.com", port: 443, protocol: "https" },
      { host: "raw.githubusercontent.com", port: 443, protocol: "https" },
      { host: "objects.githubusercontent.com", port: 443, protocol: "https" },
      { host: "ghcr.io", port: 443, protocol: "https" },
      { host: "registry-1.docker.io", port: 443, protocol: "https" },
      { host: "auth.docker.io", port: 443, protocol: "https" },
      { host: "crates.io", port: 443, protocol: "https" },
      { host: "static.crates.io", port: 443, protocol: "https" },
      { host: "index.crates.io", port: 443, protocol: "https" },
      { host: "docs.rs", port: 443, protocol: "https" },
      { host: "registry.npmjs.org", port: 443, protocol: "https" },
      { host: "pypi.org", port: 443, protocol: "https" },
      { host: "files.pythonhosted.org", port: 443, protocol: "https" },
      { host: "proxy.golang.org", port: 443, protocol: "https" },
      { host: "sum.golang.org", port: 443, protocol: "https" },
      { host: "repo.maven.apache.org", port: 443, protocol: "https" },
      { host: "api.openai.com", port: 443, protocol: "https" },
      { host: "api.anthropic.com", port: 443, protocol: "https" },
      { host: "api.x.ai", port: 443, protocol: "https" },
      { host: "api.typesafe.ai", port: 443, protocol: "https" },
      { host: "generativelanguage.googleapis.com", port: 443, protocol: "https" },
      { host: "huggingface.co", port: 443, protocol: "https" },
      { host: "cdn-lfs.huggingface.co", port: 443, protocol: "https" },
      { host: "deb.debian.org", port: 443, protocol: "https" },
      { host: "security.debian.org", port: 443, protocol: "https" },
    ],
  },
];

const XAI_CLOUD_EGRESS_HOST = "api.x.ai";

/** Single shared preset resolver for both empty-state shortcuts and the rule wizard (AUI-4658). */
export function resolveEgressPresets(capabilities: HumanCapabilitiesV1 | null): SecurityPresetV1[] {
  const base = capabilities?.catalog.security_presets.length
    ? capabilities.catalog.security_presets
    : FALLBACK_EGRESS_PRESETS;
  const knownHosts = capabilities?.catalog.known_hosts ?? [];
  const xaiHiddenByCatalog =
    knownHosts.length > 0 && !knownHosts.some((entry) => entry.host === XAI_CLOUD_EGRESS_HOST);
  const seen = new Set(base.map((p) => p.id));
  const extras = EXTRA_CURATED_EGRESS_PRESETS.filter((p) => !seen.has(p.id)).map((preset) =>
    xaiHiddenByCatalog
      ? {
          ...preset,
          destinations: preset.destinations.filter((dest) => dest.host !== XAI_CLOUD_EGRESS_HOST),
        }
      : preset,
  );
  return [...base, ...extras];
}
