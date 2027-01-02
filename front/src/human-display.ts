// Pure human-first label & relative-time helpers: ensures zero raw UUIDs, SHA-256 hashes,
// container IDs, or cryptic snake_case machine tokens ever appear on main UI surfaces.
// Technical identifiers remain accessible exclusively inside collapsed Technical Details drawers.
import type { Capability, HumanBroker, HumanContext, HumanResource, HumanWorker, Principal, ResourceKind } from "./human-model.ts";
import type { ApprovalStatus } from "./guard-telemetry-model.ts";
import type { AttentionKind } from "./summary-model.ts";
import type { ContentProblem, DeliveryStep } from "./session-message-model.ts";
import { getLocaleDefinition, pickLocalizedValue, translateMessage, type Locale } from "./i18n/locales/index.ts";

export type { Locale };

/** Locale-driven plural check: uses locale metadata (FR treats 0 and 1 as singular; EN treats only 1 as singular). */
export function isPlural(count: number | bigint, locale: Locale): boolean {
  const n = typeof count === "bigint" ? (count < 0n ? -count : count) : Math.abs(count);
  return getLocaleDefinition(locale).pluralZeroIsSingular ? n > 1 : n !== 1 && n !== 1n;
}

export function pluralize(
  count: number | bigint,
  locale: Locale,
  forms: { fr: readonly [singular: string, plural: string]; en: readonly [singular: string, plural: string] },
): string {
  const [singular, plural] = forms[locale];
  return isPlural(count, locale) ? plural : singular;
}

export function formatCount(
  count: number | bigint,
  locale: Locale,
  forms: { fr: readonly [singular: string, plural: string]; en: readonly [singular: string, plural: string] },
): string {
  const tag = getLocaleDefinition(locale).intlTag;
  return `${count.toLocaleString(tag)} ${pluralize(count, locale, forms)}`;
}

/** Exact decimal integer grouping without float conversion: narrow NBSP in FR, comma in EN. */
export function formatGroupedInteger(decimalStr: string, locale: Locale): string {
  const sep = getLocaleDefinition(locale).thousandsSeparator;
  return decimalStr.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
}

/** Exact GiB/Gio formatting from a decimal byte string without float loss. */
export function formatGibibytes(bytesStr: string, locale: Locale): string {
  const bytes = BigInt(bytesStr);
  const tenths = (bytes * 10n) / (1n << 30n);
  if (bytes > 0n && tenths === 0n) {
    const mib = 1n << 20n;
    if (bytes % mib === 0n) return formatGroupedInteger(String(bytes / mib), locale) + (translateMessage(locale, "human.display.mib_e0fba7"));
    return formatGroupedInteger(bytesStr, locale) + (translateMessage(locale, "human.display.b_871c5f"));
  }
  const whole = formatGroupedInteger((tenths / 10n).toString(), locale);
  const dec = (tenths % 10n).toString();
  return translateMessage(locale, "human.display.gib_7912cf", { v0: whole, v1: dec });
}

/** Exact GiB·s / Gio·s formatting from a decimal byte-nanoseconds string without float loss. */
export function formatGibSeconds(byteNsStr: string, locale: Locale): string {
  const byteNs = BigInt(byteNsStr);
  const tenths = (byteNs * 10n) / ((1n << 30n) * 1_000_000_000n);
  if (byteNs > 0n && tenths === 0n) return translateMessage(locale, "human.display.0_1_gib_s_c78d8d");
  const whole = formatGroupedInteger((tenths / 10n).toString(), locale);
  const dec = (tenths % 10n).toString();
  return translateMessage(locale, "human.display.gib_s_86c6e0", { v0: whole, v1: dec });
}

/** Keep the fractional seconds of observed durations and CPU allocations. */
export function formatPerSecond(nsStr: string, locale: Locale): string {
  const ns = BigInt(nsStr);
  const whole = formatGroupedInteger(String(ns / 1_000_000_000n), locale);
  const fraction = String(ns % 1_000_000_000n).padStart(9, "0").replace(/0+$/, "");
  return fraction ? whole + (translateMessage(locale, "charts.QuotaGaugeChart.msg_8d494d")) + fraction : whole;
}

/** Exact BigInt vCPU·s formatter preserving full millicore-nanosecond precision without truncation (M338-AIG-B017). */
export function formatVcpuSecondsExact(cpuMillicoreNs: string, locale: Locale): string {
  try {
    const raw = BigInt(cpuMillicoreNs);
    const scale = 1_000_000_000_000n;
    const whole = formatGroupedInteger(String(raw / scale), locale);
    const fraction = String(raw % scale).padStart(12, "0").replace(/0+$/, "");
    if (!fraction) return `${whole} vCPU·s`;
    return `${whole}${translateMessage(locale, "charts.QuotaGaugeChart.msg_8d494d")}${fraction} vCPU·s`;
  } catch {
    return `${formatPerSecond(cpuMillicoreNs, locale)} mCPU·s`;
  }
}

/** Exact vCPU·s formatting from millicore-nanoseconds without float loss (AUI-3390). */
export function formatVcpuSeconds(cpuMillicoreNs: string, locale: Locale): string {
  try {
    const raw = BigInt(cpuMillicoreNs);
    const scale = 1_000_000_000_000n;
    const whole = formatGroupedInteger(String(raw / scale), locale);
    const fracFull = String(raw % scale).padStart(12, "0");
    // Preserve at least 3 decimals (or up to 6 for values < 0.001) and fall back to the full
    // trimmed fractional part so sub-millisecond fractions never drop the integer part.
    const trimmed = fracFull.replace(/0+$/, "");
    if (!trimmed) return `${whole} vCPU·s`;
    const kept =
      raw < 1_000_000_000n
        ? trimmed.slice(0, 6).replace(/0+$/, "") || trimmed
        : trimmed.slice(0, 3).replace(/0+$/, "") || trimmed;
    return `${whole}${translateMessage(locale, "charts.QuotaGaugeChart.msg_8d494d")}${kept} vCPU·s`;
  } catch {
    return `${formatPerSecond(cpuMillicoreNs, locale)} mCPU·s`;
  }
}

/**
 * Formats a latency value in milliseconds with 1 decimal by default, increasing precision
 * (up to 3 decimals) or prefixing `>` / `<` whenever rounding would erase a strict comparison
 * against the given threshold (AUI-5163).
 */
