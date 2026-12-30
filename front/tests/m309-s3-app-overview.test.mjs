import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadI18nMessages } from "./i18n-test-helper.mjs";
import {
  isTelemetrySectionObserved,
  parseGuardTelemetry,
} from "../src/guard-telemetry-model.ts";
import { overviewVerdicts } from "../src/overview-verdicts.ts";
import {
  isLoopbackHostname,
  parseRelativeUrl,
  parseRoute,
  readStoredLocale,
} from "../src/router.ts";
import { defaultViewForContext, navDestinations } from "../src/nav-model.ts";
import { HumanApiError } from "../src/human-api.ts";
import {
  catalogue,
  context,
  secondUuid,
  uuid,
} from "./human-fixtures.mjs";
import {
  makeSummary,
  makeTrends,
  renderView,
  shallowOverview,
  shallowView,
  textOf,
  trendsCtx,
} from "./r2-view-harness.mjs";

const AT = "2026-12-27T12:00:00.000Z";

function makeRawTelemetry(overrides = {}) {
  return {
    version: 1,
    window: "24h",
    evaluated_at: AT,
    read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: AT },
    verdicts: { allow: 0, deny: 0, require_approval: 0 },
    latency_ms: { samples: 0, p50: null, p95: null },
    buckets: [],
    kill_switches: { active_count: 0, total_count: 0, recent: [] },
    egress: { blocked_count: 0, allowed_count: 0, active_grants: 0, recent_blocks: [] },
    ...overrides,
  };
}

