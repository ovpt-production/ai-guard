import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parseGuardTelemetry } from "../src/guard-telemetry-model.ts";
import {
  formatGibSeconds,
  formatGibibytes,
  formatLatencyThresholdValue,
  formatPerSecond,
  formatVcpuSeconds,
} from "../src/human-display.ts";
import { catalogue, context, secondUuid, uuid } from "./human-fixtures.mjs";
import {
  localization,
  makeSummary,
  makeTrends,
  shallowOverview,
  shallowView,
  textOf,
} from "./r2-view-harness.mjs";

const AT = "2026-12-27T12:00:00.000Z";
const WITNESS_PATH =
  "/Volumes/Home/MacStudioData/tmp/astra-63-audit-ui-ux-7-apps/preuves/temoin-guard-quantites.json";

function makeAdminCtx(extraOps = {}) {
  return {
    ...context("f".repeat(64), "administration"),
    operations: catalogue({
      summary_read: ["granted", "tenant", "available"],
      journal_trends_read: ["granted", "tenant", "available"],
      events_read_metadata: ["granted", "organization", "available"],
      launch_approve: ["granted", "tenant", "available"],
      egress_policies_read: ["granted", "organization", "available"],
      egress_grant_approve: ["granted", "tenant", "available"],
      brokers_read: ["granted", "tenant", "available"],
      workers_read: ["granted", "tenant", "available"],
      quota_read: ["granted", "tenant", "available"],
      usage_read: ["granted", "tenant", "available"],
      ...extraOps,
    }),
  };
}