export function formatLatencyThresholdValue(ms: number, locale: Locale, threshold = 250): string {
  const numTag = getLocaleDefinition(locale).intlTag;
  const fmt = (digits: number) =>
    ms.toLocaleString(numTag, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const thresholdAt = (digits: number) =>
    threshold.toLocaleString(numTag, { minimumFractionDigits: digits, maximumFractionDigits: digits });

  if (ms === threshold) {
    return `${fmt(1)} ms`;
  }
  for (const digits of [1, 2, 3]) {
    const formatted = fmt(digits);
    if (formatted !== thresholdAt(digits)) {
      return `${formatted} ms`;
    }
  }
  const sign = ms > threshold ? ">" : "<";
  return `${sign} ${thresholdAt(1)} ms`;
}

/** Localized revision tag: `rév. 1` in FR, `rev 1` in EN. */
export function formatRevision(revision: string | number | bigint, locale: Locale): string {
  return translateMessage(locale, "human.display.rev_3cac17", { v0: String(revision) });
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH_PATTERN = /^(?:sha256:)?[0-9a-f]{24,64}$/i;
const OPAQUE_TOKEN_PATTERN = /^(?:ctx|req|op|evt|wrk|brk|ses|tok|aigh\d)[_-][0-9a-f]{8,}$/i;
// Trojan Source / Unicode bidirectional override & directional isolate control characters (RT-05).
const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** Removes Unicode bidi override / isolate control characters to prevent visual spoofing of audit/approval copy. */
export function stripBidiControls(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.replace(BIDI_CONTROL_RE, "");
}

export function isOpaqueMachineId(value: string | null | undefined): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  return UUID_PATTERN.test(trimmed) || HEX_HASH_PATTERN.test(trimmed) || OPAQUE_TOKEN_PATTERN.test(trimmed);
}

/** Friendly tenant name from additive display_name or humanized slug (never raw UUID). */
export function humanTenantName(
  context: Pick<HumanContext, "tenant_id" | "tenant_display_name" | "organization_scope">,
  locale: Locale,
): string {
  if (context.tenant_display_name && !isOpaqueMachineId(context.tenant_display_name)) {
    return context.tenant_display_name;
  }
  const raw = context.tenant_id;
  if (isOpaqueMachineId(raw)) {
    return !isOpaqueMachineId(context.organization_scope)
      ? context.organization_scope
      : translateMessage(locale, "human.display.tenant_workspace_0878ab");
  }
  return raw
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === "ai") return "AI";
      if (lower === "ovpt" || lower === "ovtp") return "OVPT";
      if (lower === "sso" || lower === "oidc") return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

/** Human-friendly display name for a principal — never exposes raw OIDC sub UUIDs or local account UUIDs. */
export function humanPrincipalName(
  principal: Principal,
  options: { displayName?: string | null; isSelf?: boolean; locale: Locale },
): string {
  const cleanName = stripBidiControls(options.displayName);
  if (cleanName && !isOpaqueMachineId(cleanName)) {
    return cleanName;
  }
  if (options.isSelf) {
    return translateMessage(options.locale, "human.display.you");
  }
  if (principal.kind === "human_oidc") {
    const cleanSub = stripBidiControls(principal.subject);
    if (!isOpaqueMachineId(cleanSub)) return cleanSub;
    return translateMessage(options.locale, "human.display.sso_user");
  }
  return translateMessage(options.locale, "human.display.local_operator");
}

export function humanPrincipalAuthBadge(principal: Principal, locale: Locale): string {
  return principal.kind === "human_oidc"
    ? "SSO OIDC"
    : translateMessage(locale, "human.display.local_3ddcd8");
}

const RESOURCE_SINGULAR: Record<Locale, Record<ResourceKind, string>> = {
  fr: { session: "Session", agent: "Agent", sandbox: "Sandbox", project: "Projet" },
  en: { session: "Session", agent: "Agent", sandbox: "Sandbox", project: "Project" },
};

export function humanResourceKind(kind: ResourceKind, locale: Locale): string {
  return pickLocalizedValue(locale, RESOURCE_SINGULAR)[kind];
}

export function humanResourceLabel(
  item: Pick<HumanResource, "resource" | "display_name"> | { resource: { kind: ResourceKind; resource_id: string }; display_name?: string | null },
  index: number,
  locale: Locale,
): string {
  const cleanName = stripBidiControls(item.display_name);
  if (cleanName && !isOpaqueMachineId(cleanName)) {
    return cleanName;
  }
  const cleanId = stripBidiControls(item.resource.resource_id);
  if (!isOpaqueMachineId(cleanId)) {
    return cleanId;
  }
  return `${pickLocalizedValue(locale, RESOURCE_SINGULAR)[item.resource.kind]} #${index + 1}`;
}

export function humanRuntimeLabel(kind: string): string {
  if (kind === "docker") return "Docker";
  if (kind === "podman") return "Podman";
  if (kind === "kubernetes") return "Kubernetes";
  return kind;
}

export function humanWorkerLabel(
  worker: Pick<HumanWorker, "runtime_kind"> & { display_name?: string; session_display_name?: string },
  index: number,
  locale: Locale,
): string {
  if (worker.display_name && !isOpaqueMachineId(worker.display_name)) return worker.display_name;
  if (worker.session_display_name && !isOpaqueMachineId(worker.session_display_name)) return worker.session_display_name;
  const rt = humanRuntimeLabel(worker.runtime_kind);
  return translateMessage(locale, "human.display.worker_f796fd", { v0: rt, v1: index + 1 });
}

export function humanBrokerLabel(
  broker: Pick<HumanBroker, "authorities"> & { display_name?: string },
  index: number,
  locale: Locale,
): string {
  if (broker.display_name && !isOpaqueMachineId(broker.display_name)) return broker.display_name;
  const primaryRuntime = broker.authorities[0]?.runtime_kind;
  const suffix = primaryRuntime ? ` · ${humanRuntimeLabel(primaryRuntime)}` : "";
  return translateMessage(locale, "human.display.broker_40d237", { v0: index + 1, v1: suffix });
}

const EVENT_KIND_MAP: Record<Locale, Record<string, string>> = {
  fr: {
    "control.guard_v1.evaluate": "Évaluation de sécurité",
    "control.guard_v1.revocation": "Arrêt d’urgence / Révocation",
    "control.guard_v1.genesis": "Initialisation du contrôle",
    "control.egress.policy.replace": "Règle d’accès réseau mise à jour",
    "control.egress.policy.revoke": "Règle d’accès réseau révoquée",
    "control.egress.attempt": "Tentative de sortie réseau",
    "control.session.prepare": "Préparation de session",
    "control.session.launch": "Lancement de session",
    "control.session.stop": "Arrêt d’urgence de session",
    "control.session.message": "Consigne de session",
    "control.worker.reserve": "Réservation de worker",
    "control.worker.start": "Démarrage de worker",
    "control.worker.stop": "Arrêt de worker",
    "tool.exec": "Exécution de commande",
    "tool.call": "Appel d’outil",
  },
  en: {
    "control.guard_v1.evaluate": "Security evaluation",
    "control.guard_v1.revocation": "Emergency stop / Revocation",
    "control.guard_v1.genesis": "Control initialization",
    "control.egress.policy.replace": "Network access rule updated",
    "control.egress.policy.revoke": "Network access rule revoked",
    "control.egress.attempt": "Outbound network attempt",
    "control.session.prepare": "Session prepared",
    "control.session.launch": "Session launched",
    "control.session.stop": "Session emergency stop",
    "control.session.message": "Session instruction",
    "control.worker.reserve": "Worker reserved",
    "control.worker.start": "Worker started",
    "control.worker.stop": "Worker stopped",
    "tool.exec": "Command execution",
    "tool.call": "Tool invocation",
  },
};

export function humanEventKind(kind: string, locale: Locale): string {
  const exact = EVENT_KIND_MAP[locale][kind];
  if (exact) return exact;
  if (kind === "control.guard_v1.evaluate") {
    return translateMessage(locale, "human.display.sensitive_action_evaluation_884c8b");
  }
  if (kind === "control.guard_v1.approval_decision") {
    return translateMessage(locale, "human.display.human_approval_decision_de855c");
  }
  if (kind === "control.guard_v1.revocation") {
    return translateMessage(locale, "human.display.immediate_access_revocation_c8aa8a");
  }
  if (kind.startsWith("control.egress.")) {
    return translateMessage(locale, "human.display.egress_control_event_1623ed");
  }
  if (kind.startsWith("control.session.")) {
    return translateMessage(locale, "human.display.session_control_event_e53268");
  }
  if (kind.startsWith("control.worker.")) {
    return translateMessage(locale, "human.display.worker_lifecycle_dfa5cc");
  }
  if (kind.startsWith("control.broker.")) {
    return translateMessage(locale, "human.display.broker_supervision_2098f0");
  }
  return kind
    .replace(/^control\./, "")
    .split(/[._-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

const CONFIG_KEY_LABELS: Record<Locale, Record<string, string>> = {
  fr: {
    "build/product_version": "Version du produit",
    "topology/source_profile": "Profil de sources",
    "identity/local_credentials": "Identité locale nominative",
    "identity/oidc": "Authentification SSO (OIDC)",
    "identity/oidc_transport": "Transport OIDC",
    "identity/oidc_close_debt": "Clôtures OIDC en attente",
    "identity/oidc_close_debt_count": "Nombre de clôtures en attente",
    "identity/oidc_close_debt_unattributed": "Clôtures sans attribution",
    "identity/oidc_close_debt_unattributed_dropped": "Clôtures sans attribution écartées",
    "identity/oidc_close_debt_oldest_age_seconds": "Ancienneté maximale des clôtures",
    "identity/oidc_close_debt_last_failure": "Dernier incident de clôture",
    "storage/backend": "Moteur de stockage",
    "storage/tls_profile": "Chiffrement TLS stockage",
    "storage/store_format": "Schéma de stockage",
    "storage/human_rights_marker": "Marqueur des droits humains",
    "decision/engine": "Moteur de décision actif",
    "decision/selection": "Mode de sélection du moteur",
    "runtime/declared_runtime_kinds": "Environnements d’exécution déclarés",
    "runtime/kubernetes_held_create": "Création Kubernetes réservée",
    "egress/mode": "Politique de sorties réseau",
    "providers/availability": "Disponibilité des clients IA",
  },
  en: {
    "build/product_version": "Product version",
    "topology/source_profile": "Source profile",
    "identity/local_credentials": "Local nominative identity",
    "identity/oidc": "SSO authentication (OIDC)",
    "identity/oidc_transport": "OIDC transport security",
    "identity/oidc_close_debt": "Pending OIDC closures",
    "identity/oidc_close_debt_count": "Pending closure count",
    "identity/oidc_close_debt_unattributed": "Unattributed closures",
    "identity/oidc_close_debt_unattributed_dropped": "Dropped unattributed closures",
    "identity/oidc_close_debt_oldest_age_seconds": "Oldest pending closure age",
    "identity/oidc_close_debt_last_failure": "Last closure failure",
    "storage/backend": "Storage engine",
    "storage/tls_profile": "Storage TLS profile",
    "storage/store_format": "Storage schema version",
    "storage/human_rights_marker": "Human rights marker",
    "decision/engine": "Active decision engine",
    "decision/selection": "Engine selection mode",
    "runtime/declared_runtime_kinds": "Declared execution runtimes",
    "runtime/kubernetes_held_create": "Kubernetes reserved creation",
    "egress/mode": "Network egress policy",
    "providers/availability": "AI client availability",
  },
};

const CONFIG_VALUE_LABELS: Record<Locale, Record<string, string>> = {
  fr: {
    owned_sources: "Registre natif (V1)",
    enabled: "Activé",
    disabled: "Désactivé",
    native_intent_only: "OIDC natif (PKCE S256)",
    selected_unavailable: "Sélectionné (indisponible)",
    https_only: "HTTPS strict",
    isolated_demo_http: "HTTP loopback démo",
    sqlite: "SQLite local",
    mysql: "MySQL distant",
    not_applicable: "Non applicable",
    installed: "Installé et actif",
    absent: "Absent",
    jev_typesafe: "Moteur d’analyse distant (TypeSafe)",
    deterministic_rust: "Moteur Rust déterministe",
    rust_rules: "Moteur Rust déterministe",
    rust_policy_only: "Politique Rust uniquement",
    local_small_model: "Petit modèle local",
    local_model: "Petit modèle local",
    environment: "Configuration environnement",
    cli: "Option CLI",
    programmatic: "Configuration programmatique",
    default: "Par défaut",
    configured: "Configuré",
    docker: "Docker",
    podman: "Podman",
    kubernetes: "Kubernetes",
    "docker,podman": "Docker, Podman",
    not_configured: "Non configuré",
    unknown: "Non observé",
    none: "Aucun",
    clear: "Aucune dette",
    pending: "En attente",
    latched: "Verrouillé",
    deny_by_default: "Refus par défaut",
    mediated: "Médié par le contrôle",
    mediated_web_and_default_deny: "Web médié et refus par défaut",
  },
  en: {
    owned_sources: "Native registry (V1)",
    enabled: "Enabled",
    disabled: "Disabled",
    native_intent_only: "Native OIDC (PKCE S256)",
    selected_unavailable: "Selected (unavailable)",
    https_only: "Strict HTTPS",
    isolated_demo_http: "Loopback demo HTTP",
    sqlite: "Local SQLite",
    mysql: "Remote MySQL",
    not_applicable: "Not applicable",
    installed: "Installed & active",
    absent: "Absent",
    jev_typesafe: "Real Jev (TypeSafe)",
    deterministic_rust: "Deterministic Rust engine",
    rust_rules: "Deterministic Rust engine",
    rust_policy_only: "Rust policy only",
    local_small_model: "Local small model",
    local_model: "Local small model",
    environment: "Environment config",
    cli: "CLI option",
    programmatic: "Programmatic config",
    default: "Default",
    configured: "Configured",
    docker: "Docker",
    podman: "Podman",
    kubernetes: "Kubernetes",
    "docker,podman": "Docker, Podman",
    not_configured: "Not configured",
    unknown: "Not observed",
    none: "None",
    clear: "Clear",
    pending: "Pending",
    latched: "Latched",
    deny_by_default: "Deny by default",
    mediated: "Control-mediated",
    mediated_web_and_default_deny: "Mediated web, default deny",
  },
};

export function humanConfigKey(axis: string, key: string, locale: Locale): string {
  return CONFIG_KEY_LABELS[locale][`${axis}/${key}`] ?? key.replace(/_/g, " ");
}

export function humanConfigValue(value: string, locale: Locale): string {
  const exact = CONFIG_VALUE_LABELS[locale][value];
  if (exact) return exact;
  if (/^\d+$/.test(value)) return value;
  if (/^v?\d+\.\d+\.\d+/.test(value)) return value;
  if (value.includes(",")) {
    const parts = value.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0 && parts.every((p) => p === "docker" || p === "podman" || p === "kubernetes")) {
      return parts.map(humanRuntimeLabel).join(", ");
    }
  }
  return value.replace(/_/g, " ");
}

const APPROVAL_STATUS_LABELS: Record<Locale, Record<ApprovalStatus, string>> = {
  fr: {
    pending: "En attente",
    approved: "Approuvée",
    approved_remote: "Approuvée à distance (non vérifiée par ai-guard)",
    denied: "Refusée",
    expired: "Expirée",
  },
  en: {
    pending: "Pending",
    approved: "Approved",
    approved_remote: "Approved remotely (unverified by ai-guard)",
    denied: "Denied",
    expired: "Expired",
  },
};

export function humanApprovalStatus(status: ApprovalStatus | string, locale: Locale): string {
  if (
    status === "pending" ||
    status === "approved" ||
    status === "approved_remote" ||
    status === "denied" ||
    status === "expired"
  ) {
    return APPROVAL_STATUS_LABELS[locale][status];
  }
  return status.replace(/_/g, " ");
}

const GUARD_SCOPE_PREFIX_LABELS: Record<Locale, Record<string, string>> = {
  fr: {
    project: "Projet",
    tenant: "Tenant",
    session: "Session",
    agent: "Agent",
    mission: "Mission",
    principal: "Principal",
    sandbox: "Sandbox",
    workspace: "Espace métier",
    data_workspace: "Espace métier",
  },
  en: {
    project: "Project",
    tenant: "Tenant",
    session: "Session",
    agent: "Agent",
    mission: "Mission",
    principal: "Principal",
    sandbox: "Sandbox",
    workspace: "Workspace",
    data_workspace: "Workspace",
  },
};

const REVOCATION_SUBJECT_PREFIX_MAP: Record<
  string,
  { matchPrefixes: readonly string[]; fr: string; en: string }
> = {
  data_workspace: { matchPrefixes: ["workspace", "data_workspace"], fr: "Espace métier", en: "Workspace" },
  workspace: { matchPrefixes: ["workspace", "data_workspace"], fr: "Espace métier", en: "Workspace" },
  mission: { matchPrefixes: ["mission"], fr: "Mission", en: "Mission" },
  project: { matchPrefixes: ["project", "projet"], fr: "Projet", en: "Project" },
  tenant: { matchPrefixes: ["tenant"], fr: "Organisation", en: "Organization" },
  session: { matchPrefixes: ["session"], fr: "Session", en: "Session" },
  agent: { matchPrefixes: ["agent"], fr: "Agent", en: "Agent" },
  principal: { matchPrefixes: ["principal"], fr: "Principal", en: "Principal" },
};

/**
 * Localizes the generated scope prefix of a GuardPort revocation subject using its distinct
 * `subject_kind` key (AUI-4659), without modifying user-supplied names.
 */
export function humanGuardRevocationSubject(
  subjectKind: string | null | undefined,
  subjectLabel: string | null | undefined,
  locale: Locale,
): string {
  const cleanLabel = stripBidiControls(subjectLabel).trim();
  const kind = (subjectKind ?? "").trim().toLowerCase();
  const entry = kind ? REVOCATION_SUBJECT_PREFIX_MAP[kind] : undefined;
  if (entry && cleanLabel) {
    const localizedKind = pickLocalizedValue(locale, { fr: entry.fr, en: entry.en });
    for (const prefix of entry.matchPrefixes) {
      const re = new RegExp(`^${prefix}(?:\\s+|:)(.+)$`, "i");
      const m = re.exec(cleanLabel);
      if (m) {
        const rest = (m[1] ?? "").trim();
        if (!rest || isOpaqueMachineId(rest)) {
          return localizedKind;
        }
        return `${localizedKind} ${rest}`;
      }
      if (cleanLabel.toLowerCase() === prefix) {
        return localizedKind;
      }
    }
  }
  return humanGuardScopeLabel(cleanLabel, locale);
}

/**
 * Humanizes GuardPort machine-formatted scope/requester strings such as
 * `project:v1cert-demo|scope_rev:1|policy_rev:12` or `global|scope_rev:0|policy_rev:2`
 * into clean localized labels (`Projet v1cert-demo` / `Project v1cert-demo`), while never
 * surfacing raw UUIDs or SHA-256 digests on main UI views.
 */
export function humanGuardScopeLabel(raw: string | null | undefined, locale: Locale): string {
  if (!raw) {
    return translateMessage(locale, "human.display.organization_scope_b9f3f8");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return translateMessage(locale, "human.display.organization_scope_b9f3f8");
  }

  const lower = trimmed.toLowerCase();
  if (lower === "tenant scope") {
    return translateMessage(locale, "human.display.organization_scope_b9f3f8");
  }
  if (lower === "system") {
    return translateMessage(locale, "human.display.system_51a2af");
  }

  // Strip pipe-delimited technical metadata segments (e.g., `|scope_rev:1|policy_rev:12`).
  const hasGuardPipe = /\|(?:scope_rev|policy_rev|rev|epoch|env):/i.test(trimmed) || trimmed.includes("|");
  const primary = hasGuardPipe ? (trimmed.split("|")[0] ?? "").trim() : trimmed;
  const primaryLower = primary.toLowerCase();

  if (primaryLower === "global") {
    return translateMessage(locale, "human.display.global_scope_53fae3");
  }

  const colonIdx = primary.indexOf(":");
  if (colonIdx > 0) {
    const kind = primary.slice(0, colonIdx).trim().toLowerCase();
    const rest = primary.slice(colonIdx + 1).trim();
    if (kind === "user") {
      if (!rest || isOpaqueMachineId(rest)) {
        return translateMessage(locale, "userColumn");
      }
      return rest;
    }
    const prefixLabel = GUARD_SCOPE_PREFIX_LABELS[locale][kind];
    if (prefixLabel) {
      if (!rest || isOpaqueMachineId(rest)) {
        if (kind === "tenant") return translateMessage(locale, "human.display.organization_scope_b9f3f8");
        return prefixLabel;
      }
      return `${prefixLabel} ${rest}`;
    }
  }

  const spaceMatch = primary.match(/^(tenant|session|project|agent|worker|organization|organisation)\s+(.+)$/i);
  if (spaceMatch) {
    const kind = (spaceMatch[1] ?? "").toLowerCase();
    const rest = (spaceMatch[2] ?? "").trim();
    if (isOpaqueMachineId(rest)) {
      if (kind === "tenant" || kind === "organization" || kind === "organisation") {
        return translateMessage(locale, "human.display.organization_policy_1c6bd3");
      }
      const prefixLabel = GUARD_SCOPE_PREFIX_LABELS[locale][kind];
      return prefixLabel ?? (translateMessage(locale, "human.display.controlled_scope_1f987b"));
    }
  }

  if (isOpaqueMachineId(primary)) {
    return translateMessage(locale, "human.display.controlled_scope_1f987b");
  }
  return primary;
}

/** Humanizes approval action titles generated from scope prefixes or reason codes. */
export function humanApprovalActionLabel(raw: string, locale: Locale): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return translateMessage(locale, "human.display.action_approval_344387");
  }
  const lower = trimmed.toLowerCase();
  if (lower === "action project") {
    return translateMessage(locale, "human.display.project_action_52c3e6");
  }
  if (lower === "action global" || lower.startsWith("action global|")) {
    return translateMessage(locale, "human.display.global_action_b82a40");
  }
  if (lower === "action tenant") {
    return translateMessage(locale, "human.display.organization_action_2f43ce");
  }
  if (lower === "high-impact action approval") {
    return translateMessage(locale, "human.display.high_impact_action_approval_ce2106");
  }
  if (lower === "action approval") {
    return translateMessage(locale, "human.display.action_approval_344387");
  }
  if (/\|(?:scope_rev|policy_rev):/i.test(trimmed)) {
    return humanGuardScopeLabel(trimmed.replace(/^action\s+/i, ""), locale);
  }
  return trimmed;
}

const APPROVAL_ACTION_KIND_PHRASES: Record<Locale, Record<string, string>> = {
  fr: {
    git_remote: "Publication Git distante",
    shell_exec: "Exécution de commande système",
    network_egress: "Sortie réseau externe",
    file_write: "Écriture sur fichier sensible",
    connector_call: "Appel de connecteur externe",
    secret_access: "Accès à un secret protégé",
    model_call: "Appel de modèle IA",
  },
  en: {
    git_remote: "Remote Git operation",
    shell_exec: "System command execution",
    network_egress: "Outbound network request",
    file_write: "Sensitive file write",
    connector_call: "External connector call",
    secret_access: "Protected secret access",
    model_call: "AI model call",
  },
};

/**
 * Replaces raw internal action kind/verb codes (e.g. `Action git_remote (git.push) ...`)
 * with human-readable descriptions on approval cards (raw summary stays in collapsed technical drawer).
 */
export function humanApprovalSummary(raw: string, locale: Locale): string {
  const clean = stripBidiControls(raw).trim();
  if (!clean) {
    return translateMessage(locale, "human.display.sensitive_action_awaiting_op_31d8b9");
  }
  const match = /^Action\s+([a-z0-9_]+)\s*\(([^)]+)\)\s*(.*)$/i.exec(clean);
  if (match) {
    const kindKey = (match[1] ?? "").toLowerCase();
    const tail = (match[3] ?? "").trim();
    const phrase = APPROVAL_ACTION_KIND_PHRASES[locale][kindKey];
    if (phrase) {
      if (!tail || /^soumise à validation opérateur\.?$/i.test(tail) || /^awaiting operator approval\.?$/i.test(tail)) {
        return translateMessage(locale, "human.display.awaiting_operator_approval_667748", { v0: phrase });
      }
      return `${phrase} — ${tail}`;
    }
  }
  return clean;
}

