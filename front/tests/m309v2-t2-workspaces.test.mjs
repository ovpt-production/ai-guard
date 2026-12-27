import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { act } from "react";
import {
  canAdminWritePersistentWorkspace,
  canStartPersistentWorkspace,
  canSyncPersistentWorkspaceSkills,
  classifySkillsSyncStatus,
  formatWorkspaceResourcesSummary,
  formatWorkspaceStorageCapacity,
  isPersistentWorkspaceExpired,
  personalSessionCapabilities,
} from "../src/persistent-workspaces-model.ts";
import { catalogue, context, secondUuid, uuid } from "./human-fixtures.mjs";
import { renderView, shallowView, textOf } from "./r2-view-harness.mjs";

const REPO_ROOT = new URL("../../", import.meta.url).pathname;
const NOW_SEC = Math.floor(Date.now() / 1000);
const FUTURE_EXPIRES = NOW_SEC + 3600 * 24;
const PAST_EXPIRES = NOW_SEC - 3600;

function makeUuid(n) {
  const tail = String(n).padStart(12, "0");
  return `11111111-1111-4111-8111-${tail}`;
}

function makeWorkspace(overrides = {}) {
  const id = overrides.workspace_id ?? uuid;
  return {
    schema_version: "aifm.persistent-workspace.v1",
    workspace_id: id,
    installation_id: secondUuid,
    tenant_id: "33333333-3333-4333-8333-333333333333",
    owner_principal_id: "local:inst:user-1",
    owner_display_name: "Alice Martin",
    label: "Espace Alpha",
    state: "RUNNING",
    generation: 2,
    runtime_kind: "kubernetes",
    image_digest: "sha256:" + "a".repeat(64),
    image_ref: "unleash:latest",
    volume_name: "vol-1",
    workload_name: "wl-1",
    ui_base_path: `/ui-proxy/workspaces/${id}`,
    resources: {
      cpu_millicores: 2000,
      memory_mib: 2048,
      storage_gib: 10,
      storage_mib: 512,
      pids_limit: 256,
    },
    idle_sleep_secs: 1800,
    ttl_secs: 86400,
    storage_bytes_used: 32 * 1024 * 1024,
    created_at: NOW_SEC - 7200,
    updated_at: NOW_SEC - 600,
    last_active_at: NOW_SEC - 300,
    expires_at: FUTURE_EXPIRES,
    ...overrides,
  };
}

function makeAdminCtx(capabilities = ["read_metadata", "read_tenant_metadata", "manage_memberships", "stop_session"]) {
  const ops = {
    resources_read: ["granted", "organization", "available"],
  };
  if (capabilities.includes("manage_memberships") || capabilities.includes("stop_session")) {
    ops.memberships_manage = ["granted", "organization", "available"];
  }
  if (capabilities.includes("manage_grants") || capabilities.includes("settle_execution")) {
    ops.grants_manage = ["granted", "organization", "available"];
  }
  if (capabilities.includes("approve_egress")) {
    ops.egress_grant_approve = ["granted", "tenant", "available"];
  }
  return {
    ...context("a".repeat(64), "administration"),
    capabilities,
    operations: catalogue(ops),
  };
}

