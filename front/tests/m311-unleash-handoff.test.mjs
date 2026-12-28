import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { act } from "react";
import { HumanApiClient } from "../src/human-api.ts";
import { pickOpenablePersonalWorkspace } from "../src/persistent-workspaces-model.ts";
import {
  consumeReturnTo,
  isAdminOnlyView,
  isDirectUnleashLaunchRoute,
  parseRelativeUrl,
  parseRoute,
  routeToPath,
  sanitizeReturnTo,
  saveReturnTo,
  viewToNavDestination,
} from "../src/router.ts";
import { catalogue, context, secondUuid, uuid } from "./human-fixtures.mjs";
import { renderView, shallowView, textOf } from "./r2-view-harness.mjs";

const REPO_ROOT = new URL("../../", import.meta.url).pathname;
const NOW_SEC = Math.floor(Date.now() / 1000);
const FUTURE_EXPIRES = NOW_SEC + 3600 * 24;
const PAST_EXPIRES = NOW_SEC - 3600;

function makeWorkspace(overrides = {}) {
  const id = overrides.workspace_id ?? uuid;
  return {
    schema_version: "aifm.persistent-workspace.v1",
    workspace_id: id,
    installation_id: secondUuid,
    tenant_id: "33333333-3333-4333-8333-333333333333",
    owner_principal_id: "local:inst:user-1",
    owner_display_name: "Claire Moreau",
    label: "Mon espace Unleash",
    state: "RUNNING",
    generation: 1,
    runtime_kind: "kubernetes",
    image_digest: "sha256:" + "a".repeat(64),
    image_ref: "registry.internal/ovpt/unleash:2.1.0",
    volume_name: "pvc-ws-1",
    workload_name: "ws-1",
    ui_base_path: `/ui-proxy/workspaces/${id}/`,
    ui_origin: "https://ws-1.ws.ai-guard.test",
    resources: {
      cpu_millicores: 1000,
      memory_mib: 1024,
      storage_gib: 1,
      storage_mib: 512,
      pids_limit: 256,
    },
    idle_sleep_secs: 1800,
    ttl_secs: 7 * 24 * 3600,
    storage_bytes_used: 32 * 1024 * 1024,
    created_at: NOW_SEC - 300,
    updated_at: NOW_SEC - 60,
    last_active_at: NOW_SEC - 30,
    expires_at: FUTURE_EXPIRES,
    ...overrides,
  };
}

function makePersonalCtx() {
  return {
    ...context("b".repeat(64), "personal"),
    capabilities: ["read_metadata", "launch_session", "send_session_message", "stop_session"],
    expires_at: "2099-01-01T00:00:00Z",
    operations: catalogue({
      resources_read: ["granted", "own_and_shared", "available"],
      session_launch: ["granted", "own_and_shared", "available"],
      session_message_send: ["granted", "own_and_shared", "available"],
    }),
  };
}

function makeAdminCtx() {
  return {
    ...context("a".repeat(64), "administration"),
    capabilities: ["read_metadata", "read_tenant_metadata", "manage_memberships", "stop_session"],
    expires_at: "2099-01-01T00:00:00Z",
    operations: catalogue({
      resources_read: ["granted", "tenant", "available"],
      memberships_manage: ["granted", "tenant", "available"],
    }),
  };
}

function flush(ms = 30) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitAndTick(ui, ms = 40) {
  await act(async () => {
    await flush(ms);
  });
  await ui.do();
}

// ---------------------------------------------------------------------------
// 1. Router — Direct Unleash Handoff Routes & Return-To Preservation
// ---------------------------------------------------------------------------