/** Humanizes egress policy owner labels emitted by the Rust control plane. */
export function humanEgressOwnerLabel(owner: string, locale: Locale): string {
  const trimmed = owner.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "tenant ceiling") {
    return translateMessage(locale, "human.display.organization_ceiling_73b650");
  }
  if (lower === "session owner") {
    return translateMessage(locale, "human.display.session_owner_67bad8");
  }
  if (lower === "tenant operator") {
    return translateMessage(locale, "human.display.organization_operator_98c191");
  }
  return humanGuardScopeLabel(trimmed, locale);
}

export function humanEgressStatus(
  status: "active" | "revoke_requested" | "revoked" | "expired" | "pending" | string,
  locale: Locale,
): string {
  if (status === "active") return "Active";
  if (status === "pending") return translateMessage(locale, "human.display.scheduled_3e7470");
  if (status === "revoke_requested") {
    return translateMessage(locale, "human.display.enforcing_revocation_d3cbf5");
  }
  if (status === "revoked") return translateMessage(locale, "egressRevokedAtLabel");
  if (status === "expired") return translateMessage(locale, "approvalStatusExpired");
  return status.replace(/_/g, " ");
}

export function humanEgressOutcome(outcome: string, locale: Locale): string {
  const map: Record<Locale, Record<string, string>> = {
    fr: {
      allow: "Autorisé",
      deny: "Refusé",
      review: "En attente",
      direct_drop: "Blocage direct",
    },
    en: {
      allow: "Allowed",
      deny: "Denied",
      review: "Pending review",
      direct_drop: "Direct block",
    },
  };
  return map[locale][outcome] ?? outcome.replace(/_/g, " ");
}