function makePersonalCtx(ops = {}, capabilities = ["read_metadata", "stop_session"]) {
  return {
    ...context("b".repeat(64), "personal"),
    capabilities,
    operations: catalogue(ops),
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

function flush(ms = 25) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitAndTick(ui, ms = 40) {
  await act(async () => {
    await flush(ms);
  });
  await ui.do();
}

// ---------------------------------------------------------------------------
// 1. Pure Model Helpers (AUI-3833, AUI-3562, AUI-3563, AUI-3832, AUI-3225, AUI-3214)
// ---------------------------------------------------------------------------

test("AUI-3833: unified storage formatting prioritizes storage_mib (256/512 MiB) and falls back to storage_gib", () => {
  const r512 = { cpu_millicores: 2000, memory_mib: 2048, storage_gib: 10, storage_mib: 512, pids_limit: 256 };
  const r256 = { cpu_millicores: 1000, memory_mib: 1024, storage_gib: 10, storage_mib: 256, pids_limit: 256 };
  const rGibOnly = { cpu_millicores: 2000, memory_mib: 2048, storage_gib: 10, pids_limit: 256 };

  assert.equal(formatWorkspaceStorageCapacity(r512, "fr"), "512 Mio");
  assert.equal(formatWorkspaceStorageCapacity(r512, "en"), "512 MiB");
  assert.equal(formatWorkspaceStorageCapacity(r256, "fr"), "256 Mio");
  assert.equal(formatWorkspaceStorageCapacity(r256, "en"), "256 MiB");
  assert.equal(formatWorkspaceStorageCapacity(rGibOnly, "fr"), "10 Gio");
  assert.equal(formatWorkspaceStorageCapacity(rGibOnly, "en"), "10 GiB");
  assert.equal(formatWorkspaceStorageCapacity(rGibOnly, "fr", 512), "512 Mio");

  assert.equal(formatWorkspaceResourcesSummary(r512, "en"), "2 vCPU · 2 GiB · 512 MiB");
  assert.equal(formatWorkspaceResourcesSummary(r512, "fr"), "2 vCPU · 2 Gio · 512 Mio");
  assert.equal(formatWorkspaceResourcesSummary(r256, "en"), "1 vCPU · 1 GiB · 256 MiB");
  assert.equal(formatWorkspaceResourcesSummary(rGibOnly, "en"), "2 vCPU · 2 GiB · 10 GiB");
});

test("AUI-3562 & AUI-3563: canSyncPersistentWorkspaceSkills and canStartPersistentWorkspace mirror Rust backend rules via operations and server flags", () => {
  assert.equal(canAdminWritePersistentWorkspace(null), false);
  assert.equal(canSyncPersistentWorkspaceSkills(null), false);
  assert.equal(canStartPersistentWorkspace(null), false);

  // Admin contexts with management operations (derived strictly from context.operations, never capabilities list)
  for (const op of ["memberships_manage", "grants_manage"]) {
    const ctx = {
      ...makeAdminCtx(["read_metadata"]),
      operations: catalogue({ [op]: ["granted", "organization", "available"] }),
    };
    assert.equal(canAdminWritePersistentWorkspace(ctx), true, `admin with ${op} can admin-write`);
    assert.equal(canSyncPersistentWorkspaceSkills(ctx), true, `admin with ${op} can sync skills`);
    assert.equal(canStartPersistentWorkspace(ctx), true, `admin with ${op} can start`);
  }

  // Server-provided authoritative flag overrides fallback when present (e.g. stop_session / settle_execution on Rust)
  const auditorWithServerAllow = makeAdminCtx(["read_metadata", "read_tenant_metadata"]);
  assert.equal(canSyncPersistentWorkspaceSkills(auditorWithServerAllow, true), true);
  assert.equal(canSyncPersistentWorkspaceSkills(auditorWithServerAllow, false), false);

  // Read-only Auditor or approve_egress-only admin must NOT be allowed to sync or start
  const auditor = {
    ...makeAdminCtx(["read_metadata", "read_tenant_metadata", "read_memberships", "read_configuration"]),
    operations: catalogue({
      summary_read: ["granted", "tenant", "available"],
      configuration_read: ["granted", "tenant", "available"],
    }),
  };
  assert.equal(canSyncPersistentWorkspaceSkills(auditor), false);
  assert.equal(canStartPersistentWorkspace(auditor), false);

  const egressOnlyAdmin = {
    ...makeAdminCtx(["read_metadata", "approve_egress"]),
    operations: catalogue({
      egress_grant_approve: ["granted", "tenant", "available"],
    }),
  };
  assert.equal(canSyncPersistentWorkspaceSkills(egressOnlyAdmin), false);
  assert.equal(canStartPersistentWorkspace(egressOnlyAdmin), false);

  // Personal contexts
  const personalWithControl = makePersonalCtx({
    session_launch: ["granted", "own_and_shared", "available"],
  });
  const personalReadOnly = makePersonalCtx({
    resources_read: ["granted", "own_and_shared", "available"],
  });
  assert.equal(canSyncPersistentWorkspaceSkills(personalWithControl), true);
  assert.equal(canSyncPersistentWorkspaceSkills(personalReadOnly), false);
  assert.equal(canStartPersistentWorkspace(personalWithControl), true);
  assert.equal(canStartPersistentWorkspace(personalReadOnly), true);
});

test("AUI-3832 & AUI-3225 & AUI-3214: expiry, sync status classification, and personal session capability helpers", () => {
  const fixedNowMs = 1_800_000_000_000;
  assert.equal(isPersistentWorkspaceExpired({ expires_at: 1_799_999_999 }, fixedNowMs), true);
  assert.equal(isPersistentWorkspaceExpired({ expires_at: 1_800_000_000 }, fixedNowMs), true);
  assert.equal(isPersistentWorkspaceExpired({ expires_at: 1_800_000_001 }, fixedNowMs), false);
  assert.equal(isPersistentWorkspaceExpired({}, fixedNowMs), false);

  assert.equal(classifySkillsSyncStatus("scheduled_for_running_workspace"), "scheduled_for_running_workspace");
  assert.equal(classifySkillsSyncStatus("queued_for_next_start"), "queued_for_next_start");
  assert.equal(classifySkillsSyncStatus("unexpected_future_status"), "request_recorded");

  const fullUser = makePersonalCtx({
    resources_read: ["granted", "own_and_shared", "available"],
    session_launch_prepare: ["granted", "own_and_shared", "available"],
    session_message_send: ["granted", "own_and_shared", "available"],
  });
  assert.deepEqual(personalSessionCapabilities(fullUser), {
    canLaunch: true,
    canMessage: true,
    canView: true,
    hasAnySessionAccess: true,
  });

  const readerOnly = makePersonalCtx({
    resources_read: ["granted", "own_and_shared", "available"],
  });
  assert.deepEqual(personalSessionCapabilities(readerOnly), {
    canLaunch: false,
    canMessage: false,
    canView: true,
    hasAnySessionAccess: true,
  });

  const noAccessUser = makePersonalCtx({});
  assert.deepEqual(personalSessionCapabilities(noAccessUser), {
    canLaunch: false,
    canMessage: false,
    canView: false,
    hasAnySessionAccess: false,
  });

  // Administration mode never activates personalSessionCapabilities
  assert.equal(personalSessionCapabilities(makeAdminCtx()).hasAnySessionAccess, false);
});

// ---------------------------------------------------------------------------
// 2. WorkspaceLaunchView Tests (AUI-3208, 3209, 3210, 3211, 3212, 3213, 3564, 3832, 3227)
// ---------------------------------------------------------------------------

test("AUI-3210: wait timeout stops at prepare step, never issues UI ticket, and allows Retry", async (t) => {
  let readinessCalls = 0;
  let ticketCalls = 0;
  let allowReady = false;
  let redirectedTo = null;

  const api = {
    persistentWorkspaceReadiness: async () => {
      readinessCalls += 1;
      return allowReady
        ? { state: "RUNNING", ready: true, stage: "ready" }
        : { state: "RUNNING", ready: false, stage: "ui_booting" };
    },
    startPersistentWorkspace: async () => {
      throw new Error("should not call start on RUNNING workspace");
    },
    issuePersistentWorkspaceUiTicket: async () => {
      ticketCalls += 1;
      return {
        schema_version: "aifm.persistent-workspace.v1",
        workspace_id: uuid,
        ticket: "tok-1",
        expires_at: FUTURE_EXPIRES,
        ui_base_path: `/ui-proxy/workspaces/${uuid}`,
        ui_origin: "https://w-test.example.test",
        launch_path: `/ui-proxy/workspaces/${uuid}/_auth/launch`,
      };
    },
  };

  const ui = await renderView(
    "WorkspaceLaunchView",
    {
      api,
      workspaceId: uuid,
      onBack() {},
      maxWaitMs: 30,
      initialPollDelayMs: 10,
      onRedirect: (url) => {
        redirectedTo = url;
      },
    },
    "fr",
  );
  t.after(() => ui.close());

  await waitAndTick(ui, 80);

  assert.ok(readinessCalls >= 1, "readiness must be polled");
  assert.equal(ticketCalls, 0, "AUI-3210: UI ticket MUST NOT be issued when wait times out");
  assert.equal(redirectedTo, null, "AUI-3210: redirect MUST NOT occur on timeout");
  assert.equal(ui.get("workspace-launch-view")?.["data-launch-outcome"], "timeout");
  assert.equal(ui.get("workspace-launch-step-prepare")?.["data-step-state"], "failed");
  assert.equal(ui.get("workspace-launch-step-ticket")?.["data-step-state"], "pending");
  assert.ok(ui.get("workspace-launch-error"), "timeout error alert must be visible");
  const retryBtn = ui.get("workspace-launch-retry-btn");
  assert.ok(retryBtn, "Retry button must be offered on timeout");

  // Now retry when workspace becomes ready
  allowReady = true;
  await ui.do(() => retryBtn.onClick());
  await waitAndTick(ui, 40);
  assert.equal(ticketCalls, 1, "Retry must proceed to ticket once ready === true");
  assert.equal(redirectedTo, `https://w-test.example.test/ui-proxy/workspaces/${uuid}/_auth/launch#ticket=tok-1`);
});

test("AUI-3211: switching locale during launch translates UI without restarting sequence or re-calling start", async (t) => {
  let startCalls = 0;
  let readinessCalls = 0;
  const secondPoll = deferred();
  let redirectedTo = null;

  const api = {
    persistentWorkspaceReadiness: async () => {
      readinessCalls += 1;
      if (readinessCalls === 1) {
        return { state: "PAUSED", ready: false, stage: "pod_starting" };
      }
      return secondPoll.promise;
    },
    startPersistentWorkspace: async () => {
      startCalls += 1;
      return makeWorkspace({ state: "PROVISIONING" });
    },
    issuePersistentWorkspaceUiTicket: async () => ({
      schema_version: "aifm.persistent-workspace.v1",
      workspace_id: uuid,
      ticket: "tok-locale",
      expires_at: FUTURE_EXPIRES,
      ui_base_path: `/ui-proxy/workspaces/${uuid}`,
      ui_origin: "https://w-test.example.test",
    }),
  };

  const ui = await renderView(
    "WorkspaceLaunchView",
    {
      api,
      workspaceId: uuid,
      onBack() {},
      maxWaitMs: 5000,
      initialPollDelayMs: 10,
      onRedirect: (url) => {
        redirectedTo = url;
      },
    },
    "fr",
  );
  t.after(() => ui.close());

  await waitAndTick(ui, 40);
  assert.equal(startCalls, 1, "start must be called once for PAUSED workspace");
  assert.match(ui.text, /Ouverture de votre espace Unleash/);

  // Flip locale to English mid-flight!
  await ui.locale("en");
  await waitAndTick(ui, 25);

  assert.equal(startCalls, 1, "AUI-3211: locale switch MUST NOT restart launchSequence or re-call start");
  assert.match(ui.text, /Opening your Unleash space/, "UI must translate immediately at render time");

  // Complete second poll -> proceeds to ticket and redirect
  secondPoll.resolve({ state: "RUNNING", ready: true, stage: "ready" });
  await waitAndTick(ui, 40);
  assert.equal(startCalls, 1, "start still called only once");
  assert.equal(
    redirectedTo,
    `https://w-test.example.test/ui-proxy/workspaces/${uuid}/_auth/launch#ticket=tok-locale`,
  );
});

test("AUI-3564: PROVISIONING distinguishes active transition (no start) vs awaiting first start (single start)", async (t) => {
  // Case A: transition_active === true -> MUST NOT call startPersistentWorkspace
  let activeStartCalls = 0;
  let activePolls = 0;
  const activeApi = {
    persistentWorkspaceReadiness: async () => {
      activePolls += 1;
      if (activePolls === 1) {
        return { state: "PROVISIONING", ready: false, stage: "pod_starting", transition_active: true };
      }
      return { state: "RUNNING", ready: true, stage: "ready" };
    },
    startPersistentWorkspace: async () => {
      activeStartCalls += 1;
      return makeWorkspace({ state: "PROVISIONING" });
    },
    issuePersistentWorkspaceUiTicket: async () => ({
      schema_version: "aifm.persistent-workspace.v1",
      workspace_id: uuid,
      ticket: "tok-active",
      expires_at: FUTURE_EXPIRES,
      ui_base_path: `/ui-proxy/workspaces/${uuid}`,
      ui_origin: "https://w-test.example.test",
    }),
  };

  let activeUrl = null;
  const uiActive = await renderView(
    "WorkspaceLaunchView",
    {
      api: activeApi,
      workspaceId: uuid,
      onBack() {},
      maxWaitMs: 5000,
      initialPollDelayMs: 10,
      onRedirect: (u) => {
        activeUrl = u;
      },
    },
    "fr",
  );
  t.after(() => uiActive.close());
  await waitAndTick(uiActive, 50);
  assert.equal(activeStartCalls, 0, "AUI-3564: active transition must NOT trigger duplicate start");
  assert.ok(activeUrl?.includes("#ticket=tok-active"));

  // Case B: transition_active === false -> calls startPersistentWorkspace EXACTLY ONCE across multiple PROVISIONING polls
  const firstStartReasons = [];
  let idlePolls = 0;
  const idleApi = {
    persistentWorkspaceReadiness: async () => {
      idlePolls += 1;
      if (idlePolls <= 2) {
        return { state: "PROVISIONING", ready: false, stage: "pod_starting", transition_active: false };
      }
      return { state: "RUNNING", ready: true, stage: "ready" };
    },
    startPersistentWorkspace: async (_id, reason) => {
      firstStartReasons.push(reason);
      return makeWorkspace({ state: "PROVISIONING" });
    },
    issuePersistentWorkspaceUiTicket: async () => ({
      schema_version: "aifm.persistent-workspace.v1",
      workspace_id: uuid,
      ticket: "tok-first",
      expires_at: FUTURE_EXPIRES,
      ui_base_path: `/ui-proxy/workspaces/${uuid}`,
      ui_origin: "https://w-test.example.test",
    }),
  };

  let idleUrl = null;
  const uiIdle = await renderView(
    "WorkspaceLaunchView",
    {
      api: idleApi,
      workspaceId: uuid,
      onBack() {},
      maxWaitMs: 5000,
      initialPollDelayMs: 10,
      onRedirect: (u) => {
        idleUrl = u;
      },
    },
    "fr",
  );
  t.after(() => uiIdle.close());
  await waitAndTick(uiIdle, 80);
  assert.deepEqual(
    firstStartReasons,
    ["dashboard_interstitial_first_start"],
    "AUI-3564: PROVISIONING without active transition must trigger initial start exactly once",
  );
  assert.ok(idleUrl?.includes("#ticket=tok-first"));
});

test("AUI-3832 & AUI-3213: expired workspace and KILLED workspace never trigger start and hide Retry button", async (t) => {
  let startCalls = 0;
  const expiredApi = {
    persistentWorkspaceReadiness: async () => ({
      state: "STOPPED",
      ready: false,
      stage: "pod_starting",
      expired: true,
    }),
    startPersistentWorkspace: async () => {
      startCalls += 1;
      return makeWorkspace();
    },
    issuePersistentWorkspaceUiTicket: async () => {
      throw new Error("must not issue ticket for expired workspace");
    },
  };

  const uiExpired = await renderView(
    "WorkspaceLaunchView",
    { api: expiredApi, workspaceId: uuid, onBack() {}, maxWaitMs: 1000, initialPollDelayMs: 10 },
    "fr",
  );
  t.after(() => uiExpired.close());
  await waitAndTick(uiExpired, 40);

  assert.equal(startCalls, 0, "AUI-3832: expired workspace must NEVER trigger start");
  assert.equal(uiExpired.get("workspace-launch-view")?.["data-launch-outcome"], "expired");
  assert.equal(uiExpired.get("workspace-launch-retry-btn"), undefined, "AUI-3832/3213: Retry must be hidden on expired");
  assert.ok(uiExpired.get("workspace-launch-back-btn"), "Back button must stay visible");
  assert.match(uiExpired.text, /expiré/i);

  const killedApi = {
    persistentWorkspaceReadiness: async () => ({
      state: "KILLED",
      ready: false,
      stage: "pod_starting",
    }),
    startPersistentWorkspace: async () => {
      throw new Error("must not start KILLED workspace");
    },
    issuePersistentWorkspaceUiTicket: async () => {
      throw new Error("must not issue ticket for KILLED workspace");
    },
  };

  const uiKilled = await renderView(
    "WorkspaceLaunchView",
    { api: killedApi, workspaceId: uuid, onBack() {}, maxWaitMs: 1000, initialPollDelayMs: 10 },
    "fr",
  );
  t.after(() => uiKilled.close());
  await waitAndTick(uiKilled, 40);

  assert.equal(uiKilled.get("workspace-launch-view")?.["data-launch-outcome"], "killed");
  assert.equal(uiKilled.get("workspace-launch-retry-btn"), undefined, "AUI-3213: Retry must be hidden on KILLED");
  assert.doesNotMatch(
    textOf(uiKilled.get("workspace-launch-status")),
    /Vérification et réveil/,
    "AUI-3212: waiting copy must be replaced on terminal error",
  );
});

test("AUI-3212: error on step 2 preserves step 1 done, marks step 2 failed, and replaces waiting status", async (t) => {
  const api = {
    persistentWorkspaceReadiness: async () => ({
      state: "RUNNING",
      ready: true,
      stage: "ready",
    }),
    startPersistentWorkspace: async () => makeWorkspace(),
    issuePersistentWorkspaceUiTicket: async () => {
      throw new Error("ticket service temporarily unavailable");
    },
  };

  const ui = await renderView(
    "WorkspaceLaunchView",
    { api, workspaceId: uuid, onBack() {}, maxWaitMs: 1000, initialPollDelayMs: 10 },
    "fr",
  );
  t.after(() => ui.close());
  await waitAndTick(ui, 40);

  assert.equal(ui.get("workspace-launch-step-prepare")?.["data-step-state"], "done", "step 1 must remain done");
  assert.equal(ui.get("workspace-launch-step-ticket")?.["data-step-state"], "failed", "step 2 must be marked failed");
  assert.equal(ui.get("workspace-launch-step-redirect")?.["data-step-state"], "pending", "step 3 must stay pending");
  const statusText = textOf(ui.get("workspace-launch-status"));
  assert.match(statusText, /Échec à l’étape 2/, "status must name failed step 2");
  assert.doesNotMatch(statusText, /Émission d’un jeton/, "waiting detail must be replaced");
  assert.ok(ui.get("workspace-launch-retry-btn"), "recoverable ticket failure must keep Retry");
});

test("AUI-3208 & AUI-3209 & AUI-3227: non-regression for readiness/start/launch_path routes and fragment handoff", async (t) => {
  // Verify backend route wiring in current branch (CORRIGE_DANS_BRANCHE)
  const apiRs = readFileSync(join(REPO_ROOT, "src", "api.rs"), "utf8");
  const uiProxyRs = readFileSync(join(REPO_ROOT, "src", "api", "ui_proxy.rs"), "utf8");
  assert.ok(apiRs.includes("HUMAN_PERSISTENT_WORKSPACE_READINESS_ROUTE"), "AUI-3208: readiness route mounted");
  assert.ok(apiRs.includes("HUMAN_PERSISTENT_WORKSPACE_START_ROUTE"), "AUI-3208: start route mounted");
  assert.ok(apiRs.includes("HUMAN_PERSISTENT_WORKSPACE_SYNC_SKILLS_ROUTE"), "AUI-3216: sync-skills route mounted");
  assert.ok(uiProxyRs.includes("UI_PROXY_LAUNCH_TEMPLATE"), "AUI-3209: _auth/launch template mounted");

  // Verify custom launch_path + data_workspace_id fragment handoff
  let redirectedTo = null;
  const api = {
    persistentWorkspaceReadiness: async () => ({ state: "RUNNING", ready: true, stage: "ready" }),
    issuePersistentWorkspaceUiTicket: async () => ({
      schema_version: "aifm.persistent-workspace.v1",
      workspace_id: uuid,
      ticket: "tok-dws",
      expires_at: FUTURE_EXPIRES,
      ui_base_path: `/ui-proxy/workspaces/${uuid}`,
      ui_origin: "https://w-custom.example.test",
      launch_path: `/ui-proxy/workspaces/${uuid}/_auth/launch`,
      data_workspace_id: secondUuid,
    }),
  };

  const ui = await renderView(
    "WorkspaceLaunchView",
    {
      api,
      workspaceId: uuid,
      onBack() {},
      onRedirect: (u) => {
        redirectedTo = u;
      },
    },
    "en",
  );
  t.after(() => ui.close());
  await waitAndTick(ui, 40);

  assert.equal(
    redirectedTo,
    `https://w-custom.example.test/ui-proxy/workspaces/${uuid}/_auth/launch#ticket=tok-dws&dws=${secondUuid}`,
  );
});

// ---------------------------------------------------------------------------
// 3. WorkspacesView Personal & Admin Tests (AUI-3214, 3215, 3216, 3217, 3218, 3219, 3220, 3221, 3222, 3223, 3224, 3225, 3226, 3562, 3563, 3832, 3833)
// ---------------------------------------------------------------------------

test("AUI-3214: personal mode exposes 'Mes sessions IA' tab when authorized, hides it when lacking capabilities, with zero admin KPIs", async (t) => {
  const ws = makeWorkspace();
  const api = { listPersistentWorkspaces: async () => [ws] };

  // Authorized personal user (launch + message + read)
  const authorizedCtx = makePersonalCtx({
    resources_read: ["granted", "own_and_shared", "available"],
    session_launch_prepare: ["granted", "own_and_shared", "available"],
    session_message_send: ["granted", "own_and_shared", "available"],
  });
  const ui = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: authorizedCtx,
      capabilities: null,
      principal: { kind: "human_local", installation_id: uuid, account_id: "michel" },
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  t.after(() => ui.close());
  ui.render();
  let nodes = await ui.settle();

  assert.ok(nodes.find((n) => n["data-testid"] === "user-workspaces-view"));
  assert.equal(nodes.find((n) => n["data-testid"] === "admin-workspaces-view"), undefined);
  assert.equal(nodes.find((n) => n["data-testid"] === "workspaces-tab-fleet"), undefined, "zero admin tabs in personal mode");
  const sessionsTab = nodes.find((n) => n["data-testid"] === "personal-tab-sessions");
  assert.ok(sessionsTab, "AUI-3214: personal sessions tab must be offered to authorized personal user");

  sessionsTab.onClick();
  nodes = ui.render();
  assert.ok(nodes.find((n) => n["data-testid"] === "personal-sessions-panel"), "clicking personal sessions tab mounts LazySessionsView");

  // Unauthorized personal user (no session operations at all)
  const noCapCtx = makePersonalCtx({});
  const uiNoCap = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: noCapCtx,
      capabilities: null,
      principal: { kind: "human_local", installation_id: uuid, account_id: "reader" },
      refreshSignal: 0,
      routeQuery: { tab: "sessions" },
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  t.after(() => uiNoCap.close());
  uiNoCap.render();
  const noCapNodes = await uiNoCap.settle();
  assert.equal(noCapNodes.find((n) => n["data-testid"] === "personal-tab-sessions"), undefined);
  assert.equal(noCapNodes.find((n) => n["data-testid"] === "personal-sessions-panel"), undefined);
});

test("AUI-3215: missing selectedWorkspaceId shows 'Espace introuvable' and never substitutes another workspace", async (t) => {
  const ws = makeWorkspace({ workspace_id: uuid, label: "Autre Espace" });
  const api = { listPersistentWorkspaces: async () => [ws] };
  let backed = 0;

  // Personal mode
  const uiPersonal = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: makePersonalCtx(),
      capabilities: null,
      principal: { kind: "human_local", installation_id: uuid, account_id: "michel" },
      refreshSignal: 0,
      selectedWorkspaceId: secondUuid,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces: () => {
        backed += 1;
      },
    },
    "fr",
  );
  t.after(() => uiPersonal.close());
  uiPersonal.render();
  const pNodes = await uiPersonal.settle();
  assert.ok(pNodes.find((n) => n["data-testid"] === "workspace-not-found-banner"));
  assert.equal(pNodes.find((n) => n["data-testid"] === "user-workspace-hero"), undefined, "AUI-3215: must NEVER substitute another workspace");
  pNodes.find((n) => n["data-testid"] === "workspace-not-found-back-btn").onClick();
  assert.equal(backed, 1);

  // Admin mode
  const uiAdmin = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: makeAdminCtx(),
      capabilities: null,
      principal: { kind: "human_local", installation_id: uuid, account_id: "admin" },
      refreshSignal: 0,
      selectedWorkspaceId: secondUuid,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  t.after(() => uiAdmin.close());
  uiAdmin.render();
  const aNodes = await uiAdmin.settle();
  assert.ok(aNodes.find((n) => n["data-testid"] === "workspace-not-found-banner"));
  assert.equal(aNodes.find((n) => n["data-testid"] === "workspace-detail-card"), undefined);
});

