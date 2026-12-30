import { translateMessage } from "./i18n/locales/index.ts";
export type EgressInputValidation = { valid: true; normalized: string } | { valid: false; message: string };

// AUD-P5-AIGUARD-023: Reject whitespace, HTML/shell separators, ASCII control chars,
// and Unicode BiDi override/embedding/isolate spoofing code points.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS_RE = /[\s<>'"`;\\\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
const IPV4_CIDR_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,3}))?$/;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isPrivateOrReservedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

/** Strict RFC 4291 IPv6 validator (exact 8 hextets without `::`, <= 7 with single `::`). */
export function isValidIpv6Address(raw: string): boolean {
  const addr = raw.replace(/^\[|\]$/g, "").toLowerCase();
  if (!addr || !addr.includes(":")) return false;
  if (!/^[0-9a-f:]+$/.test(addr)) return false;
  if (addr.includes(":::")) return false;
  const halves = addr.split("::");
  if (halves.length > 2) return false;
  const parsePart = (part: string): string[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
    return groups;
  };
  if (halves.length === 1) {
    const groups = parsePart(halves[0]!);
    return groups !== null && groups.length === 8;
  }
  const left = parsePart(halves[0]!);
  const right = parsePart(halves[1]!);
  if (!left || !right) return false;
  return left.length + right.length <= 7;
}

function isNonPublicIpv6(raw: string): boolean {
  const addr = raw.replace(/^\[|\]$/g, "").toLowerCase();
  const halves = addr.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  const full = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right].map((g) => parseInt(g, 16));
  if (full.length !== 8 || full.some((v) => !Number.isFinite(v))) return true;
  const first = full[0]!;
  // Only IANA Global Unicast 2000::/3 (excluding 2001:db8::/32 documentation) is public.
  if ((first & 0xe000) !== 0x2000) return true;
  if (first === 0x2001 && full[1] === 0x0db8) return true;
  return false;
}

const FORBIDDEN_INTERNAL_SUFFIXES = [
  ".localhost",
  ".svc.cluster.local",
  ".cluster.local",
  ".svc",
  ".internal",
  ".local",
  ".home.arpa",
  ".lan",
  ".corp",
  ".localdomain",
];