export function humanEgressConnectionStatus(status: string, locale: Locale): string {
  const map: Record<Locale, Record<string, string>> = {
    fr: {
      not_observed: "Non observée",
      connected: "Connectée",
      failed: "Échec connexion",
      closed: "Fermée",
    },
    en: {
      not_observed: "Not observed",
      connected: "Connected",
      failed: "Connection failed",
      closed: "Closed",
    },
  };
  return map[locale][status] ?? status.replace(/_/g, " ");
}

export function humanEgressReason(reason: string, locale: Locale): string {
  const map: Record<Locale, Record<string, string>> = {
    fr: {
      allowed_by_policy: "Destination autorisée par la politique active",
      allowed_by_grant: "Destination couverte par une autorisation temporaire active",
      not_in_policy: "Domaine absent de la politique (refus par défaut)",
      default_deny: "Refus par défaut (aucune règle active)",
      policy_inactive: "Politique expirée ou en cours de révocation",
      ssrf_blocked: "Bloqué : adresse de réseau interne protégé ou métadonnées interdites",
      invalid_host: "Nom d’hôte ou autorité réseau invalide",
      kill_switch_revoked: "Bloqué par un arrêt d’urgence actif",
      revoked: "Autorisation révoquée",
      expired: "Autorisation temporaire expirée",
      direct_egress_blocked: "Tentative directe bloquée hors médiation (CNI / netfilter)",
      audit_unavailable: "Audit obligatoire indisponible (blocage de sûreté)",
      binding_mismatch: "Contexte d’exécution non concordant",
    },
    en: {
      allowed_by_policy: "Destination permitted by active policy",
      allowed_by_grant: "Destination covered by an active temporary grant",
      not_in_policy: "Domain not in active policy (default deny)",
      default_deny: "Default deny (no active policy)",
      policy_inactive: "Policy expired or undergoing revocation",
      ssrf_blocked: "Blocked: protected internal network or restricted metadata",
      invalid_host: "Invalid host name or network authority",
      kill_switch_revoked: "Blocked by an active emergency stop",
      revoked: "Authorization revoked",
      expired: "Temporary grant expired",
      direct_egress_blocked: "Direct unmediated attempt blocked (CNI / netfilter)",
      audit_unavailable: "Mandatory audit unavailable (fail-closed)",
      binding_mismatch: "Execution binding mismatch",
    },
  };
  return map[locale][reason] ?? stripBidiControls(reason).replace(/_/g, " ");
}