test("AUI-3217 & AUI-3225: honest unverified skills status and receipt-based status distinction on manual sync", async (t) => {
  const wsRunning = makeWorkspace({ workspace_id: uuid, state: "RUNNING" });
  const wsPaused = makeWorkspace({ workspace_id: secondUuid, label: "Espace Veille", state: "PAUSED" });
  let syncStatusToReturn = "scheduled_for_running_workspace";
  const api = {
    listPersistentWorkspaces: async () => [wsRunning, wsPaused],
    syncPersistentWorkspaceSkills: async (id) => ({
      schema_version: "aifm.persistent-workspace.v1",
      workspace_id: id,
      status: syncStatusToReturn,
      aifm_skills_url: "https://aifm.internal/skills",
      synced_at: "2026-12-27T20:00:00Z",
      audit_seq: 42,
      audit_hash: "c".repeat(64),
    }),
  };

  // Personal card must NOT claim synchronized without observation
  const uiPersonal = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: makePersonalCtx(),
      capabilities: null,
      principal: { kind: "human_local", installation_id: uuid, account_id: "michel" },
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  t.after(() => uiPersonal.close());
  uiPersonal.render();
  const pNodes = await uiPersonal.settle();
  const badgeText = textOf(pNodes.find((n) => n["data-testid"] === "workspace-skills-status-badge"));
  assert.match(badgeText, /non vérifié/i);
  assert.doesNotMatch(badgeText, /Compétences synchronisées/);

  // Admin detail card: starts unverified, then reflects scheduled_for_running_workspace and queued_for_next_start
  const adminProps = {
    api,
    context: makeAdminCtx(["read_metadata", "manage_memberships"]),
    capabilities: null,
    principal: { kind: "human_local", installation_id: uuid, account_id: "admin" },
    refreshSignal: 0,
    selectedWorkspaceId: uuid,
    onOpenWorkspaceLaunch() {},
    onOpenWorkspaceDetail() {},
    onBackToWorkspaces() {},
  };
  const uiAdmin = shallowView("views/WorkspacesView", "WorkspacesView", adminProps, "fr");
  t.after(() => uiAdmin.close());
  uiAdmin.render();
  let aNodes = await uiAdmin.settle();

  const initialDetailSkills = textOf(aNodes.find((n) => n["data-testid"] === "workspace-detail-skills-status"));
  assert.match(initialDetailSkills, /non observée/i);
  assert.doesNotMatch(initialDetailSkills, /Sync automatique active/i);

  // Trigger sync on running workspace -> scheduled_for_running_workspace
  await aNodes.find((n) => n["data-testid"] === "workspace-sync-skills-btn").onClick();
  aNodes = await uiAdmin.settle();
  const scheduledText = textOf(aNodes.find((n) => n["data-testid"] === "workspace-detail-skills-status"));
  assert.match(scheduledText, /Planifiée sur espace actif/i);
  assert.doesNotMatch(scheduledText, /mises à jour|synchronisées/i);

  // Switch to paused workspace & sync -> queued_for_next_start
  syncStatusToReturn = "queued_for_next_start";
  adminProps.selectedWorkspaceId = secondUuid;
  aNodes = uiAdmin.render();
  await aNodes.find((n) => n["data-testid"] === "workspace-sync-skills-btn").onClick();
  aNodes = await uiAdmin.settle();
  const queuedText = textOf(aNodes.find((n) => n["data-testid"] === "workspace-detail-skills-status"));
  assert.match(queuedText, /prochain démarrage/i);
});