function makeRawTelemetry(overrides = {}) {
  return {
    version: 1,
    window: "24h",
    evaluated_at: AT,
    read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: AT },
    verdicts: { allow: 10, deny: 2, require_approval: 1 },
    latency_ms: { samples: 13, p50: 42.5, p95: 180.0 },
    buckets: [
      {
        start_at: "2026-12-27T11:00:00.000Z",
        end_at: AT,
        allow: 10,
        deny: 2,
        require_approval: 1,
        count: 13,
        p50_ms: 42.5,
        p95_ms: 180.0,
      },
    ],
    kill_switches: { active_count: 1, total_count: 1, recent: [] },
    egress: { blocked_count: 4, allowed_count: 9, active_grants: 2, recent_blocks: [] },
    coverage: {
      verdicts: { status: "observed", truncated: false, sample_limit: 4096 },
      egress: { status: "observed", truncated: false, sample_limit: 2000 },
      egress_grants: { status: "observed", truncated: false, sample_limit: 4096 },
      kill_switches: { status: "observed", truncated: false, sample_limit: 500 },
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. CRITIQUE — Témoin Codex `temoin-guard-quantites.json` (80/80 observations)
// ---------------------------------------------------------------------------

test("temoin-guard-quantites: formatVcpuSeconds matches all 80 variante=true observations (0/80 discrepancies) and sibling unit formatters keep whole parts", () => {
  // Embedded canonical 40 raw values x 2 locales = 80 cases from temoin-guard-quantites.json (variante: true)
  const canonicalPairs = [
    ["0", "0 vCPU·s", "0 vCPU·s"],
    ["1", "0,000000000001 vCPU·s", "0.000000000001 vCPU·s"],
    ["1000000", "0,000001 vCPU·s", "0.000001 vCPU·s"],
    ["999999999", "0,000999 vCPU·s", "0.000999 vCPU·s"],
    ["1000000000", "0,001 vCPU·s", "0.001 vCPU·s"],
    ["1000000001", "0,001 vCPU·s", "0.001 vCPU·s"],
    ["500000000000", "0,5 vCPU·s", "0.5 vCPU·s"],
    ["999999999999", "0,999 vCPU·s", "0.999 vCPU·s"],
    ["1000000000000", "1 vCPU·s", "1 vCPU·s"],
    ["1000000000001", "1,000000000001 vCPU·s", "1.000000000001 vCPU·s"],
    ["1000001000000", "1,000001 vCPU·s", "1.000001 vCPU·s"],
    ["1000999999999", "1,000999999999 vCPU·s", "1.000999999999 vCPU·s"],
    ["1001000000000", "1,001 vCPU·s", "1.001 vCPU·s"],
    ["1001000000001", "1,001 vCPU·s", "1.001 vCPU·s"],
    ["1500000000000", "1,5 vCPU·s", "1.5 vCPU·s"],
    ["1999999999999", "1,999 vCPU·s", "1.999 vCPU·s"],
    ["13000000000000", "13 vCPU·s", "13 vCPU·s"],
    ["13000000000001", "13,000000000001 vCPU·s", "13.000000000001 vCPU·s"],
    ["13000001000000", "13,000001 vCPU·s", "13.000001 vCPU·s"],
    ["13000999999999", "13,000999999999 vCPU·s", "13.000999999999 vCPU·s"],
    ["13001000000000", "13,001 vCPU·s", "13.001 vCPU·s"],
    ["13001000000001", "13,001 vCPU·s", "13.001 vCPU·s"],
    ["13500000000000", "13,5 vCPU·s", "13.5 vCPU·s"],
    ["13999999999999", "13,999 vCPU·s", "13.999 vCPU·s"],
    ["1234567000000000000", "1\u202f234\u202f567 vCPU·s", "1,234,567 vCPU·s"],
    ["1234567000000000001", "1\u202f234\u202f567,000000000001 vCPU·s", "1,234,567.000000000001 vCPU·s"],
    ["1234567000001000000", "1\u202f234\u202f567,000001 vCPU·s", "1,234,567.000001 vCPU·s"],
    ["1234567000999999999", "1\u202f234\u202f567,000999999999 vCPU·s", "1,234,567.000999999999 vCPU·s"],
    ["1234567001000000000", "1\u202f234\u202f567,001 vCPU·s", "1,234,567.001 vCPU·s"],
    ["1234567001000000001", "1\u202f234\u202f567,001 vCPU·s", "1,234,567.001 vCPU·s"],
    ["1234567500000000000", "1\u202f234\u202f567,5 vCPU·s", "1,234,567.5 vCPU·s"],
    ["1234567999999999999", "1\u202f234\u202f567,999 vCPU·s", "1,234,567.999 vCPU·s"],
    ["9007199254740993000000000000", "9\u202f007\u202f199\u202f254\u202f740\u202f993 vCPU·s", "9,007,199,254,740,993 vCPU·s"],
    ["9007199254740993000000000001", "9\u202f007\u202f199\u202f254\u202f740\u202f993,000000000001 vCPU·s", "9,007,199,254,740,993.000000000001 vCPU·s"],
    ["9007199254740993000001000000", "9\u202f007\u202f199\u202f254\u202f740\u202f993,000001 vCPU·s", "9,007,199,254,740,993.000001 vCPU·s"],
    ["9007199254740993000999999999", "9\u202f007\u202f199\u202f254\u202f740\u202f993,000999999999 vCPU·s", "9,007,199,254,740,993.000999999999 vCPU·s"],
    ["9007199254740993001000000000", "9\u202f007\u202f199\u202f254\u202f740\u202f993,001 vCPU·s", "9,007,199,254,740,993.001 vCPU·s"],
    ["9007199254740993001000000001", "9\u202f007\u202f199\u202f254\u202f740\u202f993,001 vCPU·s", "9,007,199,254,740,993.001 vCPU·s"],
    ["9007199254740993500000000000", "9\u202f007\u202f199\u202f254\u202f740\u202f993,5 vCPU·s", "9,007,199,254,740,993.5 vCPU·s"],
    ["9007199254740993999999999999", "9\u202f007\u202f199\u202f254\u202f740\u202f993,999 vCPU·s", "9,007,199,254,740,993.999 vCPU·s"],
  ];

  assert.equal(canonicalPairs.length * 2, 80);
  for (const [raw, expectedFr, expectedEn] of canonicalPairs) {
    assert.equal(formatVcpuSeconds(raw, "fr"), expectedFr, `FR mismatch for raw=${raw}`);
    assert.equal(formatVcpuSeconds(raw, "en"), expectedEn, `EN mismatch for raw=${raw}`);
  }

  // When the external Codex witness file is present, cross-verify every single observation directly.
  if (existsSync(WITNESS_PATH)) {
    const witness = JSON.parse(readFileSync(WITNESS_PATH, "utf8"));
    const targetSuite = witness.tests.find((entry) => entry.variante === true);
    assert.ok(targetSuite, "variante=true suite must exist in witness");
    assert.equal(targetSuite.ecarts, 0);
    assert.equal(targetSuite.observations.length, 80);
    for (const obs of targetSuite.observations) {
      assert.equal(
        formatVcpuSeconds(obs.raw, obs.locale),
        obs.texte,
        `Witness mismatch for raw=${obs.raw} (${obs.locale})`,
      );
      assert.equal(
        formatPerSecond(obs.raw, obs.locale),
        obs.detail,
        `Witness detail mismatch for raw=${obs.raw} (${obs.locale})`,
      );
    }
  }

  // Verify sibling formatters never erase integer parts on small fractional remainders above integers
  const oneGibNs = (1n << 30n) * 1_000_000_000n;
  assert.equal(formatGibSeconds(String(oneGibNs + 1n), "fr"), "1,0 Gio·s");
  assert.equal(formatGibSeconds(String(oneGibNs + 1n), "en"), "1.0 GiB·s");
  assert.equal(formatGibibytes(String((1n << 30n) + 1n), "fr"), "1,0 Gio");
  assert.equal(formatGibibytes(String((1n << 30n) + 1n), "en"), "1.0 GiB");
  assert.equal(formatPerSecond("1000000001", "fr"), "1,000000001");
  assert.equal(formatPerSecond("1000000001", "en"), "1.000000001");
});

// ---------------------------------------------------------------------------
// 2. P2 AUI-5031 — Partial telemetry banner names missing categories & fallback
// ---------------------------------------------------------------------------

test("AUI-5031: OverviewView partial telemetry notice names exact missing categories, announces fallback source, and hides when complete", async (t) => {
  for (const locale of ["fr", "en"]) {
    // Case A: 1 missing category (kill_switches)
    const tel1 = parseGuardTelemetry(
      makeRawTelemetry({
        coverage: {
          verdicts: { status: "observed", truncated: false, sample_limit: 4096 },
          egress: { status: "observed", truncated: false, sample_limit: 2000 },
          egress_grants: { status: "observed", truncated: false, sample_limit: 4096 },
          kill_switches: { status: "unavailable", truncated: false },
        },
      }),
      "24h",
    );
    const ui1 = shallowOverview(
      {
        readBudgetStopped: false,
        summary: async (win) => makeSummary(win, AT, 14),
        journalTrends: async (win) => makeTrends(win, AT, 1),
        guardTelemetry: async () => tel1,
        pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
      },
      locale,
    );
    t.after(() => ui1.close());
    ui1.render();
    const nodes1 = await ui1.settle();
    const partial1 = nodes1.find((n) => n["data-testid"] === "overview-telemetry-partial");
    assert.ok(partial1, `AUI-5031 (${locale}): banner must appear when kill_switches is unavailable`);
    const txt1 = textOf(partial1);
    assert.ok(
      txt1.includes(locale === "fr" ? "arrêts d’urgence" : "emergency stops"),
      `AUI-5031 (${locale}): banner must name missing kill_switches (got: ${txt1})`,
    );
    assert.ok(
      !txt1.includes(locale === "fr" ? "zéro non mesuré" : "shown as zero"),
      `AUI-5031 (${locale}): banner must avoid ambiguous negative zero phrasing`,
    );

    // Case B: 2 missing categories (verdicts + egress) with verified journal fallback active
    const tel2 = parseGuardTelemetry(
      makeRawTelemetry({
        coverage: {
          verdicts: { status: "unavailable", truncated: false },
          egress: { status: "unavailable", truncated: false },
          kill_switches: { status: "observed", truncated: false, sample_limit: 500 },
        },
      }),
      "24h",
    );
    const ui2 = shallowOverview(
      {
        readBudgetStopped: false,
        summary: async (win) => makeSummary(win, AT, 14),
        journalTrends: async (win) => makeTrends(win, AT, 1),
        guardTelemetry: async () => tel2,
        pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
      },
      locale,
    );
    t.after(() => ui2.close());
    ui2.render();
    const nodes2 = await ui2.settle();
    const partial2 = nodes2.find((n) => n["data-testid"] === "overview-telemetry-partial");
    assert.ok(partial2, `AUI-5031 (${locale}): banner must appear when verdicts & egress are unavailable`);
    const txt2 = textOf(partial2);
    assert.ok(
      txt2.includes(locale === "fr" ? "décisions et latences de télémétrie" : "telemetry decisions and latencies"),
      `AUI-5031 (${locale}): banner must name missing verdicts (got: ${txt2})`,
    );
    assert.ok(
      txt2.includes(locale === "fr" ? "sorties réseau" : "network egress"),
      `AUI-5031 (${locale}): banner must name missing egress (got: ${txt2})`,
    );
    assert.ok(
      txt2.includes(locale === "fr" ? "journal vérifié" : "verified journal"),
      `AUI-5031 (${locale}): banner must identify active journal fallback (got: ${txt2})`,
    );

    // Case C: all categories observed -> banner MUST be hidden
    const telComplete = parseGuardTelemetry(makeRawTelemetry(), "24h");
    const ui3 = shallowOverview(
      {
        readBudgetStopped: false,
        summary: async (win) => makeSummary(win, AT, 14),
        journalTrends: async (win) => makeTrends(win, AT, 1),
        guardTelemetry: async () => telComplete,
        pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
      },
      locale,
    );
    t.after(() => ui3.close());
    ui3.render();
    const nodes3 = await ui3.settle();
    assert.equal(
      nodes3.find((n) => n["data-testid"] === "overview-telemetry-partial"),
      undefined,
      `AUI-5031 (${locale}): banner must be hidden when coverage is complete`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. P2 AUI-5161 — Overview usage card shows both CPU (vCPU·s) and memory (Gio·s / GiB·s)
// ---------------------------------------------------------------------------

test("AUI-5161: OverviewView Observed usage card displays both vCPU·s and memory Gio·s/GiB·s when populated, matching empty-state copy with or without usage link", async (t) => {
  const twoGibNs = String(2n * (1n << 30n) * 1_000_000_000n);
  for (const locale of ["fr", "en"]) {
    for (const hasUsageLink of [true, false]) {
      const ctx = makeAdminCtx({
        usage_read: hasUsageLink ? ["granted", "tenant", "available"] : ["not_granted", null, "available"],
      });

      // Empty state
      const emptySummary = makeSummary("24h", AT, 5);
      emptySummary.sections.usage = {
        status: "ready",
        coverage: "complete_registry",
        data: {
          allocations: "0",
          duration_ns: "0",
          cpu_millicore_nanoseconds: "0",
          memory_byte_nanoseconds: "0",
          method_version: 1,
          billable: false,
        },
      };
      const uiEmpty = shallowView(
        "views/OverviewView",
        "OverviewView",
        {
          api: {
            readBudgetStopped: false,
            summary: async () => emptySummary,
            journalTrends: async () => null,
            guardTelemetry: async () => null,
            pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
          },
          context: ctx,
          refreshSignal: 0,
          onboardingDismissed: true,
          onNavigate() {},
          onAccessDoubt() {},
        },
        locale,
      );
      t.after(() => uiEmpty.close());
      uiEmpty.render();
      const emptyNodes = await uiEmpty.settle();
      const emptyUsageTxt = textOf([emptyNodes.find((n) => n["data-testid"] === "overview-usage")]);
      assert.ok(
        emptyUsageTxt.includes(locale === "fr" ? "CPU et mémoire" : "CPU and memory"),
        `AUI-5161 (${locale}): empty state mentions CPU and memory`,
      );

      // Populated state
      const populatedSummary = makeSummary("24h", AT, 5);
      populatedSummary.sections.usage = {
        status: "ready",
        coverage: "complete_registry",
        data: {
          allocations: "2",
          duration_ns: "10000000000",
          cpu_millicore_nanoseconds: "2500000000000",
          memory_byte_nanoseconds: twoGibNs,
          method_version: 1,
          billable: false,
        },
      };
      const uiPop = shallowView(
        "views/OverviewView",
        "OverviewView",
        {
          api: {
            readBudgetStopped: false,
            summary: async () => populatedSummary,
            journalTrends: async () => null,
            guardTelemetry: async () => null,
            pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
          },
          context: ctx,
          refreshSignal: 0,
          onboardingDismissed: true,
          onNavigate() {},
          onAccessDoubt() {},
        },
        locale,
      );
      t.after(() => uiPop.close());
      uiPop.render();
      const popNodes = await uiPop.settle();
      const usageCard = popNodes.find((n) => n["data-testid"] === "overview-usage");
      const popUsageTxt = textOf([usageCard]);
      assert.ok(
        popUsageTxt.includes(locale === "fr" ? "2,5 vCPU·s" : "2.5 vCPU·s"),
        `AUI-5161 (${locale}, link=${hasUsageLink}): must show CPU vCPU·s (got: ${popUsageTxt})`,
      );
      assert.ok(
        popUsageTxt.includes(locale === "fr" ? "2,0 Gio·s" : "2.0 GiB·s"),
        `AUI-5161 (${locale}, link=${hasUsageLink}): must show memory Gio·s/GiB·s (got: ${popUsageTxt})`,
      );
      const hasLinkBtn = popUsageTxt.includes(
        locale === "fr" ? "Détails des quotas et allocations" : "Quotas & allocations details",
      );
      assert.equal(hasLinkBtn, hasUsageLink);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. P2 AUI-5162 — Independent egress_grants availability in OverviewView & EgressKillSwitchPanel
// ---------------------------------------------------------------------------

test("AUI-5162: egress_grants unavailable marks grants tile unmeasured without hiding other counters, while legacy and observed-zero remain intact", async (t) => {
  for (const locale of ["fr", "en"]) {
    // Case 1: egress observed, egress_grants unavailable with active_grants=0
    const telGrantsUnavailable = parseGuardTelemetry(
      makeRawTelemetry({
        egress: { blocked_count: 7, allowed_count: 11, active_grants: 0, recent_blocks: [] },
        kill_switches: { active_count: 2, total_count: 2, recent: [] },
        coverage: {
          verdicts: { status: "observed", truncated: false, sample_limit: 4096 },
          egress: { status: "observed", truncated: false, sample_limit: 2000 },
          egress_grants: { status: "unavailable", truncated: true, sample_limit: 4096 },
          kill_switches: { status: "observed", truncated: false, sample_limit: 500 },
        },
      }),
      "24h",
    );

    const panel = shallowView(
      "components/charts/EgressKillSwitchPanel",
      "EgressKillSwitchPanel",
      { telemetry: telGrantsUnavailable },
      locale,
    );
    t.after(() => panel.close());
    const pNodes = panel.render();
    const grantsValue = pNodes.find((n) => n["data-testid"] === "egress-panel-grants-value");
    const grantsUnavail = pNodes.find((n) => n["data-testid"] === "egress-panel-grants-unavailable");
    assert.equal(textOf([grantsValue]), "—", `AUI-5162 (${locale}): unavailable grants must render em-dash, never 0`);
    assert.equal(
      textOf([grantsUnavail]),
      locale === "fr" ? "Non mesuré" : "Not measured",
      `AUI-5162 (${locale}): unavailable grants must show localized Not measured label`,
    );
    assert.ok(
      textOf([pNodes.find((n) => n["data-testid"] === "egress-panel-blocked-tile")]).includes("7"),
      "blocked_count must remain displayed",
    );
    assert.ok(
      textOf([pNodes.find((n) => n["data-testid"] === "egress-panel-allowed-tile")]).includes("11"),
      "allowed_count must remain displayed",
    );
    assert.ok(
      textOf([pNodes.find((n) => n["data-testid"] === "egress-panel-killswitch-value")]).includes("2"),
      "kill_switches count must remain displayed",
    );
    assert.ok(
      pNodes.find((n) => n["data-testid"] === "egress-panel-chart-caption"),
      "chart must remain visible for observed series",
    );
    const panelNotice = pNodes.find((n) => n["data-testid"] === "egress-panel-coverage-notice");
    assert.ok(panelNotice, `AUI-5162 (${locale}): coverage notice must appear when egress_grants alone is unavailable`);

    // OverviewView: triggers overview-telemetry-partial and suppresses overview-egress-grants-truncated
    const ov = shallowOverview(
      {
        readBudgetStopped: false,
        summary: async (win) => makeSummary(win, AT, 10),
        journalTrends: async () => null,
        guardTelemetry: async () => telGrantsUnavailable,
        pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
      },
      locale,
    );
    t.after(() => ov.close());
    ov.render();
    const ovNodes = await ov.settle();
    const partial = ovNodes.find((n) => n["data-testid"] === "overview-telemetry-partial");
    assert.ok(partial, `AUI-5162 (${locale}): OverviewView must show partial notice when egress_grants is unavailable`);
    assert.ok(
      textOf(partial).includes(locale === "fr" ? "autorisations réseau temporaires" : "temporary network grants"),
      `AUI-5162 (${locale}): OverviewView partial notice must name temporary grants`,
    );
    assert.equal(
      ovNodes.find((n) => n["data-testid"] === "overview-egress-grants-truncated"),
      undefined,
      "unavailable egress_grants must not show truncation banner",
    );

    // Case 2: legacy payload without coverage.egress_grants -> follows egress (observed)
    const telLegacy = parseGuardTelemetry(
      makeRawTelemetry({
        egress: { blocked_count: 3, allowed_count: 5, active_grants: 4, recent_blocks: [] },
        coverage: {
          verdicts: { status: "observed", truncated: false, sample_limit: 4096 },
          egress: { status: "observed", truncated: false, sample_limit: 2000 },
          kill_switches: { status: "observed", truncated: false, sample_limit: 500 },
        },
      }),
      "24h",
    );
    const panelLegacy = shallowView(
      "components/charts/EgressKillSwitchPanel",
      "EgressKillSwitchPanel",
      { telemetry: telLegacy },
      locale,
    );
    t.after(() => panelLegacy.close());
    const legacyNodes = panelLegacy.render();
    assert.equal(textOf([legacyNodes.find((n) => n["data-testid"] === "egress-panel-grants-value")]), "4");
    assert.equal(legacyNodes.find((n) => n["data-testid"] === "egress-panel-grants-unavailable"), undefined);
    assert.equal(legacyNodes.find((n) => n["data-testid"] === "egress-panel-coverage-notice"), undefined);

    // Case 3: egress_grants explicitly observed with active_grants = 0 -> shows "0" without unavailable notice
    const telZeroObserved = parseGuardTelemetry(
      makeRawTelemetry({
        egress: { blocked_count: 0, allowed_count: 0, active_grants: 0, recent_blocks: [] },
      }),
      "24h",
    );
    const panelZero = shallowView(
      "components/charts/EgressKillSwitchPanel",
      "EgressKillSwitchPanel",
      { telemetry: telZeroObserved },
      locale,
    );
    t.after(() => panelZero.close());
    const zeroNodes = panelZero.render();
    assert.equal(textOf([zeroNodes.find((n) => n["data-testid"] === "egress-panel-grants-value")]), "0");
    assert.equal(zeroNodes.find((n) => n["data-testid"] === "egress-panel-grants-unavailable"), undefined);
    assert.equal(zeroNodes.find((n) => n["data-testid"] === "egress-panel-coverage-notice"), undefined);
  }
});

// ---------------------------------------------------------------------------
// 5. P2 AUI-5185 — UsageView subtitle no longer claims a selected period
// ---------------------------------------------------------------------------

test("AUI-5185: usageSub omits non-existent selected-period claim in FR and EN while preserving non-billable badge", () => {
  const fr = localization("fr");
  const en = localization("en");

  assert.equal(fr.t("usageSub"), "Réservations actives et allocations terminales disponibles dans le registre.");
  assert.ok(!/période sélectionnée/i.test(fr.t("usageSub")), "FR usageSub must not reference a selected period");
  assert.equal(fr.t("notBillable"), "Hors facturation");

  assert.equal(en.t("usageSub"), "Active reservations and recorded terminal allocations available in the registry.");
  assert.ok(!/selected period/i.test(en.t("usageSub")), "EN usageSub must not reference a selected period");
  assert.equal(en.t("notBillable"), "Non-billable");
});

// ---------------------------------------------------------------------------
// 6. P3 AUI-5029 — EgressKillSwitchPanel container-query responsive grid
// ---------------------------------------------------------------------------

test("AUI-5029: EgressKillSwitchPanel uses @container responsive 2-col to 4-col grid without truncating tile labels or inline styles", (t) => {
  const tel = parseGuardTelemetry(makeRawTelemetry(), "24h");
  const ui = shallowView(
    "components/charts/EgressKillSwitchPanel",
    "EgressKillSwitchPanel",
    { telemetry: tel },
    "fr",
  );
  t.after(() => ui.close());
  const nodes = ui.render();

  const root = nodes[0];
  assert.ok(String(root?.className ?? "").includes("@container"), "AUI-5029: root must establish @container");
  const grid = nodes.find((n) => n["data-testid"] === "egress-panel-tiles-grid");
  assert.ok(grid, "AUI-5029: tiles grid must render");
  assert.ok(
    String(grid.className).includes("grid-cols-2") && String(grid.className).includes("@[540px]:grid-cols-4"),
    `AUI-5029: expected container-query 2->4 column grid (got: ${grid.className})`,
  );
  assert.ok(
    !String(grid.className).includes("sm:grid-cols-4"),
    "AUI-5029: must not force 4 columns at 640px/1024px viewport when card is half-width",
  );
  const tileIds = [
    "egress-panel-blocked-tile",
    "egress-panel-allowed-tile",
    "egress-panel-killswitch-tile",
    "egress-panel-grants-tile",
  ];
  for (const id of tileIds) {
    const tile = nodes.find((n) => n["data-testid"] === id);
    assert.ok(tile, `tile ${id} must render`);
    assert.ok(String(tile.className).includes("justify-between"), `${id} keeps bottom value alignment`);
    assert.ok(!String(tile.className).includes("truncate"), `${id} must not clip title text`);
  }
  assert.equal(
    nodes.some((n) => n.style !== undefined),
    false,
    "CSP: zero inline style attributes allowed",
  );
});

// ---------------------------------------------------------------------------
// 7. P3 AUI-5030 — Consistent category colors between VerdictDistributionChart & ActivityLatencyChart
// ---------------------------------------------------------------------------

test("AUI-5030: VerdictDistributionChart and ActivityLatencyChart use matching amber color for review in journal mode while preserving require_approval & latency distinction", (t) => {
  // Journal mode (no latency, review present, requireApproval=0)
  const vJournal = shallowView(
    "components/charts/VerdictDistributionChart",
    "VerdictDistributionChart",
    { data: { allow: 10, deny: 2, requireApproval: 0, review: 4 } },
    "fr",
  );
  t.after(() => vJournal.close());
  const vjNodes = vJournal.render();
  const vjDots = Object.fromEntries(
    vjNodes.filter((n) => n["data-tone"]).map((n) => [n["data-tone"], String(n.className)]),
  );
  const vjCells = Object.fromEntries(
    vjNodes.filter((n) => n.tag === "Cell").map((n) => [n.key, n.fill]),
  );

  const aJournal = shallowView(
    "components/charts/ActivityLatencyChart",
    "ActivityLatencyChart",
    {
      showLatency: false,
      points: [{ label: "10:00", rangeLabel: "10:00 – 11:00 UTC", allow: 10, review: 4, deny: 2 }],
    },
    "fr",
  );
  t.after(() => aJournal.close());
  const ajNodes = aJournal.render();
  const ajDots = Object.fromEntries(
    ajNodes.filter((n) => n["data-tone"]).map((n) => [n["data-tone"], String(n.className)]),
  );
  const ajBars = Object.fromEntries(
    ajNodes.filter((n) => n.tag === "Bar").map((n) => [n.dataKey, n.fill]),
  );

  assert.equal(vjCells.review, "var(--amber-solid)", "AUI-5030: review pie slice must match amber");
  assert.equal(ajBars.review, "var(--amber-solid)", "AUI-5030: review bar must match amber");
  assert.ok(vjDots.review.includes("bg-[var(--amber-solid)]"), "AUI-5030: review legend dot in distribution must be amber");
  assert.ok(ajDots.review.includes("bg-[var(--amber-solid)]"), "AUI-5030: review legend dot in trends must be amber");
  assert.equal(vjCells.allow, ajBars.allow);
  assert.equal(vjCells.deny, ajBars.deny);

  // Telemetry mode (showLatency=true, requireApproval only)
  const vTel = shallowView(
    "components/charts/VerdictDistributionChart",
    "VerdictDistributionChart",
    { data: { allow: 10, deny: 2, requireApproval: 3 } },
    "fr",
  );
  t.after(() => vTel.close());
  const vtCells = Object.fromEntries(
    vTel.render().filter((n) => n.tag === "Cell").map((n) => [n.key, n.fill]),
  );
  assert.equal(vtCells.require_approval, "var(--amber-solid)", "require_approval stays amber");

  const aTel = shallowView(
    "components/charts/ActivityLatencyChart",
    "ActivityLatencyChart",
    {
      showLatency: true,
      points: [{ label: "10:00", rangeLabel: "10:00 – 11:00 UTC", allow: 10, review: 3, deny: 2, p50Ms: 12, p95Ms: 45 }],
    },
    "fr",
  );
  t.after(() => aTel.close());
  const atNodes = aTel.render();
  const p50Line = atNodes.find((n) => n.tag === "Line" && n.dataKey === "p50Ms");
  assert.equal(p50Line?.stroke, "var(--indigo-solid)", "p50 latency line remains indigo");

  // Coexistence case (both requireApproval > 0 and review defined): distinct amber + indigo
  const vBoth = shallowView(
    "components/charts/VerdictDistributionChart",
    "VerdictDistributionChart",
    { data: { allow: 10, deny: 2, requireApproval: 3, review: 4 } },
    "fr",
  );
  t.after(() => vBoth.close());
  const vbCells = Object.fromEntries(
    vBoth.render().filter((n) => n.tag === "Cell").map((n) => [n.key, n.fill]),
  );
  assert.equal(vbCells.require_approval, "var(--amber-solid)");
  assert.equal(vbCells.review, "var(--indigo-solid)");
});

// ---------------------------------------------------------------------------
// 8. P3 AUI-5033 — Workers KPI tile clarifies registry scope and 6 included states
// ---------------------------------------------------------------------------

test("AUI-5033: OverviewView workers KPI card distinguishes registry scope from quota, lists all 6 summed states, and keeps unknown inventory notice", async (t) => {
  for (const locale of ["fr", "en"]) {
    const s = makeSummary("24h", AT, 5);
    s.sections.workers = {
      status: "ready",
      coverage: "complete_registry",
      data: {
        by_state: {
          reserved: "0",
          preparing: "1",
          created: "0",
          start_issued: "0",
          running: "2",
          stopping: "1",
          terminal: "9",
        },
        quota_held: "3",
        runtime_inventory: "unknown",
        groups_complete: true,
        groups: [],
      },
    };
    const ui = shallowView(
      "views/OverviewView",
      "OverviewView",
      {
        api: {
          readBudgetStopped: false,
          summary: async () => s,
          journalTrends: async () => null,
          guardTelemetry: async () => null,
          pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
        },
        context: makeAdminCtx({ launch_approve: ["not_granted", null, "available"] }),
        refreshSignal: 0,
        onboardingDismissed: true,
        onNavigate() {},
        onAccessDoubt() {},
      },
      locale,
    );
    t.after(() => ui.close());
    ui.render();
    const nodes = await ui.settle();
    const workersCard = nodes.find((n) => n.key === "workers");
    assert.ok(workersCard, `AUI-5033 (${locale}): workers KpiCard must render`);
    assert.equal(
      workersCard.label,
      locale === "fr" ? "Workers du registre" : "Registry workers",
      `AUI-5033 (${locale}): title must be distinct from QuotaGaugeChart 'Workers'`,
    );
    // 1 preparing + 2 running + 1 stopping = 4 (excludes terminal=9)
    assert.equal(workersCard.value, "4");
    const sub = String(workersCard.sublabel);
    assert.ok(
      sub.includes(locale === "fr" ? "inventaire connecté inconnu" : "connected inventory unknown"),
      `AUI-5033 (${locale}): must preserve unknown inventory indication (got: ${sub})`,
    );
    assert.ok(
      sub.includes(locale === "fr" ? "Préparation" : "Preparing") &&
        sub.includes(locale === "fr" ? "Arrêt en cours" : "Stopping") &&
        sub.includes(locale === "fr" ? "distinct des réservations de quota" : "distinct from quota reservations"),
      `AUI-5033 (${locale}): must list included states and distinguish quota reservations (got: ${sub})`,
    );
  }
});

// ---------------------------------------------------------------------------
// 9. P3 AUI-5035 — Freshness & limits render before OnboardingGuide + mobile collapsible guide
// ---------------------------------------------------------------------------

test("AUI-5035: OverviewView places freshness strip & partial notices before OnboardingGuide, and OnboardingGuide collapses on mobile with interactive toggle", async (t) => {
  const zeroTel = parseGuardTelemetry(
    makeRawTelemetry({
      verdicts: { allow: 0, deny: 0, require_approval: 0 },
      latency_ms: { samples: 0, p50: null, p95: null },
      buckets: [],
      coverage: {
        verdicts: { status: "observed", truncated: false, sample_limit: 4096 },
        egress: { status: "observed", truncated: false, sample_limit: 2000 },
        egress_grants: { status: "observed", truncated: false, sample_limit: 4096 },
        kill_switches: { status: "unavailable", truncated: false },
      },
    }),
    "24h",
  );
  const ui = shallowView(
    "views/OverviewView",
    "OverviewView",
    {
      api: {
        readBudgetStopped: false,
        summary: async (win) => makeSummary(win, AT, 0),
        journalTrends: async () => null,
        guardTelemetry: async () => zeroTel,
        pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
        egressPolicies: async () => ({ items: [] }),
      },
      context: makeAdminCtx(),
      refreshSignal: 0,
      onboardingDismissed: false,
      onDismissOnboarding() {},
      onOpenHealth() {},
      onOpenSimulator() {},
      onOpenEgressWizard() {},
      onNavigate() {},
      onAccessDoubt() {},
    },
    "fr",
  );
  t.after(() => ui.close());
  ui.render();
  const nodes = await ui.settle();

  const freshnessIdx = nodes.findIndex((n) => n["data-testid"] === "overview-freshness-strip");
  const partialIdx = nodes.findIndex((n) => n["data-testid"] === "overview-telemetry-partial");
  const onboardingIdx = nodes.findIndex((n) => typeof n.onDismiss === "function" && "versionsMatched" in n);
  const kpiIdx = nodes.findIndex((n) => n["data-testid"] === "overview-kpi-grid");

  assert.ok(freshnessIdx >= 0, "freshness strip must render");
  assert.ok(partialIdx >= 0, "partial telemetry notice must render");
  assert.ok(onboardingIdx >= 0, "OnboardingGuide must render on zero-verdict overview");
  assert.ok(kpiIdx >= 0, "KPI grid must render");
  assert.ok(
    freshnessIdx < partialIdx && partialIdx < onboardingIdx && onboardingIdx < kpiIdx,
    `AUI-5035: expected freshness (${freshnessIdx}) < partial (${partialIdx}) < onboarding (${onboardingIdx}) < kpi (${kpiIdx})`,
  );

  // OnboardingGuide mobile collapse & expand behavior in both FR and EN
  for (const locale of ["fr", "en"]) {
    const g = shallowView(
      "components/OnboardingGuide",
      "OnboardingGuide",
      {
        versionsMatched: true,
        egressPolicyStatus: "none",
        canManageEgress: true,
        hasSimulatedAction: false,
        onOpenHealth() {},
        onOpenEgressWizard() {},
        onOpenSimulator() {},
        onOpenSessions() {},
        onDismiss() {},
      },
      locale,
    );
    t.after(() => g.close());
    let gNodes = g.render();
    const toggle = gNodes.find((n) => n["data-testid"] === "onboarding-mobile-toggle");
    const grid = gNodes.find((n) => n["data-testid"] === "onboarding-steps-grid");
    const progress = gNodes.find((n) => n["data-testid"] === "onboarding-mobile-progress");
    assert.ok(toggle && grid && progress, `AUI-5035 (${locale}): mobile toggle, grid, and progress badge must render`);
    assert.equal(toggle["aria-expanded"], false, "starts collapsed on mobile");
    assert.ok(String(grid.className).includes("hidden md:grid"), "hidden on mobile until expanded, visible on desktop");
    assert.equal(textOf([progress]), "1/3");

    // Expand on mobile
    toggle.onClick();
    gNodes = g.render();
    const expandedToggle = gNodes.find((n) => n["data-testid"] === "onboarding-mobile-toggle");
    const expandedGrid = gNodes.find((n) => n["data-testid"] === "onboarding-steps-grid");
    assert.equal(expandedToggle["aria-expanded"], true);
    assert.ok(
      String(expandedGrid.className).includes("grid grid-cols-1") && !String(expandedGrid.className).includes("hidden"),
      "expanding reveals all 3 steps on mobile",
    );
    assert.ok(gNodes.find((n) => n["data-testid"] === "onboarding-dismiss"), "dismiss CTA remains accessible");
  }
});

// ---------------------------------------------------------------------------
// 10. P3 AUI-5163 — Latency threshold formatting near 250 ms boundary
// ---------------------------------------------------------------------------

test("AUI-5163: formatLatencyThresholdValue and OverviewView latency card keep value, inclusive threshold copy, and tone consistent around 250 ms", async (t) => {
  // Unit checks for boundary cases in FR & EN
  assert.equal(formatLatencyThresholdValue(249.96, "fr"), "249,96 ms");
  assert.equal(formatLatencyThresholdValue(249.96, "en"), "249.96 ms");
  assert.equal(formatLatencyThresholdValue(250, "fr"), "250,0 ms");
  assert.equal(formatLatencyThresholdValue(250, "en"), "250.0 ms");
  assert.equal(formatLatencyThresholdValue(250.04, "fr"), "250,04 ms");
  assert.equal(formatLatencyThresholdValue(250.04, "en"), "250.04 ms");
  assert.equal(formatLatencyThresholdValue(250.004, "fr"), "250,004 ms");
  assert.equal(formatLatencyThresholdValue(249.996, "en"), "249.996 ms");
  assert.equal(formatLatencyThresholdValue(250.0001, "fr"), "> 250,0 ms");
  assert.equal(formatLatencyThresholdValue(250.0001, "en"), "> 250.0 ms");
  assert.equal(formatLatencyThresholdValue(249.9999, "fr"), "< 250,0 ms");
  assert.equal(formatLatencyThresholdValue(249.9999, "en"), "< 250.0 ms");
  assert.equal(formatLatencyThresholdValue(1219.5, "en"), "1,219.5 ms");

  // OverviewView integration for 249.96, 250, and 250.04 in FR and EN
  const cases = [
    {
      p95: 249.96,
      tone: "emerald",
      valFr: "249,96 ms",
      valEn: "249.96 ms",
      subFr: "Sous le seuil de 250 ms (≤ 250 ms)",
      subEn: "Within 250 ms threshold (≤ 250 ms)",
    },
    {
      p95: 250,
      tone: "emerald",
      valFr: "250,0 ms",
      valEn: "250.0 ms",
      subFr: "Au seuil de 250 ms (≤ 250 ms)",
      subEn: "At 250 ms threshold (≤ 250 ms)",
    },
    {
      p95: 250.04,
      tone: "amber",
      valFr: "250,04 ms",
      valEn: "250.04 ms",
      subFr: "Au-dessus du seuil de 250 ms",
      subEn: "Above 250 ms threshold",
    },
  ];

  for (const locale of ["fr", "en"]) {
    for (const c of cases) {
      const tel = parseGuardTelemetry(
        makeRawTelemetry({ latency_ms: { samples: 10, p50: 80, p95: c.p95 } }),
        "24h",
      );
      const ui = shallowOverview(
        {
          readBudgetStopped: false,
          summary: async (win) => makeSummary(win, AT, 10),
          journalTrends: async () => null,
          guardTelemetry: async () => tel,
          pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
        },
        locale,
      );
      t.after(() => ui.close());
      ui.render();
      const nodes = await ui.settle();
      const card = nodes.find((n) => n.key === "latency");
      assert.ok(card, `AUI-5163 (${locale}, p95=${c.p95}): latency card must render`);
      assert.equal(card.value, locale === "fr" ? c.valFr : c.valEn);
      assert.equal(card.tone, c.tone);
      assert.ok(
        String(card.sublabel).includes(locale === "fr" ? c.subFr : c.subEn),
        `AUI-5163 (${locale}, p95=${c.p95}): got sublabel "${card.sublabel}"`,
      );
    }
  }
});
