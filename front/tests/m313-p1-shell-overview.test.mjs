// M313 Phase 1 — Frontend Cluster A (Shell, App, Auth/Theme, Contexts, Launch, Overview, BrandMark, Onboarding, i18n)
// Strict 1:1 nominative RED -> GREEN non-regression suite (1 test per id_r2).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { loadI18nMessages } from "./i18n-test-helper.mjs";
import { compileFunction, runInNewContext } from "node:vm";
import ts from "typescript";
import * as routerMod from "../src/router.ts";
import { parseGuardTelemetry } from "../src/guard-telemetry-model.ts";
import { catalogue, context, secondUuid, uuid } from "./human-fixtures.mjs";
import {
  localization,
  makeSummary,
  makeTrends,
  renderView,
  shallowView,
  textOf,
} from "./r2-view-harness.mjs";

const FRONT_ROOT = new URL("../", import.meta.url);
const readSrc = (rel) => readFileSync(new URL(rel, FRONT_ROOT), "utf8");

function loadTsxExports(relPath) {
  const file = new URL(relPath, FRONT_ROOT);
  const req = createRequire(file);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const exportsObj = {};
  compileFunction(outputText, ["exports", "require"])(exportsObj, (spec) => {
    if (spec === "lucide-react" || spec === "recharts") return new Proxy({}, { get: (_, k) => k });
    if (spec.endsWith(".tsx")) return new Proxy({}, { get: (_, k) => (k === "__esModule" ? true : () => null) });
    return req(spec);
  });
  return exportsObj;
}

function makeAdminCtx(overrides = {}) {
  return {
    ...context("a".repeat(64), "administration"),
    id: "ctx-admin-a",
    tenant_id: "entreprise-a",
    tenant_display_name: "Entreprise A",
    organization_scope: "org:entreprise-a",
    expires_at: "2099-01-01T00:00:00Z",
    capabilities: [
      "read_metadata",
      "read_tenant_metadata",
      "approve_launch",
      "approve_egress",
      "manage_memberships",
      "read_configuration",
    ],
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
    }),
    ...overrides,
  };
}

function makePersonalCtx(overrides = {}) {
  return {
    ...context("b".repeat(64), "personal"),
    id: "ctx-personal-a",
    tenant_id: "entreprise-a",
    tenant_display_name: "Entreprise A",
    organization_scope: "org:entreprise-a",
    expires_at: "2099-01-01T00:00:00Z",
    capabilities: ["read_metadata", "launch_session", "send_session_message", "stop_session"],
    operations: catalogue({
      resources_read: ["granted", "own_and_shared", "available"],
      session_launch: ["granted", "own_and_shared", "available"],
      session_message_send: ["granted", "own_and_shared", "available"],
    }),
    ...overrides,
  };
}