test("AUI-3218 & AUI-3219: first error vs stale data vs Mode 2 disabled vs confirmed empty", async (t) => {
  // 1. Initial load failure must NOT display 'Aucun espace Unleash attribué'
  let shouldFail = true;
  let items = [makeWorkspace()];
  const api = {
    listPersistentWorkspaces: async () => {
      if (shouldFail) throw new Error("backend down");
      return items;
    },
  };
  const props = {
    api,
    context: makePersonalCtx(),
    capabilities: null,
    aifmMode2Enabled: true,
    principal: { kind: "human_local", installation_id: uuid, account_id: "michel" },
    refreshSignal: 0,
    onOpenWorkspaceLaunch() {},
    onOpenWorkspaceDetail() {},
    onBackToWorkspaces() {},
  };
  const ui = shallowView("views/WorkspacesView", "WorkspacesView", props, "fr");
  t.after(() => ui.close());
  ui.render();
  let nodes = await ui.settle();
  assert.ok(nodes.find((n) => n["data-testid"] === "workspaces-load-error"), "first error banner must render");
  assert.equal(nodes.find((n) => n["data-testid"] === "user-workspace-empty"), undefined, "AUI-3218: empty card MUST NOT render on first error");

  // 2. Load succeeds, then refresh fails -> stale banner with previous data preserved
  shouldFail = false;
  props.refreshSignal = 1;
  ui.render();
  nodes = await ui.settle();
  assert.ok(nodes.find((n) => n["data-testid"] === "user-workspace-hero"));

  shouldFail = true;
  props.refreshSignal = 2;
  ui.render();
  nodes = await ui.settle();
  assert.ok(nodes.find((n) => n["data-testid"] === "workspaces-stale-banner"), "AUI-3218: stale banner must appear on refresh error");
  assert.ok(nodes.find((n) => n["data-testid"] === "user-workspace-hero"), "previous data stays visible under stale warning");

  // 3. Confirmed empty with aifmMode2Enabled === false -> service unavailable card (AUI-3219)
  shouldFail = false;
  items = [];
  props.aifmMode2Enabled = false;
  props.refreshSignal = 3;
  ui.render();
  nodes = await ui.settle();
  assert.ok(nodes.find((n) => n["data-testid"] === "workspace-service-unavailable"), "AUI-3219: Mode 2 disabled state");
  assert.equal(nodes.find((n) => n["data-testid"] === "user-workspace-empty"), undefined);

  // 4. Confirmed empty with aifmMode2Enabled === true -> confirmed empty card
  props.aifmMode2Enabled = true;
  nodes = ui.render();
  assert.ok(nodes.find((n) => n["data-testid"] === "user-workspace-empty"), "confirmed empty when Mode 2 enabled");
});