export function humanEgressEnforcementMode(mode: string, locale: Locale): string {
  const map: Record<Locale, Record<string, string>> = {
    fr: {
      broker_proxy_v1: "Proxy médié par broker",
      web_egress_mediator: "Médiateur réseau dédié (Kubernetes)",
      deny_all_only: "Refus total par défaut uniquement",
    },
    en: {
      broker_proxy_v1: "Broker-mediated proxy",
      web_egress_mediator: "Dedicated network mediator (Kubernetes)",
      deny_all_only: "Default deny-all only",
    },
  };
  return map[locale][mode] ?? mode.replace(/_/g, " ");
}

export function humanEgressSensorBackend(backend: string, locale: Locale): string {
  const map: Record<Locale, Record<string, string>> = {
    fr: {
      linux_netfilter: "Compteurs noyau Linux (netfilter)",
      k8s_cilium_hubble: "Capteur CNI Kubernetes (Cilium / Hubble)",
      unsupported_macos: "Non observable sur macOS",
    },
    en: {
      linux_netfilter: "Linux kernel counters (netfilter)",
      k8s_cilium_hubble: "Kubernetes CNI sensor (Cilium / Hubble)",
      unsupported_macos: "Unobservable on macOS",
    },
  };
  return map[locale][backend] ?? backend.replace(/_/g, " ");
}