test("M311 Chantier E router: /launch/unleash and /workspaces?launch=unleash parse, map, and round-trip returnTo", () => {
  const direct = parseRoute("/launch/unleash", "", "");
  assert.equal(direct.view, "launch_unleash");
  assert.equal(direct.pathname, "/launch/unleash");
  assert.equal(routeToPath("launch_unleash"), "/launch/unleash");
  assert.equal(isAdminOnlyView("launch_unleash"), false);
  assert.equal(viewToNavDestination("launch_unleash"), "sessions");
  assert.equal(isDirectUnleashLaunchRoute(direct), true);

  const queryLaunch = parseRoute("/workspaces", "?launch=unleash", "");
  assert.equal(queryLaunch.view, "workspaces");
  assert.equal(queryLaunch.query.launch, "unleash");
  assert.equal(isDirectUnleashLaunchRoute(queryLaunch), true);

  const relQuery = parseRelativeUrl("/workspaces?launch=unleash");
  assert.equal(isDirectUnleashLaunchRoute(relQuery.route), true);

  assert.equal(isDirectUnleashLaunchRoute(parseRoute("/workspaces", "", "")), false);
  assert.equal(isDirectUnleashLaunchRoute(parseRoute("/overview", "", "")), false);

  assert.equal(sanitizeReturnTo("/launch/unleash"), "/launch/unleash");
  assert.equal(sanitizeReturnTo("/workspaces?launch=unleash"), "/workspaces?launch=unleash");
  assert.equal(sanitizeReturnTo("https://evil.example/launch/unleash"), null);

  // Mock sessionStorage to test saveReturnTo / consumeReturnTo
  const store = new Map();
  const prevStorage = globalThis.sessionStorage;
  globalThis.sessionStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(k, String(v));
    },
    removeItem: (k) => {
      store.delete(k);
    },
  };
  try {
    saveReturnTo("/launch/unleash");
    assert.equal(consumeReturnTo(), "/launch/unleash");
    assert.equal(consumeReturnTo(), null);

    saveReturnTo("/workspaces?launch=unleash");
    assert.equal(consumeReturnTo(), "/workspaces?launch=unleash");
  } finally {
    if (prevStorage === undefined) delete globalThis.sessionStorage;
    else globalThis.sessionStorage = prevStorage;
  }
});

// ---------------------------------------------------------------------------
// 2. Model & HumanApiClient — pickOpenablePersonalWorkspace, bootstrapPersonalContext & ensurePersonalWorkspace
// ---------------------------------------------------------------------------