test("AUI-3220 & AUI-3221: search empty state with clear button and routeQuery synchronization", async (t) => {
  const ws1 = makeWorkspace({ workspace_id: uuid, label: "Espace Alpha" });
  const ws2 = makeWorkspace({ workspace_id: secondUuid, label: "Espace Beta" });
  const api = { listPersistentWorkspaces: async () => [ws1, ws2] };
  const props = {
    api,
    context: makeAdminCtx(),
    capabilities: null,
    principal: { kind: "human_local", installation_id: uuid, account_id: "admin" },
    refreshSignal: 0,
    routeQuery: { tab: "fleet", q: "introuvable" },
    onOpenWorkspaceLaunch() {},
    onOpenWorkspaceDetail() {},
    onBackToWorkspaces() {},
  };

  const ui = shallowView("views/WorkspacesView", "WorkspacesView", props, "fr");
  t.after(() => ui.close());
  ui.render();
  let nodes = await ui.settle();

  // Search has no matches -> filter-empty state with Clear button (AUI-3220)
  assert.ok(nodes.find((n) => n["data-testid"] === "workspaces-filter-empty"));
  assert.equal(nodes.find((n) => n["data-testid"] === "admin-workspaces-empty"), undefined);
  nodes.find((n) => n["data-testid"] === "workspaces-clear-filter-btn").onClick();
  nodes = ui.render();
  assert.ok(nodes.find((n) => n["data-testid"] === `workspace-launch-${uuid}`), "clearing filter restores rows");

  // External routeQuery navigation to ?tab=sessions&q=beta then back to {} (AUI-3221)
  props.routeQuery = { tab: "sessions", q: "beta" };
  ui.render();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "workspaces-tab-sessions")?.["aria-pressed"], true);

  props.routeQuery = {};
  ui.render();
  nodes = ui.render();
  assert.equal(nodes.find((n) => n["data-testid"] === "workspaces-tab-fleet")?.["aria-pressed"], true);
  assert.ok(nodes.find((n) => n["data-testid"] === `workspace-launch-${uuid}`), "clearing routeQuery restores full fleet");
});