function makeRichSummary(win, at, sectionOverrides = {}) {
  const none = { status: "not_granted" };
  const from = new Date(
    Date.parse(at) - ({ "24h": 1, "7d": 7, "30d": 30 }[win] ?? 1) * 86400000,
  ).toISOString();
  return {
    ...makeSummary(win, at, 14),
    period: { window: win, from, to: at },
    sections: {
      resources: none,
      decisions: {
        status: "ready",
        coverage: "verified_journal",
        data: {
          by_outcome: { allow: "8", deny: "3", review: "3" },
          complete: true,
          oldest_counted_at: null,
        },
      },
      workers: none,
      brokers: none,
      quota: none,
      usage: none,
      attention: none,
      memberships: none,
      ...sectionOverrides,
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// 1. Pure TS model tests (coverage ratchet >= 95% on modified .ts modules)
// ---------------------------------------------------------------------------

test("AUI-1689/1690/1691: guard-telemetry-model parses coverage sections and rejects malformed coverage fail-closed", () => {
  const observed = parseGuardTelemetry(
    makeRawTelemetry({
      verdicts: { allow: 4000, deny: 96, require_approval: 0 },
      egress: { blocked_count: 1500, allowed_count: 500, active_grants: 2, recent_blocks: [] },
      coverage: {
        verdicts: { status: "observed", truncated: true, sample_limit: 4096 },
        egress: { status: "observed", truncated: true, sample_limit: 2000 },
        kill_switches: { status: "observed", truncated: false, sample_limit: 500 },
      },
    }),
    "24h",
  );
  assert.equal(observed.coverage?.verdicts.status, "observed");
  assert.equal(observed.coverage?.verdicts.truncated, true);
  assert.equal(observed.coverage?.verdicts.sample_limit, 4096);
  assert.equal(observed.coverage?.egress.truncated, true);
  assert.equal(observed.coverage?.egress.sample_limit, 2000);
  assert.equal(observed.coverage?.kill_switches.truncated, false);
  assert.equal(isTelemetrySectionObserved(observed, "verdicts"), true);
  assert.equal(isTelemetrySectionObserved(observed, "egress"), true);
  assert.equal(isTelemetrySectionObserved(observed, "kill_switches"), true);

  // Supports both omitted sample_limit (Rust skip_serializing_if) and explicit null
  const unavailable = parseGuardTelemetry(
    makeRawTelemetry({
      coverage: {
        verdicts: { status: "unavailable", truncated: false },
        egress: { status: "unavailable", truncated: false, sample_limit: null },
        kill_switches: { status: "unavailable", truncated: false },
      },
    }),
    "24h",
  );
  assert.equal(unavailable.coverage?.verdicts.sample_limit, undefined);
  assert.equal(unavailable.coverage?.egress.sample_limit, undefined);
  assert.equal(isTelemetrySectionObserved(unavailable, "verdicts"), false);
  assert.equal(isTelemetrySectionObserved(unavailable, "egress"), false);
  assert.equal(isTelemetrySectionObserved(unavailable, "kill_switches"), false);
  assert.equal(isTelemetrySectionObserved(null, "verdicts"), false);

  const withoutCoverage = parseGuardTelemetry(makeRawTelemetry(), "24h");
  assert.equal(withoutCoverage.coverage, undefined);
  assert.equal(isTelemetrySectionObserved(withoutCoverage, "verdicts"), true);

  // Fail-closed validation of coverage fields
  assert.throws(() => parseGuardTelemetry(makeRawTelemetry({ coverage: "bad" }), "24h"));
  assert.throws(() =>
    parseGuardTelemetry(
      makeRawTelemetry({
        coverage: {
          verdicts: { status: "partial", truncated: false },
          egress: { status: "observed", truncated: false },
          kill_switches: { status: "observed", truncated: false },
        },
      }),
      "24h",
    ),
  );
  assert.throws(() =>
    parseGuardTelemetry(
      makeRawTelemetry({
        coverage: {
          verdicts: { status: "observed", truncated: "yes" },
          egress: { status: "observed", truncated: false },
          kill_switches: { status: "observed", truncated: false },
        },
      }),
      "24h",
    ),
  );
  assert.throws(() =>
    parseGuardTelemetry(
      makeRawTelemetry({
        coverage: {
          verdicts: { status: "observed", truncated: false, sample_limit: 0 },
          egress: { status: "observed", truncated: false },
          kill_switches: { status: "observed", truncated: false },
        },
      }),
      "24h",
    ),
  );
  assert.throws(() =>
    parseGuardTelemetry(
      makeRawTelemetry({
        coverage: {
          verdicts: { status: "observed", truncated: false, extra: 1 },
          egress: { status: "observed", truncated: false },
          kill_switches: { status: "observed", truncated: false },
        },
      }),
      "24h",
    ),
  );
  assert.throws(() =>
    parseGuardTelemetry(
      makeRawTelemetry({
        coverage: {
          verdicts: { status: "observed", truncated: false },
          egress: { status: "observed", truncated: false },
          kill_switches: { status: "observed", truncated: false },
          extra: {},
        },
      }),
      "24h",
    ),
  );
});

test("AUI-1689/1690: overviewVerdicts never substitutes unavailable telemetry zeros for verified journal decisions", () => {
  const summaryWith14 = makeSummary("24h", AT, 14);
  const unavailableTelemetry = parseGuardTelemetry(
    makeRawTelemetry({
      verdicts: { allow: 0, deny: 0, require_approval: 0 },
      coverage: {
        verdicts: { status: "unavailable", truncated: false },
        egress: { status: "observed", truncated: false, sample_limit: 2000 },
        kill_switches: { status: "unavailable", truncated: false },
      },
    }),
    "24h",
  );
  // Personal SQLite: unavailable telemetry verdicts MUST fall back to verified journal (14), never 0
  assert.deepEqual(overviewVerdicts("24h", summaryWith14, unavailableTelemetry), {
    allow: 14,
    deny: 0,
    requireApproval: 0,
    review: 0,
  });

  // MySQL: unavailable telemetry AND unavailable summary decisions MUST return null, never 0
  const mysqlSummary = makeRichSummary("24h", AT, {
    decisions: { status: "unavailable", code: "read_profile_unavailable" },
  });
  assert.equal(overviewVerdicts("24h", mysqlSummary, unavailableTelemetry), null);
  assert.equal(overviewVerdicts("24h", null, unavailableTelemetry), null);

  // Observed zero remains an observed zero when coverage.verdicts.status === "observed"
  const observedZero = parseGuardTelemetry(
    makeRawTelemetry({
      verdicts: { allow: 0, deny: 0, require_approval: 0 },
      coverage: {
        verdicts: { status: "observed", truncated: false, sample_limit: 4096 },
        egress: { status: "observed", truncated: false, sample_limit: 2000 },
        kill_switches: { status: "observed", truncated: false, sample_limit: 500 },
      },
    }),
    "24h",
  );
  assert.deepEqual(overviewVerdicts("24h", summaryWith14, observedZero), {
    allow: 0,
    deny: 0,
    requireApproval: 0,
  });
});

test("AUI-1662/1663: router preserves legacy hash lang, prioritizes query lang, guards loopback, and splits relative URLs cleanly", () => {
  const fromHash = parseRoute("/", "", "#view=egress&lang=en");
  assert.equal(fromHash.view, "egress");
  assert.equal(fromHash.query.lang, "en");

  const queryBeatsHash = parseRoute("/", "?lang=fr", "#view=egress&lang=en");
  assert.equal(queryBeatsHash.view, "egress");
  assert.equal(queryBeatsHash.query.lang, "fr");

  const pathWithHashLang = parseRoute("/journal", "", "#lang=en");
  assert.equal(pathWithHashLang.view, "journal");
  assert.equal(pathWithHashLang.query.lang, "en");

  const invalidHashLang = parseRoute("/journal", "", "#lang=de");
  assert.equal(invalidHashLang.query.lang, undefined);

  const emptyHash = parseRoute("/journal", "", "#");
  assert.equal(emptyHash.query.lang, undefined);

  // readStoredLocale reads legacy hash lang when search & storage are absent
  assert.equal(readStoredLocale("fr", { search: "", hash: "#view=egress&lang=en" }), "en");
  assert.equal(readStoredLocale("fr", { search: "?lang=fr", hash: "#view=egress&lang=en" }), "fr");
  assert.equal(readStoredLocale("fr", { search: "", hash: "#view=egress&lang=fr" }), "fr");
  assert.equal(readStoredLocale("fr", { search: "", hash: "" }), "fr");
  assert.equal(isLoopbackHostname(undefined), false);
  assert.equal(isLoopbackHostname("127.0.0.1"), true);

  // parseRelativeUrl splits pathname, search, and hash cleanly into { route, search }
  const r1 = parseRelativeUrl("/egress?tab=grants#top");
  assert.equal(r1.route.view, "egress");
  assert.equal(r1.route.pathname, "/egress");
  assert.equal(r1.search, "?tab=grants");
  const r2 = parseRelativeUrl("/journal?period=7d");
  assert.equal(r2.route.view, "journal");
  assert.equal(r2.search, "?period=7d");
  const r3 = parseRelativeUrl("/overview#lang=en");
  assert.equal(r3.route.view, "overview");
  assert.equal(r3.route.query.lang, "en");
  assert.equal(r3.search, "?lang=en");
  const r4 = parseRelativeUrl("/workspaces");
  assert.equal(r4.route.view, "workspaces");
  assert.equal(r4.search, "");
  const r5 = parseRelativeUrl("?lang=en");
  assert.equal(r5.route.query.lang, "en");
  assert.equal(r5.search, "?lang=en");
  const r6 = parseRelativeUrl("#view=journal&lang=en");
  assert.equal(r6.route.view, "journal");
  assert.equal(r6.route.query.lang, "en");
});

// ---------------------------------------------------------------------------
// 2. P1 AUI-1520 / AUI-1521 + P2 AUI-1522 / 1523 / 1525 / 1526 (Simulator)
// ---------------------------------------------------------------------------

test("AUI-1520/1521/1522/1523/1525/1526: PolicySimulatorWorkspace binds verdicts to immutable form versions, clears secrets, avoids target in URL, announces status, and renders validation details", async (t) => {
  const replacedUrls = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    ...(prevWindow ?? {}),
    history: {
      replaceState: (_s, _t, url) => replacedUrls.push(String(url)),
    },
    location: {
      protocol: "https:",
      hostname: "ai-guard.dev.k8s.home.arpa",
      pathname: "/simulator",
      search: "?target=leak.example&action=network_connect",
      hash: "",
    },
    addEventListener() {},
    removeEventListener() {},
  };
  t.after(() => {
    globalThis.window = prevWindow;
  });

  const simA = deferred();
  const explainA = deferred();
  const explainCalls = [];

  const apiA = {
    simulatePolicy: async (req) => {
      if (req.target === "api.alpha.example:443") return simA.promise;
      if (req.target === "SECRET_TOKEN_VALUE") {
        throw new HumanApiError(400, "secret_rejected", "Secret rejected", "retry");
      }
      return {
        verdict: "deny",
        reason_code: "egress_denied",
        summary_fr: `Connexion bloquée vers ${req.target}`,
        summary_en: `Connection blocked to ${req.target}`,
        checks: [
          {
            layer: "egress",
            outcome: "deny",
            message_fr: "Hôte absent de la politique",
            message_en: "Host not in policy",
          },
        ],
      };
    },
    explainPolicy: async (req) => {
      explainCalls.push(req);
      if (req.target === "api.beta.example:443") return explainA.promise;
      return {
        source: "deterministic",
        provider_label: null,
        explanation_fr: "L’hôte n’est pas autorisé par la politique réseau.",
        explanation_en: "Host is not allowed by the egress policy.",
        root_causes: [
          {
            code: "egress_not_allowed",
            message_fr: "Hôte non déclaré",
            message_en: "Host not declared",
          },
        ],
        server_validation: {
          valid: false,
          errors: [
            {
              code: "port_out_of_range",
              field: "port",
              message_fr: "Port hors plage autorisée",
              message_en: "Port out of allowed range",
              suggested_fix: "443",
            },
          ],
          warnings: [
            {
              code: "expiring_grant_recommended",
              field: "ttl",
              message_fr: "Privilégier une autorisation temporaire",
              message_en: "Prefer a temporary grant",
              suggested_fix: "1h",
            },
          ],
        },
        proposed_destinations: [],
      };
    },
    egressPolicies: async () => ({ items: [] }),
  };

  let simulatedCallbacks = 0;
  const ws = shallowView(
    "components/ActionSimulatorModal",
    "PolicySimulatorWorkspace",
    {
      api: apiA,
      context: trendsCtx,
      canManageEgress: true,
      standalone: true,
      syncUrl: true,
      onSimulated: () => { simulatedCallbacks += 1; },
    },
    "fr",
  );
  t.after(() => ws.close());

  let nodes = ws.render();
  // AUI-1523: target from URL MUST NOT be hydrated into the input, and replaceState MUST delete `target`
  const targetInput = nodes.find((n) => n["data-testid"] === "simulator-target-input");
  assert.ok(targetInput, "target input must render");
  assert.notEqual(targetInput.value, "leak.example", "AUI-1523: must never hydrate target from URL");
  assert.ok(
    replacedUrls.every((u) => !u.includes("target=")),
    `AUI-1523: URL sync must never serialize target (got ${JSON.stringify(replacedUrls)})`,
  );

  // AUI-1521: Start simulation for target A, then edit target to B BEFORE A resolves -> A's verdict MUST be discarded!
  targetInput.onChange({ target: { value: "api.alpha.example:443" } });
  nodes = ws.render();
  const simBtn = nodes.find((n) => n["data-testid"] === "simulator-run-btn");
  assert.ok(simBtn, "standalone simulator-run-btn must render");
  const pRun = simBtn.onClick();
  nodes = ws.render();
  // Edit target while A is still in-flight
  nodes.find((n) => n["data-testid"] === "simulator-target-input").onChange({
    target: { value: "api.beta.example:443" },
  });
  nodes = ws.render();
  simA.resolve({
    verdict: "allow",
    reason_code: "allowed",
    summary_fr: "Stale allow for alpha",
    summary_en: "Stale allow for alpha",
    checks: [],
  });
  await pRun;
  nodes = await ws.settle();
  assert.equal(
    nodes.some((n) => n["data-testid"] === "simulator-result-summary"),
    false,
    "AUI-1521: stale simulation response for target A must be discarded after editing target to B",
  );
  assert.equal(simulatedCallbacks, 0, "stale simulation must not fire onSimulated");

  // Run simulation for target B -> verdict appears + live status announces once (AUI-1525)
  await nodes.find((n) => n["data-testid"] === "simulator-run-btn").onClick();
  nodes = await ws.settle();
  const resultSummary = nodes.find((n) => n["data-testid"] === "simulator-result-summary");
  assert.ok(resultSummary, "verdict summary must render for current form version");
  assert.equal(simulatedCallbacks, 1, "completed simulation fires onSimulated");
  const liveStatus = nodes.find((n) => n["data-testid"] === "simulator-live-status");
  assert.ok(liveStatus && textOf(liveStatus).includes("Simulation terminée"), "AUI-1525: polite live status announces verdict");

  // AUI-1521: Changing isolation mode AFTER verdict MUST invalidate the verdict immediately!
  const isoSelect = nodes.find((n) => n.dataTestId === "simulator-isolation-select");
  assert.ok(isoSelect, "isolation select must render");
  isoSelect.onValueChange("standard");
  nodes = ws.render();
  assert.equal(
    nodes.some((n) => n["data-testid"] === "simulator-result-summary"),
    false,
    "AUI-1521: changing isolation mode must immediately invalidate existing verdict",
  );

  // AUI-1526: Run simulation on target C, then explainPolicy -> server_validation errors & warnings MUST render!
  nodes.find((n) => n["data-testid"] === "simulator-target-input").onChange({
    target: { value: "api.gamma.example:443" },
  });
  nodes = ws.render();
  await nodes.find((n) => n["data-testid"] === "simulator-run-btn").onClick();
  nodes = await ws.settle();
  const explainBtn = nodes.find((n) => n["data-testid"] === "simulator-ai-explain-btn");
  assert.ok(explainBtn, "AI explain button must render on deny verdict");
  await explainBtn.onClick();
  nodes = await ws.settle();
  const valErrors = nodes.find((n) => n["data-testid"] === "simulator-validation-errors");
  const valWarnings = nodes.find((n) => n["data-testid"] === "simulator-validation-warnings");
  assert.ok(valErrors && textOf(valErrors).includes("Port hors plage autorisée"), "AUI-1526: localized validation errors must render");
  assert.ok(valWarnings && textOf(valWarnings).includes("Privilégier une autorisation temporaire"), "AUI-1526: localized validation warnings must render");
  assert.equal(explainCalls.at(-1)?.target, "api.gamma.example:443");

  // AUI-1521: Late explainPolicy response discarded if target changes mid-flight
  nodes.find((n) => n["data-testid"] === "simulator-target-input").onChange({
    target: { value: "api.beta.example:443" },
  });
  nodes = ws.render();
  await nodes.find((n) => n["data-testid"] === "simulator-run-btn").onClick();
  nodes = await ws.settle();
  const pExplain = nodes.find((n) => n["data-testid"] === "simulator-ai-explain-btn").onClick();
  nodes = ws.render();
  nodes.find((n) => n["data-testid"] === "simulator-target-input").onChange({
    target: { value: "api.delta.example:443" },
  });
  nodes = ws.render();
  explainA.resolve({
    source: "deterministic",
    provider_label: null,
    explanation_fr: "Stale explanation",
    explanation_en: "Stale explanation",
    root_causes: [],
    server_validation: { valid: true, errors: [], warnings: [] },
    proposed_destinations: [],
  });
  await pExplain;
  nodes = await ws.settle();
  assert.equal(
    nodes.some((n) => n["data-testid"] === "simulator-ai-result"),
    false,
    "AUI-1521: late explainPolicy response must be discarded after form edit",
  );

  // AUI-1522: secret_rejected MUST actually clear target to "" and display accurate error!
  nodes.find((n) => n["data-testid"] === "simulator-target-input").onChange({
    target: { value: "SECRET_TOKEN_VALUE" },
  });
  nodes = ws.render();
  await nodes.find((n) => n["data-testid"] === "simulator-run-btn").onClick();
  nodes = await ws.settle();
  assert.equal(
    nodes.find((n) => n["data-testid"] === "simulator-target-input").value,
    "",
    "AUI-1522: secret_rejected must clear target input value",
  );
  const simError = nodes.find((n) => n["data-testid"] === "simulator-error");
  assert.ok(simError && textOf(simError).includes("retirée"), "AUI-1522: error message matches actual field clearing");
});

// ---------------------------------------------------------------------------
// 3. P1 AUI-1689 / 1690 / 1691 / 1694 + P2 AUI-1692..1699 / 1723 / 3013 (OverviewView)
// ---------------------------------------------------------------------------

test("AUI-1689/1690: OverviewView distinguishes unavailable telemetry from observed zero on personal & MySQL paths", async (t) => {
  const unavailableTelemetry = parseGuardTelemetry(
    makeRawTelemetry({
      verdicts: { allow: 0, deny: 0, require_approval: 0 },
      egress: { blocked_count: 0, allowed_count: 0, active_grants: 0, recent_blocks: [] },
      kill_switches: { active_count: 0, total_count: 0, recent: [] },
      coverage: {
        verdicts: { status: "unavailable", truncated: false },
        egress: { status: "unavailable", truncated: false },
        kill_switches: { status: "unavailable", truncated: false },
      },
    }),
    "24h",
  );
  const api = {
    readBudgetStopped: false,
    summary: async (win) => makeRichSummary(win, AT),
    journalTrends: async (win) => makeTrends(win, AT, 1),
    guardTelemetry: async () => unavailableTelemetry,
    pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
  };
  const ui = shallowOverview(api, "fr");
  t.after(() => ui.close());
  ui.render();
  const nodes = await ui.settle();

  // Journal decisions = 8 + 3 + 3 = 14 (NOT 0 from unavailable telemetry!)
  const decisionsCard = nodes.find((n) => n.key === "decisions");
  assert.equal(decisionsCard?.value, "14", "AUI-1689: must use verified journal total (14), never unavailable telemetry zero");
  // Egress KPI card must show unavailable (never "0")
  const egressCard = nodes.find((n) => n.key === "egress");
  assert.notEqual(egressCard?.value, "0", "AUI-1690: unavailable egress telemetry must not display 0");
  // Partial telemetry notice must be rendered
  assert.ok(
    nodes.some((n) => n["data-testid"] === "overview-telemetry-partial"),
    "AUI-1689/1690: partial telemetry notice must inform the user",
  );
});

test("AUI-1691/1692/3013: OverviewView displays truncation caps (4096/2000), effective 7d egress window on 30d, and reconciles all decision categories", async (t) => {
  const truncatedTelemetry = parseGuardTelemetry(
    makeRawTelemetry({
      window: "7d",
      verdicts: { allow: 4000, deny: 50, require_approval: 46 },
      egress: { blocked_count: 1800, allowed_count: 200, active_grants: 3, recent_blocks: [] },
      coverage: {
        verdicts: { status: "observed", truncated: true, sample_limit: 4096 },
        egress: { status: "observed", truncated: true, sample_limit: 2000 },
        kill_switches: { status: "observed", truncated: false, sample_limit: 500 },
      },
    }),
    "7d",
  );
  const summary30d = makeRichSummary("30d", AT, {
    decisions: {
      status: "ready",
      coverage: "verified_journal",
      data: {
        by_outcome: { allow: "5", deny: "2", review: "4" },
        complete: true,
        oldest_counted_at: null,
      },
    },
  });
  const api = {
    readBudgetStopped: false,
    summary: async (win) => (win === "30d" ? summary30d : makeRichSummary(win, AT)),
    journalTrends: async (win) => makeTrends(win, AT, 1),
    guardTelemetry: async (win) => ({ ...truncatedTelemetry, window: win }),
    pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
  };
  const ui = shallowOverview(api, "fr");
  t.after(() => ui.close());
  ui.render();
  let nodes = await ui.settle();

  // On 24h (matching telemetry): truncated verdicts (4096) & egress (2000) banners + "+" count suffix
  assert.ok(nodes.some((n) => n["data-testid"] === "overview-verdicts-truncated"), "AUI-1691: verdicts truncation warning");
  assert.ok(nodes.some((n) => n["data-testid"] === "overview-egress-truncated"), "AUI-1691: egress truncation warning");
  const decisions24h = nodes.find((n) => n.key === "decisions");
  assert.ok(String(decisions24h?.value).includes("+"), "AUI-1691: truncated decisions value must show + bound");
  // AUI-3013: Decisions KPI sublabel must list requireApproval (46) alongside allow (4 000) and deny (50)
  assert.ok(
    String(decisions24h?.sublabel).includes("46"),
    `AUI-3013: decisions sublabel must reconcile requireApproval (got: ${decisions24h?.sublabel})`,
  );

  // Switch to 30d -> AUI-1692: egress card & panel must explicitly state effective 7j/7d window!
  nodes.find((n) => n["data-testid"] === "overview-period-30d").onClick();
  ui.render();
  nodes = await ui.settle();
  const egressCard30d = nodes.find((n) => n.key === "egress");
  assert.ok(
    String(egressCard30d?.sublabel).includes("7j") || String(egressCard30d?.sublabel).includes("7"),
    `AUI-1692: 30d period must label effective 7d egress window (got: ${egressCard30d?.sublabel})`,
  );
  // AUI-3013 & AUI-1691: 30d journal summary is complete (5 + 4 + 2 = 11, NO '+' suffix!) and reconciles review (4)
  const decisions30d = nodes.find((n) => n.key === "decisions");
  assert.equal(decisions30d?.value, "11", "complete 30d journal count must not inherit 7d telemetry '+' truncation");
  assert.ok(
    String(decisions30d?.sublabel).includes("4"),
    `AUI-3013: journal summary sublabel must include review count (got: ${decisions30d?.sublabel})`,
  );
});

test("AUI-1694/1695/1696/1697/1698: OverviewView handles malformed approvals, gates Journal CTA, keeps mobile inventory warning, renders attention has_more, and reports unavailable sections", async (t) => {
  const ctxNoJournal = {
    ...context("e".repeat(64), "administration"),
    operations: catalogue({
      summary_read: ["granted", "own_and_shared", "available"],
      journal_trends_read: ["granted", "own_and_shared", "available"],
      events_read_metadata: ["not_granted", null, "available"],
      launch_approve: ["granted", "own_and_shared", "available"],
    }),
  };
  const summaryWithPartial = makeRichSummary("24h", AT, {
    workers: {
      status: "ready",
      coverage: "registry_state_only",
      data: {
        by_state: { reserved: "1", running: "2", failed: "0", terminated: "0" },
        quota_held: "1",
        runtime_inventory: "unknown",
        groups_complete: true,
        groups: [],
      },
    },
    quota: { status: "unavailable", code: "capacity_exceeded" },
    attention: {
      status: "ready",
      coverage: "complete",
      data: {
        by_kind: { worker_failed: "60" },
        has_more: true,
        items: [
          {
            kind: "worker_failed",
            subject_kind: "worker",
            subject_id: uuid,
            state: "failed",
            reason: "exit_137",
            occurred_at: AT,
          },
        ],
      },
    },
  });

  const api = {
    readBudgetStopped: false,
    summary: async () => summaryWithPartial,
    journalTrends: async (win) => makeTrends(win, AT, 1),
    guardTelemetry: async (win) => parseGuardTelemetry(makeRawTelemetry({ window: win }), win),
    pendingApprovals: async () => ({ items: [], malformed_count: 3 }),
  };

  let reportedState = null;
  const ui = shallowView(
    "views/OverviewView",
    "OverviewView",
    {
      api,
      context: ctxNoJournal,
      refreshSignal: 0,
      onboardingDismissed: true,
      onNavigate() {},
      onAccessDoubt() {},
      onPendingApprovalsState(state) {
        reportedState = state;
      },
    },
    "fr",
  );
  t.after(() => ui.close());
  ui.render();
  const nodes = await ui.settle();

  // AUI-1694: Approvals card with items=[] and malformed_count=3 MUST be amber partial, NEVER emerald/noApprovalsTitle!
  const approvalsCard = nodes.find((n) => n.key === "approvals");
  assert.equal(approvalsCard?.tone, "amber", "AUI-1694: malformed approvals must use amber warning tone");
  assert.ok(
    String(approvalsCard?.sublabel).includes("3"),
    `AUI-1694: approvals sublabel must disclose malformed count 3 (got: ${approvalsCard?.sublabel})`,
  );
  assert.notEqual(approvalsCard?.sublabel, ui.t("noApprovalsTitle"), "AUI-1694: must never show empty-queue message");
  assert.deepEqual(reportedState, { count: 0, malformedCount: 3 });

  // AUI-1695: Without events_read_metadata, no Journal button/link is offered
  const journalBtns = nodes.filter(
    (n) => n.tag === "button" && textOf(n).includes(ui.t("viewJournal")),
  );
  assert.equal(journalBtns.length, 0, "AUI-1695: Journal CTA must be omitted without events_read_metadata");

  // AUI-1696: runtimeInventoryUnknown must NOT carry `hidden md:inline`
  const invNotice = nodes.find((n) => n["data-testid"] === "overview-runtime-inventory-unknown");
  assert.ok(invNotice, "AUI-1696: runtimeInventoryUnknown must render");
  assert.ok(
    !String(invNotice.className ?? "").includes("hidden"),
    `AUI-1696: runtimeInventoryUnknown must remain visible on mobile (className=${invNotice.className})`,
  );

  // AUI-1697: attention has_more renders explicit partial-list notice
  const hasMore = nodes.find((n) => n["data-testid"] === "overview-attention-has-more");
  assert.ok(hasMore && textOf(hasMore).includes("60"), "AUI-1697: attention has_more must show total vs received");

  // AUI-1698: unavailable summary section (quota/capacity_exceeded) renders explicit notice while not_granted stays hidden
  const unavail = nodes.find((n) => n["data-testid"] === "overview-unavailable-sections");
  assert.ok(unavail, "AUI-1698: unavailable summary sections banner must render");
  assert.ok(textOf(unavail).includes("Capacité dépassée"), "AUI-1698: must state localized unavailable reason");
});

test("AUI-1699: OverviewView persists period and refresh cadence per context in sessionStorage", async (t) => {
  const store = new Map();
  const prevStorage = globalThis.sessionStorage;
  globalThis.sessionStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  t.after(() => { globalThis.sessionStorage = prevStorage; });

  const api = {
    readBudgetStopped: false,
    summary: async (win) => makeRichSummary(win, AT),
    journalTrends: async (win) => makeTrends(win, AT, 1),
    guardTelemetry: async (win) => parseGuardTelemetry(makeRawTelemetry({ window: win }), win),
    pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
  };

  // Mount 1: select 7d and manual cadence (0)
  const ui1 = shallowOverview(api, "fr");
  t.after(() => ui1.close());
  ui1.render();
  let nodes = await ui1.settle();
  nodes.find((n) => n["data-testid"] === "overview-period-7d").onClick();
  ui1.render();
  nodes = await ui1.settle();
  const cadenceSelect = nodes.find(
    (n) => Array.isArray(n.options) && n.options.some((o) => o.value === "0"),
  );
  assert.ok(cadenceSelect, "cadence RadixSelect must render");
  cadenceSelect.onValueChange("0");
  ui1.render();
  ui1.close();

  // Mount 2: remount OverviewView for same context -> 7d and 0 MUST be restored!
  const ui2 = shallowOverview(api, "fr");
  t.after(() => ui2.close());
  const nodes2 = ui2.render();
  const btn7d = nodes2.find((n) => n["data-testid"] === "overview-period-7d");
  assert.equal(btn7d?.["aria-pressed"], true, "AUI-1699: period 7d must survive remount");
  const cadence2 = nodes2.find(
    (n) => Array.isArray(n.options) && n.options.some((o) => o.value === "0"),
  );
  assert.equal(cadence2?.value, "0", "AUI-1699: manual cadence must survive remount");
});

test("AUI-1723: OverviewView operator retry executes ONE probe before firing secondary reads", async (t) => {
  let summaryFails = true;
  const callOrder = [];
  let retryArmed = false;

  const api = {
    readBudgetStopped: true,
    allowReadAfterOperatorAction() { retryArmed = true; },
    summary: async (win) => {
      callOrder.push("summary");
      if (summaryFails) throw new Error("still down");
      api.readBudgetStopped = false;
      return makeRichSummary(win, AT);
    },
    journalTrends: async (win) => {
      callOrder.push("trends");
      return makeTrends(win, AT, 1);
    },
    guardTelemetry: async (win) => {
      callOrder.push("telemetry");
      return parseGuardTelemetry(makeRawTelemetry({ window: win }), win);
    },
    pendingApprovals: async () => {
      callOrder.push("approvals");
      return { items: [], malformed_count: 0 };
    },
  };

  const ui = shallowOverview(api, "fr");
  t.after(() => ui.close());
  ui.render();
  let nodes = await ui.settle();
  callOrder.length = 0;

  // Attempt 1: probe fails -> ZERO secondary reads may fire!
  const retryBtn = nodes.find((n) => n["data-testid"] === "overview-operator-retry-btn");
  assert.ok(retryBtn, "budget retry button must appear when readBudgetStopped is true");
  await retryBtn.onClick();
  nodes = await ui.settle();
  assert.equal(retryArmed, true, "allowOneReadAttempt must be armed");
  assert.deepEqual(callOrder, ["summary"], "AUI-1723: failed probe must NOT fire secondary reads");

  // Attempt 2: probe succeeds -> secondary reads follow cleanly
  summaryFails = false;
  callOrder.length = 0;
  await nodes.find((n) => n["data-testid"] === "overview-operator-retry-btn").onClick();
  await ui.settle();
  assert.equal(callOrder[0], "summary", "AUI-1723: summary probe must run first");
  assert.ok(callOrder.includes("trends") && callOrder.includes("telemetry"), "AUI-1723: secondary reads run after probe succeeds");
});

test("AUI-1684/1685/1693: OnboardingGuide accurately reflects egressPolicyStatus, observable simulation completion, and non-misleading simulator CTA", (t) => {
  // Unknown egress policy status + not yet simulated
  const g1 = shallowView(
    "components/OnboardingGuide",
    "OnboardingGuide",
    {
      versionsMatched: false,
      egressPolicyStatus: "unknown",
      canManageEgress: true,
      hasSimulatedAction: false,
      onOpenHealth() {},
      onOpenEgressWizard() {},
      onOpenSimulator() {},
      onOpenSessions() {},
      onDismiss() {},
    },
    "fr",
  );
  t.after(() => g1.close());
  const n1 = g1.render();
  const txt1 = textOf(n1);
  assert.ok(txt1.includes("Statut non vérifié"), "AUI-1693: unknown egress policy status must be explicitly labeled");
  assert.ok(txt1.includes("Ouvrir le simulateur"), "AUI-1685: CTA must say 'Ouvrir le simulateur'");
  assert.ok(!txt1.includes("en un clic"), "AUI-1685: must not promise 1-click simulation");
  const simBtn = n1.find((n) => n["data-testid"] === "onboarding-step-simulate");
  assert.ok(simBtn, "onboarding-step-simulate button must render");
  simBtn.onClick();
  const n1AfterClick = g1.render();
  // AUI-1684: clicking Open Simulator without finishing a simulation MUST NOT mark step 3 OK
  assert.equal(
    n1AfterClick.filter((n) => textOf(n) === "OK").length,
    0,
    "AUI-1684: clicking Open Simulator alone must not mark step 3 completed",
  );

  // Configured egress + matched versions + observable simulation completed -> all 3 steps OK
  const g2 = shallowView(
    "components/OnboardingGuide",
    "OnboardingGuide",
    {
      versionsMatched: true,
      egressPolicyStatus: "configured",
      canManageEgress: true,
      hasSimulatedAction: true,
      onOpenHealth() {},
      onOpenEgressWizard() {},
      onOpenSimulator() {},
      onOpenSessions() {},
      onDismiss() {},
    },
    "en",
  );
  t.after(() => g2.close());
  const n2 = g2.render();
  assert.equal(
    n2.filter((n) => n.tag === "span" && textOf(n) === "OK").length,
    3,
    "AUI-1684/1693: all 3 steps marked OK only when versions match, policy configured, and actually simulated",
  );
  assert.ok(textOf(n2).includes("Open simulator"), "AUI-1685 (en): CTA says 'Open simulator'");
});

// ---------------------------------------------------------------------------
// 4. P1 AUI-1701: ActivityLatencyChart accessible bucket table in BOTH modes
// ---------------------------------------------------------------------------

test("AUI-1701: ActivityLatencyChart exposes accessible UTC time-buckets table in BOTH telemetry (showLatency=true) and journal (showLatency=false) modes", (t) => {
  const telemetryPoints = [
    { label: "08:00", rangeLabel: "2026-12-27 08:00 – 09:00 UTC", allow: 12, review: 2, deny: 1, p50Ms: 14.5, p95Ms: 42.0 },
    { label: "09:00", rangeLabel: "2026-12-27 09:00 – 10:00 UTC", allow: 3, review: 0, deny: 0, p50Ms: null, p95Ms: null },
    { label: "10:00", rangeLabel: "2026-12-27 10:00 – 11:00 UTC", allow: 0, review: 0, deny: 0, p50Ms: null, p95Ms: null },
    { label: "11:00", rangeLabel: "2026-12-27 11:00 – 12:00 UTC", allow: 0, review: 0, deny: 0, indeterminate: true },
  ];

  for (const locale of ["fr", "en"]) {
    const cTel = shallowView(
      "components/charts/ActivityLatencyChart",
      "ActivityLatencyChart",
      { points: telemetryPoints, showLatency: true },
      locale,
    );
    t.after(() => cTel.close());
    let nodes = cTel.render();
    const toggle = nodes.find((n) => n["data-testid"] === "activity-buckets-toggle");
    assert.ok(toggle, `AUI-1701 (${locale}): toggle button must exist in telemetry mode`);
    assert.equal(toggle["aria-expanded"], false);
    toggle.onClick();
    nodes = cTel.render();
    assert.equal(nodes.find((n) => n["data-testid"] === "activity-buckets-toggle")?.["aria-expanded"], true);

    const table = nodes.find((n) => n["data-testid"] === "activity-buckets-table");
    assert.ok(table, `AUI-1701 (${locale}): accessible <table> must exist in telemetry mode`);
    const tableText = textOf(table);
    assert.ok(tableText.includes("UTC") && tableText.includes("p50 (ms)") && tableText.includes("p95 (ms)"));
    assert.ok(tableText.includes("2026-12-27 08:00 – 09:00 UTC"));
    assert.ok(tableText.includes(locale === "fr" ? "Non mesurée" : "Not measured"), "active unmeasured bucket labeled");
    assert.ok(tableText.includes("—"), "empty bucket shows em-dash");
    assert.ok(tableText.includes(cTel.t("indeterminateCoverage")), "indeterminate bucket labeled");

    const cNoLat = shallowView(
      "components/charts/ActivityLatencyChart",
      "ActivityLatencyChart",
      { points: [{ label: "08:00", rangeLabel: "2026-12-27 08:00 – 09:00 UTC", allow: 4, review: 1, deny: 0, p50Ms: null, p95Ms: null }], showLatency: true },
      locale,
    );
    t.after(() => cNoLat.close());
    const noLatNodes = cNoLat.render();
    assert.ok(noLatNodes.some((n) => n["data-testid"] === "activity-buckets-table"), "table exists even when no latency measured");
    assert.ok(!textOf(noLatNodes).includes("p50 (ms)"), "no false p50 (ms) header/legend without latency");
    assert.ok(textOf(noLatNodes).includes(locale === "fr" ? "Non mesurée" : "Not measured"));

    const cJrn = shallowView(
      "components/charts/ActivityLatencyChart",
      "ActivityLatencyChart",
      { points: [{ label: "08:00", rangeLabel: "2026-12-27 08:00 – 09:00 UTC", allow: 5, review: 2, deny: 1, unspecified: 1 }], showLatency: false },
      locale,
    );
    t.after(() => cJrn.close());
    const jrnNodes = cJrn.render();
    assert.ok(jrnNodes.some((n) => n["data-testid"] === "activity-buckets-table"), "table exists in journal-only mode");
  }
});

// ---------------------------------------------------------------------------
// 5. P2 AUI-1566 / 1567 / 1568 / 1570 (ContextsView)
// ---------------------------------------------------------------------------

test("AUI-1566/1567/1568/1570: ContextsView distinguishes loading/error/empty, offers focused equivalent resume, wraps long names, and aligns aria-label with visible text", (t) => {
  const baseIdentity = {
    subject: "user-1",
    display_name: "Alice Martin",
    authentication: { method: "oidc_access_token" },
    contexts: [],
  };

  const vLoading = shallowView(
    "views/ContextsView",
    "ContextsView",
    { identity: baseIdentity, activeContextId: null, loading: true, error: null, onSelect() {}, onRefreshIdentity() {} },
    "fr",
  );
  t.after(() => vLoading.close());
  const nLoading = vLoading.render();
  assert.ok(nLoading.some((n) => n["data-testid"] === "contexts-loading"), "AUI-1566: loading state distinct from empty");
  assert.equal(nLoading.some((n) => n.title === vLoading.t("noContextsTitle")), false);

  const vError = shallowView(
    "views/ContextsView",
    "ContextsView",
    { identity: baseIdentity, activeContextId: null, loading: false, error: "Service temporairement indisponible", onSelect() {}, onRefreshIdentity() {} },
    "fr",
  );
  t.after(() => vError.close());
  const nError = vError.render();
  assert.ok(nError.some((n) => n["data-testid"] === "contexts-load-error"), "AUI-1566: error state distinct from empty");
  assert.equal(nError.some((n) => n.title === vError.t("noContextsTitle")), false);

  const vEmpty = shallowView(
    "views/ContextsView",
    "ContextsView",
    { identity: baseIdentity, activeContextId: null, loading: false, error: null, onSelect() {}, onRefreshIdentity() {} },
    "fr",
  );
  t.after(() => vEmpty.close());
  assert.ok(
    vEmpty.render().some((n) => n.title === vEmpty.t("noContextsTitle")),
    "AUI-1566: true empty state shown when loaded without error",
  );

  const longCtxAdmin = {
    ...context("a".repeat(64), "administration"),
    tenant_display_name: "Direction-Architecture-Plateforme-Europe-Production-Cluster-Principal-Alpha-01",
    expires_at: "2099-01-01T00:00:00Z",
  };
  const longCtxPersonal = {
    ...context("b".repeat(64), "personal"),
    tenant_display_name: "Direction-Architecture-Plateforme-Europe-Production-Cluster-Principal-Alpha-02",
    expires_at: "2099-01-01T00:00:00Z",
  };
  const expiredCtx = {
    ...context("c".repeat(64), "administration"),
    tenant_display_name: "Expired",
    expires_at: "2020-01-01T00:00:00Z",
  };

  for (const locale of ["fr", "en"]) {
    let resumedCtx = null;
    const vList = shallowView(
      "views/ContextsView",
      "ContextsView",
      {
        identity: { ...baseIdentity, contexts: [longCtxAdmin, longCtxPersonal, expiredCtx] },
        activeContextId: null,
        loading: false,
        error: null,
        interruptedResume: {
          viewLabel: "Journal",
          isEquivalent: (c) => c.id === longCtxAdmin.id || c.id === expiredCtx.id,
          onResume: (c) => { resumedCtx = c; },
        },
        onSelect() {},
        onRefreshIdentity() {},
      },
      locale,
    );
    t.after(() => vList.close());
    const nodes = vList.render();

    const resumeBtns = nodes.filter((n) => String(n["data-testid"] ?? "").startsWith("context-resume-"));
    assert.equal(resumeBtns.length, 1, `AUI-1567 (${locale}): only non-expired equivalent context offers resume`);
    resumeBtns[0].onClick();
    assert.equal(resumedCtx?.id, longCtxAdmin.id);

    const headings = nodes.filter((n) => n.tag === "h2");
    assert.ok(headings.length >= 2);
    for (const h2 of headings) {
      assert.ok(!String(h2.className ?? "").includes("truncate"), "AUI-1568: workspace title must not truncate");
      assert.ok(String(h2.className ?? "").includes("break-words"), "AUI-1568: workspace title must wrap");
    }

    for (const mode of ["administration", "personal"]) {
      const btn = nodes.find((n) => n["data-testid"] === `context-enter-${mode}`);
      assert.ok(btn, `open button for ${mode} must exist`);
      const expectedPrefix =
        mode === "administration"
          ? locale === "fr"
            ? "Ouvrir la console d’administration"
            : "Open administration console"
          : locale === "fr"
            ? "Accéder à mon atelier sécurisé"
            : "Open my secure workspace";
      assert.ok(
        String(btn["aria-label"] ?? "").startsWith(expectedPrefix),
        `AUI-1570 / R2-VIS-B-006 (${locale}/${mode}): aria-label '${btn["aria-label"]}' must start with '${expectedPrefix}'`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 6. P2 AUI-1657 / 1659 / 1664 / 3015 + P3 AUI-1660 (LoginView)
// ---------------------------------------------------------------------------

test("AUI-1657/1659/1660/1664/3015: LoginView blocks interaction during completingSso, hides local form while loading/recovering SSO, localizes errors across locale switches, and provides >=40px toggle target", async (t) => {
  const vCompleting = shallowView(
    "views/LoginView",
    "LoginView",
    { completingSso: true, dark: false, onToggleTheme() {}, onLocalLogin: async () => {} },
    "fr",
  );
  t.after(() => vCompleting.close());
  const nComp = vCompleting.render();
  const gateComp = nComp.find((n) => "state" in n && "ssoStatus" in n) ?? nComp.find((n) => n.state === "loading");
  assert.equal(gateComp?.state, "loading", "AUI-1664: completingSso forces non-interactive loading gate");
  assert.equal(nComp.some((n) => n["data-testid"] === "login-token-input"), false, "AUI-1664: no local form during SSO completion");

  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/auth/oidc/status")) {
      return new Response(
        JSON.stringify({
          version: 1,
          enabled: true,
          issuer: "https://id.dev.k8s.home.arpa/realms/ovpt",
          provider_label: "OVPT SSO",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 404 });
  };
  t.after(() => { globalThis.fetch = prevFetch; });

  // Render on loopback with an informational notice (prevents auto-redirect) so emergency local toggle is shown
  const ui = await renderView(
    "LoginView",
    {
      notice: "Signed out.",
      noticeTone: "info",
      dark: false,
      onToggleTheme() {},
      onLocalLogin: async () => {
        throw new HumanApiError(
          503,
          "identity_unavailable",
          "Lecture humaine indisponible (HTTP 503). Réessayez ou contactez l’opérateur.",
          "retry",
        );
      },
    },
    "en",
  );
  const prevLoc = globalThis.window.location;
  globalThis.window.location = { ...prevLoc, hostname: "127.0.0.1", search: "" };
  t.after(() => { globalThis.window.location = prevLoc; });
  t.after(() => ui.close());
  await ui.change({ notice: "Signed out.", noticeTone: "info", dark: false });
  await ui.do();

  const toggleBtn = ui.get("login-local-toggle");
  assert.ok(toggleBtn, "local toggle button must render when SSO is enabled");
  assert.ok(String(toggleBtn.className ?? "").includes("min-h-10"), "AUI-3015: local toggle must have min-h-10 (>=40px)");

  await ui.do(() => toggleBtn.onClick());
  const tokenInput = ui.get("login-token-input");
  assert.ok(tokenInput, "login-token-input must render after toggling local login");
  await ui.do(() => tokenInput.onChange({ target: { value: "demo-token-123" } }));
  const form = ui.nodes.find((n) => n.tag === "form");
  await ui.do(async () => {
    await form.onSubmit({ preventDefault() {} });
  });

  const gateAfterErr = ui.nodes.find((n) => "errorMessage" in n);
  assert.ok(gateAfterErr?.errorMessage, "errorMessage prop must be passed to AuthGate");
  assert.ok(
    !String(gateAfterErr.errorMessage).includes("Lecture humaine indisponible"),
    `AUI-1659: English login view must never display raw French HTTP error (got: ${gateAfterErr.errorMessage})`,
  );
  assert.ok(
    String(gateAfterErr.errorMessage).includes("temporarily unavailable"),
    `AUI-1659: English login view must display localized 503 guidance (got: ${gateAfterErr.errorMessage})`,
  );

  await ui.locale("fr");
  const gateAfterFr = ui.nodes.find((n) => "errorMessage" in n);
  assert.ok(
    String(gateAfterFr?.errorMessage).includes("temporairement indisponible"),
    `AUI-1660: switching locale to FR must re-translate existing login error (got: ${gateAfterFr?.errorMessage})`,
  );
});

// ---------------------------------------------------------------------------
// 7. P1/P2/P3 App.tsx, BrandMark, Personal RBAC Isolation (AUI-1688), & OVPT v2
// ---------------------------------------------------------------------------

test("AUI-1688: personal user (Michel) lands exclusively on /workspaces with zero governance KPIs or admin nav items", () => {
  const michelCtx = {
    ...context("f".repeat(64), "personal"),
    operations: catalogue({
      summary_read: ["granted", "own_and_shared", "available"],
      events_read_metadata: ["granted", "own_and_shared", "available"],
      resources_read: ["granted", "own_and_shared", "available"],
      session_launch: ["granted", "own_and_shared", "available"],
    }),
  };
  assert.equal(defaultViewForContext(michelCtx, true), "sessions");
  const nav = navDestinations(michelCtx, true);
  assert.deepEqual(nav.primary, ["sessions"]);
  assert.deepEqual(nav.admin, []);
});

test("AUI-2659/1648/1646/1661: BrandMark uses compact h-5 sm:h-7 official logos and index.html uses canonical OVPT · AI-Guard title", (t) => {
  const bm = shallowView("components/BrandMark", "BrandMark", { compact: true }, "fr");
  t.after(() => bm.close());
  const bmNodes = bm.render();
  const img = bmNodes.find((n) => n.tag === "img");
  assert.ok(img, "BrandMark must render official <img> inside <picture>");
  assert.ok(String(img.className).includes("h-5") && String(img.className).includes("sm:h-7"), "AUI-2659: compact logo shrinks on 320px");
  assert.ok(String(img.src).includes("/logos/ai-guard-"), "AUI-1648: official logo asset");

  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(html.includes("<title>OVPT · AI-Guard</title>"), "AUI-1646: canonical document title");
  assert.ok(html.includes("/theme-init.js") && html.includes("/theme-sync.js"), "AUI-1661: shared theme scripts loaded");
});

test("AUI-1649/1662/1663/1665/1666/1667/1668/1671/1673/1674/1722/2657/2658/3012/3020: App.tsx structural & behavioral invariants", () => {
  const appSrc = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const loginViewSrc = readFileSync(new URL("../src/views/LoginView.tsx", import.meta.url), "utf8");
  const authNoticeSrc = appSrc + "\n" + loginViewSrc;

  assert.ok(appSrc.includes("activeOidcCallback"), "AUI-1649: shared OIDC callback dedup map");
  assert.ok(authNoticeSrc.includes('result.local_session === "closed"'), "AUI-1665: checks local_session explicitly");
  const { fr } = loadI18nMessages();
  assert.ok(
    authNoticeSrc.includes("LoginView.oidcLocalUnknown") &&
      fr["LoginView.oidcLocalUnknown"]?.includes("Clôture locale côté service inconnue"),
    "AUI-1665: distinguishes unknown server-side closure",
  );
  assert.ok(appSrc.includes("setApprovalsBadge(null)"), "AUI-1666: clears approvals badge on context switch");
  assert.ok(appSrc.includes("approvalsBadge?.contextId === context.id"), "AUI-1666: guards badge rendering by active contextId");
  assert.ok(appSrc.includes('data-testid="skip-to-main"') && appSrc.includes("e.preventDefault()"), "AUI-1667: skip-to-main prevents URL hash mutation");
  assert.ok(appSrc.includes('h1[data-view-heading]'), "AUI-1668 / R2-V1-AUI-1668: focus moves to visible destination h1[data-view-heading]");
  assert.ok(appSrc.includes("handleGlobalRefresh") && appSrc.includes("void refreshIdentity()"), "AUI-1671: refresh reloads identity on contexts view");
  assert.ok(appSrc.includes("const ContextTtlDot = memo(") && appSrc.includes("const ContextTtlSummary = memo("), "AUI-1673: TTL timer isolated in memoized leaf components");
  const wsAppBody = appSrc.slice(appSrc.indexOf("function WorkspaceApp()"));
  assert.equal(wsAppBody.includes("setInterval("), false, "AUI-1673: WorkspaceApp must not host any setInterval");
  assert.ok(appSrc.includes('lazy(() => import("./components/ActionSimulatorModal.tsx")'), "AUI-1674: simulator lazy-loaded");
  assert.ok(appSrc.includes("class ViewErrorBoundary"), "AUI-1674: explicit chunk error boundary");
  assert.ok(appSrc.includes('data-testid="read-budget-banner"') && appSrc.includes("handleShellBudgetRecovery"), "AUI-1722: common persistent read-budget banner");
  assert.ok(appSrc.includes('data-testid="sso-renewing-banner"') && appSrc.includes("setSsoRenewing(true)"), "AUI-2657: explicit renewing state suspends controls");
  assert.ok(appSrc.includes("navDestinations(selected, false)"), "AUI-2658: landing avoids stale previous-context runtimeCaps");
  assert.ok(appSrc.includes("JSON.stringify([context.id, context.authorization_version])"), "AUI-1520: simulator keyed by context id & authorization version");
  assert.ok(
    appSrc.includes('data-testid="mobile-lang-toggle"') &&
      (appSrc.includes("LanguageSelector") || appSrc.includes("{targetLangCode}")),
    "AUI-3012 / SUITE-A01: mobile lang control renders accessible locale selector",
  );
  assert.ok(appSrc.includes("onFocus={handleMenuContentFocus}") && appSrc.includes("focus:ring-[var(--ovpt-focus)]"), "AUI-3020: dropdown menus show visible item focus");
  assert.ok(
    appSrc.includes("onApprovalsStateChange={({ count, malformedCount, error }"),
    "AUI-1560/1694: App.tsx passes onApprovalsStateChange (with error flag) to ApprovalsView without zeroing malformedCount",
  );
  assert.equal(
    appSrc.includes("onCountChange={(count) => updateApprovalsBadge(context.id, count, 0)}"),
    false,
    "AUI-1560/1694: App.tsx must not overwrite malformedCount to 0 on ApprovalsView load",
  );
});

test("AUI-1699: router readOverviewPref/writeOverviewPref handle normal, null, and throwing storage", async () => {
  const { readOverviewPref, writeOverviewPref } = await import("../src/router.ts");
  assert.equal(readOverviewPref("k", null), null);
  writeOverviewPref("k", "7d", null);
  const mem = new Map();
  const store = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => { mem.set(k, v); },
    removeItem: (k) => { mem.delete(k); },
  };
  writeOverviewPref("k", "7d", store);
  assert.equal(readOverviewPref("k", store), "7d");
  const throwing = {
    getItem() { throw new Error("denied"); },
    setItem() { throw new Error("denied"); },
    removeItem() { throw new Error("denied"); },
  };
  writeOverviewPref("k", "30d", throwing);
  assert.equal(readOverviewPref("k", throwing), null);
});

test("AUI-1689/1690: EgressKillSwitchPanel never shows a fake 0 or chart bar when kill_switches coverage is unavailable", (t) => {
  const partialTelemetry = parseGuardTelemetry(
    makeRawTelemetry({
      egress: { blocked_count: 4, allowed_count: 11, active_grants: 2, recent_blocks: [] },
      kill_switches: { active_count: 0, total_count: 0, recent: [] },
      coverage: {
        verdicts: { status: "observed", truncated: false, sample_limit: 4096 },
        egress: { status: "observed", truncated: false, sample_limit: 2000 },
        kill_switches: { status: "unavailable", truncated: false },
      },
    }),
    "24h",
  );
  const panel = shallowView(
    "components/charts/EgressKillSwitchPanel",
    "EgressKillSwitchPanel",
    { telemetry: partialTelemetry },
    "fr",
  );
  t.after(() => panel.close());
  const nodes = panel.render();
  const ksValue = nodes.find((n) => n["data-testid"] === "egress-panel-killswitch-value");
  assert.equal(textOf(ksValue).trim(), "—", "unmeasured kill_switches tile must render — instead of 0");
  assert.ok(
    nodes.some((n) => n["data-testid"] === "egress-panel-killswitch-unavailable"),
    "unmeasured kill_switches tile must state Non mesuré",
  );
  assert.ok(
    nodes.some((n) => n["data-testid"] === "egress-panel-coverage-notice"),
    "panel must show an explicit coverage notice when kill_switches are unmeasured",
  );
  const barChart = nodes.find((n) => Array.isArray(n.data) && n.layout === "vertical");
  assert.ok(barChart, "BarChart must still render observed egress series");
  assert.equal(barChart.data.length, 2, "unmeasured kill_switches series must be excluded from BarChart");
  assert.ok(
    barChart.data.every((entry) => entry.value === 11 || entry.value === 4),
    "BarChart must contain only observed egress bars",
  );
});

test("AUI-1520: ActionSimulatorModal unmounts PolicySimulatorWorkspace while closed", (t) => {
  const modalClosed = shallowView(
    "components/ActionSimulatorModal",
    "ActionSimulatorModal",
    {
      open: false,
      onClose: () => {},
      api: {},
      capabilities: null,
    },
    "fr",
  );
  t.after(() => modalClosed.close());
  const closedNodes = modalClosed.render();
  assert.equal(
    closedNodes.some((n) => n.standalone === false && "externalRunTrigger" in n),
    false,
    "PolicySimulatorWorkspace must not mount while ActionSimulatorModal is closed",
  );

  const modalOpen = shallowView(
    "components/ActionSimulatorModal",
    "ActionSimulatorModal",
    {
      open: true,
      onClose: () => {},
      api: {},
      capabilities: null,
    },
    "fr",
  );
  t.after(() => modalOpen.close());
  const openNodes = modalOpen.render();
  assert.equal(
    openNodes.some((n) => n.standalone === false && "externalRunTrigger" in n),
    true,
    "PolicySimulatorWorkspace mounts when ActionSimulatorModal is open",
  );
});

test("AUI-1604: WorkspacesView requires cancellable confirmation dialog before pausing a running workspace", async (t) => {
  const pausedIds = [];
  const wsItem = {
    workspace_id: uuid,
    label: "Espace Michel",
    owner_display_name: "Michel Dupont",
    state: "RUNNING",
    generation: 1,
    last_active_at: Math.floor(Date.parse(AT) / 1000),
    storage_bytes_used: 12 * 1024 * 1024,
    resources: { cpu_millis: 1000, memory_mib: 1024, storage_gib: 5 },
  };
  const api = {
    listPersistentWorkspaces: async () => [wsItem],
    pausePersistentWorkspace: async (id) => {
      pausedIds.push(id);
      return { ...wsItem, state: "PAUSED" };
    },
  };
  const userCtx = {
    ...context("f".repeat(64), "personal"),
    capabilities: ["read_metadata", "stop_session"],
    operations: catalogue({
      resources_read: ["granted", "own_and_shared", "available"],
    }),
  };
  const ui = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: userCtx,
      capabilities: null,
      principal: { account_id: uuid, display_name: "Michel Dupont" },
      refreshSignal: 0,
      onOpenWorkspaceLaunch: () => {},
      onOpenWorkspaceDetail: () => {},
      onBackToWorkspaces: () => {},
    },
    "fr",
  );
  t.after(() => ui.close());
  ui.render();
  let nodes = await ui.settle();
  const pauseBtn = nodes.find((n) => n["data-testid"] === "workspace-pause-btn");
  assert.ok(pauseBtn, "pause button must render for running workspace");
  pauseBtn.onClick();
  nodes = ui.render();
  assert.equal(pausedIds.length, 0, "clicking pause must NOT call API before confirmation");
  const dlg = nodes.find((n) => n.dataTestId === "ws-pause-dialog");
  assert.equal(dlg?.open, true, "cancellable pause confirmation dialog must open");
  dlg.onClose();
  nodes = ui.render();
  assert.equal(pausedIds.length, 0, "cancelling pause dialog must leave workspace running");
  nodes.find((n) => n["data-testid"] === "workspace-pause-btn").onClick();
  nodes = ui.render();
  await nodes.find((n) => n.dataTestId === "ws-pause-dialog").onConfirm();
  nodes = await ui.settle();
  assert.deepEqual(pausedIds, [uuid], "confirming dialog calls pausePersistentWorkspace once");
});

test("AUI-3008: ActivityLatencyChart uses ag-table-stack with data-labels and OverviewView compacts round-minute bucket ranges", async (t) => {
  const chart = shallowView(
    "components/charts/ActivityLatencyChart",
    "ActivityLatencyChart",
    {
      points: [{ label: "08:00", rangeLabel: "27 déc. 2026 · 08:00 – 09:00 UTC", allow: 5, review: 1, deny: 0, p50Ms: 12, p95Ms: 24 }],
      showLatency: true,
    },
    "fr",
  );
  t.after(() => chart.close());
  const nodes = chart.render();
  const table = nodes.find((n) => n["data-testid"] === "activity-buckets-table");
  assert.ok(String(table?.className).includes("ag-table-stack"), "AUI-3008: bucket table must support mobile ag-table-stack");
  const cellsWithLabels = nodes.filter((n) => n.tag === "td" && typeof n["data-label"] === "string" && n["data-label"].length > 0);
  assert.ok(cellsWithLabels.length >= 5, "AUI-3008: bucket table cells must expose mobile data-label attributes");

  const api = {
    readBudgetStopped: false,
    summary: async (win) => makeRichSummary(win, AT),
    journalTrends: async (win) => makeTrends(win, AT, 1),
    guardTelemetry: async () => null,
    pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
  };
  const ov = shallowOverview(api, "fr");
  t.after(() => ov.close());
  ov.render();
  const ovNodes = await ov.settle();
  const chartProps = ovNodes.find((n) => Array.isArray(n.points) && n.points.length > 0);
  assert.ok(chartProps, "OverviewView must pass points to ActivityLatencyChart");
  assert.equal(
    chartProps.points[0].rangeLabel.includes(".000"),
    false,
    `AUI-3008: OverviewView compact bucket range must drop redundant .000 ms (got ${chartProps.points[0].rangeLabel})`,
  );
});