export function humanEgressUncoveredPath(code: string, locale: Locale): string {
  const map: Record<Locale, Record<string, string>> = {
    fr: {
      worker_v2_web_off_pod_mediator_unconfigured: "Médiateur web hors-pod non configuré sur cette instance",
      direct_attempt_kernel_counter_unobserved: "Compteur noyau des tentatives directes non observé sur cet hôte",
    },
    en: {
      worker_v2_web_off_pod_mediator_unconfigured: "Off-pod web mediator is not configured on this instance",
      direct_attempt_kernel_counter_unobserved: "Kernel direct-attempt drop counter is unobserved on this host",
    },
  };
  return map[locale][code] ?? code.replace(/_/g, " ");
}

export function formatBytesShort(bytes: number, locale: Locale): string {
  if (bytes < 1024) return translateMessage(locale, "human.display.b_0a69a6", { v0: bytes });
  const dec = getLocaleDefinition(locale).decimalSeparator;
  if (bytes < 1024 * 1024) {
    const val = (bytes / 1024).toFixed(1).replace(".", dec);
    return translateMessage(locale, "unit.kib", { v0: val });
  }
  const val = (bytes / (1024 * 1024)).toFixed(1).replace(".", dec);
  return translateMessage(locale, "unit.mib", { v0: val });
}

const WORKER_STATE_LABELS: Record<Locale, Record<HumanWorker["state"], string>> = {
  fr: {
    reserved: "Réservé",
    preparing: "Préparation",
    created: "Créé",
    start_issued: "Démarrage émis",
    running: "En cours",
    stopping: "Arrêt en cours",
    terminal: "Terminé",
    in_doubt: "Incertain",
    cancelled: "Annulé",
  },
  en: {
    reserved: "Reserved",
    preparing: "Preparing",
    created: "Created",
    start_issued: "Start issued",
    running: "Running",
    stopping: "Stopping",
    terminal: "Finished",
    in_doubt: "In doubt",
    cancelled: "Cancelled",
  },
};

export function humanWorkerState(state: HumanWorker["state"] | string, locale: Locale): string {
  if (Object.hasOwn(WORKER_STATE_LABELS[locale], state)) {
    return WORKER_STATE_LABELS[locale][state as HumanWorker["state"]];
  }
  return state.replace(/_/g, " ");
}

// Canonical FR labels align strictly with docs/ui.md broker registry state table.
const BROKER_STATE_LABELS: Record<Locale, Record<HumanBroker["state"], string>> = {
  fr: {
    unseen: "Heartbeat non reçu",
    current: "Bail courant",
    stale: "Bail périmé",
    expired: "Autorisation expirée",
    revoked: "Autorisation révoquée",
    clock_uncertain: "Horloge incertaine",
  },
  en: {
    unseen: "Heartbeat unseen",
    current: "Current lease",
    stale: "Stale lease",
    expired: "Grant expired",
    revoked: "Grant revoked",
    clock_uncertain: "Clock uncertain",
  },
};