test("AUI-3223 & AUI-3222: busyIds disables Open across detail and personal cards during pause, and pause requires confirmation", async (t) => {
  const ws = makeWorkspace({ workspace_id: uuid, label: "Espace Actif", state: "RUNNING" });
  const pauseDeferred = deferred();
  let pauseCalls = 0;
  const api = {
    listPersistentWorkspaces: async () => [ws],
    pausePersistentWorkspace: async () => {
      pauseCalls += 1;
      return pauseDeferred.promise;
    },
  };

  const ui = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: makeAdminCtx(),
      capabilities: null,
      principal: { kind: "human_local", installation_id: uuid, account_id: "admin" },
      refreshSignal: 0,
      selectedWorkspaceId: uuid,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  t.after(() => ui.close());
  ui.render();
  let nodes = await ui.settle();

  // Clicking pause opens dialog without calling API (AUI-3222)
  nodes.find((n) => n["data-testid"] === "workspace-detail-pause-btn").onClick();
  nodes = ui.render();
  assert.equal(pauseCalls, 0);
  const dialog = nodes.find((n) => n.dataTestId === "ws-pause-dialog");
  assert.equal(dialog?.open, true);
  assert.match(dialog.body, /Espace Actif/);
  assert.match(dialog.body, /Alice Martin/);

  // Confirm -> pause in-flight -> Open button MUST be disabled in BOTH detail & fleet row (AUI-3223)
  dialog.onConfirm();
  nodes = ui.render();
  assert.equal(pauseCalls, 1);
  assert.equal(nodes.find((n) => n["data-testid"] === "workspace-detail-open-btn")?.disabled, true);
  assert.equal(nodes.find((n) => n["data-testid"] === `workspace-launch-${uuid}`)?.disabled, true);

  // Resolve pause -> busy clears
  pauseDeferred.resolve({ ...ws, state: "PAUSED" });
  nodes = await ui.settle();
  assert.equal(nodes.find((n) => n["data-testid"] === "workspace-detail-open-btn")?.disabled, false);

  // Personal hero card also disables Open while pause is in-flight (AUI-3223)
  const personalPauseDeferred = deferred();
  const uiPersonal = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api: {
        listPersistentWorkspaces: async () => [ws],
        pausePersistentWorkspace: async () => personalPauseDeferred.promise,
      },
      context: makePersonalCtx(),
      capabilities: null,
      principal: { kind: "human_local", installation_id: uuid, account_id: "michel" },
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  t.after(() => uiPersonal.close());
  uiPersonal.render();
  let pNodes = await uiPersonal.settle();
  pNodes.find((n) => n["data-testid"] === "workspace-pause-btn").onClick();
  pNodes = uiPersonal.render();
  pNodes.find((n) => n.dataTestId === "ws-pause-dialog").onConfirm();
  pNodes = uiPersonal.render();
  assert.equal(
    pNodes.find((n) => n["data-testid"] === "workspace-open-unleash-btn")?.disabled,
    true,
    "AUI-3223: personal Open button must be disabled while pause is in-flight",
  );
  personalPauseDeferred.resolve({ ...ws, state: "PAUSED" });
  pNodes = await uiPersonal.settle();
  assert.equal(pNodes.find((n) => n["data-testid"] === "workspace-open-unleash-btn")?.disabled, false);
});