/** Validates a manual egress host, IPv4/IPv6 literal, or CIDR target with actionable FR/EN errors. */
export function validateEgressTargetInput(
  raw: string,
  locale: "fr" | "en",
  options?: { blockNonPublicTargets?: boolean },
): EgressInputValidation {
  const blockNonPublicTargets = options?.blockNonPublicTargets ?? false;
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      message: translateMessage(locale, "egress.input.validation.enter_a_host_name_or_target_e33bbf"),
    };
  }
  if (trimmed.length > 253) {
    return {
      valid: false,
      message:
        translateMessage(locale, "egress.input.validation.host_name_is_too_long_253_ch_0d3102"),
    };
  }
  if (UNSAFE_CHARS_RE.test(trimmed)) {
    return {
      valid: false,
      message:
        translateMessage(locale, "egress.input.validation.invalid_characters_spaces_an_14bb33"),
    };
  }
  if (trimmed.includes("://")) {
    return {
      valid: false,
      message:
        translateMessage(locale, "egress.input.validation.enter_only_the_host_or_ip_wi_379bcd"),
    };
  }

  // IPv6 or IPv6/CIDR
  if (trimmed.includes(":")) {
    const slashIdx = trimmed.indexOf("/");
    const addrPart = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
    const prefixPart = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : null;
    if (!isValidIpv6Address(addrPart)) {
      return {
        valid: false,
        message: translateMessage(locale, "egress.input.validation.invalid_ipv6_address_345192"),
      };
    }
    if (prefixPart !== null) {
      const prefix = Number(prefixPart);
      if (!/^\d{1,3}$/.test(prefixPart) || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
        return {
          valid: false,
          message: translateMessage(locale, "egress.input.validation.invalid_ipv6_cidr_prefix_0_t_2be31a"),
        };
      }
    }
    if (blockNonPublicTargets && isNonPublicIpv6(addrPart)) {
      return {
        valid: false,
        message:
          translateMessage(locale, "egress.input.validation.internal_loopback_ipv6_addre_c44fdc"),
      };
    }
    return { valid: true, normalized: trimmed.toLowerCase() };
  }

  // Dotted numeric IPv4 / CIDR or malformed numeric CIDR
  const slashIdx = trimmed.indexOf("/");
  const baseHost = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  if (slashIdx >= 0 || /^\d+(?:\.\d+)+$/.test(baseHost)) {
    const m = IPV4_CIDR_RE.exec(trimmed);
    if (!m) {
      return {
        valid: false,
        message:
          translateMessage(locale, "egress.input.validation.invalid_ipv4_or_cidr_syntax_e546a0"),
      };
    }
    const octets: [number, number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return {
        valid: false,
        message:
          translateMessage(locale, "egress.input.validation.invalid_ipv4_address_each_oc_71def0"),
      };
    }
    if (m[5] !== undefined) {
      const prefix = Number(m[5]);
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
        return {
          valid: false,
          message:
            translateMessage(locale, "egress.input.validation.invalid_cidr_prefix_ipv4_pre_7e2d3b"),
        };
      }
    }
    if (blockNonPublicTargets && isPrivateOrReservedIpv4(octets)) {
      return {
        valid: false,
        message:
          translateMessage(locale, "egress.input.validation.private_metadata_loopback_ip_596a35"),
      };
    }
    return { valid: true, normalized: trimmed };
  }

  // FQDN hostname
  const normalized = trimmed.replace(/\.$/, "").toLowerCase();
  const labels = normalized.split(".");
  if (labels.length === 0 || labels.some((label) => !DOMAIN_LABEL_RE.test(label))) {
    return {
      valid: false,
      message:
        translateMessage(locale, "egress.input.validation.invalid_host_name_e_g_api_gi_a96a05"),
    };
  }
  if (
    blockNonPublicTargets &&
    (normalized === "localhost" ||
      normalized === "instance-data" ||
      normalized === "metadata.goog" ||
      normalized === "metadata.google.internal" ||
      FORBIDDEN_INTERNAL_SUFFIXES.some((s) => normalized.endsWith(s)) ||
      labels.length < 2)
  ) {
    return {
      valid: false,
      message:
        translateMessage(locale, "egress.input.validation.internal_cluster_destination_b85ed7"),
    };
  }
  return { valid: true, normalized };
}

/** Validates an egress port string (1..65535 integer). */
export function validateEgressPortInput(
  raw: string,
  locale: "fr" | "en",
): { valid: true; port: number } | { valid: false; message: string } {
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return {
      valid: false,
      message:
        translateMessage(locale, "egress.input.validation.invalid_port_enter_an_intege_25a149"),
    };
  }
  return { valid: true, port: parsed };
}

export interface ParsedBulkDestination {
  host: string;
  port: number;
  protocol: "http" | "https" | "tcp";
}

interface RawBulkEntry {
  host: string;
  explicitPort?: string;
  defaultPort: number;
  protoRaw?: string;
}

function resolveBulkProtocol(port: number, protoRaw?: string): ParsedBulkDestination["protocol"] {
  if (protoRaw === "http" || protoRaw === "https" || protoRaw === "tcp") return protoRaw;
  if (port === 80) return "http";
  if (port === 443) return "https";
  return "tcp";
}

