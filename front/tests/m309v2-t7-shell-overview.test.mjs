// M306 Phase 2 / M309 v2 — Track T7 (80 findings) + M310-C05 + Coordinator Hookups non-regression suite.
// Covers: Shell/App/Router/AuthGate/LoginView/ContextsView/OverviewView/UsageView/ConfigurationView/
// Charts/Combobox/Dialog/CommandPalette/ActionSimulator/HealthStatusPill/BuildIdentityPill/OnboardingGuide/
// RelativeTime/TechDetailsDrawer/theme-sync.js/app.css.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadI18nMessages } from "./i18n-test-helper.mjs";
import { runInNewContext } from "node:vm";
import { parseRoute } from "../src/router.ts";
import { parseHumanCapabilities } from "../src/capabilities-model.ts";
import { parseGuardTelemetry } from "../src/guard-telemetry-model.ts";
import { navDestinations, defaultViewForContext } from "../src/nav-model.ts";
import {
  formatVcpuSeconds,
  humanConfigKey,
  humanGuardRevocationSubject,
} from "../src/human-display.ts";
import { identityRowDiverges } from "../src/build-identity.ts";
import { catalogue, context, secondUuid, uuid } from "./human-fixtures.mjs";
import {
  shallowView,
  shallowOverview,
  makeSummary,
  textOf,
} from "./r2-view-harness.mjs";

const FRONT_ROOT = new URL("../", import.meta.url);
const readSrc = (rel) => readFileSync(new URL(rel, FRONT_ROOT), "utf8");

function makeAdminCtx(extraOps = {}) {
  return {
    ...context("a".repeat(64), "administration"),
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
      configuration_read: ["granted", "tenant", "available"],
      memberships_read: ["granted", "organization", "available"],
      memberships_manage: ["granted", "organization", "available"],
      ...extraOps,
    }),
  };
}

