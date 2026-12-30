// Pure, zero-secret, formula-injection-safe CSV and Markdown exporters for Audit Journal events.
// Pure: no DOM, no network, no clock.
import { collectDataWorkspaceOptions, formatDataWorkspaceLabel } from "./data-workspace-display.ts";
import type { HumanEvent } from "./human-model.ts";
import {
  humanEventKind,
  humanEventSource,
  humanGuardScopeLabel,
  humanResourceLabel,
  stripBidiControls,
  type Locale,
} from "./human-display.ts";
import { translateMessage } from "./i18n/locales/index.ts";

// Neutralizes spreadsheet formula injection (OWASP CSV Injection: =, +, -, @, TAB, CR — even after whitespace).
const FORMULA_PREFIX_RE = /^[\t\r\n ]*[=+\-@\t\r]/;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const SECRET_LINE_RE = /(?:bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/gi;

function scrubText(raw: string | null | undefined): string {
  if (!raw) return "";
  return stripBidiControls(raw)
    .replace(CONTROL_CHARS_RE, " ")
    .replace(SECRET_LINE_RE, "[REDACTED]")
    .trim();
}

export function sanitizeCsvCell(raw: string | null | undefined): string {
  let clean = scrubText(raw).replace(/\r?\n/g, " ");
  if (FORMULA_PREFIX_RE.test(clean)) {
    clean = `'${clean}`;
  }
  return `"${clean.replace(/"/g, '""')}"`;
}

export function sanitizeMarkdownCell(raw: string | null | undefined): string {
  return scrubText(raw)
    .replace(/\r?\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "\\`")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function decisionLabel(decision: HumanEvent["metadata"]["decision"], locale: Locale): string {
  if (decision === "allow") return translateMessage(locale, "verdictAllowSingle");
  if (decision === "deny") return translateMessage(locale, "verdictDenySingle");
  if (decision === "review") return translateMessage(locale, "review");
  return translateMessage(locale, "unspecified");
}

function provenanceLabel(provenance: HumanEvent["metadata"]["provenance"], locale: Locale): string {
  if (provenance === "observed") return translateMessage(locale, "observed");
  if (provenance === "declared") return translateMessage(locale, "declared");
  return translateMessage(locale, "inferred");
}

export function eventCoverageLabel(coverage: HumanEvent["metadata"]["coverage"], locale: Locale): string {
  const keyMap: Record<string, string> = {
    native: "export.cov.native",
    observed: "export.cov.observed",
    generic: "export.cov.generic",
    partial: "export.cov.partial",
  };
  const key = keyMap[coverage];
  return key ? translateMessage(locale, key) : "";
}

function exportHeadersForLocale(locale: Locale): string[] {
  return [
    translateMessage(locale, "export.col.dateUtc"),
    translateMessage(locale, "export.col.event"),
    translateMessage(locale, "export.col.actor"),
    translateMessage(locale, "export.col.resource"),
    translateMessage(locale, "export.col.provenance"),
    translateMessage(locale, "export.col.decision"),
    translateMessage(locale, "export.col.source"),
    translateMessage(locale, "export.col.coverage"),
    translateMessage(locale, "export.col.dataWorkspace"),
  ];
}

/** Retain only the current window. An active search must not follow a number to another resource. */
export function journalResourceWindow(
  events: readonly HumanEvent[],
  previous?: { ordinals: ReadonlyMap<string, number>; next: number },
) {
  const ordinals = new Map<string, number>();
  let next = previous?.next ?? 0;
  const key = ({ metadata: { resource } }: HumanEvent) => resource.kind + ":" + resource.resource_id;
  for (const event of events) {
    const id = key(event);
    if (!ordinals.has(id)) ordinals.set(id, previous?.ordinals.get(id) ?? next++);
  }
  const index = (event: HumanEvent, fallback: number) => ordinals.get(key(event)) ?? fallback;
  return { ordinals, next, index };
}

export function journalResourceIndex(events: readonly HumanEvent[]) {
  return journalResourceWindow(events).index;
}

/** The downloaded subset keeps the workspace labels of the full journal window. */
export function journalWorkspaces(events: readonly HumanEvent[], locale: Locale) {
  const choices = collectDataWorkspaceOptions(events.map(e => e.metadata), locale);
  const groups = new Map<string, string[]>();
  for (const { id, label } of choices) {
    const ids = groups.get(label) ?? [];
    ids.push(id);
    groups.set(label, ids);
  }
  const names = new Map<string, string>();
  for (const [label, ids] of groups) {
    ids.sort().forEach((id, i) => names.set(id, ids.length > 1 ? `${label} #${i + 1}` : label));
  }
  return {
    options: choices.map(option => ({ ...option, label: names.get(option.id) ?? option.label })),
    label: (metadata: HumanEvent["metadata"]) =>
      names.get(metadata.data_workspace_id ?? "") ??
      formatDataWorkspaceLabel(metadata.data_workspace_slug, metadata.data_workspace_id, locale),
  };
}

export function eventActorLabel(actorDisplayName: string | undefined | null, locale: Locale): string {
  const trimmed = actorDisplayName?.trim();
  if (trimmed) return humanGuardScopeLabel(trimmed, locale);
  return translateMessage(locale, "export.format.actor_not_supplied_7dd97b");
}

export function formatAuditEventsCsv(
  events: readonly HumanEvent[], locale: Locale, resourceIndex = journalResourceIndex(events),
  workspaceLabel = journalWorkspaces(events, locale).label,
): string {
  const headers = exportHeadersForLocale(locale);

  const rows = [headers.map(sanitizeCsvCell).join(",")];
  for (let idx = 0; idx < events.length; idx++) {
    const ev = events[idx]!;
    const actor = eventActorLabel(ev.metadata.actor_display_name, locale);
    const resource = humanResourceLabel(
      { resource: ev.metadata.resource, display_name: ev.metadata.resource_display_name },
      resourceIndex(ev, idx),
      locale,
    );
    rows.push(
      [
        ev.metadata.received_at,
        humanEventKind(ev.metadata.kind, locale),
        actor,
        resource,
        provenanceLabel(ev.metadata.provenance, locale),
        decisionLabel(ev.metadata.decision, locale),
        humanEventSource(ev.metadata.source, locale),
        eventCoverageLabel(ev.metadata.coverage, locale),
        workspaceLabel(ev.metadata) ?? "",
      ]
        .map(sanitizeCsvCell)
        .join(","),
    );
  }
  return rows.join("\r\n") + "\r\n";
}

export function formatAuditEventsMarkdown(
  events: readonly HumanEvent[],
  options: {
    locale: Locale;
    workspaceName: string;
    exportedAtIso: string;
    filterSummary?: string;
    loadedCount?: number;
    partialWindow?: boolean;
    resourceIndex?: ReturnType<typeof journalResourceIndex>;
    workspaceLabel?: ReturnType<typeof journalWorkspaces>["label"];
  },
): string {
  const { locale, workspaceName, exportedAtIso, filterSummary, loadedCount, partialWindow, resourceIndex = journalResourceIndex(events) } = options;
  const workspaceLabel = options.workspaceLabel ?? journalWorkspaces(events, locale).label;
  const title = translateMessage(locale, "export.format.activity_log_ai_guard_7886b1");
  const lines = [
    title,
    "",
    `- **${translateMessage(locale, "export.format.workspace_1a0a9d")}**: ${sanitizeMarkdownCell(workspaceName)}`,
    `- **${translateMessage(locale, "export.format.exported_at_utc_542683")}**: ${sanitizeMarkdownCell(exportedAtIso)}`,
    `- **${translateMessage(locale, "export.format.included_events_d918c2")}**: ${events.length}`,
  ];
  if (partialWindow) {
    const loaded = loadedCount ?? events.length;
    lines.push(
      translateMessage(locale, "export.format.export_coverage_partial_wind_0be512", { v0: events.length, v1: loaded }),
    );
  } else if (loadedCount !== undefined) {
    lines.push(
      translateMessage(locale, "export.format.export_coverage_loaded_rows_358526", { v0: events.length, v1: loadedCount }),
    );
  }
  if (filterSummary?.trim()) {
    lines.push(`- **${translateMessage(locale, "export.format.active_filters_59ef6d")}**: ${sanitizeMarkdownCell(filterSummary)}`);
  }
  lines.push("");

  const headers = exportHeadersForLocale(locale);

  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`| ${headers.map(() => "---").join(" | ")} |`);

  for (let idx = 0; idx < events.length; idx++) {
    const ev = events[idx]!;
    const actor = eventActorLabel(ev.metadata.actor_display_name, locale);
    const resource = humanResourceLabel(
      { resource: ev.metadata.resource, display_name: ev.metadata.resource_display_name },
      resourceIndex(ev, idx),
      locale,
    );
    const cols = [
      ev.metadata.received_at,
      humanEventKind(ev.metadata.kind, locale),
      actor,
      resource,
      provenanceLabel(ev.metadata.provenance, locale),
      decisionLabel(ev.metadata.decision, locale),
      humanEventSource(ev.metadata.source, locale),
      eventCoverageLabel(ev.metadata.coverage, locale),
      workspaceLabel(ev.metadata) ?? "",
    ].map(sanitizeMarkdownCell);
    lines.push(`| ${cols.join(" | ")} |`);
  }

  lines.push("");
  return lines.join("\n");
}