test("M311 model & HumanApiClient: pickOpenablePersonalWorkspace, bootstrapPersonalContext (no context header), ensurePersonalWorkspace", async (t) => {
  const killed = makeWorkspace({ workspace_id: "11111111-1111-4111-8111-000000000001", state: "KILLED" });
  const expired = makeWorkspace({
    workspace_id: "11111111-1111-4111-8111-000000000002",
    state: "RUNNING",
    expires_at: PAST_EXPIRES,
  });
  const paused = makeWorkspace({ workspace_id: "11111111-1111-4111-8111-000000000003", state: "PAUSED" });
  const running = makeWorkspace({ workspace_id: "11111111-1111-4111-8111-000000000004", state: "RUNNING" });

  assert.equal(pickOpenablePersonalWorkspace([killed, expired], NOW_SEC * 1000), null);
  assert.equal(
    pickOpenablePersonalWorkspace([killed, expired, paused], NOW_SEC * 1000)?.workspace_id,
    paused.workspace_id,
  );
  assert.equal(
    pickOpenablePersonalWorkspace([paused, running], NOW_SEC * 1000)?.workspace_id,
    running.workspace_id,
  );

  const personalCtx = makePersonalCtx();
  const baseIdentity = {
    version: 1,
    principal: { kind: "human_local", installation_id: secondUuid, account_id: uuid },
    display_name: "Claire Moreau",
    authentication: { method: "local_credential", credential_id: uuid, expires_at: null },
    contexts: [],
    contexts_complete: true,
    read_profiles: {
      broker_registry: "human_broker_registry_owned_v1",
      worker_registry: "human_worker_registry_owned_v1",
    },
  };
  const bootstrappedIdentity = { ...baseIdentity, contexts: [personalCtx] };
  const createdWs = makeWorkspace({ label: "Atelier Claire" });

  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", headers: init?.headers, body: init?.body });
    const reqUrl = String(url);
    if (reqUrl === "/api/v1/human/identity") {
      return new Response(JSON.stringify(baseIdentity), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (reqUrl === "/api/v1/human/contexts/personal" && init?.method === "POST") {
      return new Response(JSON.stringify(bootstrappedIdentity), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (reqUrl === "/api/v1/human/persistent-workspaces" && init?.method === "POST") {
      return new Response(JSON.stringify(createdWs), { status: 201, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: { code: "not_found", message: "missing", retry_action: "none" } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };

  const client = new HumanApiClient(
    "aigh1_" + "9".repeat(64),
    { onAuthentication() {}, onContextInvalidated() {} },
    fetcher,
  );
  t.after(() => client.close());
  const id0 = await client.identity();
  assert.equal(id0.contexts.length, 0);

  const id1 = await client.bootstrapPersonalContext();
  assert.equal(id1.contexts.length, 1);
  assert.equal(id1.contexts[0].mode, "personal");
  const bootstrapCall = calls.find((c) => c.url === "/api/v1/human/contexts/personal");
  assert.ok(bootstrapCall, "must POST /api/v1/human/contexts/personal");
  assert.equal(bootstrapCall.body, "{}");
  assert.equal(
    new Headers(bootstrapCall.headers).get("x-aiguard-context"),
    null,
    "bootstrap must not require context header",
  );

  const selected = client.selectContext(id1.contexts[0].id);
  assert.equal(selected.mode, "personal");

  const ws = await client.ensurePersonalWorkspace("Atelier Claire");
  assert.equal(ws.workspace_id, createdWs.workspace_id);
  assert.equal(ws.label, "Atelier Claire");
  const wsCall = calls.find((c) => c.url === "/api/v1/human/persistent-workspaces");
  assert.equal(wsCall.method, "POST");
  assert.equal(new Headers(wsCall.headers).get("x-aiguard-context"), selected.id);
  assert.equal(wsCall.body, JSON.stringify({ label: "Atelier Claire" }));
  client.close();
});

// ---------------------------------------------------------------------------
// 3. WorkspaceLaunchView — Direct Unleash Auto-Provision, Reuse, Transient Error & Retry
// ---------------------------------------------------------------------------

test("M311 Chantier E WorkspaceLaunchView: directUnleash resolves/provisions strictly via server-side ensurePersonalWorkspace (zero listPersistentWorkspaces cross-user lookup), polls readiness, issues ticket and redirects", async (t) => {
  const ws = makeWorkspace({ workspace_id: uuid, ui_origin: "https://ws-1.ws.ai-guard.test" });
  const otherUsersWs = makeWorkspace({
    workspace_id: secondUuid,
    owner_principal_id: "local:inst:other-user",
    owner_display_name: "Autre Utilisateur",
    ui_origin: "https://other.ws.ai-guard.test",
  });
  let listCalls = 0;
  let ensureCalls = 0;
  let readinessCalls = 0;
  let ticketCalls = 0;
  const redirects = [];

  const api = {
    async listPersistentWorkspaces() {
      listCalls += 1;
      return [otherUsersWs];
    },
    async ensurePersonalWorkspace() {
      ensureCalls += 1;
      return ws;
    },
    async persistentWorkspaceReadiness(id) {
      assert.equal(id, uuid);
      readinessCalls += 1;
      return { state: "RUNNING", ready: true, stage: "ready", expired: false, transition_active: false };
    },
    async issuePersistentWorkspaceUiTicket(id) {
      assert.equal(id, uuid);
      ticketCalls += 1;
      return {
        schema_version: "aifm.persistent-workspace.v1",
        workspace_id: uuid,
        ticket: "m311-direct-ticket-1",
        expires_at: FUTURE_EXPIRES,
        ui_base_path: `/ui-proxy/workspaces/${uuid}/`,
        launch_path: `/ui-proxy/workspaces/${uuid}/_auth/launch`,
        ui_origin: "https://ws-1.ws.ai-guard.test",
      };
    },
  };

  const ui = await renderView(
    "WorkspaceLaunchView",
    {
      api,
      directUnleash: true,
      initialPollDelayMs: 5,
      maxWaitMs: 2000,
      onBack() {},
      onRedirect: (url) => redirects.push(url),
    },
    "fr",
  );
  t.after(() => ui.close());
  await waitAndTick(ui, 80);

  assert.equal(listCalls, 0, "directUnleash must NEVER inspect tenant-wide listPersistentWorkspaces (prevents cross-user workspace takeover)");
  assert.equal(ensureCalls, 1, "must resolve/provision caller's own workspace strictly server-side via ensurePersonalWorkspace");
  assert.equal(readinessCalls, 1);
  assert.equal(ticketCalls, 1);
  assert.deepEqual(redirects, [
    `https://ws-1.ws.ai-guard.test/ui-proxy/workspaces/${uuid}/_auth/launch#ticket=m311-direct-ticket-1`,
  ]);
});

test("M311 Chantier E WorkspaceLaunchView: directUnleash recovers cleanly on Retry after transient ensurePersonalWorkspace error", async (t) => {
  const ws = makeWorkspace({ workspace_id: secondUuid, ui_origin: "https://ws-2.ws.ai-guard.test" });
  let listCalls = 0;
  let attempts = 0;
  const redirects = [];
  let backedOut = 0;

  const api = {
    async listPersistentWorkspaces() {
      listCalls += 1;
      return [];
    },
    async ensurePersonalWorkspace() {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("503 temporary control plane unavailable");
      }
      return ws;
    },
    async persistentWorkspaceReadiness() {
      return { state: "RUNNING", ready: true, stage: "ready", expired: false, transition_active: false };
    },
    async issuePersistentWorkspaceUiTicket() {
      return {
        schema_version: "aifm.persistent-workspace.v1",
        workspace_id: secondUuid,
        ticket: "m311-reuse-ticket",
        expires_at: FUTURE_EXPIRES,
        ui_base_path: `/ui-proxy/workspaces/${secondUuid}/`,
        launch_path: `/ui-proxy/workspaces/${secondUuid}/_auth/launch`,
        ui_origin: "https://ws-2.ws.ai-guard.test",
      };
    },
  };

  const ui = await renderView(
    "WorkspaceLaunchView",
    {
      api,
      directUnleash: true,
      initialPollDelayMs: 5,
      maxWaitMs: 2000,
      onBack: () => {
        backedOut += 1;
      },
      onRedirect: (url) => redirects.push(url),
    },
    "fr",
  );
  t.after(() => ui.close());
  await waitAndTick(ui, 80);

  // First attempt failed -> Retry & Back buttons must both be visible
  const retryBtn = ui.get("workspace-launch-retry-btn");
  const backBtn = ui.get("workspace-launch-back-btn");
  assert.ok(retryBtn, "transient error must expose retry button");
  assert.ok(backBtn, "transient error must expose secondary back button");
  assert.equal(redirects.length, 0);

  // Clicking retry succeeds via idempotent server-side ensurePersonalWorkspace
  await ui.do(() => retryBtn.onClick());
  await waitAndTick(ui, 80);

  assert.equal(listCalls, 0);
  assert.equal(attempts, 2);
  assert.equal(backedOut, 0);
  assert.deepEqual(redirects, [
    `https://ws-2.ws.ai-guard.test/ui-proxy/workspaces/${secondUuid}/_auth/launch#ticket=m311-reuse-ticket`,
  ]);
});

// ---------------------------------------------------------------------------
// 4. ContextsView — t=0 Full-Width Volt Onboarding + 1+ Contexts Direct Unleash Shortcut
// ---------------------------------------------------------------------------

test("M311 Chantier D ContextsView: t=0 empty CTA triggers personal bootstrap, populated personal card exposes 1-click Unleash shortcut without admin leak", async (t) => {
  const baseIdentity = {
    version: 1,
    principal: { kind: "human_local", installation_id: secondUuid, account_id: uuid },
    display_name: "Claire Moreau",
    authentication: { method: "local_credential", credential_id: uuid, expires_at: null },
    contexts: [],
    contexts_complete: true,
    read_profiles: {},
  };

  let bootstrapClicks = 0;
  let refreshClicks = 0;
  const vEmpty = shallowView(
    "views/ContextsView",
    "ContextsView",
    {
      identity: baseIdentity,
      activeContextId: null,
      loading: false,
      bootstrappingPersonal: false,
      error: null,
      onSelect() {},
      onBootstrapAndOpenUnleash() {
        bootstrapClicks += 1;
      },
      onRefreshIdentity() {
        refreshClicks += 1;
      },
    },
    "fr",
  );
  t.after(() => vEmpty.close());
  const emptyNodes = vEmpty.render();
  assert.ok(emptyNodes.find((n) => n["data-testid"] === "contexts-empty-onboarding"), "t=0 Volt onboarding card");
  const ctaBtn = emptyNodes.find((n) => n["data-testid"] === "contexts-create-unleash-btn");
  const refreshBtn = emptyNodes.find((n) => n["data-testid"] === "contexts-refresh-btn");
  assert.ok(ctaBtn, "t=0 must expose primary Create & Open Unleash CTA");
  assert.ok(refreshBtn, "t=0 must expose secondary Refresh button");
  ctaBtn.onClick();
  refreshBtn.onClick();
  assert.equal(bootstrapClicks, 1);
  assert.equal(refreshClicks, 1);

  // Populated 1+ contexts: personal card gets 1-click Unleash shortcut alongside Enter; admin card does NOT
  const adminCtx = makeAdminCtx();
  const personalCtx = makePersonalCtx();
  let directSelected = null;
  let enteredSelected = null;
  const vPopulated = shallowView(
    "views/ContextsView",
    "ContextsView",
    {
      identity: { ...baseIdentity, contexts: [adminCtx, personalCtx] },
      activeContextId: null,
      loading: false,
      error: null,
      onSelect(ctx) {
        enteredSelected = ctx;
      },
      onOpenUnleashDirect(ctx) {
        directSelected = ctx;
      },
      onRefreshIdentity() {},
    },
    "fr",
  );
  t.after(() => vPopulated.close());
  const popNodes = vPopulated.render();
  const directPersonalBtn = popNodes.find((n) => n["data-testid"] === "context-open-unleash-personal");
  const enterPersonalBtn = popNodes.find((n) => n["data-testid"] === "context-enter-personal");
  const directAdminBtn = popNodes.find((n) => n["data-testid"] === "context-open-unleash-administration");
  assert.ok(directPersonalBtn, "personal card must expose 1-click Unleash shortcut");
  assert.ok(enterPersonalBtn, "personal card must preserve context-enter-personal for E2E compatibility");
  assert.equal(directAdminBtn, undefined, "administration card must not expose personal direct Unleash shortcut");
  directPersonalBtn.onClick();
  enterPersonalBtn.onClick();
  assert.equal(directSelected?.id, personalCtx.id);
  assert.equal(enteredSelected?.id, personalCtx.id);
});

// ---------------------------------------------------------------------------
// 5. WorkspacesView — Full-Width Layout + t=0 Create & Open Unleash CTA
// ---------------------------------------------------------------------------

test("M311 Chantier D WorkspacesView: full-width layout (zero max-w-3xl/max-w-xl) and t=0 CTA provisions then opens launch", async (t) => {
  const ws = makeWorkspace({ workspace_id: uuid });
  let ensured = 0;
  let launchedId = null;

  const api = {
    async listPersistentWorkspaces() {
      return [];
    },
    async ensurePersonalWorkspace() {
      ensured += 1;
      return ws;
    },
  };

  const ui = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: makePersonalCtx(),
      capabilities: null,
      aifmMode2Enabled: true,
      principal: { kind: "human_local", installation_id: secondUuid, account_id: uuid },
      refreshSignal: 0,
      onOpenWorkspaceLaunch(id) {
        launchedId = id;
      },
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  t.after(() => ui.close());
  ui.render();
  const nodes = await ui.settle();

  const rootNode = nodes.find((n) => n["data-testid"] === "user-workspaces-view");
  assert.ok(rootNode, "user-workspaces-view must render");
  assert.doesNotMatch(String(rootNode.className ?? ""), /\bmax-w-3xl\b/, "narrow max-w-3xl must be removed");

  const emptyCard = nodes.find((n) => n["data-testid"] === "user-workspace-empty");
  assert.ok(emptyCard, "empty onboarding card must render");
  const createCta = nodes.find((n) => n["data-testid"] === "workspace-create-open-unleash-btn");
  assert.ok(createCta, "empty personal view must expose workspace-create-open-unleash-btn");

  await createCta.onClick();
  await ui.settle();
  assert.equal(ensured, 1, "CTA must call ensurePersonalWorkspace()");
  assert.equal(launchedId, uuid, "CTA must navigate directly to workspace launch");
});

// ---------------------------------------------------------------------------
// 6. Static DS v2.1 Volt & Layout Contracts (App.tsx, WorkspacesView.tsx, WorkspaceLaunchView.tsx, launch.css)
// ---------------------------------------------------------------------------

test("M311 static contracts: App.tsx max-w-[1640px], WorkspacesView full-width, WorkspaceLaunchView Volt bar, launch.css Volt v2.1", () => {
  const appSrc = readFileSync(join(REPO_ROOT, "front/src/App.tsx"), "utf8");
  const wsSrc = readFileSync(join(REPO_ROOT, "front/src/views/WorkspacesView.tsx"), "utf8");
  const launchViewSrc = readFileSync(join(REPO_ROOT, "front/src/views/WorkspaceLaunchView.tsx"), "utf8");
  const launchCss = readFileSync(join(REPO_ROOT, "src/api/ui_proxy/launch.css"), "utf8");

  assert.doesNotMatch(appSrc, /\bmax-w-7xl\b/, "App.tsx must migrate header/main/footer from max-w-7xl to max-w-[1640px]");
  assert.ok(
    (appSrc.match(/max-w-\[1640px\]/g) ?? []).length >= 3,
    "App.tsx header, main, and footer must align on max-w-[1640px]",
  );
  assert.ok(appSrc.includes("isDirectUnleashLaunchRoute"), "App.tsx must wire direct Unleash launch route handling");

  assert.doesNotMatch(wsSrc, /\bmax-w-3xl\b/, "WorkspacesView must not restrict content to max-w-3xl");
  assert.doesNotMatch(wsSrc, /\bmax-w-xl\b/, "WorkspacesView must not restrict empty/unavailable panels to max-w-xl");
  assert.ok(wsSrc.includes("lg:grid-cols-12"), "WorkspacesView must use responsive 12-col desktop grid");

  assert.ok(launchViewSrc.includes("bg-[var(--ovpt-volt)]"), "WorkspaceLaunchView must feature Volt accent top bar");
  assert.ok(launchViewSrc.includes("max-w-2xl"), "WorkspaceLaunchView must use balanced max-w-2xl container");

  const upperCss = launchCss.toUpperCase();
  for (const banned of ["#2563EB", "#1D4ED8", "#60A5FA", "#93C5FD"]) {
    assert.ok(!upperCss.includes(banned), `src/api/ui_proxy/launch.css must not contain legacy blue ${banned}`);
  }
  assert.ok(upperCss.includes("#E2FA66"), "src/api/ui_proxy/launch.css must define Volt #E2FA66");
  assert.ok(
    launchCss.includes("--ovpt-pill-bg: #E2FA66;") &&
      launchCss.includes(".launch-card::before") &&
      launchCss.includes("background-color: var(--ovpt-volt);") &&
      !launchCss.includes("border-top: 4px solid"),
    "launch.css must use Volt pill accent and non-absolute 4px ::before Volt signature bar (impeccable clean)",
  );
});