function extractBulkEntries(raw: string): RawBulkEntry[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const entries: RawBulkEntry[] = [];
  const pushEntry = (hostRaw: string, explicitPort: string | undefined, defaultPort: number, protoRaw?: string) => {
    const host = hostRaw.trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (!host) return;
    entries.push({ host, explicitPort, defaultPort, protoRaw });
  };

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as { destinations?: unknown }).destinations)
          ? (parsed as { destinations: unknown[] }).destinations
          : [];
      for (const entry of arr) {
        if (typeof entry === "string") {
          for (const sub of extractBulkEntries(entry)) entries.push(sub);
        } else if (entry && typeof entry === "object") {
          const obj = entry as { host?: unknown; name?: unknown; port?: unknown; protocol?: unknown };
          const h = typeof obj.host === "string" ? obj.host : typeof obj.name === "string" ? obj.name : "";
          const pr = typeof obj.protocol === "string" ? obj.protocol : undefined;
          const explicitPort =
            obj.port !== undefined && obj.port !== null && String(obj.port).trim() !== ""
              ? String(obj.port)
              : undefined;
          pushEntry(h, explicitPort, pr === "http" ? 80 : 443, pr);
        }
      }
      return entries;
    } catch {
      // Fall through to line-by-line parsing
    }
  }

  const parseHostPort = (rawTarget: string, defaultPort: number, defaultProto?: string) => {
    const clean = rawTarget.trim();
    if (!clean) return;
    if (clean.startsWith("[")) {
      const closeIdx = clean.indexOf("]");
      if (closeIdx > 1) {
        const hostPart = clean.slice(1, closeIdx);
        const tail = clean.slice(closeIdx + 1);
        // CLDB-087: Whatever follows the bracket is the port: an unreadable one must be refused as an invalid port.
        pushEntry(hostPart, tail ? tail.replace(/^:/, "") : undefined, defaultPort, defaultProto);
        return;
      }
    }
    const firstColon = clean.indexOf(":");
    const lastColon = clean.lastIndexOf(":");
    if (firstColon > 0 && firstColon === lastColon) {
      pushEntry(clean.slice(0, lastColon), clean.slice(lastColon + 1), defaultPort, defaultProto);
    } else {
      pushEntry(clean, undefined, defaultPort, defaultProto);
    }
  };

  for (const line of trimmed.split(/\r?\n/)) {
    const noComment = line.replace(/#.*$/, "").trim();
    if (!noComment) continue;
    for (const token of noComment.split(/[,\s;]+/)) {
      const item = token.trim();
      if (!item) continue;
      const sepIdx = item.indexOf("://");
      if (sepIdx > 0) {
        const scheme = item.slice(0, sepIdx).toLowerCase();
        if (scheme === "http" || scheme === "https") {
          const rest = item.slice(sepIdx + 3);
          const slashIdx = rest.indexOf("/");
          const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
          parseHostPort(authority, scheme === "http" ? 80 : 443, scheme);
          continue;
        }
      }
      parseHostPort(item, 443);
    }
  }
  return entries;
}

/**
 * AUD-P5-AIGUARD-023 / AUI-1774: Parses line/JSON/comma-delimited bulk egress destinations
 * without corrupting unbracketed IPv6 addresses (`::1`, `2001:db8::1`) and without silently
 * coercing explicitly invalid ports to 443.
 */
export function parseBulkDestinations(raw: string): ParsedBulkDestination[] {
  const results: ParsedBulkDestination[] = [];
  for (const entry of extractBulkEntries(raw)) {
    const portCheck =
      entry.explicitPort !== undefined
        ? validateEgressPortInput(entry.explicitPort, "en")
        : { valid: true as const, port: entry.defaultPort };
    if (!portCheck.valid) continue;
    results.push({
      host: entry.host,
      port: portCheck.port,
      protocol: resolveBulkProtocol(portCheck.port, entry.protoRaw),
    });
  }
  return results;
}

/**
 * AUD-P5-AIGUARD-023 / AUI-1774: Parses and validates bulk egress destinations, rejecting
 * SSRF/private/loopback/internal-cluster/BiDi/XSS targets and explicitly invalid ports fail-closed.
 */
export function parseAndValidateBulkDestinations(
  raw: string,
  locale: "fr" | "en",
): { valid: ParsedBulkDestination[]; rejected: string[] } {
  const valid: ParsedBulkDestination[] = [];
  const rejected: string[] = [];
  for (const entry of extractBulkEntries(raw)) {
    const hostCheck = validateEgressTargetInput(entry.host, locale, { blockNonPublicTargets: true });
    if (!hostCheck.valid) {
      rejected.push(`${entry.host} (${hostCheck.message})`);
      continue;
    }
    const portCheck =
      entry.explicitPort !== undefined
        ? validateEgressPortInput(entry.explicitPort, locale)
        : { valid: true as const, port: entry.defaultPort };
    if (!portCheck.valid) {
      rejected.push(`${hostCheck.normalized}:${entry.explicitPort!.trim()} (${portCheck.message})`);
      continue;
    }
    valid.push({
      host: hostCheck.normalized,
      port: portCheck.port,
      protocol: resolveBulkProtocol(portCheck.port, entry.protoRaw),
    });
  }
  return { valid, rejected };
}