function makeRawTelemetry(overrides = {}) {
  return {
    version: 1,
    window: "7d",
    evaluated_at: "2026-12-28T12:00:00Z",
    verdicts: { allow: 3000, deny: 900, require_approval: 196 },
    latency_ms: { p50: 40, p95: 185, samples: 4096 },
    buckets: [
      {
        start_at: "2026-12-27T00:00:00Z",
        end_at: "2026-12-28T00:00:00Z",
        allow: 3000,
        deny: 900,
        require_approval: 196,
        count: 4096,
        p50_ms: 40,
        p95_ms: 185,
      },
    ],
    kill_switches: { active_count: 0, total_count: 0, recent: [] },
    egress: { blocked_count: 2, allowed_count: 10, active_grants: 1, recent_blocks: [] },
    coverage: {
      verdicts: { status: "observed", truncated: false, sample_limit: 4096 },
      egress: { status: "observed", truncated: false, sample_limit: 2000 },
      egress_grants: { status: "observed", truncated: false, sample_limit: 4096 },
      kill_switches: { status: "observed", truncated: false, sample_limit: 500 },
    },
    read_receipt: {
      request_id: uuid,
      audit_event_id: secondUuid,
      received_at: "2026-12-28T12:00:00Z",
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. R2-VIS-B-014 — WorkspaceLaunchView 1-based numbering & no double BrandMark
// ---------------------------------------------------------------------------

test("R2-VIS-B-014: WorkspaceLaunchView numbers steps 1..4 (or 1..3) with zero base-0 labels and hides duplicate BrandMark when hideBrandMark=true", async (t) => {
  const launchSrc = readSrc("src/views/WorkspaceLaunchView.tsx");
  const appSrc = readSrc("src/App.tsx");

  assert.doesNotMatch(launchSrc, /"0\. |étape 0|step 0/, "WorkspaceLaunchView must never contain base-0 step labels");
  assert.ok(
    appSrc.includes("hideBrandMark"),
    "App.tsx must pass hideBrandMark to WorkspaceLaunchView so header BrandMark is not duplicated",
  );

  // Auto-resolve mode (no workspaceId) -> steps 1..4, BrandMark hidden when hideBrandMark=true
  let failOnce = true;
  const api = {
    async ensurePersonalWorkspace() {
      if (failOnce) {
        failOnce = false;
        throw new Error("503 temporary");
      }
      return { workspace_id: uuid };
    },
    async persistentWorkspaceReadiness() {
      return { state: "RUNNING", ready: true, stage: "ready", expired: false, transition_active: false };
    },
    async issuePersistentWorkspaceUiTicket() {
      return {
        workspace_id: uuid,
        ticket: "tok",
        ui_origin: "https://ws-ai-guard.cloud.demo.ovpt.ai",
        launch_path: `/ui-proxy/workspaces/${uuid}/_auth/launch`,
      };
    },
  };

  const uiAuto = shallowView(
    "views/WorkspaceLaunchView",
    "WorkspaceLaunchView",
    { api, directUnleash: true, hideBrandMark: true, onBack() {} },
    "fr",
  );
  t.after(() => uiAuto.close());
  uiAuto.render();
  const autoNodes = await uiAuto.settle();
  const stepTextsAuto = ["resolve", "prepare", "ticket", "redirect"].map((id) =>
    textOf([autoNodes.find((n) => n["data-testid"] === `workspace-launch-step-${id}`)]),
  );
  assert.ok(stepTextsAuto[0].startsWith("1. "), `Step 1 must start with '1. ', got: ${stepTextsAuto[0]}`);
  assert.ok(stepTextsAuto[1].startsWith("2. "), `Step 2 must start with '2. ', got: ${stepTextsAuto[1]}`);
  assert.ok(stepTextsAuto[2].startsWith("3. "), `Step 3 must start with '3. ', got: ${stepTextsAuto[2]}`);
  assert.ok(stepTextsAuto[3].startsWith("4. "), `Step 4 must start with '4. ', got: ${stepTextsAuto[3]}`);
  const statusText = textOf([autoNodes.find((n) => n["data-testid"] === "workspace-launch-status")]);
  assert.ok(statusText.includes("étape 1"), `Failure status on resolve step must say 'étape 1', got: ${statusText}`);
  assert.ok(!statusText.includes("étape 0"), `Failure status must never say 'étape 0', got: ${statusText}`);
  assert.equal(
    autoNodes.find((n) => n.size === "md" && typeof n.tag !== "string"),
    undefined,
    "hideBrandMark=true must not mount inner BrandMark",
  );

  // Known workspaceId -> steps 1..3
  const uiKnown = shallowView(
    "views/WorkspaceLaunchView",
    "WorkspaceLaunchView",
    { api, workspaceId: uuid, hideBrandMark: true, onBack() {} },
    "fr",
  );
  t.after(() => uiKnown.close());
  const knownNodes = uiKnown.render();
  const stepTextsKnown = ["prepare", "ticket", "redirect"].map((id) =>
    textOf([knownNodes.find((n) => n["data-testid"] === `workspace-launch-step-${id}`)]),
  );
  assert.ok(stepTextsKnown[0].startsWith("1. "), `Known-id step 1 must start with '1. ', got: ${stepTextsKnown[0]}`);
  assert.ok(stepTextsKnown[1].startsWith("2. "), `Known-id step 2 must start with '2. ', got: ${stepTextsKnown[1]}`);
  assert.ok(stepTextsKnown[2].startsWith("3. "), `Known-id step 3 must start with '3. ', got: ${stepTextsKnown[2]}`);
});

// ---------------------------------------------------------------------------
// 2. R2-VIS-B-002 — OverviewView 12s timeout fallback + 503 lastGoodSummaryRef preservation
// ---------------------------------------------------------------------------

test("R2-VIS-B-002: OverviewView aborts after timeout with Direction 1 retry card and preserves lastGoodSummaryRef on transient 503", async (t) => {
  const overviewSrc = readSrc("src/views/OverviewView.tsx");
  assert.ok(
    overviewSrc.includes("12_000") && overviewSrc.includes("lastGoodSummaryRef"),
    "OverviewView must enforce 12_000 ms timeout and maintain lastGoodSummaryRef",
  );

  // 1) Hanging summary times out -> exits skeleton, shows Direction 1 fallback card + Retry button that recovers
  let attempt = 0;
  const freshSummary = makeSummary("24h", "2026-12-28T12:00:00Z", 42);
  const hangingApi = {
    readBudgetStopped: false,
    allowReadAfterOperatorAction() {},
    summary: async (_win, signal) => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      return freshSummary;
    },
    journalTrends: async () => null,
    guardTelemetry: async () => null,
    pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
  };

  const uiTimeout = shallowView(
    "views/OverviewView",
    "OverviewView",
    {
      api: hangingApi,
      context: makeAdminCtx(),
      refreshSignal: 0,
      onboardingDismissed: true,
      loadTimeoutMs: 25,
      onNavigate() {},
      onAccessDoubt() {},
    },
    "fr",
  );
  t.after(() => uiTimeout.close());
  uiTimeout.render();
  await new Promise((r) => setTimeout(r, 60));
  const timedOutNodes = uiTimeout.render();

  assert.equal(
    timedOutNodes.find((n) => n.count === 4 && typeof n.tag !== "string"),
    undefined,
    "OverviewView must exit skeleton state after timeout",
  );
  const fallbackCard = timedOutNodes.find((n) => n["data-testid"] === "overview-error-fallback");
  assert.ok(fallbackCard, "OverviewView must render explicit Direction 1 timeout/error fallback card");
  const retryBtn = timedOutNodes.find((n) => n["data-testid"] === "overview-error-retry-btn");
  assert.ok(retryBtn, "Fallback card must expose explicit Retry button");

  await retryBtn.onClick();
  const recoveredNodes = await uiTimeout.settle();
  assert.equal(recoveredNodes.find((n) => n["data-testid"] === "overview-error-fallback"), undefined);
  assert.equal(recoveredNodes.find((n) => n.key === "decisions")?.value, "42");

  // 2) Subsequent transient 503 preserves lastGoodSummaryRef KPIs + shows discreet 503 banner
  let callNum = 0;
  const props503 = {
    api: {
      readBudgetStopped: false,
      allowReadAfterOperatorAction() {},
      summary: async () => {
        callNum += 1;
        if (callNum === 1) return freshSummary;
        const err = new Error("Service temporarily unavailable (503)");
        err.status = 503;
        throw err;
      },
      journalTrends: async () => null,
      guardTelemetry: async () => null,
      pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
    },
    context: makeAdminCtx(),
    refreshSignal: 0,
    onboardingDismissed: true,
    onNavigate() {},
    onAccessDoubt() {},
  };
  const ui503 = shallowView("views/OverviewView", "OverviewView", props503, "fr");
  t.after(() => ui503.close());
  ui503.render();
  let nodes503 = await ui503.settle();
  assert.equal(nodes503.find((n) => n.key === "decisions")?.value, "42");

  props503.refreshSignal = 1;
  ui503.render();
  nodes503 = await ui503.settle();
  assert.equal(
    nodes503.find((n) => n.key === "decisions")?.value,
    "42",
    "Transient 503 must preserve last valid summary KPIs",
  );
  const staleBanner = nodes503.find((n) => n["data-testid"] === "overview-stale-fallback-banner");
  assert.ok(staleBanner, "Transient 503 must render discreet stale-data banner");
  const bannerTxt = textOf([staleBanner]);
  assert.ok(
    bannerTxt.includes("Données de la dernière lecture") && bannerTxt.includes("503"),
    `Stale banner must mention last read and 503, got: ${bannerTxt}`,
  );
});

// ---------------------------------------------------------------------------
// 3. R2-VIS-B-003 — Mobile header collision fix on /contexts (!context)
// ---------------------------------------------------------------------------

test("R2-VIS-B-003: App header keeps utility buttons hidden below sm even when !context, exposes mobile controls in identity dropdown, and enforces gap-2 + min-w-0", () => {
  const appSrc = readSrc("src/App.tsx");
  const headerBlock = appSrc.slice(appSrc.indexOf("<header "), appSrc.indexOf("</header>"));

  assert.ok(
    headerBlock.includes("justify-between gap-2") && headerBlock.includes("min-w-0"),
    "Header row must enforce min-w-0 and gap-2 separation between brand and actions",
  );

  for (const testId of [
    "nav-refresh-btn",
    "header-palette-btn",
    "header-lang-toggle",
    "header-theme-toggle",
  ]) {
    const start = headerBlock.indexOf(`data-testid="${testId}"`);
    assert.ok(start >= 0, `Header must contain ${testId}`);
    const slice = headerBlock.slice(start, start + 350);
    assert.ok(
      !slice.includes('context ? "hidden'),
      `${testId} must NOT switch to inline-flex below sm when !context`,
    );
    assert.ok(
      slice.includes("hidden sm:inline-flex") || slice.includes("hidden md:inline-flex"),
      `${testId} must stay hidden below sm on mobile (got: ${slice})`,
    );
  }

  const dropdownStart = headerBlock.indexOf('data-testid="header-identity-dropdown-content"');
  const dropdownBlock = headerBlock.slice(dropdownStart);
  assert.ok(
    dropdownBlock.includes('data-testid="identity-menu-lang-toggle"') &&
      dropdownBlock.includes('data-testid="identity-menu-theme-toggle"') &&
      dropdownBlock.includes('data-testid="identity-menu-palette-btn"') &&
      dropdownBlock.includes('data-testid="identity-menu-refresh-btn"'),
    "Identity dropdown must expose mobile Lang/Theme/Search/Refresh controls for /contexts",
  );
});

// ---------------------------------------------------------------------------
// 4. R2-VIS-B-005 — F5 /overview context restoration via sessionStorage + RBAC toast
// ---------------------------------------------------------------------------

test("R2-VIS-B-005: router persists non-secret selected context ID in sessionStorage, restores compatible context on F5 /overview, clears on logout, and App shows explicit RBAC toast", () => {
  assert.equal(typeof routerMod.selectedContextStorageKey, "function", "selectedContextStorageKey must be exported");
  assert.equal(typeof routerMod.saveSelectedContextId, "function", "saveSelectedContextId must be exported");
  assert.equal(typeof routerMod.readSelectedContextId, "function", "readSelectedContextId must be exported");
  assert.equal(typeof routerMod.clearSelectedContextId, "function", "clearSelectedContextId must be exported");

  const mem = new Map();
  const mockStorage = {
    get length() { return mem.size; },
    key: (i) => Array.from(mem.keys())[i] ?? null,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };

  const principal = { kind: "human_oidc", issuer: "https://sso.ovpt.test/realms/demo", subject: "user1-entrepriseA" };
  const key = routerMod.selectedContextStorageKey(principal);
  assert.ok(key.startsWith("aiguard:ctx:"), `Storage key must start with aiguard:ctx:, got: ${key}`);
  assert.ok(!key.includes("[object Object]"), "Storage key must serialize principal deterministically");

  routerMod.saveSelectedContextId(principal, "ctx-admin-a", mockStorage);
  assert.equal(routerMod.readSelectedContextId(principal, mockStorage), "ctx-admin-a");
  assert.equal(mem.size, 1, "Only the non-secret context id must be stored");

  // Exercise string, human_local, null/empty/throwing storage, and prefix-sweep branches for full router coverage
  assert.equal(routerMod.selectedContextStorageKey("raw-user"), "aiguard:ctx:raw-user");
  const localPrincipal = { kind: "human_local", installation_id: "inst-1", account_id: "acc-1" };
  assert.equal(routerMod.selectedContextStorageKey(localPrincipal), "aiguard:ctx:human_local:inst-1:acc-1");
  routerMod.saveSelectedContextId(localPrincipal, "", mockStorage);
  routerMod.saveSelectedContextId(localPrincipal, "ctx-local", null);
  assert.equal(routerMod.readSelectedContextId(localPrincipal, null), null);
  routerMod.clearSelectedContextId(localPrincipal, null);
  mem.set("unrelated:key", "keep");
  routerMod.saveSelectedContextId(localPrincipal, "ctx-local", mockStorage);
  routerMod.clearSelectedContextId(null, mockStorage);
  assert.equal(mem.get("unrelated:key"), "keep");
  assert.equal(routerMod.readSelectedContextId(localPrincipal, mockStorage), null);
  const throwingStorage = {
    get length() { throw new Error("denied"); },
    key() { throw new Error("denied"); },
    getItem() { throw new Error("denied"); },
    setItem() { throw new Error("denied"); },
    removeItem() { throw new Error("denied"); },
  };
  routerMod.saveSelectedContextId(principal, "ctx-err", throwingStorage);
  assert.equal(routerMod.readSelectedContextId(principal, throwingStorage), null);
  routerMod.clearSelectedContextId(principal, throwingStorage);

  routerMod.clearSelectedContextId(principal, mockStorage);
  assert.equal(routerMod.readSelectedContextId(principal, mockStorage), null);

  const appExports = loadTsxExports("src/App.tsx");
  assert.equal(typeof appExports.pickRestoredContextForConnect, "function", "pickRestoredContextForConnect must be exported from App.tsx");

  const adminCtx = makeAdminCtx();
  const personalCtx = makePersonalCtx();

  // Case A: Stored admin context restored on F5 /overview
  const restoredA = appExports.pickRestoredContextForConnect(
    [adminCtx, personalCtx],
    "ctx-admin-a",
    "/overview",
    "overview",
  );
  assert.equal(restoredA?.id, "ctx-admin-a", "Saved compatible admin context must restore on F5 /overview");

  // Case B: Saved personal context is incompatible with /overview -> falls back to compatible admin context
  const restoredB = appExports.pickRestoredContextForConnect(
    [personalCtx, adminCtx],
    "ctx-personal-a",
    "/overview",
    "overview",
  );
  assert.equal(restoredB?.id, "ctx-admin-a", "Deep link /overview must pick compatible administration context");

  // Case C: Fresh login on / with no saved context -> returns null (lands on /contexts)
  const restoredC = appExports.pickRestoredContextForConnect([adminCtx, personalCtx], null, null, "root");
  assert.equal(restoredC, null, "Fresh multi-context login on / must stay on /contexts");

  // Case D: App.tsx wires saveSelectedContextId, clearSelectedContextId, and RBAC toast on admin-only redirect
  const appSrc = readSrc("src/App.tsx");
  assert.ok(appSrc.includes("saveSelectedContextId("), "App.tsx must persist selected context ID");
  assert.ok(appSrc.includes("clearSelectedContextId("), "App.tsx must clear stored context ID on sign out");
  const { fr: frDict } = loadI18nMessages();
  assert.ok(
    appSrc.includes("App.administration_access_requir_c1c9d8") &&
      frDict["App.administration_access_requir_c1c9d8"]?.includes("Accès réservé à l’administration"),
    "App.tsx must display explicit RBAC toast when redirecting non-admin away from admin route",
  );
});

// ---------------------------------------------------------------------------
// 5. R2-V1-AUI-1560 — Shared contract: approvals badge unavailable state ("!", never "0")
// ---------------------------------------------------------------------------

test("R2-V1-AUI-1560: App.tsx formats unavailable/error approvals badge as '!' (never '0') with explicit FR/EN aria-label and OverviewView propagates count:null error:true on failure", async (t) => {
  const appExports = loadTsxExports("src/App.tsx");
  assert.equal(typeof appExports.formatApprovalsBadge, "function", "formatApprovalsBadge must be exported from App.tsx");

  const errFr = appExports.formatApprovalsBadge({ count: null, malformedCount: 0, error: true }, "fr");
  assert.equal(errFr.badge, "!", "Unavailable approvals must display '!' badge, never '0'");
  assert.equal(errFr.badgeAriaLabel, "Validations en attente : état indisponible");

  const errEn = appExports.formatApprovalsBadge({ count: null, malformedCount: 0, error: true }, "en");
  assert.equal(errEn.badge, "!");
  assert.equal(errEn.badgeAriaLabel, "Pending approvals: status unavailable");

  const zeroFr = appExports.formatApprovalsBadge({ count: 0, malformedCount: 0, error: false }, "fr");
  assert.equal(zeroFr.badge, undefined);

  const appSrc = readSrc("src/App.tsx");
  assert.ok(
    appSrc.includes("count: number | null") && appSrc.includes("error = false"),
    "App.tsx updateApprovalsBadge must accept count: number | null and error?: boolean",
  );

  const reported = [];
  const ui = shallowView(
    "views/OverviewView",
    "OverviewView",
    {
      api: {
        readBudgetStopped: false,
        summary: async () => makeSummary("24h", "2026-12-28T12:00:00Z", 5),
        journalTrends: async () => null,
        guardTelemetry: async () => null,
        pendingApprovals: async () => {
          throw new Error("503 approvals down");
        },
      },
      context: makeAdminCtx(),
      refreshSignal: 0,
      onboardingDismissed: true,
      onNavigate() {},
      onAccessDoubt() {},
      onPendingApprovalsState: (state) => reported.push(state),
    },
    "fr",
  );
  t.after(() => ui.close());
  ui.render();
  await ui.settle();
  assert.deepEqual(
    reported.at(-1),
    { count: null, malformedCount: 0, error: true },
    "OverviewView must propagate { count: null, malformedCount: 0, error: true } when pendingApprovals fails",
  );
});

// ---------------------------------------------------------------------------
// 6. R2-V1-AUI-1691 — verdictsTruncated shown on 30d when 7d telemetry series is truncated
// ---------------------------------------------------------------------------

test("R2-V1-AUI-1691: OverviewView renders verdictsTruncated banner on 30d period when rendered 7d telemetry verdicts are truncated", async (t) => {
  const truncated7d = parseGuardTelemetry(
    makeRawTelemetry({
      window: "7d",
      coverage: {
        verdicts: { status: "observed", truncated: true, sample_limit: 4096 },
        egress: { status: "observed", truncated: false, sample_limit: 2000 },
        egress_grants: { status: "observed", truncated: false, sample_limit: 4096 },
        kill_switches: { status: "observed", truncated: false, sample_limit: 500 },
      },
    }),
    "7d",
  );
  const ui = shallowView(
    "views/OverviewView",
    "OverviewView",
    {
      api: {
        readBudgetStopped: false,
        summary: async (win) => makeSummary(win, "2026-12-28T12:00:00Z", 120),
        journalTrends: async () => null,
        guardTelemetry: async () => truncated7d,
        pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
      },
      context: makeAdminCtx(),
      refreshSignal: 0,
      onboardingDismissed: true,
      onNavigate() {},
      onAccessDoubt() {},
    },
    "fr",
  );
  t.after(() => ui.close());
  ui.render();
  let nodes = await ui.settle();

  // Switch period to 30d (telemetry remains 7d window -> telemetry.window !== period)
  nodes.find((n) => n["data-testid"] === "overview-period-30d").onClick();
  ui.render();
  nodes = await ui.settle();

  const truncatedBanner = nodes.find((n) => n["data-testid"] === "overview-verdicts-truncated");
  assert.ok(
    truncatedBanner,
    "R2-V1-AUI-1691: overview-verdicts-truncated must render on 30d when rendered 7d telemetry is truncated",
  );
});

// ---------------------------------------------------------------------------
// 7. R2-V1-AUI-1722 — readBudgetStopped banner shown even when context is null
// ---------------------------------------------------------------------------

test("R2-V1-AUI-1722: App.tsx renders read-budget-banner whenever readBudgetStopped is true even when context is null", () => {
  const appSrc = readSrc("src/App.tsx");
  assert.ok(
    !appSrc.includes("{readBudgetStopped && context ?"),
    "App.tsx must not gate read-budget-banner on context truthiness",
  );
  assert.ok(
    appSrc.includes("{readBudgetStopped ? (") && appSrc.includes('data-testid="read-budget-banner"'),
    "App.tsx must render read-budget-banner solely on readBudgetStopped",
  );
});

// ---------------------------------------------------------------------------
// 8. R2-V1-AUI-2657 — React 19 boolean inert={ssoRenewing} & top-layer dialog suspension
// ---------------------------------------------------------------------------

test("R2-V1-AUI-2657: App.tsx passes boolean inert={ssoRenewing} (never empty string) and closes open top-layer <dialog> elements during ssoRenewing", () => {
  const appSrc = readSrc("src/App.tsx");
  assert.ok(
    !appSrc.includes('inert: ""'),
    "App.tsx must never pass empty string to React 19 boolean inert prop",
  );
  assert.ok(
    appSrc.includes("inert={ssoRenewing}"),
    "App.tsx must pass boolean inert={ssoRenewing}",
  );
  assert.ok(
    appSrc.includes('querySelectorAll<HTMLDialogElement>("dialog[open]")') ||
      appSrc.includes('querySelectorAll("dialog[open]")'),
    "App.tsx must close/suspend open top-layer <dialog> elements while ssoRenewing",
  );
});

// ---------------------------------------------------------------------------
// 9. R2-VIS-B-006 — ContextsView titles, primary admin badge, CTAs, tucked TTL/capabilities, i18n, mono-context auto-redirect
// ---------------------------------------------------------------------------

test("R2-VIS-B-006: ContextsView distinguishes Administration/Personal titles & CTAs, tucks TTL/capabilities in TechDetails, uses 'Actualiser mes accès', and App auto-redirects mono-context accounts", (t) => {
  const frI18n = localization("fr");
  assert.equal(frI18n.t("rereadAccess"), "Actualiser mes accès", "rereadAccess must be renamed to 'Actualiser mes accès'");

  const adminCtx = makeAdminCtx();
  const personalCtx = makePersonalCtx();
  const ui = shallowView(
    "views/ContextsView",
    "ContextsView",
    {
      identity: {
        version: 1,
        principal: { kind: "human_local", installation_id: secondUuid, account_id: uuid },
        display_name: "Alice Admin",
        authentication: { method: "local_credential", credential_id: uuid, expires_at: null },
        contexts: [adminCtx, personalCtx],
        contexts_complete: true,
        read_profiles: {
          broker_registry: "human_broker_registry_owned_v1",
          worker_registry: "human_worker_registry_owned_v1",
        },
      },
      activeContextId: null,
      loading: false,
      onSelect() {},
      onOpenUnleashDirect() {},
      onRefreshIdentity() {},
    },
    "fr",
  );
  t.after(() => ui.close());
  const nodes = ui.render();

  const h2Texts = nodes.filter((n) => n.tag === "h2").map((n) => textOf([n]));
  assert.ok(h2Texts.includes("Administration · Entreprise A"), `Admin card title missing (got: ${h2Texts.join(" | ")})`);
  assert.ok(h2Texts.includes("Espace personnel · Entreprise A"), `Personal card title missing (got: ${h2Texts.join(" | ")})`);

  const adminCta = textOf([nodes.find((n) => n["data-testid"] === "context-enter-administration")]);
  const personalCta = textOf([nodes.find((n) => n["data-testid"] === "context-enter-personal")]);
  assert.ok(adminCta.includes("Ouvrir la console d’administration"), `Admin CTA wrong: ${adminCta}`);
  assert.ok(personalCta.includes("Accéder à mon atelier sécurisé"), `Personal CTA wrong: ${personalCta}`);

  // Primary Volt accent badge on Administration, neutral on Personal
  const badges = nodes.filter((n) => n.tone !== undefined && typeof n.tag !== "string");
  assert.ok(
    badges.some((b) => b.tone === "accent" && textOf([b]).includes("Administration")),
    "Administration badge must carry primary accent tone",
  );
  assert.equal(
    badges.some((b) => b.tone === "accent" && textOf([b]).includes("Personnel")),
    false,
    "Personal badge must not carry primary accent tone over Administration",
  );

  // TTL and capability count must NOT be exposed directly on the card surface; must be inside symmetrical TechDetailsButton on BOTH cards
  const visibleTxt = textOf(nodes);
  assert.equal(visibleTxt.includes("Expire dans"), false, "Technical TTL must be tucked into TechDetails, not inline on card");
  assert.equal(visibleTxt.includes("capacités accordées"), false, "Capability count must be tucked into TechDetails, not inline on card");

  const techButtons = nodes.filter((n) => Array.isArray(n.entries) && typeof n.label === "string");
  assert.equal(techButtons.length, 2, "Both Admin and Personal cards must render symmetrical TechDetailsButton");
  for (const btn of techButtons) {
    assert.ok(
      btn.entries.some((e) => String(e.value).includes("Expire dans")),
      "TechDetailsButton entries must include TTL",
    );
    assert.ok(
      btn.entries.some((e) => String(e.value).includes("capacité")),
      "TechDetailsButton entries must include capabilities count",
    );
  }

  // App.tsx auto-redirects mono-context accounts away from /contexts
  const appSrc = readSrc("src/App.tsx");
  assert.ok(
    appSrc.includes("identity.contexts.length !== 1") &&
      appSrc.includes('if (context && view !== "contexts") return;'),
    "App.tsx must auto-redirect single-context accounts without showing /contexts",
  );
});

// ---------------------------------------------------------------------------
// 10. R2-VIS-B-007 — theme-init.js, theme-sync.js, App.tsx follow prefers-color-scheme & shared domain
// ---------------------------------------------------------------------------

test("R2-VIS-B-007: theme-init.js, theme-sync.js, and App.tsx default to system prefers-color-scheme when unset and persist shared domain cookie", () => {
  const themeInitSrc = readSrc("public/theme-init.js");
  const themeSyncSrc = readSrc("public/theme-sync.js");

  // Run theme-init.js with NO cookie, NO localStorage, prefers-color-scheme: dark
  const initDataset = {};
  const initMeta = { content: "" };
  runInNewContext(themeInitSrc, {
    window: {
      matchMedia: (q) => ({ matches: q.includes("dark") }),
    },
    localStorage: { getItem: () => null },
    document: {
      cookie: "",
      documentElement: { dataset: initDataset },
      querySelector: () => initMeta,
    },
  });
  assert.equal(initDataset.theme, "dark", "theme-init.js must resolve dark when prefers-color-scheme: dark and no preference stored");
  assert.equal(initDataset.themePreference, "system", "theme-init.js default preference must be 'system'");

  // Run theme-sync.js with NO cookie, NO localStorage, prefers-color-scheme: dark
  const syncDataset = {};
  const syncSandbox = {
    window: {
      location: { hostname: "ai-guard.cloud.demo.ovpt.ai", protocol: "https:" },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      matchMedia: (q) => ({ matches: q.includes("dark"), addEventListener() {} }),
      addEventListener() {},
      dispatchEvent() {},
    },
    document: {
      cookie: "",
      documentElement: { dataset: syncDataset },
      querySelector: () => ({ getAttribute: () => null, setAttribute() {} }),
    },
  };
  syncSandbox.window.document = syncSandbox.document;
  runInNewContext(themeSyncSrc, syncSandbox);
  const api = syncSandbox.OvptTheme ?? syncSandbox.window.OvptTheme;
  assert.equal(api.getPreference(), "system", "theme-sync.js DEFAULT_PREFERENCE must be 'system'");
  assert.equal(api.getTheme(), "dark", "theme-sync.js must follow prefers-color-scheme: dark when unset");

  // App.tsx shared domain cookie helper for writePersistedThemeFallback
  const appExports = loadTsxExports("src/App.tsx");
  assert.equal(typeof appExports.resolveSharedThemeCookieDomain, "function");
  assert.equal(appExports.resolveSharedThemeCookieDomain("ai-guard.cloud.demo.ovpt.ai"), ".demo.ovpt.ai");
  assert.equal(appExports.resolveSharedThemeCookieDomain("ai-guard.qa.k8s.home.arpa"), ".qa.k8s.home.arpa");
  assert.equal(appExports.resolveSharedThemeCookieDomain("localhost"), null);
});

// ---------------------------------------------------------------------------
// 11. R2-VIS-B-009 — OverviewView above-the-fold KPIs, compact collapsible freshness pill, collapsed onboarding when >=1 step done, 1-line workers subtext, no mobile middot
// ---------------------------------------------------------------------------

test("R2-VIS-B-009: OverviewView places 4 KPIs immediately under page header, merges freshness/partial telemetry in collapsible pill, collapses OnboardingGuide when >=1 step done, and simplifies workers card", async (t) => {
  const zeroTel = parseGuardTelemetry(
    makeRawTelemetry({
      window: "24h",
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
  const s = makeSummary("24h", "2026-12-28T12:00:00Z", 0);
  s.sections.workers = {
    status: "ready",
    coverage: "complete_registry",
    data: {
      by_state: { reserved: "0", preparing: "0", created: "0", start_issued: "0", running: "2", stopping: "0", terminal: "0" },
      quota_held: "2",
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
        guardTelemetry: async () => zeroTel,
        pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
        egressPolicies: async () => ({ items: [] }),
      },
      context: makeAdminCtx({ launch_approve: ["not_granted", null, "available"] }),
      refreshSignal: 0,
      versionsMatched: true,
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
  let nodes = await ui.settle();

  // KPI grid must appear BEFORE OnboardingGuide (immediately below page header!)
  const kpiIdx = nodes.findIndex((n) => n["data-testid"] === "overview-kpi-grid");
  const onboardingIdx = nodes.findIndex((n) => typeof n.onDismiss === "function" && "versionsMatched" in n);
  assert.ok(kpiIdx >= 0 && onboardingIdx > kpiIdx, `KPI grid (${kpiIdx}) must precede OnboardingGuide (${onboardingIdx})`);

  // Freshness & partial telemetry merged in compact collapsible pill (collapsed by default)
  const freshnessToggle = nodes.find((n) => n["data-testid"] === "overview-freshness-toggle");
  assert.ok(freshnessToggle, "Compact collapsible freshness+telemetry toggle must exist in title bar");
  assert.equal(freshnessToggle["aria-expanded"], false, "Freshness+partial telemetry details must be collapsed by default");
  freshnessToggle.onClick();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "overview-freshness-toggle")["aria-expanded"], true);

  // Workers registry KPI sublabel is concise (no 6-state jargon inline); technical details live in disclosure
  const workersKpi = nodes.find((n) => n.key === "workers-kpi" || (n.label && String(n.label).includes("registre")));
  assert.ok(workersKpi, "Workers registry KPI card must render");
  assert.ok(
    !String(workersKpi.sublabel ?? "").includes("6 états inclus"),
    `Workers KPI card sublabel must be a clean 1-line summary without 6-state jargon (got: ${workersKpi.sublabel})`,
  );
  assert.ok(
    nodes.find((n) => n["data-testid"] === "overview-workers-scope-details"),
    "Technical registry worker scope details must live in a collapsed disclosure",
  );

  // OnboardingGuide collapses by default on all viewports when >= 1 step is completed
  const guideUi = shallowView(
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
    "fr",
  );
  t.after(() => guideUi.close());
  const guideNodes = guideUi.render();
  const grid = guideNodes.find((n) => n["data-testid"] === "onboarding-steps-grid");
  assert.ok(
    grid && String(grid.className).includes("md:grid"),
    `M321 LEV-21: OnboardingGuide with 1/3 completed steps must remain accessible on desktop until full completion (got className: ${grid?.className})`,
  );

  const completeGuideUi = shallowView(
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
    "fr",
  );
  t.after(() => completeGuideUi.close());
  const completeGrid = completeGuideUi.render().find((n) => n["data-testid"] === "onboarding-steps-grid");
  assert.ok(
    completeGrid && String(completeGrid.className).includes("hidden") && !String(completeGrid.className).includes("md:grid"),
    `M321 LEV-21: OnboardingGuide with 3/3 completed steps must auto-collapse even on desktop (got className: ${completeGrid?.className})`,
  );
});

// ---------------------------------------------------------------------------
// 12. R2-VIS-B-012 — Rename "Reçu des tendances" -> "Preuve d’intégrité" & zero jargon
// ---------------------------------------------------------------------------

test("R2-VIS-B-012: OverviewView uses 'Preuve d’intégrité' instead of 'Reçu des tendances' and scoped files have zero 'Reçu de page' / 'Reçu des tendances' / 'Jev'", async (t) => {
  for (const rel of [
    "src/views/OverviewView.tsx",
    "src/views/ContextsView.tsx",
    "src/views/LoginView.tsx",
    "src/views/WorkspaceLaunchView.tsx",
    "src/App.tsx",
    "src/i18n/index.tsx",
    "src/i18n/locales/fr.json",
    "src/i18n/locales/en.json",
  ]) {
    const src = readSrc(rel);
    assert.doesNotMatch(src, /Reçu des tendances|Reçu de page|\bJev\b/, `${rel} must not contain 'Reçu des tendances', 'Reçu de page', or 'Jev'`);
  }

  const ui = shallowView(
    "views/OverviewView",
    "OverviewView",
    {
      api: {
        readBudgetStopped: false,
        summary: async () => makeSummary("24h", "2026-12-28T12:00:00Z", 5),
        journalTrends: async () => makeTrends("24h", "2026-12-28T12:00:00Z", 2),
        guardTelemetry: async () => null,
        pendingApprovals: async () => ({ items: [], malformed_count: 0 }),
      },
      context: makeAdminCtx(),
      refreshSignal: 0,
      onboardingDismissed: true,
      onNavigate() {},
      onAccessDoubt() {},
    },
    "fr",
  );
  t.after(() => ui.close());
  ui.render();
  const nodes = await ui.settle();
  const integrityBtn = nodes.find((n) => n.label === "Preuve d’intégrité");
  assert.ok(integrityBtn, "OverviewView trends proof button must be labeled 'Preuve d’intégrité'");
});

// ---------------------------------------------------------------------------
// 13. R2-V1-AUI-1668 — Dedicated h1[data-view-heading] focus transfer without 600ms cutoff
// ---------------------------------------------------------------------------

test("R2-V1-AUI-1668: App.tsx targets visible h1[data-view-heading] without 600ms cutoff and scoped views expose data-view-heading + tabIndex={-1}", () => {
  const appSrc = readSrc("src/App.tsx");
  assert.ok(appSrc.includes('h1[data-view-heading]'), "App.tsx must target h1[data-view-heading]");
  assert.ok(!appSrc.includes("}, 600);"), "App.tsx focus transfer must not abandon observation after 600ms");

  const appExports = loadTsxExports("src/App.tsx");
  assert.equal(typeof appExports.findVisibleViewHeading, "function");

  const makeMockHeading = (attrs = {}, hidden = false) => ({
    hidden,
    parentElement: null,
    hasAttribute: (k) => k in attrs,
    getAttribute: (k) => attrs[k] ?? null,
    closest: () => null,
  });
  const hiddenDedicated = makeMockHeading({ "data-view-heading": "" }, true);
  const visibleDedicated = makeMockHeading({ "data-view-heading": "" }, false);
  const genericH1 = makeMockHeading({}, false);
  const mockRoot = {
    querySelectorAll(sel) {
      if (sel === "h1[data-view-heading]") return [hiddenDedicated, visibleDedicated];
      return [genericH1, hiddenDedicated, visibleDedicated];
    },
  };
  assert.equal(
    appExports.findVisibleViewHeading(mockRoot),
    visibleDedicated,
    "findVisibleViewHeading must skip hidden headings and select visible h1[data-view-heading]",
  );

  for (const rel of [
    "src/views/OverviewView.tsx",
    "src/views/ContextsView.tsx",
    "src/views/WorkspaceLaunchView.tsx",
    "src/views/LoginView.tsx",
  ]) {
    const src = readSrc(rel);
    assert.ok(src.includes("data-view-heading"), `${rel} must tag main h1 with data-view-heading`);
    assert.ok(src.includes("tabIndex={-1}") || src.includes('"tabindex", "-1"'), `${rel} must set tabIndex={-1} on main h1`);
  }
});

// ---------------------------------------------------------------------------
// 14. R2-V1-AUI-1684 — OnboardingGuide step 'try' completed on workspace/session open too
// ---------------------------------------------------------------------------

test("R2-V1-AUI-1684: OnboardingGuide marks step 3 ('try') done when hasOpenedWorkspaceOrSession is true even without simulation", (t) => {
  const ui = shallowView(
    "components/OnboardingGuide",
    "OnboardingGuide",
    {
      versionsMatched: false,
      egressPolicyStatus: "none",
      canManageEgress: true,
      hasSimulatedAction: false,
      hasOpenedWorkspaceOrSession: true,
      onOpenHealth() {},
      onOpenEgressWizard() {},
      onOpenSimulator() {},
      onOpenSessions() {},
      onDismiss() {},
    },
    "fr",
  );
  t.after(() => ui.close());
  const nodes = ui.render();
  const progress = textOf([nodes.find((n) => n["data-testid"] === "onboarding-mobile-progress")]);
  assert.equal(progress.trim(), "1/3", "Step 3 must count as completed when hasOpenedWorkspaceOrSession=true");

  const overviewSrc = readSrc("src/views/OverviewView.tsx");
  const appSrc = readSrc("src/App.tsx");
  assert.ok(overviewSrc.includes("hasOpenedWorkspaceOrSession"), "OverviewView must pass hasOpenedWorkspaceOrSession to OnboardingGuide");
  assert.ok(appSrc.includes("hasOpenedWorkspaceOrSession"), "App.tsx must track and pass hasOpenedWorkspaceOrSession to OverviewView");
});

// ---------------------------------------------------------------------------
// 15. R2-VIS-B-013 — Role badge visible from xl, profile pill xl:max-w-[240px], mobile drawer sticky footer
// ---------------------------------------------------------------------------

test("R2-VIS-B-013: App header shows short role badge from xl:inline-flex with xl:max-w-[240px] profile pill and mobile drawer pins Theme/Lang/Refresh in sticky bottom-0 footer", () => {
  const appSrc = readSrc("src/App.tsx");
  const headerBlock = appSrc.slice(appSrc.indexOf("<header "), appSrc.indexOf("</header>"));
  const drawerBlock = appSrc.slice(appSrc.indexOf('dataTestId="mobile-nav-drawer"'), appSrc.indexOf('id="main-content"'));

  assert.ok(headerBlock.includes("xl:max-w-[240px]"), "Profile pill must widen to xl:max-w-[240px]");
  const modeIdx = headerBlock.indexOf('data-testid="header-context-mode"');
  assert.ok(modeIdx >= 0);
  const modeBlock = headerBlock.slice(modeIdx, modeIdx + 700);
  assert.ok(modeBlock.includes("hidden xl:inline-flex"), "header-context-mode must be visible from xl (>=1280px)");
  const { fr: frLabels } = loadI18nMessages();
  assert.ok(
    modeBlock.includes('"Admin"') &&
      modeBlock.includes('t("App.personal_452181")') &&
      frLabels["App.personal_452181"] === "Perso",
    "header-context-mode must render short Admin/Perso labels at xl",
  );

  assert.ok(drawerBlock.includes("flex-col"), "Mobile drawer must use flex-col structure");
  assert.ok(drawerBlock.includes("flex-1 overflow-y-auto"), "Mobile drawer navigation region must be scrollable");
  assert.ok(drawerBlock.includes("sticky bottom-0"), "Mobile drawer footer must use sticky bottom-0");
  const footerIdx = drawerBlock.indexOf("sticky bottom-0");
  const footerBlock = drawerBlock.slice(footerIdx);
  assert.ok(
    footerBlock.includes("mobile-theme-toggle") &&
      footerBlock.includes("mobile-lang-toggle") &&
      footerBlock.includes("mobile-refresh-btn"),
    "Mobile drawer sticky footer must group Theme, Language, and Refresh",
  );
});

// ---------------------------------------------------------------------------
// 16. R2-AIG-016 — BrandMark explicit intrinsic width/height on both <img>
// ---------------------------------------------------------------------------

test("R2-AIG-016: BrandMark renders exact intrinsic width=721 and height=128 on both light and dark <img> elements while keeping w-auto", (t) => {
  const ui = shallowView("components/BrandMark", "BrandMark", { compact: true }, "fr");
  t.after(() => ui.close());
  const nodes = ui.render();
  const imgs = nodes.filter((n) => n.tag === "img");
  assert.equal(imgs.length, 2, "BrandMark must render both light and dark <img> tags");
  for (const img of imgs) {
    assert.equal(img.width, 721, `BrandMark img width must be 721, got ${img.width}`);
    assert.equal(img.height, 128, `BrandMark img height must be 128, got ${img.height}`);
    assert.ok(String(img.className).includes("w-auto"), "BrandMark img must preserve w-auto");
  }
});

// ---------------------------------------------------------------------------
// 17. R2-V1-AUI-1606 — French i18n replaces Workers/worker with Agents d’exécution / agent d’exécution
// ---------------------------------------------------------------------------

test("R2-V1-AUI-1606: i18n French dictionary uses 'Agents d’exécution' / 'agent d’exécution' consistently for workers keys", () => {
  const fr = localization("fr");
  const en = localization("en");

  assert.equal(fr.t("workers"), "Agents d’exécution");
  assert.equal(en.t("workers"), "Workers");
  assert.ok(!/worker/i.test(fr.t("sessionsTitle")), `sessionsTitle FR must not contain 'worker': ${fr.t("sessionsTitle")}`);
  assert.ok(fr.t("sessionsTitle").includes("agents d’exécution"));
  assert.ok(!/worker/i.test(fr.t("supervisionSub")), `supervisionSub FR must not contain 'worker': ${fr.t("supervisionSub")}`);
  assert.ok(fr.t("supervisionSub").includes("Agents d’exécution"));
  assert.ok(!/worker/i.test(fr.t("noWorkersTitle")), `noWorkersTitle FR must not contain 'worker': ${fr.t("noWorkersTitle")}`);
  assert.ok(fr.t("noWorkersTitle").includes("agent d’exécution"));
  assert.ok(!/worker/i.test(fr.t("noWorkersDesc")), `noWorkersDesc FR must not contain 'worker': ${fr.t("noWorkersDesc")}`);
  assert.ok(fr.t("noWorkersDesc").includes("agent d’exécution"));
  assert.ok(!/worker/i.test(fr.t("runtimeInventoryUnknown")), `runtimeInventoryUnknown FR must not contain 'worker': ${fr.t("runtimeInventoryUnknown")}`);
});

// ---------------------------------------------------------------------------
// 18. R2-V1-AUI-1660 — Typed LoginNoticeCode re-translates dynamically on FR <-> EN switch
// ---------------------------------------------------------------------------

test("R2-V1-AUI-1660: App.tsx stores typed LoginNoticeCode (no frozen raw strings) and LoginView re-translates dynamically when switching FR <-> EN", async (t) => {
  const appSrc = readSrc("src/App.tsx");
  assert.ok(appSrc.includes("LoginNoticeCode"), "App.tsx must use typed LoginNoticeCode");
  assert.ok(!appSrc.includes('kind: "raw"'), "App.tsx must not freeze login notices as raw translated strings");
  assert.ok(appSrc.includes("noticeCode={loginNotice}"), "App.tsx must pass typed noticeCode to LoginView");

  const loginExports = loadTsxExports("src/views/LoginView.tsx");
  assert.equal(typeof loginExports.resolveLoginNoticeCode, "function");
  assert.equal(typeof loginExports.oidcMessageToNoticeCode, "function");

  const converted = loginExports.oidcMessageToNoticeCode("La session a expiré. Connectez-vous de nouveau.");
  assert.deepEqual(converted, { kind: "oidc_code", code: "credential_expired" });

  // Live render of LoginView with typed noticeCode, then switch FR -> EN dynamically
  const ui = await renderView(
    "LoginView",
    {
      noticeCode: { kind: "oidc_code", code: "credential_expired" },
      completingSso: true,
      dark: false,
      onToggleTheme() {},
      onLocalLogin: async () => {},
    },
    "fr",
  );
  t.after(() => ui.close());
  const readGateError = () =>
    ui.nodes.find((n) => n.ctaTestId === "login-sso-btn" && typeof n.errorMessage === "string")?.errorMessage ?? "";
  assert.ok(
    readGateError().includes("La session a expiré"),
    `Expected FR expired notice before locale toggle, got: ${readGateError()}`,
  );
  await ui.locale("en");
  assert.ok(
    readGateError().includes("Your session has expired"),
    `Expected EN expired notice after live FR->EN toggle, got: ${readGateError()}`,
  );
});