export function humanBrokerState(state: HumanBroker["state"] | string, locale: Locale): string {
  if (Object.hasOwn(BROKER_STATE_LABELS[locale], state)) {
    return BROKER_STATE_LABELS[locale][state as HumanBroker["state"]];
  }
  return state.replace(/_/g, " ");
}

export function humanWorkerNetwork(network: HumanWorker["network"] | string, locale: Locale): string {
  if (network === "none") return translateMessage(locale, "human.display.disabled_none_8a9fb9");
  if (network === "bridge") return translateMessage(locale, "human.display.isolated_bridge_212aad");
  return network.replace(/_/g, " ");
}

const ATTENTION_KIND_LABELS: Record<Locale, Record<AttentionKind, string>> = {
  fr: {
    worker_in_doubt: "Worker dans un état incertain",
    worker_allocation_inconsistent: "Allocation worker incohérente",
    worker_oom_killed: "Worker arrêté par manque de mémoire (OOM)",
    broker_heartbeat_unseen: "Heartbeat broker non reçu",
    broker_lease_stale: "Bail broker périmé",
    broker_grant_expired: "Autorisation broker expirée",
    broker_revoked: "Autorisation broker révoquée",
    broker_clock_uncertain: "Horloge broker incertaine",
  },
  en: {
    worker_in_doubt: "Worker in doubt",
    worker_allocation_inconsistent: "Inconsistent worker allocation",
    worker_oom_killed: "Worker killed (out of memory)",
    broker_heartbeat_unseen: "Broker heartbeat unseen",
    broker_lease_stale: "Broker lease stale",
    broker_grant_expired: "Broker grant expired",
    broker_revoked: "Broker grant revoked",
    broker_clock_uncertain: "Broker clock uncertain",
  },
};

export function humanAttentionKind(kind: AttentionKind | string, locale: Locale): string {
  if (Object.hasOwn(ATTENTION_KIND_LABELS[locale], kind)) {
    return ATTENTION_KIND_LABELS[locale][kind as AttentionKind];
  }
  return kind.replace(/_/g, " ");
}

export function humanConversationStatus(status: "prepared" | "active" | "closed" | string, locale: Locale): string {
  if (status === "prepared") return translateMessage(locale, "human.display.prepared_c20a57");
  if (status === "active") return translateMessage(locale, "active");
  if (status === "closed") return translateMessage(locale, "human.display.closed_77eb4a");
  return status.replace(/_/g, " ");
}

const DELIVERY_STEP_LABELS: Record<Locale, Record<DeliveryStep, string>> = {
  fr: {
    queued: "En file",
    emission_authorized: "Émission autorisée",
    transmitted: "Transmis au worker",
    acknowledged: "Accusé par le client",
    turn_result: "Résultat du tour",
    delivery_uncertain: "Livraison incertaine",
    interrupted_by_stop: "Interrompu par STOP",
    late_acknowledgement: "Accusé tardif",
  },
  en: {
    queued: "Queued",
    emission_authorized: "Emission authorized",
    transmitted: "Transmitted",
    acknowledged: "Acknowledged",
    turn_result: "Turn result",
    delivery_uncertain: "Delivery uncertain",
    interrupted_by_stop: "Stopped (STOP)",
    late_acknowledgement: "Late ack",
  },
};

export function humanDeliveryStep(step: DeliveryStep | string, locale: Locale): string {
  if (Object.hasOwn(DELIVERY_STEP_LABELS[locale], step)) {
    return DELIVERY_STEP_LABELS[locale][step as DeliveryStep];
  }
  return step.replace(/_/g, " ");
}

const CONTENT_PROBLEM_LABELS: Record<Locale, Record<ContentProblem, string>> = {
  fr: {
    empty: "La consigne ne peut pas être vide.",
    too_long: "La consigne dépasse 8 192 octets : raccourcissez-la avant envoi.",
    control: "La consigne contient un caractère de contrôle interdit (seuls retour à la ligne et tabulation sont admis).",
  },
  en: {
    empty: "The instruction cannot be empty.",
    too_long: "The instruction exceeds 8,192 UTF-8 bytes; shorten it before sending.",
    control: "The instruction contains a forbidden control character (only newline and tab are permitted).",
  },
};

export function humanContentProblem(problem: ContentProblem, locale: Locale): string {
  return CONTENT_PROBLEM_LABELS[locale][problem];
}

const CAPABILITY_LABEL_MAP: Record<Locale, Record<Capability, string>> = {
  fr: {
    read_metadata: "Métadonnées",
    read_content: "Contenus",
    export: "Export",
    read_tenant_metadata: "Métadonnées de l’organisation",
    manage_memberships: "Gestion des appartenances",
    manage_grants: "Gestion des partages",
    read_broker_registry: "Registre des brokers",
    read_worker_registry: "Registre des workers",
    approve_launch: "Approbation de lancement",
    read_memberships: "Lecture des appartenances",
    read_configuration: "Configuration",
    launch_session: "Lancement de session",
    send_session_message: "Consigne à une session",
    approve_egress: "Approbation des sorties réseau",
    stop_session: "Arrêt de session",
    settle_execution: "Règlement d’exécution",
  },
  en: {
    read_metadata: "Metadata",
    read_content: "Content",
    export: "Export",
    read_tenant_metadata: "Organization metadata",
    manage_memberships: "Manage memberships",
    manage_grants: "Manage resource shares",
    read_broker_registry: "Broker registry",
    read_worker_registry: "Worker registry",
    approve_launch: "Approve launches",
    read_memberships: "Read memberships",
    read_configuration: "Read configuration",
    launch_session: "Launch sessions",
    send_session_message: "Send session instructions",
    approve_egress: "Approve network egress",
    stop_session: "Stop sessions",
    settle_execution: "Settle execution",
  },
};

export function humanCapabilityLabel(capability: Capability, locale: Locale): string {
  return CAPABILITY_LABEL_MAP[locale][capability];
}

const EVENT_SOURCE_LABELS: Record<Locale, Record<string, string>> = {
  fr: {
    gateway: "Passerelle",
    control: "Plan de contrôle",
    broker: "Broker",
    guard_v1: "Contrôle de politique",
    human_api: "API nominative",
    worker: "Worker",
  },
  en: {
    gateway: "Gateway",
    control: "Control plane",
    broker: "Broker",
    guard_v1: "Policy guard",
    human_api: "Nominative API",
    worker: "Worker",
  },
};