test("AUI-3224 & AUI-3226: fleet pagination (PAGE_SIZE=20), personal other pagination, <th scope='row'>, and qualified aria-labels", async (t) => {
  const many = Array.from({ length: 25 }, (_, i) =>
    makeWorkspace({
      workspace_id: makeUuid(i + 1),
      label: `Atelier ${i + 1}`,
      owner_display_name: `User ${i + 1}`,
      state: "RUNNING",
    }),
  );
  const api = { listPersistentWorkspaces: async () => many };

  // Admin fleet pagination (25 -> 20 on page 1, 5 on page 2) + table accessibility
  const uiAdmin = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: makeAdminCtx(["read_metadata", "stop_session"]),
      capabilities: null,
      principal: { kind: "human_local", installation_id: uuid, account_id: "admin" },
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  t.after(() => uiAdmin.close());
  uiAdmin.render();
  let nodes = await uiAdmin.settle();

  const rowHeaders = nodes.filter((n) => n.tag === "th" && n.scope === "row");
  assert.equal(rowHeaders.length, 20, "AUI-3224/3226: page 1 renders 20 rows with <th scope='row'>");

  // Qualified aria-labels include workspace name (AUI-3226)
  const open1 = nodes.find((n) => n["data-testid"] === `workspace-launch-${makeUuid(1)}`);
  const sync1 = nodes.find((n) => n["data-testid"] === `workspace-row-sync-${makeUuid(1)}`);
  const pause1 = nodes.find((n) => n["data-testid"] === `workspace-row-pause-${makeUuid(1)}`);
  assert.match(open1?.["aria-label"] ?? "", /Atelier 1/);
  assert.match(sync1?.["aria-label"] ?? "", /Atelier 1/);
  assert.match(pause1?.["aria-label"] ?? "", /Atelier 1/);

  // Navigate to page 2
  nodes.find((n) => n["data-testid"] === "fleet-page-next").onClick();
  nodes = uiAdmin.render();
  assert.equal(nodes.filter((n) => n.tag === "th" && n.scope === "row").length, 5, "page 2 renders remaining 5 rows");

  // Personal other workspaces pagination (1 hero + 9 others -> 6 shown initially, then 9 after load more)
  const personalTen = many.slice(0, 10);
  const uiPersonal = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api: { listPersistentWorkspaces: async () => personalTen },
      context: makePersonalCtx(),
      capabilities: null,
      principal: { kind: "human_local", installation_id: uuid, account_id: "michel" },
      refreshSignal: 0,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  t.after(() => uiPersonal.close());
  uiPersonal.render();
  let pNodes = await uiPersonal.settle();
  const loadMore = pNodes.find((n) => n["data-testid"] === "personal-other-load-more");
  assert.ok(loadMore, "AUI-3224: personal other workspaces must paginate");
  loadMore.onClick();
  pNodes = uiPersonal.render();
  assert.equal(pNodes.find((n) => n["data-testid"] === "personal-other-load-more"), undefined, "all remaining spaces revealed");
});