function makeRawTelemetry(overrides = {}) {
  return {
    version: 1,
    window: "24h",
    evaluated_at: "2026-12-27T12:00:00Z",
    verdicts: { allow: 10, deny: 2, require_approval: 1 },
    latency_ms: { p50: 42.5, p95: 180.0, samples: 13 },
    buckets: [
      {
        start_at: "2026-12-27T11:00:00Z",
        end_at: "2026-12-27T12:00:00Z",
        allow: 10,
        deny: 2,
        require_approval: 1,
        count: 13,
        p50_ms: 42.5,
        p95_ms: 180.0,
      },
    ],
    kill_switches: {
      active_count: 1,
      total_count: 12,
      recent: [
        {
          revocation_id: "rev-1",
          subject_kind: "data_workspace",
          subject_label: "Workspace finance-prod",
          subject_key: "data_workspace:finance-prod",
          scope: "project",
          reason: "Emergency audit hold",
          actor_display_name: "Alice Martin",
          revoked_at: "2026-12-27T11:30:00Z",
          active: true,
        },
        {
          revocation_id: "rev-2",
          subject_kind: "mission",
          subject_label: "Mission nightly-sync",
          subject_key: "mission:nightly-sync",
          scope: "project",
          reason: "Mission pause",
          actor_display_name: "Bob",
          revoked_at: "2026-12-27T11:15:00Z",
          active: false,
        },
      ],
    },
    egress: {
      blocked_count: 4,
      allowed_count: 19,
      active_grants: 2,
      recent_blocks: [],
    },
    coverage: {
      verdicts: { status: "observed", truncated: false, sample_limit: 4096 },
      egress: { status: "observed", truncated: false, sample_limit: 2000 },
      egress_grants: { status: "observed", truncated: false, sample_limit: 4096 },
      kill_switches: { status: "observed", truncated: false, sample_limit: 500 },
    },
    read_receipt: {
      request_id: uuid,
      audit_event_id: secondUuid,
      received_at: "2026-12-27T12:00:00Z",
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. M310-C05: Theme persistence across F5 reload (theme-sync.js + theme-init.js + App.tsx)
// ---------------------------------------------------------------------------

test("M310-C05: theme-sync.js expires stale host-only cookies before writing domain cookie and persists manual Light/Dark across reload", () => {
  const themeSyncSrc = readSrc("public/theme-sync.js");
  const cookieWrites = [];
  const storage = new Map();
  let currentCookie = "ovpt_theme=light";
  const attrs = {};
  const dataset = {};
  const styleObj = {};
  const metaEl = {
    attrs: { content: "light" },
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k] ?? null; },
  };
  const makeDocEl = () => ({
    dataset,
    setAttribute(k, v) {
      attrs[k] = v;
      if (k === "data-theme") dataset.theme = v;
    },
    getAttribute(k) {
      return attrs[k];
    },
    style: styleObj,
  });

  const sandbox = {
    window: {
      location: { hostname: "guard.qa.k8s.home.arpa", protocol: "https:" },
      localStorage: {
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      addEventListener() {},
      dispatchEvent() {},
    },
    document: {
      get cookie() { return currentCookie; },
      set cookie(val) {
        cookieWrites.push(String(val));
        if (String(val).includes("Max-Age=0")) return;
        const m = /ovpt_theme=(light|dark)/.exec(String(val));
        if (m) currentCookie = `ovpt_theme=${m[1]}`;
      },
      documentElement: makeDocEl(),
      querySelector: () => metaEl,
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  sandbox.window.document = sandbox.document;
  runInNewContext(themeSyncSrc, sandbox);

  const api = sandbox.OvptTheme ?? sandbox.window.OvptTheme;
  assert.ok(api, "OvptTheme global must be installed");
  assert.equal(api.getTheme(), "light");

  // Manual toggle to dark -> expires stale host-only cookie AND writes domain-scoped cookie + localStorage
  const toggled = api.toggle();
  assert.equal(toggled.theme, "dark");
  assert.equal(dataset.theme, "dark");
  assert.equal(metaEl.attrs.content, "dark");
  assert.equal(storage.get("ovpt_theme"), "dark");
  assert.ok(
    cookieWrites.some((c) => c.startsWith("ovpt_theme=; Path=/") && c.includes("Max-Age=0") && !c.includes("Domain=")),
    "M310-C05: must expire stale host-only ovpt_theme cookie before writing domain cookie",
  );
  assert.ok(
    cookieWrites.some((c) => c.includes("ovpt_theme=dark") && c.includes("Domain=.qa.k8s.home.arpa")),
    "M310-C05: must write shared domain cookie for dark choice",
  );

  // Simulate F5 reload: fresh sandbox with persisted cookie + localStorage
  const reloadSandbox = {
    ...sandbox,
    OvptTheme: undefined,
    window: { ...sandbox.window, OvptTheme: undefined },
    document: { ...sandbox.document, documentElement: makeDocEl() },
  };
  reloadSandbox.window.document = reloadSandbox.document;
  runInNewContext(themeSyncSrc, reloadSandbox);
  const reloadedApi = reloadSandbox.OvptTheme ?? reloadSandbox.window.OvptTheme;
  assert.equal(reloadedApi.getTheme(), "dark", "M310-C05: manual Dark must survive F5 reload");
});

// ---------------------------------------------------------------------------
// 2. Router & Navigation (AUI-3550, AUI-3575, AUI-3193)
// ---------------------------------------------------------------------------

test("AUI-3550 & AUI-3193: parseRoute distinguishes unknown paths as not_found from root", () => {
  const root = parseRoute("/", "", "");
  assert.equal(root.view, "root");
  assert.equal(root.unknownPath, undefined);

  const unknown = parseRoute("/does-not-exist/page", "", "");
  assert.equal(unknown.view, "not_found");
  assert.equal(unknown.unknownPath, "/does-not-exist/page");

  const known = parseRoute("/providers", "", "");
  assert.equal(known.view, "providers");
});

test("AUI-3575: navDestinations and capabilities-model respect enterprise_governance_enabled for MySQL vs SQLite", () => {
  const admin = makeAdminCtx();
  const sqliteNav = navDestinations(admin, false, true);
  assert.ok(sqliteNav.admin.includes("providers"));
  assert.ok(sqliteNav.admin.includes("policies"));

  const mysqlNav = navDestinations(admin, false, false);
  assert.equal(mysqlNav.admin.includes("providers"), false, "MySQL profile must omit broken providers nav item");
  assert.equal(mysqlNav.admin.includes("policies"), false, "MySQL profile must omit broken policies nav item");
  assert.equal(defaultViewForContext(admin, false, false), "overview");

  const parsedCaps = parseHumanCapabilities({
    version: 1,
    evaluated_at: "2026-12-27T12:00:00Z",
    deployment_mode: "enterprise",
    caller_role: "admin",
    caller_capabilities: ["read_metadata"],
    features: {
      guard_v1_enabled: true,
      aifm_mode2_enabled: false,
      persistent_sessions_enabled: false,
      multi_tenant_enabled: true,
      kubernetes_enabled: false,
      ai_assistant_enabled: false,
      ai_assistant_provider_label: null,
      enterprise_governance_enabled: false,
    },
    decision_engine: { kind: "rust_rules", label: "Rust", selection_source: "default" },
    catalog: {
      security_presets: [],
      known_hosts: [],
      worker_images: [],
      ai_providers: [],
      action_kinds: [],
      tenants: [],
      roles: [],
    },
    read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-27T12:00:00Z" },
  });
  assert.equal(parsedCaps.features.enterprise_governance_enabled, false);
});

// ---------------------------------------------------------------------------
// 3. QuotaGaugeChart (AUI-3207, AUI-3385, AUI-4714) & human-display (AUI-3390, AUI-4659, AUI-4795)
// ---------------------------------------------------------------------------

test("AUI-3207, AUI-3385, AUI-4714: QuotaGaugeChart preserves 1..4 mCPU precision, tucks exact bytes in <details>, keeps number+unit nowrap", () => {
  const quota = {
    held_workers: "1",
    max_active_workers: "10",
    held_cpu_millis: "1",
    max_cpu_millis: "4000",
    held_memory_bytes: "1073741824",
    max_memory_bytes: "8589934592",
  };
  const ui = shallowView("components/charts/QuotaGaugeChart", "QuotaGaugeChart", { quota }, "fr");
  try {
    const nodes = ui.render();
    const txt = textOf(nodes);
    assert.ok(txt.includes("0,001 vCPU"), `AUI-3207: 1 mCPU must render as 0,001 vCPU (got: ${txt})`);
    assert.ok(!txt.includes("0 vCPU /"), "AUI-3207: positive mCPU must never round to 0 vCPU");
    const toggle = nodes.find((n) => n["data-testid"] === "quota-memory-exact-toggle");
    assert.ok(toggle, "AUI-3385: exact byte scale must live inside an accessible <details>/<summary>");
    const nowrapSpans = nodes.filter((n) => n.tag === "span" && String(n.className ?? "").includes("whitespace-nowrap"));
    assert.ok(nowrapSpans.length >= 6, "AUI-4714: held & max value+unit groups must use whitespace-nowrap");
  } finally {
    ui.close();
  }
});

test("AUI-3390, AUI-4659, AUI-4795: shared vCPU·s formatter, revocation subject localization, and French runtime key", () => {
  assert.equal(formatVcpuSeconds("5100000000000", "fr"), "5,1 vCPU·s");
  assert.equal(formatVcpuSeconds("5100000000000", "en"), "5.1 vCPU·s");
  assert.equal(formatVcpuSeconds("500000000000", "fr"), "0,5 vCPU·s");
  assert.equal(formatVcpuSeconds("1000000", "fr"), "0,000001 vCPU·s");

  assert.equal(humanGuardRevocationSubject("data_workspace", "Workspace finance-prod", "fr"), "Espace métier finance-prod");
  assert.equal(humanGuardRevocationSubject("data_workspace", "Workspace finance-prod", "en"), "Workspace finance-prod");
  assert.equal(humanGuardRevocationSubject("mission", "Mission nightly-sync", "fr"), "Mission nightly-sync");
  assert.equal(humanGuardRevocationSubject("data_workspace", "Alice Martin", "fr"), "Alice Martin");

  assert.equal(humanConfigKey("runtime", "declared_runtime_kinds", "fr"), "Environnements d’exécution déclarés");
});

// ---------------------------------------------------------------------------
// 4. Charts (AUI-4414, AUI-4648, AUI-4659, AUI-4746, AUI-4647, AUI-4661, AUI-4662)
// ---------------------------------------------------------------------------

test("AUI-4414, AUI-4648, AUI-4659, AUI-4746: EgressKillSwitchPanel qualifies capped counts, aligns chart order & tiles, localizes Workspace prefix", () => {
  const truncatedTel = parseGuardTelemetry(
    makeRawTelemetry({
      coverage: {
        verdicts: { status: "observed", truncated: false, sample_limit: 4096 },
        egress: { status: "observed", truncated: false, sample_limit: 2000 },
        egress_grants: { status: "observed", truncated: false, sample_limit: 4096 },
        kill_switches: { status: "observed", truncated: true, sample_limit: 500 },
      },
    }),
    "24h",
  );
  const ui = shallowView("components/charts/EgressKillSwitchPanel", "EgressKillSwitchPanel", { telemetry: truncatedTel }, "fr");
  try {
    const nodes = ui.render();
    const summary = textOf([nodes.find((n) => n["data-testid"] === "egress-killswitch-recent-summary")]);
    assert.ok(summary.includes("au moins 12") && summary.includes("500"), `AUI-4414: capped total must say 'au moins' (got: ${summary})`);
    const caption = textOf([nodes.find((n) => n["data-testid"] === "egress-panel-chart-caption")]);
    assert.ok(caption.includes("Connexions bloquées, Sorties autorisées, Arrêts d’urgence actifs"), "AUI-4648: chart order must match tiles");
    const itemsText = textOf(nodes.filter((n) => n["data-testid"] === "egress-killswitch-recent-item"));
    assert.ok(itemsText.includes("Espace métier finance-prod"), "AUI-4659: Workspace prefix localized in FR");
    const tile = nodes.find((n) => n["data-testid"] === "egress-panel-killswitch-tile");
    assert.ok(String(tile.className).includes("justify-between"), "AUI-4746: tiles align numbers on shared baseline");
  } finally {
    ui.close();
  }
});

test("AUI-4647, AUI-4661, AUI-4662: VerdictDistributionChart container-queries layout & ActivityLatencyChart right axis width + dot halo", () => {
  const verdictUi = shallowView(
    "components/charts/VerdictDistributionChart",
    "VerdictDistributionChart",
    { data: { allow: 5, deny: 1, requireApproval: 2 } },
    "fr",
  );
  try {
    const nodes = verdictUi.render();
    const layout = nodes.find((n) => n["data-testid"] === "verdict-distribution-layout");
    assert.ok(String(layout.className).includes("@[420px]:flex-row"), "AUI-4647: stack legend below ring on narrow cards");
  } finally {
    verdictUi.close();
  }

  const chartSrc = readSrc("src/components/charts/ActivityLatencyChart.tsx");
  assert.ok(chartSrc.includes("width={64}") && chartSrc.includes("\\u00A0ms"), "AUI-4661: right axis prevents wrapping 'ms'");
  assert.ok(chartSrc.includes('stroke: "var(--ovpt-surface)"') && chartSrc.includes("strokeWidth: 2.5"), "AUI-4662: isolated p95 dot has high-contrast halo");
});

// ---------------------------------------------------------------------------
// 5. OverviewView (AUI-3201, AUI-4408, AUI-4413, AUI-4429, AUI-4645, AUI-4646, AUI-4660, AUI-4663, AUI-4747)
// ---------------------------------------------------------------------------

test("AUI-4408, AUI-4413, AUI-4429, AUI-4645, AUI-4646, AUI-4660, AUI-4663, AUI-4747: OverviewView behaviors & coverage", async () => {
  let summaryCalls = 0;
  let policiesCalls = 0;
  const telemetry = parseGuardTelemetry(
    makeRawTelemetry({
      latency_ms: { p50: 80, p95: 310.5, samples: 10 },
      coverage: {
        verdicts: { status: "observed", truncated: false, sample_limit: 4096 },
        egress: { status: "observed", truncated: false, sample_limit: 2000 },
        egress_grants: { status: "observed", truncated: true, sample_limit: 4096 },
        kill_switches: { status: "observed", truncated: false, sample_limit: 500 },
      },
    }),
    "24h",
  );
  const summary = makeSummary("24h", "2026-12-27T12:00:00Z");
  summary.sections.usage = {
    status: "ready",
    data: {
      allocations: "0",
      method_version: 1,
      duration_ns: "0",
      cpu_millicore_nanoseconds: "0",
      memory_byte_nanoseconds: "0",
    },
  };
  summary.sections.workers = {
    status: "ready",
    data: {
      by_state: {},
      quota_held: "0",
      groups_complete: true,
      groups: [],
      runtime_inventory: "known",
    },
  };
  const api = {
    readBudgetStopped: true,
    summary: async () => { summaryCalls += 1; return summary; },
    journalTrends: async () => null,
    guardTelemetry: async () => telemetry,
    pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
    egressPolicies: async () => { policiesCalls += 1; return { items: [] }; },
  };

  const overviewProps = {
    api,
    context: makeAdminCtx(),
    refreshSignal: 0,
    hideBudgetBanner: true,
    onboardingDismissed: false,
    onNavigate() {},
    onAccessDoubt() {},
  };
  const ui = shallowView("views/OverviewView", "OverviewView", overviewProps, "fr");
  try {
    ui.render();
    let nodes = await ui.settle();
    const initialSummaryCalls = summaryCalls;
    assert.equal(policiesCalls, 1);

    // AUI-4408: no duplicate retry banner when shell owns read-budget-banner
    assert.equal(nodes.find((n) => n["data-testid"] === "overview-budget-banner"), undefined);

    // AUI-4413: grants truncated (4096) does NOT flag egress decisions as truncated (2000) or add '+' to blocked_count
    assert.equal(nodes.find((n) => n["data-testid"] === "overview-egress-truncated"), undefined);
    assert.ok(nodes.find((n) => n["data-testid"] === "overview-egress-grants-truncated"));

    // AUI-4663: 250 ms threshold explicitly stated in text (inside KpiCard sublabel prop)
    const latencyTile = nodes.find((n) => typeof n.sublabel === "string" && n.sublabel.includes("seuil de 250 ms"));
    assert.ok(
      latencyTile && latencyTile.sublabel.includes("Au-dessus du seuil de 250 ms"),
      "AUI-4663: p95 > 250 ms must state threshold in text",
    );

    // AUI-4646: distinct labels on journal vs egress detail buttons
    assert.ok(textOf([nodes.find((n) => n["data-testid"] === "overview-open-journal-btn")]).includes("journal"));
    assert.ok(textOf([nodes.find((n) => n["data-testid"] === "overview-open-egress-btn")]).includes("réseau"));

    // AUI-4660 & AUI-4645: empty usage includes explanatory subtitle + calculation method disclosure
    const usageText = textOf([nodes.find((n) => n["data-testid"] === "overview-usage")]);
    assert.ok(usageText.includes("fin d’un worker"), `AUI-4660: empty usage explains when durations appear (${usageText})`);
    assert.ok(nodes.find((n) => n["data-testid"] === "overview-usage-method-toggle"), "AUI-4645: method version explained in detail disclosure");

    // AUI-4747: complete empty fleet groups renders explicit empty message
    nodes.find((n) => n["data-testid"] === "overview-fleet-toggle").onClick();
    nodes = ui.render();
    assert.ok(nodes.find((n) => n["data-testid"] === "overview-fleet-empty-groups"), "AUI-4747: complete empty fleet groups must show empty state");

    // AUI-4429: dismissing onboarding does NOT re-trigger loadData (summaryCalls stays identical!)
    overviewProps.onboardingDismissed = true;
    ui.render();
    await ui.settle();
    assert.equal(summaryCalls, initialSummaryCalls, "AUI-4429: dismissing onboarding must not re-fetch overview summary");
  } finally {
    ui.close();
  }
});

// ---------------------------------------------------------------------------
// 6. ConfigurationView, UsageView, ContextsView, AuthGate/LoginView, HealthStatusPill, OnboardingGuide, Dialog, Palette
// ---------------------------------------------------------------------------

test("AUI-3575, AUI-4430, AUI-4795: ConfigurationView explains MySQL storage limitation and accurate capability filter note", async () => {
  const api = {
    configuration: async () => ({
      evaluated_at: "2026-12-27T12:00:00Z",
      entries: [
        { axis: "storage", key: "backend", value: "mysql", provenance: "configured" },
        { axis: "runtime", key: "declared_runtime_kinds", value: "docker", provenance: "declared" },
      ],
      read_receipt: { request_id: uuid, audit_event_id: secondUuid, received_at: "2026-12-27T12:00:00Z" },
    }),
  };
  const ui = shallowView(
    "views/ConfigurationView",
    "ConfigurationView",
    { api, context: makeAdminCtx(), capabilities: null, refreshSignal: 0 },
    "fr",
  );
  try {
    ui.render();
    const nodes = await ui.settle();
    assert.ok(nodes.find((n) => n["data-testid"] === "config-enterprise-storage-unavailable"), "AUI-3575: MySQL storage must explain Providers/Policies unavailability");
    assert.equal(nodes.find((n) => n["data-testid"] === "config-link-providers"), undefined);
    const capNote = textOf([nodes.find((n) => n["data-testid"] === "config-capabilities-unknown-note")]);
    assert.ok(capNote.includes("filtres de catégorie"), "AUI-4430: note clarifies category tabs remain active");
    assert.ok(!textOf(nodes).includes("Runtimes d’exécution"), "AUI-4795: French label avoids English 'Runtimes'");
  } finally {
    ui.close();
  }
});

test("AUI-4410, AUI-4409, AUI-4411, AUI-4412, AUI-4726, AUI-4790: BuildIdentity & HealthStatusPill invariants", () => {
  const frontendNoBuild = { version: "1.0.0", build: { id: null, revision: null } };
  const rowA = { component: "dashboard", label: "Dashboard", version: "1.0.0", build: { id: "rev-a", revision: null }, state: "ready" };
  const rowB = { component: "gateway", label: "Gateway", version: "1.0.0", build: { id: "rev-b", revision: null }, state: "ready" };
  assert.equal(
    identityRowDiverges(frontendNoBuild, [rowA, rowB], rowA),
    true,
    "AUI-4410: service-to-service divergence detected even when client reference is missing",
  );
  const healthSrc = readSrc("src/components/HealthStatusPill.tsx");
  const buildPillSrc = readSrc("src/components/BuildIdentityPill.tsx");
  assert.ok(healthSrc.includes("state.checkedAt") && !healthSrc.includes("setVersionsCheckedAt"), "AUI-4409/4790: checkedAt recorded in store at fetch completion, never reset on locale switch");
  assert.ok(healthSrc.includes("identityRowDiverges"), "AUI-4410: shared divergence helper used");
  assert.ok(healthSrc.includes("break-all") && buildPillSrc.includes("break-all"), "AUI-4412: long build IDs wrap cleanly");
  const { fr } = loadI18nMessages();
  assert.ok(
    healthSrc.includes("HealthStatusPill.decision_explanations_") &&
      fr["HealthStatusPill.decision_explanations_057751"]?.includes("Explication des décisions"),
    "AUI-4726: distinguishes explanation analyzer from decision engine",
  );
});

test("AUI-3192, AUI-3194, AUI-4407, AUI-4428, AUI-4608, AUI-4753, AUI-4878: LoginView & AuthGate contracts", () => {
  const loginSrc = readSrc("src/views/LoginView.tsx");
  const authCss = readSrc("src/styles/ovpt-v2/auth-gate.css");
  assert.ok(authCss.includes(".ovpt-auth-gate.flex-1") && authCss.includes("min-block-size: 0"), "AUI-3194: AuthGate flex-1 does not overflow 100svh");
  assert.ok(loginSrc.includes("localAuthLoading"), "AUI-4407: local auth loading separated from SSO completion");
  assert.ok(loginSrc.includes("localeRef"), "AUI-4428: live locale preserved on auto SSO redirect");
  assert.ok(loginSrc.includes("loadingLabel={"), "AUI-3192: initial auth discovery distinct from SSO redirect");
  assert.ok(loginSrc.includes("h-11 w-11 min-h-[44px] min-w-[44px]"), "AUI-4753: token visibility toggle >= 44x44px");
  assert.ok(loginSrc.includes("max-w-[28rem]"), "AUI-4608: login top bar aligned with AuthGate container");
  const langSelectorSrc = readSrc("src/components/LanguageSelector.tsx");
  assert.ok(
    loginSrc.includes("LanguageSelector") &&
      langSelectorSrc.includes("localeMeta.label") &&
      langSelectorSrc.includes("aria-label={triggerAriaLabel}"),
    "AUI-4878 / SUITE-A01: login language selector displays active locale code contained in aria-label",
  );
});

test("AUI-3202..3205, AUI-3214, AUI-3227, AUI-4104, AUI-4319, AUI-4321, AUI-4322, AUI-4399, AUI-4406, AUI-4609, AUI-4640, AUI-4650, AUI-4713, AUI-4720, AUI-4722, AUI-4749, AUI-4785..4789, AUI-4846: Shell & UI invariants", () => {
  const appSrc = readSrc("src/App.tsx");
  const appCss = readSrc("src/styles/app.css");
  const dialogSrc = readSrc("src/ui/Dialog.tsx");
  const paletteSrc = readSrc("src/components/CommandPaletteModal.tsx");
  const simSrc = readSrc("src/components/ActionSimulatorModal.tsx");
  const techSrc = readSrc("src/ui/TechDetailsDrawer.tsx");
  const relSrc = readSrc("src/ui/RelativeTime.tsx");
  const usageSrc = readSrc("src/views/UsageView.tsx");
  const onboardSrc = readSrc("src/components/OnboardingGuide.tsx");
  const cardSrc = readSrc("src/ui/Card.tsx");
  const contextsSrc = readSrc("src/views/ContextsView.tsx");

  // AUI-3204: retryable lazy loader factory + ErrorBoundary on modals
  assert.ok(appSrc.includes("function createLazyViews()") && appSrc.includes("setLazyRetryGen"), "AUI-3204: retry recreates lazy wrappers");
  assert.ok(appSrc.includes('resetKey={`palette:${lazyRetryGen}`}'), "AUI-3204: CommandPaletteModal wrapped in ErrorBoundary");
  assert.ok(appSrc.includes('resetKey={`simulator:${context.id}:${lazyRetryGen}`}'), "AUI-3204: ActionSimulatorModal wrapped in ErrorBoundary");

  // AUI-3202, AUI-3203, AUI-3205, AUI-3214, AUI-3227, AUI-4104, AUI-4319, AUI-4321, AUI-4322, AUI-4399, AUI-4406, AUI-4411
  assert.ok(appSrc.includes('data-testid="header-brand-static"'), "AUI-3202: static brand without context");
  assert.ok(appSrc.includes("{isAdminContext ? <BuildIdentityPill announce={false} /> : null}"), "AUI-3203 & AUI-4411: single footer signature + single live announcement owner");
  assert.ok(appSrc.includes("onWizardClose={() => {"), "AUI-3205: /egress/new retained until wizard closes");
  assert.ok(appSrc.includes('showGlobalRefresh = Boolean(context && view !== "workspace_launch")'), "AUI-3227: global refresh hidden on workspace_launch");
  assert.ok(appSrc.includes('data-testid="header-context-mode"'), "AUI-4104: non-truncated mode badge on desktop header");
  assert.ok(appSrc.includes("toast.clear();\n          toast.info("), "AUI-4319: expired scope toasts cleared before expiry notice");
  assert.ok((appSrc.match(/setHealthOpen\(false\)/g) ?? []).length >= 5, "AUI-4321: health modal closed on context expiry/switch/logout");
  assert.ok(appSrc.includes("dismissedOnboardingKeys") && appSrc.includes("setDismissedOnboardingKeys(new Set())"), "AUI-4322: onboarding dismissal scoped & reset on signout");
  assert.ok(appSrc.includes("onBudgetRecovered={() => setReadBudgetStopped(false)}"), "AUI-4399: SupervisionView wired to clear shell budget banner");
  assert.ok(appSrc.includes("parseRoute(window.location.pathname, window.location.search"), "AUI-4406: live URL search captured on interruption");

  // AUI-4650, AUI-4713, AUI-4720, AUI-4722, AUI-4749, AUI-4785, AUI-4787, AUI-4846, AUI-4878
  assert.ok(!appSrc.includes("max-w-[1440px]"), "AUI-4650: header aligned on max-w-7xl");
  const { fr: frMessages } = loadI18nMessages();
  assert.ok(
    appSrc.includes("App.this_access_expires_in_71d605") &&
      frMessages["App.this_access_expires_in_71d605"]?.includes("Cet accès expire dans"),
    "AUI-4713: explicit remaining expiry label",
  );
  assert.ok(appSrc.includes('data-testid="header-context-expiring"') && appSrc.includes("<Clock"), "AUI-4720: clock icon + text when < 45s");
  assert.ok(appSrc.includes('data-testid="mobile-palette-btn"'), "AUI-4722: mobile touch trigger for command palette");
  assert.ok(appSrc.includes("text-[var(--ovpt-text-primary)]") && appSrc.includes("⌘K"), "AUI-4749: high-contrast kbd chip");
  assert.ok(appSrc.includes("min-h-[44px] w-full items-center"), "AUI-4785: mobile drawer items >= 44px");
  assert.ok(appSrc.includes("min-h-[44px] text-xs font-medium") && appSrc.includes("min-h-[44px] min-w-[44px]"), "AUI-4846: desktop nav & refresh >= 44px");

  // Cross-component polish
  assert.ok(appCss.includes(".ag-table tbody td,\n.ag-table tbody th"), "AUI-4609: tbody th row headers match td borders & hover");
  assert.ok(techSrc.includes("resolvedAriaLabel") && techSrc.includes("min-h-[44px]"), "AUI-4640/4751/4754: TechDetailsButton qualified aria-label & 44px height");
  assert.ok(dialogSrc.includes("min-h-[44px] min-w-[44px]"), "AUI-4725: dialog close button 44x44px");
  assert.ok(paletteSrc.includes('t("commandPaletteTitle")') && paletteSrc.includes("max-h-[296px]") && paletteSrc.includes("flex h-4 w-4 shrink-0 items-center"), "AUI-4724/4786/4787: palette labels, clean height, reserved icon column");
  assert.ok(simSrc.includes("const unknownAction =") && simSrc.includes('data-testid="simulator-unknown-action-warning"') && simSrc.includes("if (nextId === actionKind) return"), "AUI-3190/4611: simulator warns on unknown action & preserves target on same action");
  assert.ok(relSrc.includes("subscribeRelativeClock") && relSrc.includes("min-h-[24px]"), "AUI-4388/4389: shared expiry clock + >=24px disclosure summary");
  assert.ok(usageSrc.includes("onBlurCapture") && usageSrc.includes("isSingleEmptyFirstPage") && usageSrc.includes("min-h-[44px] h-11 rounded-xl"), "AUI-4415/4748/4752: UsageView blur tracking, empty-first layout, 44px page-size select");
  assert.ok(onboardSrc.includes("shrink-0") && onboardSrc.includes("canManageEgress"), "AUI-4649/4651: read-only onboarding step 2 + non-shrinking icon badge");
  assert.ok(cardSrc.includes("flex-wrap"), "AUI-4798: CardHeader wraps action cleanly on narrow viewports");
  assert.ok(
    contextsSrc.includes("summarizeContextOperations") &&
      contextsSrc.includes('can(ctx, "egress_policies_read")') &&
      !contextsSrc.includes("new Set(capabilities)") &&
      contextsSrc.includes("humanCapabilityLabel"),
    "AUI-4755/4806: ContextsView full-width org scope + operations-driven usage summary (zero capabilities lookup)",
  );
});

test("AUI-4806: ContextsView summarizes operations strictly from ctx.operations and never conflates grants_manage with network policies", () => {
  const grantsOnlyAdmin = {
    ...context("ctx-grants", "administration"),
    operations: catalogue({
      grants_manage: ["granted", "organization", "available"],
      egress_policies_read: ["not_granted", null, "available"],
      egress_grant_approve: ["not_granted", null, "available"],
      egress_grant_revoke: ["not_granted", null, "available"],
    }),
  };
  const ui = shallowView(
    "views/ContextsView",
    "ContextsView",
    {
      identity: {
        version: 1,
        principal: { kind: "human_local", installation_id: uuid, account_id: uuid },
        display_name: "Admin Test",
        authentication: { method: "local_credential", credential_id: uuid, expires_at: null },
        contexts: [grantsOnlyAdmin],
        contexts_complete: true,
        read_profiles: {
          broker_registry: "human_broker_registry_owned_v1",
          worker_registry: "human_worker_registry_owned_v1",
        },
      },
      activeContextId: null,
      loading: false,
      onSelect() {},
      onRefreshIdentity() {},
    },
    "fr",
  );
  try {
    const txt = textOf(ui.render());
    assert.ok(txt.includes("utilisateurs & partages"), `Expected users & sharing summary (got: ${txt})`);
    assert.equal(txt.includes("règles réseau"), false, "grants_manage alone must never announce network policies");
  } finally {
    ui.close();
  }
});