export function humanEventSource(source: string, locale: Locale): string {
  const exact = EVENT_SOURCE_LABELS[locale][source];
  if (exact) return exact;
  return source.replace(/[_-]+/g, " ");
}

export function humanProviderLogoutStatus(status: string, locale: Locale): string {
  const map: Record<Locale, Record<string, string>> = {
    fr: {
      accepted: "fermeture fournisseur confirmée",
      failed: "échec de fermeture fournisseur",
      unavailable: "fournisseur indisponible",
      unsupported: "déconnexion fournisseur non prise en charge",
      not_attempted: "déconnexion fournisseur non tentée",
    },
    en: {
      accepted: "provider logout confirmed",
      failed: "provider logout failed",
      unavailable: "provider unavailable",
      unsupported: "provider logout unsupported",
      not_attempted: "provider logout not attempted",
    },
  };
  return map[locale][status] ?? status.replace(/_/g, " ");
}

/** Scope expensive formatters to one rendering pass and its browser timezone. */
export function relativeTimeFormats(locale: Locale) {
  const language = getLocaleDefinition(locale).intlTag;
  let exact: Intl.DateTimeFormat | undefined;
  let day: Intl.DateTimeFormat | undefined;
  let relative: Intl.RelativeTimeFormat | undefined;
  return {
    locale,
    get exact() { return exact ??= new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "long" }); },
    get day() { return day ??= new Intl.DateTimeFormat(language, { dateStyle: "medium" }); },
    get relative() { return relative ??= new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" }); },
  };
}

/** Human-readable relative date ("il y a 3 min" / "3 min ago") + exact localized timestamp for hover tooltip. */
export function formatRelativeTime(
  iso: string | null | undefined,
  locale: Locale,
  nowMs = Date.now(),
  formats?: ReturnType<typeof relativeTimeFormats>,
): { relative: string; exact: string } {
  if (!iso) {
    return {
      relative: translateMessage(locale, "human.display.not_observed_db4147"),
      exact: translateMessage(locale, "human.display.unknown_timestamp_fecfd2"),
    };
  }
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) {
    return {
      relative: translateMessage(locale, "human.display.unknown_53a5b9"),
      exact: iso,
    };
  }
  const labels = formats?.locale === locale ? formats : relativeTimeFormats(locale);
  const exact = labels.exact.format(new Date(ts));

  const diffSec = Math.round((ts - nowMs) / 1000);
  const absSec = Math.abs(diffSec);

  if (absSec < 10) {
    return { relative: translateMessage(locale, "human.display.just_now_f0abe6"), exact };
  }
  const rtf = labels.relative;
  if (absSec < 60) {
    return { relative: rtf.format(diffSec, "second"), exact };
  }
  const diffMin = Math.round((ts - nowMs) / 60_000);
  if (Math.abs(diffMin) < 60) {
    return { relative: rtf.format(diffMin, "minute"), exact };
  }
  const diffHour = Math.round((ts - nowMs) / 3_600_000);
  if (Math.abs(diffHour) < 24) {
    return { relative: rtf.format(diffHour, "hour"), exact };
  }
  // Day words refer to the local calendar, including days with a clock change.
  const localDay = (ms: number) => Math.floor((ms - new Date(ms).getTimezoneOffset() * 60_000) / 86_400_000);
  const diffDay = localDay(ts) - localDay(nowMs);
  if (Math.abs(diffDay) < 30) {
    return { relative: rtf.format(diffDay, "day"), exact };
  }
  return {
    relative: labels.day.format(new Date(ts)),
    exact,
  };
}

export function formatDurationSeconds(seconds: number, locale: Locale): string {
  const s = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(s / 3600);
  const min = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (hours > 0) {
    const parts = [translateMessage(locale, "human.display.h_eca579", { v0: hours })];
    if (min > 0) parts.push(translateMessage(locale, "human.display.m_43159e", { v0: min }));
    if (rem > 0) parts.push(translateMessage(locale, "human.display.s_00f58c", { v0: rem }));
    return parts.join(" ");
  }
  if (min > 0) return translateMessage(locale, "human.display.m_s_ca1044", { v0: min, v1: rem });
  return translateMessage(locale, "human.display.s_00f58c", { v0: rem });
}

export function humanDeploymentModeLabel(mode: "local_compose" | "enterprise" | "kubernetes", locale: Locale): string {
  if (mode === "local_compose") return "Local Docker";
  if (mode === "kubernetes") return "Kubernetes";
  return translateMessage(locale, "human.display.enterprise_52df2b");
}

export function humanSimulationLayerLabel(layer: string, locale: Locale): string {
  const map: Record<Locale, Record<string, string>> = {
    fr: {
      kill_switch: "Arrêt d’urgence",
      ssrf: "Protection réseau interne",
      guard_policy: "Politique de sécurité",
      egress_tenant: "Plafond organisation",
      egress_session: "Règle de session",
      jev_engine: "Moteur de décision",
      schema: "Validation des champs",
    },
    en: {
      kill_switch: "Emergency stop",
      ssrf: "Internal network protection",
      guard_policy: "Security policy",
      egress_tenant: "Organization ceiling",
      egress_session: "Session rule",
      jev_engine: "Decision engine",
      schema: "Field validation",
    },
  };
  return map[locale][layer] ?? layer.replace(/_/g, " ");
}

export function humanPersistentSessionState(state: string, locale: Locale): string {
  const map: Record<Locale, Record<string, string>> = {
    fr: {
      starting: "Démarrage",
      running: "Active",
      detached: "Détachée",
      stopping: "Arrêt en cours",
      stopped: "Arrêtée",
      revoked: "Arrêt d’urgence",
      expired: "Expirée",
      failed: "En erreur",
    },
    en: {
      starting: "Starting",
      running: "Active",
      detached: "Detached",
      stopping: "Stopping",
      stopped: "Stopped",
      revoked: "Emergency stopped",
      expired: "Expired",
      failed: "Failed",
    },
  };
  return map[locale][state] ?? state.replace(/_/g, " ");
}

export function humanHostCategoryLabel(category: string, locale: Locale): string {
  const map: Record<Locale, Record<string, string>> = {
    fr: {
      code: "Code",
      packages: "Packages",
      containers: "Conteneurs",
      ai: "IA",
    },
    en: {
      code: "Code",
      packages: "Packages",
      containers: "Containers",
      ai: "AI",
    },
  };
  return map[locale][category] ?? category;
}