test("AUI-3563 & AUI-3832: read-only auditor can open RUNNING, cannot wake PAUSED, and expired spaces disable open", async (t) => {
  const wsRunning = makeWorkspace({ workspace_id: uuid, label: "Actif", state: "RUNNING" });
  const wsPaused = makeWorkspace({ workspace_id: secondUuid, label: "En Veille", state: "PAUSED" });
  const wsExpired = makeWorkspace({
    workspace_id: makeUuid(99),
    label: "Expiré",
    state: "STOPPED",
    expires_at: PAST_EXPIRES,
  });

  const api = { listPersistentWorkspaces: async () => [wsRunning, wsPaused, wsExpired] };
  const auditorCtx = makeAdminCtx(["read_metadata", "read_tenant_metadata", "read_memberships"]);

  const ui = shallowView(
    "views/WorkspacesView",
    "WorkspacesView",
    {
      api,
      context: auditorCtx,
      capabilities: null,
      principal: { kind: "human_local", installation_id: uuid, account_id: "auditor" },
      refreshSignal: 0,
      selectedWorkspaceId: secondUuid,
      onOpenWorkspaceLaunch() {},
      onOpenWorkspaceDetail() {},
      onBackToWorkspaces() {},
    },
    "fr",
  );
  t.after(() => ui.close());
  ui.render();
  const nodes = await ui.settle();

  // RUNNING -> enabled "Ouvrir"
  const runBtn = nodes.find((n) => n["data-testid"] === `workspace-launch-${uuid}`);
  assert.equal(runBtn?.disabled, false);
  assert.match(textOf(runBtn), /^Ouvrir$/);

  // PAUSED -> disabled "Réveiller et ouvrir" for read-only auditor + role notice in detail card
  const pauseRowBtn = nodes.find((n) => n["data-testid"] === `workspace-launch-${secondUuid}`);
  assert.equal(pauseRowBtn?.disabled, true, "AUI-3563: read-only auditor cannot wake PAUSED workspace");
  assert.match(textOf(pauseRowBtn), /Réveiller et ouvrir/);
  assert.ok(nodes.find((n) => n["data-testid"] === "workspace-wake-role-notice"), "detail card explains required write role");
  assert.equal(nodes.find((n) => n["data-testid"] === "workspace-sync-skills-btn"), undefined, "AUI-3562: auditor cannot sync skills");

  // EXPIRED -> disabled "Espace expiré"
  const expiredBtn = nodes.find((n) => n["data-testid"] === `workspace-launch-${makeUuid(99)}`);
  assert.equal(expiredBtn?.disabled, true, "AUI-3832: expired workspace cannot be woken");
  assert.match(textOf(expiredBtn), /Expiré/i);
});
